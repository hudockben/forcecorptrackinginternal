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
const dayMin   = require('./equipment-day-minimum');
const truckM   = require('./trucking-metrics');
const icM      = require('./ic-metrics');
const icEnrol  = require('./ic-enrolment');
const officeTime = require('./report-schedule-time');
// Close job names, for a job search that matched nothing — over names this
// caller can already read, never anything else (./mathis-data/fuzzy.js).
const fuzzy    = require('./mathis-data/fuzzy');
// A job's contract as its own page quotes it (contractOf), on every rowsFor
// row read here — see pageRows.
const jobsData = require('./mathis-data/jobs');
// A job's invoices as its own card adds them up (the pages' readers).
const jobInv   = require('./job-invoices');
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
  jobs: ['per-job contract value, invoiced to date and retention %, bid budget, actual cost to date, projected final cost, percent complete, projected profit, gross profit earned to date, and variance'],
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

const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * listOrNull's sibling for a blob that holds an object — a map keyed by pit, a
 * settings record. {} when nothing has been entered; null when it could not be
 * read, the read was refused, or what is stored is not a plain object.
 */
async function objectOrNull(c, key) {
  const r = await readBlob(c, key);
  if (r.status === 'empty') return {};
  if (r.status === 'ok' && isPlainObject(r.value)) return r.value;
  return null;
}

/** Name a part that could not be read, into a caller's list when it gave one. */
const noteUnread = (list, what) => { if (Array.isArray(list) && !list.includes(what)) list.push(what); };

/**
 * Put first, and only into a digest that carries no figures because the one
 * record behind it could not be read — the generic form of
 * TRUCKING_UNREADABLE_LIMITS. Without it `error: true` reaches the model as a
 * bare field that nothing explains, beside limits written for a digest that
 * has figures.
 */
const unreadableLimit = what =>
  `${String(what).toUpperCase()} COULD NOT BE READ just now, so this digest carries no figures at all. That is not zero and not "nothing there": never say there are no entries, hours, loads, documents or hauls, and never quote a zero. Tell the user it could not be read and to ask again in a moment.`;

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
  'When `employees.payVisible` is false there are no pay rates and no labor cost in this digest, because the asking user\'s access level does not include them — the division page hides them too. Say they are not available at this access level. Do NOT estimate a rate, do not derive one from any other figure, and do not describe the absence as "no rates on file". Who worked, as what and for how many hours is not in this digest at that level either, but from level 1 up (not at the sales level) it is not withheld: read it from the daily entries (query_data on daily_entries, grouped by employee and job_class with metric sum of labor_hours), never with a rate or a cost.',
  'The document vault is counted, never read. There is no file content here of any kind: a question about what a contract, permit or change order SAYS cannot be answered from this digest, only how many such files exist and when they were uploaded. Where read_job_document is offered, find the file with query_data on documents (each row carries its document_id) and read it with that; where it is not, say a file\'s contents cannot be read here.',
  'Deleted documents are excluded, including any still inside the 30-day trash window. "No documents" for a job means none on file now.',
  'The document read stops at 500 files. When `documents.truncated` is true the counts are a floor, not a total — say so rather than reporting them as the whole vault.',
  'The cost-code catalogue is the list of codes this division uses with the quantity and unit cost carried against each. It is a catalogue, not spend: actual spend per job is each job\'s actualCost.',
  'When unavailableParts names a subject (purchase orders, the cost-code catalogue, the equipment roster, the crew roster, the document vault, rubber inventory), it could not be read just now. It is missing from this digest because of the failed read, not because the division does not track it: never say there are none, and never say it is not covered. Say it could not be read and to ask again in a moment.',
  'totalProjects null means the job list\'s index could not be read just now: the rows are real, but how many jobs the division has is unknown. Never call the count zero, and never present these rows as every job.',
]);

// A digest of a job search is about the jobs it found, and nothing of the
// rest of the division comes with it (jobDigest, opts.job). The limits that
// describe division-wide lists say so in its words instead.
const PO_WHOLE_DIVISION = 'Purchase orders are listed for the whole division.';
const SEARCHED_JOB_LIMITS = JOB_LIMITS.map(l => (l.startsWith(PO_WHOLE_DIVISION)
  ? 'Purchase orders here are only those against the jobs this search found — an order split between several jobs (or one job under several sub codes) is here when any of its jobs is one of them, with its whole value and each job and sub code\'s share in `jobs` — a job can appear there more than once, once per sub code. A PO\'s `job` is its own job when that is one of them; `job: null` means its own job is another one, NOT that the PO is unassigned. Orders on other jobs are not here: never describe this as the division\'s purchasing.'
  : l)).concat([
  'This digest answers a search for named jobs, so it carries only what is about those jobs: their purchase orders, the machines and people on them and the hours they ran, and their files. The division\'s cost-code catalogue, its equipment and crew rosters and its rubber stock are left out on purpose, not missing: ask without `job` for those.',
]);

// The whole of what a job search that matched no job can be misread as.
const NO_MATCH_LIMITS = [
  'This digest is a job search that matched no job. It holds no figures: never quote one from it, and never say the job does not exist — a name can be spelt another way, or be a job filed in a division this user does not hold. `closest` holds the job names this user can read that come close to what was asked: ask again with `job` set to the one meant and say in your answer which job you used, or, when `closest` is empty, ask the user which job they mean.',
];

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

const SALES_JOB_COVERS = ['each job by name, number and status — its GC, PM, superintendent, estimator, contract type, prevailing-wage setting, the crew assigned to it, its contract value, invoices, invoiced to date, retention, bid budget, cost and profit are NOT here, because this user\'s access level (sales) does not include them'];
const SALES_JOB_LIMITS = [
  'This user holds the SALES level in this division. Contract values, invoices, invoiced to date, retention, bid budgets, costs to date, projected cost, profit, variance, unit costs and equipment hours are deliberately absent from this digest. If asked for any of them, say their access level does not include job figures like these and that an administrator can change it. Never estimate one, and never describe the absence as the job having no cost, no contract or no invoices on file, or as its billing not being tracked.',
  'A job\'s people and terms — its GC, PM, superintendent, estimator, contract type, prevailing-wage setting, and the crew assigned to it (`employees.assignedVisible` false) — are deliberately absent too: they are on the job\'s card, which the sales level does not open. If asked for any of them, say their access level does not include it and that an administrator can change it. Never say the job has no crew, nobody assigned, no PM or no superintendent, and never name a person for any of them.',
];

// What level 1 and level 2 get for each job — the owner's "match the pages"
// (2026-12-16; mathis-context.js JOB_PAGE_TABS): what their Project Dashboard
// tab shows, which job it is, where it stands and its contract value, and
// none of the job money on Cost Tracking and Financials, which no job page
// opens below level 3. The withheld figures are ABSENT, not null: null means
// "not on file", and a cached widget paints it as an unknown value with a note
// that the contract is missing.
function pickJobBasic(r) {
  return {
    ...pickJobIdentity(r),
    // Read off the project as the Project Dashboard shows it; none on file is
    // unknown, never a contract of $0.
    contract: r.contract ? money(r.contract) : null,
    ...billingOf(r),
  };
}

/**
 * What a job billed, off its card: Invoiced to Date (its invoices added up,
 * 0 for a job with none yet — known, not missing) and its Retention %, a
 * percent only (null where none is typed). Level 1 and up, as the card shows
 * them (the owner's call of 2026-12-16).
 */
function billingOf(r) {
  return {
    invoicedToDate: money(r.invoiced || 0),
    retentionPct: r.retention == null ? null : r.retention,
  };
}

const BASIC_JOB_COVERS = ['each job by name, number, status, contract value, invoiced to date and retention % — its bid budget, cost to date, projected cost, projected profit, GP earned, percent complete and variance are NOT here, because this user\'s access level does not include them'];
const BASIC_JOB_LIMITS = [
  'This user holds level 1 or level 2 in this division, which gets what their job page\'s tabs show them: job details, contract value, invoiced to date and retention, purchase orders, trucking, documents, who and what is assigned to each job, and the schedule (the Construction Schedule\'s tasks where the division keeps one, and the bid lines\' dates, quantities and status) at level 1 and 2 alike. A bid line\'s Plan / Day and its quantity change orders one by one are in the Bid Items view, which some job pages open from level 2 and others only from level 3: where they are refused, say their level does not include them, never that there is no plan or none. Bid budgets, costs to date, projected cost, projected profit and margin, GP earned, percent complete, variance, unit costs, the cost-code catalogue, equipment cost, pay and what each daily entry cost are deliberately absent from this digest: they are on the Cost Tracking and Financials tabs, which the job pages open only at level 3 and admin. If asked for any of them, say their access level does not include job cost figures and that an administrator can change it. Never estimate one — not from the contract, a purchase order or anything else — and never describe the absence as the job having no cost, no budget or no profit.',
];

// What a job billed, for every level that is given it (level 1 and up).
const JOB_BILLING_LIMIT = 'Every job keeps what it billed its owner, invoice by invoice: invoicedToDate is the job card\'s Invoiced to Date (its invoices added up; 0 is a job with no invoices yet, which is known, not missing) and retentionPct its Retention %, a percent only — no dollar figure of retention is kept. Never say a job\'s billing or invoicing is not tracked. For the invoices themselves, one by one or by year, use query_data on job_invoices filtered to the job.';

// Level 1 and 2's division totals: how many jobs, and the contract on the
// ones In Progress. Not jobFin.summarise: with no financials read it would
// report every job's cost as 0 and its profit as its whole contract. A
// contract total over jobs that carry none is unknown (null), never $0.
function basicSummary(rows) {
  const live = rows.filter(r => r.inProgress);
  const withContract = live.filter(r => r.contract);
  return {
    activeProjects: live.length,
    totalProjects:  rows.length,
    contract: withContract.length ? money(withContract.reduce((t, r) => t + r.contract, 0)) : null,
    contractJobs: withContract.length,
  };
}

/**
 * How much of one job division's money this caller's level opens, re-read
 * from this turn's roles: 'sales' (job identity), 'basic' (level 1 and 2:
 * identity and contract — job money is on Cost Tracking and Financials, which
 * no job page opens below level 3) or 'full' (level 3 and admin: everything).
 */
function jobView(c, division) {
  if (auth.isSalesIn(c.authz, division)) return 'sales';
  return ctx.tabVisible(c.authz, division, ctx.JOB_MONEY_TABS) ? 'full' : 'basic';
}

/**
 * jobView for the executive rollup. The rollup's page is the Executive
 * Report, not a job page: api/executive/report.js gives every division's
 * contract, cost, projected profit and GP earned to anyone who holds the
 * Executive division, whatever their level in that division. So a login with
 * Executive and level 1 or 2 in a job division sees that division's profit on
 * its Executive page, and the rollup gives it the same — as equipTierIn
 * (mathis-data/company.js) gives an Executive holder equipment cost in the
 * divisions it holds. Matching the pages, the owner's rule of 2026-12-16,
 * means matching that page here. Per-person pay is the exception: laborTierIn
 * keeps it at level 3 and admin in each division, as canSeePay does. Re-read from this turn's roles
 * like jobView. Sales keeps none, as the rollup has never added up a sales
 * login's job money; the division's own digest (jobView) is untouched.
 */
function rollupView(c, division) {
  const view = jobView(c, division);
  return view === 'basic' && auth.hasDivisionAccess(c.authz, 'executive') ? 'full' : view;
}

/**
 * jobFin.rowsFor's rows with each job's contract as its own page quotes it
 * (mathis-data/jobs.js contractOf, withContract): for Paving the original
 * contract plus its contract change orders, not the cached revised amount,
 * which can fall behind them. The jobs dataset (query_data) reads it so, and
 * one answer must never carry two contracts for one job. Profit and GP earned
 * are worked again from it, as rowsFor works them; every other division's
 * contract is rowsFor's own. (The nightly snapshot get_job_history reads is
 * written by rowsFor as it stands.)
 */
function pageRows(div, projects, fin) {
  return jobFin.rowsFor(div, projects, fin, false)
    .map((r, i) => Object.assign({}, jobsData.withContract(r, jobsData.contractOf(div.key, projects[i])), {
      // What the job billed, as its card adds it up, and its Retention %.
      invoiced: jobInv._invTotal(projects[i]),
      retention: jobInv.retentionOf(projects[i]),
    }));
}

// A job with no priced bid lines has a bid budget of 0 on its page's total:
// no budget at all, so it is neither over nor under one. Its budget and its
// variance are unknown (null), never a $0 budget it overran by its whole cost
// — the jobs dataset's bid_budget reads it the same way.
const hasBudget = r => Number.isFinite(Number(r && r.bid)) && Number(r.bid) !== 0;

function pickJobRow(r) {
  const budgeted = hasBudget(r);
  return {
    name:       safeText(r.name),
    jobNumber:  safeText(r.jobNumber, 40),
    status:     safeText(r.status, 40),
    complete:   !!r.complete,
    inProgress: !!r.inProgress,
    contract:   money(r.contract),
    ...billingOf(r),
    bid:        budgeted ? money(r.bid) : null,
    actualCost: money(r.actual),
    projectedFinalCost: money(r.projected),
    variance:   budgeted ? money(r.variance) : null,
    projectedProfit: r.profit    === null ? null : money(r.profit),
    // What the pages label GP Earned to Date; percentComplete is the share of
    // the projected cost spent, which is how much of the contract it has earned.
    gpEarnedToDate:  r.gpEarned == null ? null : money(r.gpEarned),
    percentComplete: r.pctDone  == null ? null : Math.round(r.pctDone * 1000) / 10,
  };
}

/**
 * The division totals of a full (level 3, admin) job digest: jobFin.summarise,
 * the pages' own sums, with the bid budget and variance taken over the jobs
 * that HAVE a budget. Summed over every live job, a job with no priced bid
 * lines added its whole cost to the variance as if it had overrun a $0
 * budget. `bid` and `variance` are null when no live job has a budget;
 * `budgetedJobs` says how many they cover, and `actualBudgeted` is those
 * jobs' cost, so bid - actualBudgeted = variance. `actual` stays every live
 * job's cost (the pages' figure), so bid - actual is NOT the variance when a
 * live job has no budget: SUMMARY_BUDGET_LIMIT says so to the model.
 */
function jobSummary(rows) {
  const s = jobFin.summarise(rows);
  const budgeted = rows.filter(r => r.inProgress && hasBudget(r));
  const sum = k => budgeted.reduce((t, r) => t + (Number(r[k]) || 0), 0);
  return {
    ...s,
    bid:      budgeted.length ? sum('bid') : null,
    actualBudgeted: budgeted.length ? sum('actual') : null,
    variance: budgeted.length ? sum('bid') - sum('actual') : null,
    budgetedJobs: budgeted.length,
  };
}
const SUMMARY_BUDGET_LIMIT = 'summary.bid and summary.variance cover only the summary.budgetedJobs in-progress jobs that have a bid budget (priced bid lines); summary.actualBudgeted is those jobs\' cost, so summary.variance = summary.bid - summary.actualBudgeted. summary.actual is the cost of EVERY in-progress job, budget or not, so summary.bid minus summary.actual is not the variance whenever a job has no budget. A job with no budget has bid and variance null: unknown, neither over nor under.';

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
async function purchaseOrders(c, division, projectNames, unread, onlyJobs = null) {
  // 'empty' is a fact, not an absence: every job division raises purchase
  // orders, so a missing blob means none have been raised yet. Returning null
  // for it would drop the subject out of `covers`, and "I don't have purchase
  // orders" is a different — and wrong — answer from "none on file".
  //
  // A failed read, or a stored value that is not a list, is neither: it is
  // dropped AND named in `unread`, so the model can say it could not be read
  // instead of that the division does not track purchase orders. asArray used
  // to make a malformed value 0 orders worth $0.
  const r = await readScopedBlob(c, d => `fct_purchase_orders:${d}`, division);
  if (r.status === 'denied') return null;
  if (r.status === 'error' || (r.status === 'ok' && !Array.isArray(r.value))) {
    noteUnread(unread, 'purchase orders');
    return null;
  }
  // A searched digest (onlyJobs, the ids of the jobs it found) keeps only
  // the orders on those jobs: an order's own job, or any job it is split to.
  const onJobs = po => onlyJobs.has(String(po.project_id || ''))
    || poSync.poSplits(po).some(sp => sp && onlyJobs.has(String(sp.project_id || '')));
  const list = asArray(r.value).filter(po => !onlyJobs || (po && typeof po === 'object' && onJobs(po)));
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
async function costCodes(c, division, unread) {
  const key = COST_ROW_KEYS[division];
  if (!key) return null;
  // readBlob, not blobValue: blobValue folds 'denied' and 'empty' into the
  // same null, and those are the two cases that have to be told apart here.
  const r = await readBlob(c, key);
  if (r.status === 'denied') return null;
  if (r.status === 'error' || (r.status === 'ok' && !Array.isArray(r.value))) {
    noteUnread(unread, 'the cost-code catalogue');
    return null;
  }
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
async function equipment(c, division, projects, unread, see = { cost: true, hours: true }, narrow = false) {
  const key = LISTS_KEYS[division];
  if (!key) return null;
  const r = await readBlob(c, key);
  if (r.status === 'denied') return null;
  // A lists record that is there but is not an object is unreadable, not an
  // empty roster. One that is an object with no equipment in it is empty.
  if (r.status === 'error' || (r.status === 'ok' && !isPlainObject(r.value))) {
    noteUnread(unread, 'the equipment roster');
    return null;
  }

  const lists   = r.value && typeof r.value === 'object' ? r.value : {};
  const roster  = asArray(lists.equipment).length ? asArray(lists.equipment)
                                                  : asArray(lists.equipmentList);
  // Below level 3 a unit cost is absent (not null: null is "not on file"),
  // and so is every dollar below; hours only where the division's Equipment
  // Utilization tab is open to the caller's level.
  const catalogue = roster.map(e => (typeof e === 'string'
    ? { name: safeText(e, 80), ...(see.cost ? { unitCost: null } : {}) }
    : { name: safeText(e && e.name, 80),
        ...(see.cost ? { unitCost: money(e && (e.unit_cost != null ? e.unit_cost : e.unitCost)) } : {}) }
  )).filter(e => e.name);

  // Kiewit Pinetree's and Mansio's 4-hour minimum: which entries carry a
  // short day's top-up, as every server figure reads it (the view, worked
  // out over the whole division, not only the jobs in this digest). Where it
  // cannot be read the machines' cost is said to be unread, not shown short.
  let minimums = null;
  if (see.cost && dayMin.appliesTo(division)) {
    try {
      const got = await c.sql`
        SELECT dem_row_id, dem_min_hours::float8 AS hours FROM daily_equip_minimum
        WHERE dem_company_code = ${c.companyCode} AND dem_division = ${division}`;
      minimums = new Map(got.map(r => [String(r.dem_row_id), { hours: Number(r.hours) || 0 }]));
    } catch (err) {
      noteUnread(unread, 'the 4-hour minimum on equipment');
      see = Object.assign({}, see, { cost: false });
    }
  }
  const usage = dailyM.equipmentUsage(projects, report.projName, minimums);

  // What a PM assigned to the job, which is a plan and not a record: a machine
  // can be assigned and never turn up, and turn up without being assigned.
  const byJob = [];
  for (const proj of projects) {
    const assigned = asArray(proj && proj.assigned_equipment)
      .map(n => safeText(n, 80)).filter(Boolean);
    const job = report.projName(proj);
    const ran = usage.rows.filter(u => u.jobs.includes(job));
    if (!assigned.length && !(see.hours && ran.length)) continue;
    byJob.push({
      job,
      assigned: capList(assigned),
      ...(see.hours ? {
        piecesRun: ran.length,
        hours: round2(ran.reduce((t, u) => t + u.hours, 0)),
      } : {}),
      ...(see.cost ? { cost: money(ran.reduce((t, u) => t + u.cost, 0)) } : {}),
    });
  }

  return {
    // The division's roster, except in a searched digest (narrow): that is
    // about the jobs it found, and the roster is every machine there is.
    ...(narrow ? {} : { count: catalogue.length, catalogue: capList(catalogue) }),
    // Said, so a missing figure reads as access and not as "none on file".
    ...(see.cost && see.hours ? {} : { costVisible: !!see.cost, hoursVisible: !!see.hours }),
    ...(see.hours ? {
      usage: {
        totalHours: usage.totalHours,
        ...(see.cost ? { totalCost: money(usage.totalCost) } : {}),
        rows: capList(usage.rows.map(u => ({
          name: u.name, hours: u.hours, ...(see.cost ? { cost: money(u.cost) } : {}),
          jobs: capList(u.jobs),
        }))),
      },
    } : {}),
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
 * in a chat window would make this feature a permissions bypass. The roster
 * by name stays open to everyone with the division; who is assigned to each
 * job is the project card's, open from level 1 up and not to the sales level
 * (the owner's call of 2026-12-21). Who worked each day, as what and for how
 * many hours, is read from the daily entries (query_data), level 1 and up,
 * as Daily Tracking shows it; this digest carries it only beside its labor
 * cost, at level 3 and admin.
 *
 * `payVisible` travels with the digest so the model can say WHY a rate is
 * missing. Without it the absence looks like no data, and "we have no rates on
 * file" is a wrong answer to a question that was really about permission.
 * `assignedVisible: false` does the same for the crew by job.
 */
async function employees(c, division, projects, unread, narrow = false) {
  const key = LISTS_KEYS[division];
  if (!key) return null;
  const r = await readBlob(c, key);
  if (r.status === 'denied') return null;
  if (r.status === 'error' || (r.status === 'ok' && !isPlainObject(r.value))) {
    noteUnread(unread, 'the crew roster');
    return null;
  }

  const payVisible = ctx.canSeePay(c.authz, division);
  // Who is assigned to each job is the job card's (Assigned Employees, on
  // the Project Dashboard), which the sales level never opens: the owner's
  // call of 2026-12-21 is that a job's crew is given from level 1 up only.
  // For the sales level it is ABSENT, with assignedVisible false, never an
  // empty list: "nobody is assigned" would be a wrong answer to a question
  // its level does not reach.
  const assignedVisible = !auth.isSalesIn(c.authz, division) && ctx.tabVisible(c.authz, division, 'info');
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

  // Assignment is a plan, on the job card from level 1 up; hours are the
  // record. Keeping them in separate fields is what stops one being answered
  // with the other.
  const byJob = [];
  for (const proj of assignedVisible ? projects : []) {
    const assigned = asArray(proj && proj.assigned_employees)
      .map(n => safeText(n, 80)).filter(Boolean);
    if (!assigned.length) continue;
    byJob.push({ job: report.projName(proj), assigned: capList(assigned) });
  }
  const crewByJob = assignedVisible ? { byJob: capList(byJob) } : { assignedVisible: false };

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

  // A searched digest (narrow) leaves the division's roster out: it is about
  // the jobs it found, so who is on them and who worked on them.
  if (narrow) return { payVisible, ...crewByJob, worked };
  return { count: roster.length, payVisible, roster: capList(roster), ...crewByJob, worked };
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
 * wrote them through the same rowsFor path the live digest starts from, so a
 * point on this series and the number on the page today came from one piece
 * of arithmetic — but for a Paving contract whose cached revised amount has
 * fallen behind its contract change orders, which the live digest quotes as
 * the page does (pageRows) and the snapshot as it was cached.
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
  // Level 1 and 2: cost and profit are Cost Tracking's and Financials', which
  // no job page opens below level 3, and a series of contract values alone is
  // not what this history is for.
  if (jobView(c, division) !== 'full') {
    return {
      division, divisionName: div.name, kind: 'restricted',
      reason: 'Job history is contract, cost and profit over time. Cost and profit are on the Cost Tracking and Financials tabs, which this user\'s access level does not open in this division, so none of it is given.',
      limits: BASIC_JOB_LIMITS,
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
async function documents(c, division, projects, unread, narrow = false) {
  // A searched digest (narrow) reads only the files of the jobs it found:
  // never the division's General area, never another job's.
  const ids = narrow ? projects.map(p => String(p.id || '')).filter(Boolean) : null;
  let rows;
  try {
    rows = narrow
      ? await c.sql`
      SELECT project_id, filename, content_type,
             size_bytes::float          AS size_bytes,
             uploaded_by,
             uploaded_at::text          AS uploaded_at
        FROM project_documents
       WHERE company_code = ${c.companyCode}
         AND division     = ${division}
         AND project_id   = ANY(${ids}::text[])
         AND deleted_at IS NULL
       ORDER BY uploaded_at DESC
       LIMIT 500
    `
      : await c.sql`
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
    noteUnread(unread, 'the document vault');
    return null;
  }

  const wantedIds = ids ? new Set(ids) : null;
  const list = (Array.isArray(rows) ? rows : [])
    .filter(d => !wantedIds || wantedIds.has(String((d && d.project_id) || '')));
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
async function rubberInventory(c, unread) {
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
    noteUnread(unread, 'rubber inventory');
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
  // An index that failed to read, or is not a list of ids, gives no count:
  // countIds made it 0, so a transient failure beside rows read a moment later
  // told the model a division showing jobs had none. Unknown, not zero.
  const idxUnread = idx.status === 'error'
    || (idx.status === 'ok' && !Array.isArray(idx.value) && !(idx.value && Array.isArray(idx.value.ids)));
  const totalProjects = idxUnread ? null : countIds(idx.value);

  // Each subject that could not be read is dropped from the digest and named
  // here, so "could not be read" is not taken for "not tracked".
  const unread = [];

  const view = jobView(c, division);
  const sales = view === 'sales';
  const full  = view === 'full';
  // A job the user NAMED is searched for across the whole division, not hoped
  // for inside the window. This is what somebody asking "financials for
  // Franklin Regional Multi" means, and answering it out of a twelve-row slice
  // told them a real job was not a job.
  const wanted = safeText(opts.job, 80).trim();
  // Read before the empty-projects branch: rubber stock, purchase orders and
  // the cost-code catalogue all exist whether or not a single job is open, and
  // returning early skipped them entirely.
  //
  // Rubber stock is Turf's Infill Inventory tab, which only level 3 and admin
  // open (mathis-context.js JOB_PAGE_TABS); nobody below is given it. It is
  // the division's, not a job's: a search for named jobs leaves it out with
  // the rest of the division-wide lists.
  const inventory = !wanted && division === 'turf' && ctx.tabVisible(c.authz, division, 'inventory')
    ? await rubberInventory(c, unread) : null;

  let searched = null;
  let projects;
  let all = null;
  if (wanted) {
    all = (await div.read(c.sql, c.companyCode)).filter(Boolean);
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

  // A search that found no job holds no answer, only a way to ask again: no
  // purchase orders, machines, crew or files of anyone else's jobs, and the
  // job names this caller can read that come close to what was typed. Never
  // "that job does not exist": the name may be spelt another way, or be a
  // job in a division this login does not hold.
  if (searched && !projects.length) {
    const names = all.map(p => report.projName(p)).filter(Boolean);
    const closest = fuzzy.closestNames(wanted, names, 3).map(n => safeText(n));
    const quoted = closest.map(n => `"${n}"`).join(', ');
    const jobsCount = totalProjects === null ? '' : ` ${totalProjects}`;
    return {
      division, divisionName: div.name, kind: 'jobs',
      covers: [`no job in this division matched "${searched.searchedFor}" by name or job number${closest.length ? '; the closest job names this user can read are listed in `closest`' : ''}`],
      unavailableParts: unread,
      ...searched,
      closest,
      totalProjects, includedProjects: 0, rows: [], summary: null,
      ...(view === 'basic' ? { view } : {}),
      ordering: (closest.length
        ? `No job's name or number in this division is an exact match for "${searched.searchedFor}" (all${jobsCount} of its jobs were checked). The closest: ${quoted}. Ask again with \`job\` set to ${closest.length === 1 ? 'that name' : 'the one meant'}, and say in your answer which job you used.`
        : `No job's name or number in this division matches "${searched.searchedFor}" (all${jobsCount} of its jobs were checked), and no name is close to it. Ask the user which job they mean.`)
        + ' Never say the job does not exist: it may be spelt another way, or filed in another division.',
      limits: NO_MATCH_LIMITS,
    };
  }
  const narrow = Boolean(searched);
  const jobIds = narrow ? new Set(projectNames.keys()) : null;

  // Sales sees purchase orders, documents and the crew on its own screen; the
  // cost-code catalogue (unit costs) and equipment (unit costs and hours) are
  // Cost Tracking and Analytics, which it does not. Pay is already withheld by
  // canSeePay, which sales does not pass. Level 1 and 2 get no unit cost and
  // no equipment cost either (the owner's "match the pages", 2026-12-16): the
  // roster by name and what is assigned to each job, and the hours each
  // machine ran only where their Equipment Utilization tab is open.
  const equipSee = full ? { cost: true, hours: true }
    : { cost: false, hours: ctx.tabVisible(c.authz, division, 'equip') };
  // A searched digest (narrow) carries only what is about the jobs it found:
  // their orders, machines, crew and files. The cost-code catalogue and the
  // two rosters are the whole division's, so they stay out of it.
  const [pos, codes, equip, docs, crew] = await Promise.all([
    purchaseOrders(c, division, projectNames, unread, jobIds),
    full && !narrow ? costCodes(c, division, unread) : null,
    sales ? null : equipment(c, division, projects, unread, equipSee, narrow),
    documents(c, division, projects, unread, narrow),
    employees(c, division, projects, unread, narrow),
  ]);
  const covers = sales ? SALES_JOB_COVERS : full ? COVERS.jobs : BASIC_JOB_COVERS;
  const jobLimits = narrow ? SEARCHED_JOB_LIMITS : JOB_LIMITS;
  const limits = sales ? SALES_JOB_LIMITS.concat(jobLimits)
    : full ? jobLimits.concat([SUMMARY_BUDGET_LIMIT, JOB_BILLING_LIMIT]) : BASIC_JOB_LIMITS.concat(jobLimits, [JOB_BILLING_LIMIT]);

  const extraCovers = [];
  if (inventory) extraCovers.push('rubber inventory by type: bags produced, used and in stock');
  if (pos)   extraCovers.push(narrow
    ? 'purchase orders against the jobs found: value, supplier, status and which job each is against'
    : 'purchase orders: value, supplier, status and which job each is against');
  if (codes) extraCovers.push('the cost-code catalogue: which codes this division uses, their quantities and unit costs');
  if (equip) extraCovers.push(narrow
    ? (full
      ? 'equipment on the jobs found: what is assigned to each and the hours each machine ran on them, with their cost'
      : `equipment on the jobs found: what is assigned to each${equipSee.hours ? ' and the hours each machine ran on them' : ''} — unit costs, equipment cost${equipSee.hours ? '' : ' and hours run'} are NOT here, because this user's access level does not include them`)
    : full
      ? 'equipment: the roster and its unit costs, what is assigned to each job, and the hours each machine ran'
      : `equipment: the roster by name${equipSee.hours ? ', the hours each machine ran' : ''} and what is assigned to each job — unit costs, equipment cost${equipSee.hours ? '' : ' and hours run'} are NOT here, because this user's access level does not include them`);
  if (docs)  extraCovers.push(narrow
    ? 'the files of the jobs found: how many each has, their names, who uploaded them and when — never their contents'
    : 'the document vault: how many files each job has, who uploaded them and when — file names only, never their contents');
  // Who worked, as what and for how long is the daily entries' from level 1
  // up (query_data); this digest carries hours only beside their labor cost.
  const workedElsewhere = ' (who worked each day, their job class and their hours are in the daily entries, without a rate or a cost)';
  if (crew)  extraCovers.push(narrow
    ? (crew.payVisible
      ? 'employees on the jobs found: who is assigned to each, and the hours each person worked on them with the labor cost of those hours'
      : crew.assignedVisible === false
        ? 'employees on the jobs found: who is assigned to each job, pay rates and worked hours are NOT here, because this user\'s access level (sales) does not include them'
        : 'employees on the jobs found: who is assigned to each by NAME — pay rates and labor cost are NOT here, because this user\'s access level does not include them' + workedElsewhere)
    : crew.payVisible
      ? 'employees: the roster with job classes and pay rates, who is assigned to each job, and the hours each person worked with the labor cost of those hours'
      : crew.assignedVisible === false
        ? 'employees: the roster by NAME — who is assigned to each job, pay rates and worked hours are NOT here, because this user\'s access level (sales) does not include them'
        : 'employees: the roster by NAME and who is assigned to each job — pay rates and labor cost are NOT here, because this user\'s access level does not include them' + workedElsewhere);
  const extras = {
    ...(inventory ? { rubberInventory: inventory } : {}),
    ...(pos   ? { purchaseOrders: pos } : {}),
    ...(codes ? { costCodes: codes } : {}),
    ...(equip ? { equipment: equip } : {}),
    ...(docs  ? { documents: docs } : {}),
    ...(crew  ? { employees: crew } : {}),
  };
  const jobsCount = totalProjects === null ? '' : ` ${totalProjects}`;
  if (!projects.length) {
    // (A search that found nothing has already answered, above.)
    return {
      division, divisionName: div.name, kind: 'jobs',
      covers: covers.concat(extraCovers),
      ...extras,
      unavailableParts: unread,
      totalProjects, includedProjects: 0, rows: [], summary: null,
      ...(view === 'basic' ? { view } : {}),
      ordering: totalProjects === null
          ? 'none read — the job list\'s index could not be read just now, so whether this division has jobs is unknown'
          : 'none — this division has no projects on file',
      limits,
    };
  }

  // Job money is read only for a caller who is given it.
  const fin  = full ? await report.buildFinancials(c.sql, c.companyCode, division, projects, null) : null;
  const rows = pageRows(div, projects, fin);

  return {
    division,
    divisionName: div.name,
    kind: 'jobs',
    covers: covers.concat(extraCovers),
    ...extras,
    unavailableParts: unread,
    ...(searched || {}),
    totalProjects,
    includedProjects: rows.length,
    truncated: searched ? !!searched.truncatedMatches
      : totalProjects === null ? null : totalProjects > rows.length,
    ordering: searched
      ? `The jobs matching "${searched.searchedFor}" by name or job number, out of all${jobsCount || ' its jobs'} in this division. Nothing was filtered by recency.`
      : 'The most recently created jobs, newest first, with any pinned ones among them moved to the front — the same order the division page shows. Projects carry no created-at date, so position in the index is the only notion of recency there is; say which ordering you used.',
    rows: rows.map(sales ? pickJobIdentity : full ? pickJobRow : pickJobBasic),
    summary: sales ? null : full ? jobSummary(rows) : basicSummary(rows),
    ...(view === 'basic' ? { view } : {}),
    limits,
    // For the panel only (api/ai/mathis.js strips it from the model's copy):
    // sales is sent each job's identity and none of its money, so the jobs
    // table leaves its money columns out rather than draw them as blanks.
    ...(sales ? { heldMarks: { columns: SALES_HELD_COLUMNS } } : {}),
  };
}
const SALES_HELD_COLUMNS = Object.freeze(['contract', 'actualCost', 'projectedFinalCost', 'projectedProfit']);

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
  const view = rollupView(c, division);
  if (view === 'sales') return { division, kind: 'jobs', summary: null };

  const projects = (await div.read(c.sql, c.companyCode)).filter(Boolean);
  // Level 1 and 2 without the Executive division: how many jobs and their
  // contract, and no cost or profit — none is read (the owner's "match the
  // pages", 2026-12-16).
  if (view === 'basic') {
    return { division, kind: 'jobs', view, summary: basicSummary(pageRows(div, projects, null)) };
  }
  const fin  = projects.length
    ? await report.buildFinancials(c.sql, c.companyCode, division, projects, null)
    : null;
  const rows = pageRows(div, projects, fin);
  return { division, kind: 'jobs', summary: jobFin.summarise(rows) };
}

// ── Quarry ─────────────────────────────────────────────────────────────────

const QUARRY_LIMITS = [
  'Quarry "margin" is a per-ton contribution — average price per ton minus variable cost and royalty per ton. It is NOT job profit and must never be described as profit on a project.',
  'Sales tax, net-of-tax sales and total-due are derived in the browser from the sales-tax period settings and exist in no figure here. If asked, say the figure is not available server-side.',
  'There is no month-by-month trend in this data beyond the flow figure for the cutoff month. Do not describe a trend across months.',
  'Break-even tons is null when there is not enough information to compute it. Null means unknown; it does not mean zero and it does not mean the pit breaks even.',
  'When unavailableParts names a quarry record (the crushing log, the daily equipment log, the stockpile inventory, the loss percentages, the monthly fixed costs, the royalty schedule, the product list), it could not be read just now, and every figure built from it is null: unknown, not zero, and not worked out without it — a contribution worked out without the royalty would be too high. Say which record could not be read; the figures that do not use it stand.',
];

// Put first, and only into a digest whose sales record could not be read —
// see TRUCKING_UNREADABLE_LIMITS. Sales feed every figure here, so a digest
// without them carries none.
const QUARRY_UNREADABLE_LIMITS = [
  'THE QUARRY SALES RECORD COULD NOT BE READ just now, so this digest carries no figures at all. That is not a quiet year and it is not zero: never say nothing was sold, and never quote $0, 0 tons or a break-even status. Tell the user the sales record could not be read and to ask again in a moment.',
];

// Added only below Quarry level 3: the quarry page does not show that level
// pay rates or the labor dollars built on them, so neither does Mathis
// ("Match the pages"; pay rates are level 3 and admin only).
const QUARRY_PAY_HELD_LIMIT = 'Pay rates and labor dollars are level 3 and admin only in Quarry, so payHeld lists the figures that include labor: each pit\'s dailyCost and crushCost, and the break-even\'s varCostPerTon, contributionPerTon, breakEvenTons and status are null. Not shown at this level: never zero, never "could not be read", and never worked out from the other figures. Sales, tons, royalty per ton and monthly fixed costs stand.';
const QUARRY_PAY_HELD = ['dailyCost', 'crushCost', 'varCostPerTon', 'contributionPerTon', 'breakEvenTons', 'status'];

// What each quarry blob is called when it could not be read.
const QUARRY_PART_NAMES = {
  daily:        'the daily equipment log',
  crush:        'the crushing log',
  inventory:    'the stockpile inventory',
  lossPct:      'the loss percentages',
  monthlyFixed: 'the monthly fixed costs',
  royalty:      'the royalty schedule',
  lists:        'the product list',
};

async function quarryDigest(c, opts = {}) {
  const B = report.QUARRY_BLOBS;
  // listOrNull / objectOrNull, not blobValue: blobValue folds a failed read
  // into the same null as nothing entered, and asArray made that []. A failed
  // sales read came back as $0 over 0 tons, an unread royalty schedule as a
  // contribution worth the whole price, and an unread opening count as a pile
  // of minus what was sold.
  const [sales, daily, crush, inventory, lossPct, monthlyFixed, royalty, lists] = await Promise.all([
    listOrNull(c, B.sales), listOrNull(c, B.daily), listOrNull(c, B.crush), objectOrNull(c, B.inventory),
    objectOrNull(c, B.lossPct), objectOrNull(c, B.monthlyFixed), objectOrNull(c, B.royalty), objectOrNull(c, B.lists),
  ]);

  // The Quarry page's own default: the current year by the office's clock, its
  // stockpile balanced through today; a past year balances through its last
  // day. No caller passes either, and quarryMetrics filtered on the year
  // "undefined", so every quarry answer was $0 over 0 tons.
  const today    = officeTime.localDate(new Date(), officeTime.DEFAULT_TZ);
  const thisYear = today.slice(0, 4);
  const year   = /^\d{4}$/.test(String(opts.year || '')) ? String(opts.year) : thisYear;
  const cutoff = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.cutoff || ''))
    ? String(opts.cutoff) : (year === thisYear ? today : `${year}-12-31`);

  const base = {
    division: 'quarry',
    divisionName: 'Quarry',
    kind: 'quarry',
    covers: COVERS.quarry,
    year,
    cutoff,
  };
  if (sales === null) {
    return { ...base, error: true, unavailable: ['quarry sales'],
             limits: QUARRY_UNREADABLE_LIMITS.concat(QUARRY_LIMITS) };
  }

  const read = { daily, crush, inventory, lossPct, monthlyFixed, royalty, lists };
  const gone = k => read[k] === null;
  const unavailableParts = Object.keys(QUARRY_PART_NAMES).filter(gone).map(k => QUARRY_PART_NAMES[k]);

  const m = quarryM.quarryMetrics({
    sales, daily: daily || [], crush: crush || [],
    inventory: inventory || {}, lossPct: lossPct || {}, monthlyFixed: monthlyFixed || {},
    royalty: royalty || {}, lists: lists || {},
    year, cutoff,
  });

  // What each figure is built from, so an unread record nulls exactly what it
  // feeds. The pile counts crushing in through the loss percentage unless the
  // inventory is kept on the crusher basis, which uses none.
  const lossUsed     = !(inventory && inventory.basis === 'crusher');
  const pileUnread   = gone('inventory') || gone('crush') || (gone('lossPct') && lossUsed);
  const royaltyUnread = gone('royalty') || gone('lists');
  const varUnread    = gone('crush');
  // A pit's fixed cost is averaged over its active months, crushing months among them.
  const fixedUnread  = gone('monthlyFixed') || gone('crush');
  const contribUnread = varUnread || royaltyUnread;
  const beUnread     = contribUnread || fixedUnread;
  const keep = (unknown, v) => (unknown ? null : v);
  // Below Quarry level 3: every figure with labor in it (QUARRY_PAY_HELD_LIMIT).
  const payHeld = !fullIn(c, 'quarry');

  const pit = e => ({
    name:        safeText(e.name, 60),
    totalSales:  money(e.totalSales),
    tonsSold:    round2(e.tonsSold),
    salesCount:  e.salesCount,
    dailyCost:   keep(payHeld || gone('daily'), money(e.dailyCost)),
    crushCost:   keep(payHeld || gone('crush'), money(e.crushCost)),
    tonsCrushed: keep(gone('crush'), round2(e.tonsCrushed)),
  });

  const locations = capList((m.locations || []).map(pit));
  const onHand    = capList(((m.inventory && m.inventory.locations) || []).map(l => ({
    name:   safeText(l.name, 60),
    onHand: round2(l.onHand),
  })));
  const pileTotal = m.inventory && m.inventory.total;

  return {
    ...base,
    entryCount: keep(gone('daily') || gone('crush'), m.entryCount),
    unavailableParts,
    total: m.total ? pit(m.total) : null,
    locations,
    // computeInventory reports the piles' sum as total.onHand; there is no
    // inventory.onHand, so this was null on every answer.
    inventory: pileUnread
      ? { onHand: null, byLocation: null }
      : { onHand: round2(pileTotal && pileTotal.onHand), byLocation: onHand },
    monthFlow: pileUnread ? null : (m.flow || null),
    stockAlert: !pileUnread && m.alert ? {
      pit:  safeText(m.alert.value, 60),
      note: safeText(m.alert.sub, 160),
      tone: safeText(m.alert.tone, 12),
    } : null,
    breakEven: m.breakEven ? {
      name:           safeText(m.breakEven.name, 60),
      avgPricePerTon: money(m.breakEven.avgPrice),
      varCostPerTon:  keep(payHeld || varUnread, money(m.breakEven.varCostPerTon)),
      royaltyPerTon:  keep(royaltyUnread, money(m.breakEven.royaltyPerTon)),
      contributionPerTon: keep(payHeld || contribUnread, money(m.breakEven.contribution)),
      monthlyFixedCost:   keep(fixedUnread, money(m.breakEven.monthlyFixed)),
      breakEvenTons:  payHeld || beUnread || m.breakEven.breakEvenTons === null ? null : round2(m.breakEven.breakEvenTons),
      // breakEvenStatus returns {tone, value, sub}, not a string. Passing the
      // object through safeText stringified it to "[object Object]" — which
      // the model would have read as the status and could have repeated.
      status: !payHeld && !beUnread && m.breakEven.status ? {
        state: safeText(m.breakEven.status.value, 40),
        note:  safeText(m.breakEven.status.sub, 120),
        tone:  safeText(m.breakEven.status.tone, 12),
      } : null,
    } : null,
    ...(payHeld ? { payHeld: QUARRY_PAY_HELD } : {}),
    limits: payHeld ? QUARRY_LIMITS.concat([QUARRY_PAY_HELD_LIMIT]) : QUARRY_LIMITS,
  };
}

// ── Dust control ───────────────────────────────────────────────────────────

const DUST_LIMITS = [
  'productMargin is a PRODUCT margin: what one sprayed gallon costs to make against what one gallon is charged. It is not a margin on a job, a customer or a season, and it must never be described as one.',
  'It is only as good as the batch entered on the Product Cost page. When productMargin.ready is false and productMargin.unavailable is not true, marginPct and profitPerGal are null — that is unknown, not break-even. Say the batch has not been entered.',
  'When productMargin.unavailable is true, something the margin needs could not be read just now: the Product Cost batch (unavailableParts names it), or, on an invoice or UB charge basis, what Tracking charged (the Tracking book or a UB rate could not be read). Its figures are null. Say it could not be read — never that the batch has not been entered.',
  'Always state which charge basis it used. "invoice" is invoice total over gallons, "ub" is UB revenue over gallons, "custom" is a figure somebody typed in. The three give different margins on the same product and the division picks one.',
  'A book shown as unavailable could not be read. Its own figures are null — unknown, not zero — and its revenue is missing from the totals, so revenueYtd, the revenue total, activeCustomers and each customer\'s revenue are a floor, not the division\'s earnings. Say so rather than reporting the smaller figure as if it were complete. Tracking is the only book behind jobs, gallons, hours, the average per job and the invoice buckets, so when it is unavailable those are null too, and so is the customer list. When Other Billing or EES Other is unavailable, invoices.untracked.amount and invoices.untracked.count are null — unknown, not zero — and untracked.byBook keeps the figure of the book that was read (the unread one is null).',
  'When unavailableRates names a UB rate, it could not be read just now, and every dollar figure priced from Tracking — Tracking revenue, the revenue total and revenueYtd, the average per job, the invoice buckets (their counts too, since which jobs are invoiced at all depends on the price), each customer\'s revenue, and an invoice- or UB-based margin — is null: unknown, not priced at a default. Other Billing, EES Other and invoices.untracked use no UB rate and stand, as do jobs, gallons and hours.',
  'Revenue spans three books: pad Tracking, Other Billing and EES Other. "Jobs" counts pad visits only, so job counts and revenue are not two views of the same rows.',
];

// Added only below level 3 in Dust Control, and only when some lines were
// held (decision 9: intercompany money is level 3 and admin only).
const DUST_HELD_LIMIT = 'heldForIntercompany lists customers whose lines are billed to another company through Intercompany. Intercompany money is level 3 and admin only, so their lines are left out of every dollar figure here, and a division-wide figure they would be part of (revenue by book and total, revenueYtd, the average per job, the invoice buckets and their counts, invoices.untracked) is null: not shown at this level, never zero. withoutHeldLines gives those figures over the OTHER lines only: quote one only as "on the lines not billed through Intercompany", never as the division\'s figure. A held customer\'s revenue is null and its name says so; the product margin per gallon is worked out over the other lines. Jobs, gallons, hours and activeCustomers still count every line. Never work their money out from the other figures.';

// Added only below level 3 when which lines are billed through Intercompany
// could not be read.
const DUST_ENROL_UNREAD_LIMIT = 'When unavailableParts names the intercompany lists, which lines are billed to another company through Intercompany could not be read just now, so every dollar figure (revenue, revenueYtd, the average per job, the invoice buckets and their counts, invoices.untracked, each customer\'s revenue, and an invoice- or UB-based product margin) is null: not shown, not zero. Jobs, gallons, hours and activeCustomers stand. Say it could not be read and to ask again in a moment.';

/** Level 3 or admin in division d (engine.tierIn's 'full'): held, not sales, and canSeePay. */
const fullIn = (c, d) => Boolean(c.authz) && ctx.resolveDivision(d, c.authz) === d
  && !auth.isSalesIn(c.authz, d) && ctx.canSeePay(c.authz, d);

async function dustDigest(c) {
  const yearStart = `${new Date().getUTCFullYear()}-01-01`;
  const eraStart  = `${dustM.INVOICE_ERA_START_YEAR}-01-01`;
  const from      = yearStart < eraStart ? yearStart : eraStart;

  // A book that could not be read must stay null. Collapsing it to [] reports
  // the division as billing less than it did, and the smaller figure looks
  // exactly like a real one — dustMetrics reads null as "unavailable".
  const bookOf = key => listOrNull(c, key);

  // The two rate reads answer null when they fail, which no successful read
  // returns — icDigest's pattern. They used to answer [] and 0, which priced
  // every customer at the shared rate, or every gallon at nothing, without a
  // word.
  // Below level 3 in Dust Control, the lines billed to another company
  // through Intercompany are intercompany money (decision 9): read which they
  // are. At level 3 nothing is held and nothing more is read.
  const holds = !fullIn(c, 'dust');
  const [rows, companies, ubRate, obRows, eesRows, enrol] = await Promise.all([
    c.sql`
      SELECT id, date::text AS date, company, location, state,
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
      .then(r => (Array.isArray(r) ? r : null))
      .catch(err => { console.error('[mathis] dust customer UB rates read failed:', err.message); return null; }),
    c.sql`SELECT ub_rate::float AS v FROM dust_settings WHERE company_code = ${c.companyCode}`
      .then(r => (r[0] && r[0].v) || 0)
      .catch(err => { console.error('[mathis] dust UB rate read failed:', err.message); return null; }),
    bookOf('dust_other_billing_rows'),
    bookOf('dust_ees_other_rows'),
    holds ? icEnrol.readDustEnrolment(c, readBlob) : null,
  ]);

  // profit_margin has no normalized column — api/dust-config.js says so — and
  // lives in the dust_settings blob. Read through readBlob, which prefixes the
  // company: dust-config.js also falls back to an UNPREFIXED 'dust_settings'
  // key, and that row belongs to whichever tenant wrote it last.
  //
  // readBlob rather than blobValue, so a batch that could not be read is not
  // reported as one nobody entered: 'empty' is not entered; an error, a
  // refusal or a record that is not an object could not be read.
  const settings = await readBlob(c, 'dust_settings');
  const batchUnread = settings.status === 'error' || settings.status === 'denied'
    || (settings.status === 'ok' && !isPlainObject(settings.value));
  const pm = settings.status === 'ok' && !batchUnread ? settings.value.profit_margin : null;

  // Which lines are held, and whose: a held line's money is left out of every
  // dollar figure; it still counts as a job, gallons and hours. When which
  // lines are held could not be read, every dollar figure is held.
  const enrolUnread = Boolean(enrol && enrol.unread.length);
  const heldBy = new Map();
  const heldRows = { 'Tracking': [], 'Other Billing': [], 'EES Other': [] };
  const keepOf = (book, list) => {
    if (!enrol || enrolUnread || !Array.isArray(list)) return list;
    return list.filter(r => {
      const co = r && typeof r === 'object' ? enrol.companyFor(book, r) : null;
      if (!co) return true;
      heldRows[book].push(r);
      const name = String((book === 'Tracking' ? r.company : r.customer) || '').trim();
      const k = dustM.customerKey(name) || dustM.NO_CUSTOMER;
      if (!heldBy.has(k)) heldBy.set(k, { name: safeText(name || dustM.NO_CUSTOMER, 60), billedThrough: safeText(icEnrol.billedThrough(co), 120) });
      return false;
    });
  };
  const keptRows = keepOf('Tracking', rows);
  const keptOb   = keepOf('Other Billing', obRows);
  const keptEes  = keepOf('EES Other', eesRows);

  // Dollar figures over the lines not held; counts over every line.
  const m = dustM.dustMetrics({
    rows: keptRows, obRows: keptOb, eesRows: keptEes,
    companies: companies || [],
    ubRate: ubRate || 0,
  });
  const mAll = heldBy.size ? dustM.dustMetrics({ rows, obRows, eesRows, companies: companies || [], ubRate: ubRate || 0 }) : m;

  // Which division-wide dollar figures a held line would be part of, by its
  // book and date alone (never by its money): this year's revenue, and the
  // invoice era's buckets. Those are null below — the panel draws them as the
  // whole division's, so a figure without the held lines would read as the
  // whole — and the same figures over the other lines go in
  // withoutHeldLines, by that name.
  const dayOf = (book, r) => String((book === 'EES Other' ? r.actual_date : r.date) || '').slice(0, 10);
  const heldIn = (book, test) => heldRows[book].some(r => test(dayOf(book, r)));
  const inYear = d => d.startsWith(m.year);
  const inEra = d => { const y = parseInt(d.slice(0, 4), 10); return Number.isFinite(y) && y >= dustM.INVOICE_ERA_START_YEAR; };
  const heldYear = { tracking: heldIn('Tracking', inYear), other: heldIn('Other Billing', inYear), ees: heldIn('EES Other', inYear) };
  const heldEra = { tracking: heldIn('Tracking', inEra), other: heldIn('Other Billing', inEra), ees: heldIn('EES Other', inEra) };
  const heldAnyYear = heldYear.tracking || heldYear.other || heldYear.ees;

  const unavailable = [];
  if (rows === null)    unavailable.push('Tracking');
  if (obRows === null)  unavailable.push('Other Billing');
  if (eesRows === null) unavailable.push('EES Other');

  const unavailableRates = [];
  if (ubRate === null)    unavailableRates.push('the dust UB rate');
  if (companies === null) unavailableRates.push('the dust customers\' own UB rates');

  const unavailableParts = batchUnread ? ['the Product Cost batch'] : [];
  if (enrolUnread) unavailableParts.push(`the intercompany lists that say which lines are billed through Intercompany (${enrol.unread.join(' and ')})`);

  // Which figures an unread book or rate leaves unknown. Tracking's money is
  // priced with the UB rates; the other two books use none. Tracking alone is
  // behind jobs, gallons, hours and the invoice buckets.
  const trackingUnread = rows === null;
  const ratesUnread    = unavailableRates.length > 0;
  // Every dollar figure is held when which lines are intercompany money could
  // not be read: they are not shown on a guess.
  const moneyKnown     = !ratesUnread && !enrolUnread;
  const trackingMoney  = !trackingUnread && moneyKnown;
  const keep = (known, v) => (known ? v : null);
  const bucket = b => (trackingMoney ? b : { amount: null, count: null });
  const heldBucket = b => (heldEra.tracking ? { amount: null, count: null } : bucket(b));
  const inv = m.invoices || {};
  const otherUnread = obRows === null, eesUnread = eesRows === null;

  // The panel narrows its charge to the year the user picked; the rest of this
  // digest is year-to-date, so the same year keeps the two consistent.
  const margin = dustProductMarginFor(pm, keptRows, ubRate, companies, m.year,
    { batch: batchUnread, tracking: trackingUnread, rates: ratesUnread || enrolUnread });

  // A customer with a held line has no revenue to show: what is left would be
  // a part that looks like the whole. Listed after the rest, by name, so the
  // order says nothing about their money.
  const heldList = [...heldBy.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
  const customerRows = trackingUnread ? null : (m.customers || [])
    .filter(x => !heldBy.has(dustM.customerKey(x.name || x.customer) || dustM.NO_CUSTOMER))
    .map(x => ({
      name:    safeText(x.name || x.customer, 60),
      revenue: keep(moneyKnown, money(x.revenue)),
      jobs:    x.jobs,
    }))
    // The name says why the revenue is blank: the panel draws the name and a
    // dash, and nothing else of the row.
    .concat(heldList.map(([, h]) => ({ name: `${h.name} (billed through Intercompany: not shown at this login's level)`, revenue: null, billedThrough: h.billedThrough })));
  const untrackedOf = gone => (gone.other || gone.ees ? {
    amount: null, count: null,
    byBook: {
      other: gone.other ? null : inv.untracked && inv.untracked.byBook && inv.untracked.byBook.other,
      ees:   gone.ees   ? null : inv.untracked && inv.untracked.byBook && inv.untracked.byBook.ees,
    },
  } : inv.untracked);

  return {
    division: 'dust',
    divisionName: 'Dust Control',
    kind: 'dust',
    covers: COVERS.dust,
    year: m.year,
    productMargin: margin,
    unavailableBooks: unavailable,
    unavailableRates,
    unavailableParts,
    revenue: {
      tracking: keep(trackingMoney && !heldYear.tracking, m.revenue.tracking),
      other:    keep(!otherUnread && !enrolUnread && !heldYear.other, m.revenue.other),
      ees:      keep(!eesUnread && !enrolUnread && !heldYear.ees, m.revenue.ees),
      // A floor when a book is unavailable (the limits say so); unknown when
      // a rate is, since Tracking's share of it could be any figure.
      total:    keep(moneyKnown && !heldAnyYear, m.revenue.total),
    },
    revenueYtd: keep(moneyKnown && !heldAnyYear, money(m.revenueYtd)),
    jobsYtd: keep(!trackingUnread, mAll.jobsYtd),
    jobsThisMonth: keep(!trackingUnread, mAll.jobsThisMonth),
    gallonsYtd: keep(!trackingUnread, round2(mAll.gallonsYtd)),
    hoursYtd: keep(!trackingUnread, round2(mAll.hoursYtd)),
    activeCustomers: keep(!trackingUnread, mAll.activeCustomers),
    avgRevenuePerJob: keep(trackingMoney && !heldYear.tracking, money(m.avgRevenuePerJob)),
    invoices: {
      overdue:      heldBucket(inv.overdue),
      outstanding:  heldBucket(inv.outstanding),
      paid:         heldBucket(inv.paid),
      needsSent:    heldBucket(inv.needsSent),
      needsPayment: heldBucket(inv.needsPayment),
      untracked: untrackedOf({ other: otherUnread || enrolUnread || heldEra.other, ees: eesUnread || enrolUnread || heldEra.ees }),
    },
    // The same dollar figures over the lines NOT billed through
    // Intercompany, where some are (DUST_HELD_LIMIT): never the division's.
    ...(heldBy.size ? {
      withoutHeldLines: {
        revenue: {
          tracking: keep(trackingMoney, m.revenue.tracking),
          other:    keep(!otherUnread, m.revenue.other),
          ees:      keep(!eesUnread, m.revenue.ees),
          total:    keep(moneyKnown, m.revenue.total),
        },
        revenueYtd: keep(moneyKnown, money(m.revenueYtd)),
        avgRevenuePerJob: keep(trackingMoney, money(m.avgRevenuePerJob)),
        invoices: {
          overdue:      bucket(inv.overdue),
          outstanding:  bucket(inv.outstanding),
          paid:         bucket(inv.paid),
          needsSent:    bucket(inv.needsSent),
          needsPayment: bucket(inv.needsPayment),
          untracked:    untrackedOf({ other: otherUnread, ees: eesUnread }),
        },
      },
    } : {}),
    // Tracking is most of every customer's money, so with it unread a ranking
    // of the rest would rank the wrong customers.
    customers: customerRows === null ? null : capList(customerRows),
    ...(heldList.length ? { heldForIntercompany: capList(heldList.map(([, h]) => h)) } : {}),
    limits: DUST_LIMITS.concat(heldList.length ? [DUST_HELD_LIMIT] : [], enrolUnread ? [DUST_ENROL_UNREAD_LIMIT] : []),
    ...dustHeldMarks({ heldYear, heldEra, heldAnyYear, trackingMoney, moneyKnown, otherUnread, eesUnread, enrolUnread,
      customerRows, heldCount: heldList.length }),
  };
}

/**
 * Which of dustDigest's figures are blank only because this login's level
 * does not show intercompany money (heldYear / heldEra, by a held line's book
 * and date, never its money), for the panel's "Not shown at your level". A
 * figure that is also blank because a book, a rate or the intercompany lists
 * could not be read is not marked: it keeps "could not be read" or the plain
 * dash. Paths and row positions only, never a value; for the browser only
 * (api/ai/mathis.js strips it from the model's copy).
 */
function dustHeldMarks(x) {
  const paths = [];
  const mark = (held, ...ps) => { if (held) paths.push(...ps); };
  const otherOk = !x.otherUnread && !x.enrolUnread, eesOk = !x.eesUnread && !x.enrolUnread;
  mark(x.trackingMoney && x.heldYear.tracking, 'revenue.tracking', 'avgRevenuePerJob');
  mark(otherOk && x.heldYear.other, 'revenue.other');
  mark(eesOk && x.heldYear.ees, 'revenue.ees');
  mark(x.moneyKnown && x.heldAnyYear, 'revenue.total', 'revenueYtd');
  if (x.trackingMoney && x.heldEra.tracking) {
    for (const b of ['overdue', 'outstanding', 'paid', 'needsSent', 'needsPayment']) paths.push(`invoices.${b}.amount`, `invoices.${b}.count`);
  }
  mark(otherOk && x.heldEra.other, 'invoices.untracked.byBook.other');
  mark(eesOk && x.heldEra.ees, 'invoices.untracked.byBook.ees');
  mark(otherOk && eesOk && (x.heldEra.other || x.heldEra.ees), 'invoices.untracked.amount', 'invoices.untracked.count');
  // The held customers are the last rows of the list (customerRows), their
  // revenue blank; their positions in the capped list sent. Not where a rate
  // could not be read: every customer's revenue is unknown then.
  const customers = [];
  if (x.moneyKnown && Array.isArray(x.customerRows) && x.heldCount) {
    const first = x.customerRows.length - x.heldCount;
    for (let i = first; i < Math.min(x.customerRows.length, LIST_CAP); i++) customers.push(i);
  }
  if (!paths.length && !customers.length) return {};
  return { heldMarks: { ...(paths.length ? { paths } : {}), ...(customers.length ? { customers } : {}) } };
}

/**
 * The product-cost margin, or an explicit "nothing entered" rather than a
 * pile of zeros. `rows` may be null when the Tracking book could not be read,
 * in which case an invoice- or UB-based charge has nothing behind it.
 *
 * `unread` says what could not be read: the Product Cost batch, the Tracking
 * book, or a UB rate. Each leaves the margin unavailable rather than not
 * entered — the batch always, the other two when the charge is what Tracking
 * billed (a custom charge was typed in and stands).
 */
function dustProductMarginFor(pm, rows, ubRate, companies, year, unread = {}) {
  if (unread.batch) {
    return {
      ready: false, unavailable: true,
      costToMakePerGal: null, chargePerGal: null, chargeBasis: null,
      profitPerGal: null, marginPct: null, markupPct: null,
      mixParts: null, concentratePerGal: null, batchTotalCost: null, batchGallons: null,
      fromTracking: null,
    };
  }
  const out = dustCost.dustProductMargin({
    pm, rows: Array.isArray(rows) ? rows : [], ubRate: ubRate || 0,
    companies: companies || [], year,
  });
  const chargeUnread = out.chargeBasis !== 'custom' && !!(unread.tracking || unread.rates);
  return {
    ready:            chargeUnread ? false : out.ready,
    unavailable:      chargeUnread,
    costToMakePerGal: out.costToMakePerGal || null,
    chargePerGal:     chargeUnread ? null : (out.chargePerGal || null),
    chargeBasis:      out.chargeBasis,
    profitPerGal:     chargeUnread ? null : out.profitPerGal,
    marginPct:        chargeUnread ? null : out.marginPct,
    markupPct:        chargeUnread ? null : out.markupPct,
    mixParts:         out.mixParts || null,
    concentratePerGal: out.concentratePerGal || null,
    batchTotalCost:   out.batch.totalCost || null,
    batchGallons:     out.batch.totalGallons || null,
    fromTracking: unread.tracking ? null : {
      jobs:          out.tracking.jobs,
      gallons:       out.tracking.gallons,
      perGalInvoice: unread.rates ? null : out.tracking.perGalInvoice,
      perGalUb:      unread.rates ? null : out.tracking.perGalUb,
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

// Below level 3 in Intercompany: in place of the two money lines above.
const IC_HELD_LIMITS = [
  'These figures come from the intercompany billing blob, which is the authoritative record.',
  'INTERCOMPANY MONEY IS LEVEL 3 AND ADMIN ONLY. Every billed amount, what customers were charged, what is outstanding, not invoiced, awaiting payment or aged (amounts and counts), and each company\'s amount are null here: not shown at this login\'s level, never zero. heldFigures says so. The entry count, hours, duplicates and the companies billed stand. Tell the user their level does not include it and that an administrator can change it; never estimate or work out any of it.',
  'A duplicate count above zero means the same haul was posted more than once and has already been collapsed. Mention it if it is not zero.',
];

async function icDigest(c) {
  // Decision 9: below level 3 in Intercompany no money is shown, and the
  // rates are not read.
  if (!fullIn(c, 'intercompany')) return icDigestHeld(c);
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
    // A result that is not a list is no read at all, not a company with no
    // customer rates — dustDigest's guard.
    c.sql`SELECT name, ub_rate::float AS ub_rate FROM dust_companies WHERE company_code = ${c.companyCode}`
      .then(r => (Array.isArray(r) ? r : null))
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

/**
 * The intercompany digest below level 3 in Intercompany: counts, hours,
 * duplicates and the companies billed, with every money figure (and every
 * count that turns on money) null. No rate is read.
 */
async function icDigestHeld(c) {
  const entries = await listOrNull(c, 'fct_intercompany_billing_entries');
  if (entries === null) {
    return {
      division: 'intercompany',
      divisionName: 'Intercompany',
      kind: 'intercompany',
      covers: COVERS.intercompany,
      error: true,
      unavailable: ['billing entries'],
      limits: IC_UNREADABLE_LIMITS.concat(IC_HELD_LIMITS),
    };
  }
  const asOfIso = officeTime.localDate(new Date(), officeTime.DEFAULT_TZ);
  // icMetrics with no rates: its money figures are thrown away; only its
  // counts, hours and company names are kept.
  const m = icM.icMetrics({ entries, ratesBlob: null, dustUbRate: 0, dustCompanies: [], year: asOfIso.slice(0, 4), asOfIso });
  const heldMoney = { amount: null, count: null };
  const names = [...new Set((m.companies || []).map(x => safeText(x.name || x.company, 60)).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  return {
    division: 'intercompany',
    divisionName: 'Intercompany',
    kind: 'intercompany',
    covers: COVERS.intercompany,
    year: m.year,
    entryCount: m.entryCount,
    duplicatesCollapsed: m.duplicates,
    unavailableRates: [],
    billed: { total: null, truck: null, dust: null },
    truckEntries: m.truckEntries,
    dustEntries: m.dustEntries,
    customerRevenue: null,
    totalHours: round2(m.totalHours),
    outstanding: heldMoney,
    notInvoiced: heldMoney,
    awaitingPayment: heldMoney,
    aged: heldMoney,
    // By name, so the order says nothing about what each was billed.
    companies: capList(names.map(name => ({ name, amount: null }))),
    heldFigures: ['Every intercompany money figure, and the not-invoiced, awaiting-payment and aged counts: not shown at this login\'s level — level 3 or admin in Intercompany shows them'],
    limits: IC_HELD_LIMITS,
    // For the panel only (api/ai/mathis.js strips it from the model's copy):
    // every money cell here is blank because of this login's level.
    heldMarks: { all: true },
  };
}

// ── Payroll ────────────────────────────────────────────────────────────────

const PAYROLL_LIMITS = [
  'THIS DATA CARRIES NO PAY RATE AND NO DOLLAR FIGURE OF ANY KIND. Hours are hours. No question about pay, wages, labour cost or payroll spend can be answered from it — say the rates are not in this data rather than estimating from anything.',
  'Figures cover the current biweekly pay period only, and only entries that are submitted or approved. A draft an employee has not sent is not counted and must not be described as missing time.',
  'Prevailing-wage hours are split by a flag on the job, not by a rate. It says which work was prevailing-wage, not what any of it paid. When payroll split a day across jobs, each part follows the flag of the job it was sent to, so a day on a standard job can carry prevailing hours and a day on a prevailing-wage job can carry standard ones.',
  'Two things move hours OUT of prevailing even on a prevailing-wage job, and both are about where the person was, not what they were paid. Travel is never prevailing. Nor is an off-site haul: a truck driver running to and from the site never worked it. Hauling ON the site stays prevailing. So a driver can show 0 prevailing hours on a prevailing-wage job and that is correct, not a data gap — do not explain it from the job flag alone.',
  'haulHours is the off-site haul work reclassified by that rule, and it is already counted inside the standard hours — it is a note on the split, not a third bucket. Prevailing + standard is the whole day; do not add haulHours to them.',
  'truckHours is a DIFFERENT figure from haulHours and the two are never added together. It is how much of the work was spent driving — BOTH hauls, on site and off — and it is already inside workHours: workHours minus truckHours is labour on the job. It moves no hours between prevailing and standard and says nothing about pay. Use it when asked what a crew actually produced, or how much of someone\'s time was hauling; a man can be all prevailing hours and all truckHours at once, because hauling on the covered site is both.',
  'OVERTIME IS PER WEEK, NEVER PER PAY PERIOD. otHours counts the hours past 40 in each MONDAY-TO-SUNDAY week, the two weeks of the period added together afterwards. Never derive it by subtracting 40 from a period total — 60 hours over a fortnight can be no overtime at all. regHours + otHours is the period total.',
  'Work and travel both count toward the 40. Paid leave does not: a holiday or vacation day is not hours worked and never pushes a week into overtime.',
  'offHours is PAID LEAVE: every APPROVED day off, at the hours its own entry says — half days are real and are 4, and an entry that does not say how long it was reads as a full day of 8. It is hours paid, not hours worked, so it is in none of the other figures — not workHours, not travelHours, not prevailing or standard, and not the 40. pendingOffHours is what the unapproved requests would be worth and is owed to nobody yet; never add it to anything. totalHours is the hours WORKED (regHours + otHours); totalPaidHours is that plus offHours, and is the figure to use when asked what someone is paid for the period. Still no rates: these are hours. AND OFFHOURS OF 0.00 DOES NOT MEAN NO LEAVE: an approved entry of zero hours is a recorded UNPAID day off. approvedOff and pendingOff are the day counts — read those to answer whether someone took time off, and offHours only to answer what it paid.',
  'otPwHours is the part of otHours worked on a prevailing-wage job, and it is already inside otHours — not a separate bucket. It is called out because it is not the same money: prevailing-wage overtime pays 1.5x the BASE rate plus the FULL fringe, the fringe never multiplied. That is a rate statement, and the rates are not in this data.',
  'When unavailableParts names the prevailing-wage flags, which work was prevailing-wage could not be read just now: pwHours, stdHours, haulHours, otPwHours and otStdHours are null — unknown, not zero, and not all standard. Work, travel, truck, regular, overtime and leave hours do not depend on it and stand.',
];

// The prevailing-wage split, per person and in the totals: every figure the
// job flag decides, and so every one an unread flag leaves unknown.
const PW_SPLIT_KEYS = ['pwHours', 'stdHours', 'haulHours', 'otPwHours', 'otStdHours'];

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
    return { division: 'payroll', kind: 'payroll', covers: COVERS.payroll, error: true,
             unavailable: ['the timesheet entries for this pay period'],
             limits: [unreadableLimit('the timesheet entries for this pay period')].concat(PAYROLL_LIMITS) };
  }

  const entries = rows || [];
  // Resolves one boolean per job — whether the work was prevailing-wage — from
  // the project blob, which is where that flag lives. It is company-scoped
  // (report.js keys it "{company}:{prefix}{job_id}"), and it reads no figure:
  // this is the one place a payroll caller touches a job blob, and it comes
  // back with a flag, never a dollar.
  //
  // A lookup that fails leaves every entry unflagged, and payrollMetrics reads
  // unflagged as standard: the prevailing-wage hours came back 0 — the hours
  // that set prevailing-wage pay — and the model told payroll nobody worked
  // any. So the split is unknown instead, and says why.
  let pwUnread = false;
  try { await report.attachPrevailingWage(c.sql, c.companyCode, entries); }
  catch (err) { console.error('[mathis] prevailing-wage lookup failed:', err.message); pwUnread = true; }

  const m = payrollM.payrollMetrics({ entries, periodStart: startIso, periodEnd: endIso });
  const pw = v => (pwUnread ? null : round2(v));
  const totals = pwUnread
    ? { ...m.totals, ...Object.fromEntries(PW_SPLIT_KEYS.map(k => [k, null])) }
    : m.totals;

  return {
    division: 'payroll',
    divisionName: 'Payroll',
    kind: 'payroll',
    covers: COVERS.payroll,
    periodStart: m.periodStart,
    periodEnd: m.periodEnd,
    unavailableParts: pwUnread ? ['the prevailing-wage flags'] : [],
    totals,
    employees: capList((m.employees || []).map(e => ({
      name:          safeText(e.username || e.name, 60),
      workHours:     round2(e.workHours),
      travelHours:   round2(e.travelHours),
      pendingHours:  round2(e.pendingHours),
      approvedHours: round2(e.approvedHours),
      pwHours:       pw(e.pwHours),
      stdHours:      pw(e.stdHours),
      // Inside workHours, not beside it — see the limits above. Sent per person
      // because "how much of his fortnight was driving" is a question about one
      // man, and a crew total cannot answer it.
      truckHours:    round2(e.truckHours),
      // Overtime travels with the hours it splits. Without it the assistant
      // would be asked "who went into overtime" over a fortnight of totals and
      // have to guess, or worse, subtract 40 from a two-week figure.
      regHours:      round2(e.regHours),
      otHours:       round2(e.otHours),
      otPwHours:     pw(e.otPwHours),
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
  'When unavailableParts names part of the board, that part could not be read just now. conflicts null means double-bookings are UNKNOWN, never that there are none; timeOff null means nobody\'s days off could be read, never that nobody is off; crewSize, keptOffScheduler, equipmentCount or otherWorkRows null is unknown, not zero. "part of the crew roster" or "the off-scheduler list" leaves crewSize and keptOffScheduler null (a count off a partial roster would miss people, or count office staff as crew); "part of the equipment roster" leaves equipmentCount null. A "<division> job list" named there could not be read, so activeJobs, subCodes, addlLaborersNeeded and unstaffedAtRisk are null — unknown, not zero — and problems lists only the jobs that were read. "daily entries" or "part of the daily entries" named there means the jobs\' daily entries (what was done, by whom, and how fast) could not be read in full, so subCodes, addlLaborersNeeded, unstaffedAtRisk and problems are null: whether any job is behind is unknown, never that every job is behind or none is. Say which part could not be read.',
  'bookedToday counts the jobs with at least one person or machine placed on the saved board for today. null means the saved board could not be read: unknown, never none.',
  'offToday counts the people away for the WHOLE of today with the time off approved (approved and not partial), across every timeOff row, not only the 15 listed. null means the time off could not be read: unknown, never nobody off.',
  'timeOff is one row per person per DAY, and two fields on it decide what may be said. status is "approved" or "requested" — a requested day is a form a supervisor has not answered yet, so never report it as time the person is taking. partial is true when the day off leaves part of the day standing (hours says how much): that person IS working that day and IS schedulable, so never describe a partial day as being out. Only an approved, non-partial row means away for the whole day. Zero hours is an unpaid day off — away all day, and a payroll fact, not an extra kind of absence.',
];

const SCHED_BAD = ['behind', 'at-risk'];

async function schedulerDigest(c, opts = {}) {
  // The office's day unless the caller names one (the morning list passes
  // its own): the server's UTC day turned over at 7 PM Eastern.
  const today = (opts && opts.today) || officeTime.localDate(new Date(), officeTime.DEFAULT_TZ);

  let board;
  try {
    // The Scheduler page's own builder, not a second reading of the same
    // blobs — the assistant has to say what that page says.
    board = await schedBoard.buildBoard(c.sql, c.companyCode, today);
  } catch (err) {
    console.error('[mathis] scheduler board failed:', err.message);
    return { division: 'scheduler', kind: 'scheduler', covers: COVERS.scheduler, error: true,
             unavailable: ['the schedule board'],
             limits: [unreadableLimit('the schedule board')].concat(SCHEDULER_LIMITS) };
  }

  // What the board's own readers could not read. They fall back to an empty
  // roster, no time off and no equipment so the Scheduler page still draws;
  // board.unreadable names each, and the figures built from it are unknown.
  const boardUnread = Array.isArray(board.unreadable) ? board.unreadable.map(String) : [];
  const boardGone = what => boardUnread.includes(what);
  // A roster read only in part counts as unread here: the page draws what it
  // could, but a crew size off it misses people or counts the office.
  const rosterUnread  = boardGone('crew roster') || boardGone('part of the crew roster')
    || boardGone('the off-scheduler list');
  const equipUnread   = boardGone('equipment roster') || boardGone('part of the equipment roster');
  // A division's job list unread: the board drew it with no jobs, and every
  // count across the projects would be a count over the rest.
  const jobsUnread    = boardUnread.some(w => / job list$/.test(w));
  // The jobs' daily entries unread, in whole or in part: a sub code's
  // quantity, pace and status were worked out from none (the board draws 0
  // done and calls it at risk), so the status counts and the list of problems
  // are unknown, not a board of jobs falling behind.
  const paceUnread    = boardGone('daily entries') || boardGone('part of the daily entries');
  const timeOffUnread = boardGone('time off');
  const otherUnread   = boardGone('dust and EES jobs') || boardGone('trucking customers')
    || boardUnread.some(w => / board$/.test(w));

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
  //
  // readBlob, so a board that could not be read is not a board with nobody
  // double-booked on it: 'empty' is nothing placed yet; an error, a refusal or
  // a record of the wrong shape leaves the double-bookings unknown.
  const savedRead = await readBlob(c, 'fct_scheduler_assignments');
  const savedOk = savedRead.status === 'ok' && isPlainObject(savedRead.value)
    && (savedRead.value.assignments == null || isPlainObject(savedRead.value.assignments));
  const assignmentsUnread = savedRead.status !== 'empty' && !savedOk;
  const byDate = savedOk && savedRead.value.assignments ? savedRead.value.assignments : {};
  // The jobs with anyone placed on them today, on the same saved board.
  const crewedToday = new Set();
  for (const a of (Array.isArray(byDate[today]) ? byDate[today] : [])) {
    if (a && a.resource && a.jobId != null && a.jobId !== '') crewedToday.add(`${a.division}::${a.jobId}`);
  }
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
  const offBoard = (!timeOffUnread && board.timeOff && typeof board.timeOff === 'object') ? board.timeOff : {};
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
    unavailableParts: (assignmentsUnread ? ['the saved assignments'] : []).concat(boardUnread),
    activeJobs: jobsUnread ? null : jobsPaced.length,
    otherWorkRows: otherUnread ? null : (board.jobs || []).length - jobsPaced.length,
    subCodes: jobsUnread || paceUnread ? null : counts,
    addlLaborersNeeded: jobsUnread || paceUnread ? null : addlLaborersNeeded,
    unstaffedAtRisk: jobsUnread || paceUnread ? null : unstaffed,
    crewSize: rosterUnread ? null : (board.employees || []).length,
    keptOffScheduler: rosterUnread ? null : (board.offScheduler || []).length,
    equipmentCount: equipUnread ? null : (board.equipment || []).length,
    problems: paceUnread ? null : capList(problems),
    conflicts: assignmentsUnread ? null : capList(conflicts),
    bookedToday: assignmentsUnread ? null : crewedToday.size,
    // Time off the board could not read is unknown, never nobody off.
    ...(timeOffUnread ? { timeOff: null } : { timeOff: capList(off) }),
    // Counted over every row, not the 15 listed: a holiday week has more.
    offToday: timeOffUnread ? null : off.filter(o => o.date === today && o.status === 'approved' && !o.partial).length,
    limits: SCHEDULER_LIMITS,
  };
}

// ── Fuel administration ────────────────────────────────────────────────────

const FUEL_ADMIN_LIMITS = [
  'The Mileage box is the truck\'s odometer reading at the fill-up, not miles driven; readings are never added or averaged. A truck\'s miles over the window are its odometerSpan — last reading minus first in date order — taken off the fill-ups, so it misses the distance between the last fill-up before the window and the first in it (the same as Fuel Admin\'s Odometer Span). A blank or 0 is no reading.',
  'mpg is odometerSpan over gallonsOverSpan: the gallons of the fill-ups after the last one that still shows the first reading, up to and including the last reading. Fuel put in at the first reading was burned before the span began, and fuel put in after the last reading is burned after it. A fill-up with no reading on the day of the first reading counts as a split of that fill-up (left out), and one on the day of the last reading as a split of that one (counted). It assumes each fill replaces what was burned since the one before, so it is approximate. null is unknown, not zero; noMpgReason says why.',
  'A fill-up inside a truck\'s span with no gallons (blank or 0) is fuel nobody recorded, not no fuel: that truck has no gallonsOverSpan and no mpg (noMpgReason "a fill-up inside the span has no gallons") and is left out of the fleet figure. gallons adds up only the fill-ups that have gallons; fillUpsWithoutGallons counts the rest, and while it is above 0 the gallons are a floor, not the window\'s fuel.',
  'A draft dated after the day of a truck\'s first reading, up to and including the day of its last, is fuel put in over the span whose gallons nobody has checked, and drafts are never counted: that truck has no gallonsOverSpan and no mpg (noMpgReason "a draft fill-up inside the span") and is left out of the fleet figure. Say a draft is waiting to be sent, not that the truck used no fuel.',
  'odometerProblems lists trucks whose readings go backwards or jump further than the allowance: 2,500 miles for each fill-up dated after the day of the reading before, up to and including the day of this one, drafts included. One on the day of the reading before is taken as part of that fill-up, not another tank. That allowance is a guess (about one tank and a missed fill), not a figure anyone set. A step beyond it may be a mistyped reading or fill-ups that were never entered, but neither is known — say the readings need checking on the dates given, never that a reading was mistyped. A fill-up that was never entered inside the allowance is not caught at all, and makes that truck\'s mpg too high. Which reading is wrong is not known, so a flagged truck has no span and no mpg.',
  'fleetMpg is fleetOdometerSpan over fleetGallonsOverSpan across only the trucks with an mpg (trucksInFleetMpg); it is not computed from the window\'s total gallons. Drafts are left out of miles and mpg.',
  'Approval and balancing are two separate axes and must not be merged. A fill-up is approved or not (the daily review), and separately balanced or not (the monthly reconciliation against the fuel account). "Approved but not yet balanced" is where most of a month sits and is not a problem.',
  'Statement variance is what a reconciliation recorded at the time. It is not recomputed here, so a period nobody reconciled has no variance rather than a variance of zero.',
  'A digest with error could not be read (unavailable names what), and a part named in unavailableParts could not be read — say so, never zero. Without error, unavailable only repeats unavailableParts for older screens: the figures that were read stand. When unavailableParts names the statement reconciliations, statementPeriods is null: that is not a month with no variance and not one nobody reconciled.',
];

// Put first, and only into a digest whose fill-ups could not be read — see
// TRUCKING_UNREADABLE_LIMITS.
const FUEL_UNREADABLE_LIMITS = [
  'THE FUEL FILL-UP RECORD COULD NOT BE READ just now, so this digest carries no figures at all. That is not a quiet period and it is not zero: never say there were no fill-ups, quote 0 gallons, or give any MPG. Tell the user the fill-up record could not be read and to ask again in a moment.',
];

// The fuel form's Mileage box is the truck's ODOMETER at the fill-up, not the
// miles since the last one: Fuel Admin's By Vehicle & Month report takes max
// minus min of it as the Odometer Span, its import maps an "Odometer" column
// onto it, and a statement's transaction odometer is copied into it. Adding
// readings up is meaningless (three fills near 132,000 used to report 397,580
// miles and about 1,472 mpg). The form stores 0 when the box is left at its
// placeholder, and an import offers 0 for a cell with no figure, so a 0 and a
// blank are both "no reading".
const odometerOf = v => (v == null || !(Number(v) > 0) ? null : Number(v));

// Gallons as stored: a blank is null, never 0. Submit and import both refuse a
// fill-up with no gallons, so one whose gallons nobody knew was given a typed
// 0 or an import's default 0 — the same reason a 0 reading is no reading.
// Kept apart from a real figure here; truckEconomy refuses an mpg across one.
const gallonsOf = v => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// The furthest one step between a truck's consecutive readings can honestly
// be, PER FILL-UP made over that step. Further than any tank carries: the
// largest fill in about 4,000 on file was 197 gal (fuel.html's MAX_METER_FILL
// note), and this leaves room for one missed fill. It is a guess nobody has
// confirmed, and FUEL_ADMIN_LIMITS says so. A step beyond it, with that many
// fill-ups, is a mistyped reading — a digit dropped or added — or fill-ups
// that were never entered, and either way the span would have miles in it with
// no fuel against them. Fill-ups made with no reading, drafts among them, each
// carried a tank's worth of miles, so each widens the step (three unread fills
// between 100,000 and 103,000 are four tanks, not one mistyped reading) — those
// dated after the reading before's day only, and a draft that widens a step
// leaves its truck no mpg, since its gallons are never counted.
const MAX_ODOMETER_STEP = 2500;

/**
 * One truck's economy over the window, from its odometer readings.
 *
 * `fills` are its non-draft fill-ups: { id, workDate, odometer, gallons }.
 * `drafts` are its drafts' { workDate }: a draft is unchecked, so its reading
 * and gallons are never used, but it was a fill-up and widens the jump check;
 * one inside the span leaves the truck no mpg, its fuel being unknown.
 * Fills are put in order here — by date, then by reading with the unread last
 * within a day, then by id — so the order the database answers in does not
 * matter. Two fills on one day are ordered by their readings, so a split
 * transaction or a second fill that day can never look like a reading going
 * backwards.
 *
 * Which reading is wrong in a pair that goes backwards or jumps is not known,
 * so a truck with one has no span and no mpg at all, rather than one guessed
 * around the reading that looks odd. Its first such step is reported instead.
 */
function truckEconomy(fills, drafts = []) {
  const order = place => (a, b) =>
    String(a.workDate || '').localeCompare(String(b.workDate || ''))
    || ((place(a) === null) - (place(b) === null))
    || ((place(a) || 0) - (place(b) || 0))
    || ((Number(a.id) || 0) - (Number(b.id) || 0));
  const sorted = fills.slice().sort(order(f => f.odometer));
  const readIdx = [];
  sorted.forEach((f, i) => { if (f.odometer !== null) readIdx.push(i); });

  // Fill-ups with no reading to go by — the unread and every draft — counted
  // on each day, for the allowance of each step between two readings.
  //
  // Only those dated AFTER the reading before's day widen its step. One on
  // that very day is taken as a split of the fill that has the reading (the
  // rule the span's fuel follows below): at the first reading its fuel is left
  // out, so it carried no tank across the step, and a draft there is as
  // likely the same fill-up saved twice. Counted, it let a 4,999-mile step
  // through on 50 gallons. Every fill-up that does widen a step has its fuel
  // inside the span — counted, or, for a draft, refused below.
  const unreadOn = new Map();
  const countUnread = d => unreadOn.set(String(d || ''), (unreadOn.get(String(d || '')) || 0) + 1);
  sorted.forEach(f => { if (f.odometer === null) countUnread(f.workDate); });
  (drafts || []).forEach(f => countUnread(f && f.workDate));
  const unreadBetween = (fromDay, toDay) => {
    let n = 0;
    for (const [d, k] of unreadOn) if (d > String(fromDay || '') && d <= String(toDay || '')) n += k;
    return n;
  };

  let problem = null;
  for (let k = 1; k < readIdx.length && !problem; k++) {
    const p = sorted[readIdx[k - 1]], f = sorted[readIdx[k]];
    const allowed = MAX_ODOMETER_STEP * (1 + unreadBetween(p.workDate, f.workDate));
    const kind = f.odometer < p.odometer ? 'backwards'
               : f.odometer - p.odometer > allowed ? 'jump' : null;
    if (kind) {
      problem = { kind, date: f.workDate, reading: f.odometer,
                  previousDate: p.workDate, previousReading: p.odometer };
    }
  }

  const out = {
    readings: readIdx.length,
    firstOdometer: null, lastOdometer: null,
    odometerSpan: null, gallonsOverSpan: null, mpg: null,
    noMpgReason: null, odometerProblem: problem,
  };
  if (problem) { out.noMpgReason = 'readings to check'; return out; }
  if (readIdx.length) {
    out.firstOdometer = sorted[readIdx[0]].odometer;
    out.lastOdometer  = sorted[readIdx[readIdx.length - 1]].odometer;
  }
  if (readIdx.length < 2) { out.noMpgReason = 'fewer than two readings'; return out; }

  const first = out.firstOdometer, last = out.lastOdometer;
  out.odometerSpan = last - first;
  if (!(out.odometerSpan > 0)) { out.noMpgReason = 'no movement'; out.gallonsOverSpan = 0; return out; }

  // A fill with no reading on the day of the first reading is taken as a
  // split of the fill that has it, and one on the day of the last reading as
  // a split of that one — the rule equal readings already follow, at both
  // ends alike. Sorted last within its day, it used to be counted inside the
  // span on the first day and left out of it on the last, so the same split
  // gave very different mpg depending on which end of the window it fell.
  // On a day holding both the first and the last reading it could be either
  // side of the span, and the span's fuel is unknown.
  const firstDay = String(sorted[readIdx[0]].workDate || '');
  const lastDay  = String(sorted[readIdx[readIdx.length - 1]].workDate || '');
  let unplaceable = false;
  const placeOf = f => {
    if (f.odometer !== null) return f.odometer;
    const d = String(f.workDate || '');
    if (d === firstDay && d === lastDay) { unplaceable = true; return null; }
    if (d === firstDay) return first;
    if (d === lastDay) return last;
    return null;
  };
  const placed = sorted.map(f => ({ ...f, place: placeOf(f) })).sort(order(f => f.place));
  if (unplaceable) { out.noMpgReason = 'a fill-up with no reading on the day of both readings'; return out; }

  // A draft inside the span — after the first reading's day, up to and
  // including the last's — was fuel put in over these miles whose gallons
  // nobody has checked, and they are never counted. Left out, the miles stood
  // over too little fuel: a draft between two readings gave 60 mpg where the
  // same fill submitted gave 30. Its fuel is unknown, as a fill with no
  // gallons is. One on the first reading's day is a split or a copy of that
  // fill (left out either way), and one after the last is burned after it.
  const draftInside = (drafts || []).some(f => {
    const d = String((f && f.workDate) || '');
    return d > firstDay && d <= lastDay;
  });
  if (draftInside) { out.noMpgReason = 'a draft fill-up inside the span'; return out; }

  // With nothing flagged the readings only rise or hold along this order. The
  // span starts at the LAST fill that still shows the first reading: fuel put
  // in up to there was burned before the first mile of the span. It ends at
  // the last fill showing the last reading; fuel put in after that is burned
  // after the span. A fill with no reading between the two is counted — its
  // fuel was burned inside the span.
  let start = -1, end = -1;
  placed.forEach((f, i) => { if (f.place === first) start = i; if (f.place === last) end = i; });
  let gal = 0, unknownFuel = false;
  for (let i = start + 1; i <= end; i++) {
    const g = placed[i].gallons;
    // Fuel nobody recorded is not no fuel: a 0 here made the truck's mpg and
    // the fleet's too high, with nothing to say so.
    if (!(g > 0)) unknownFuel = true; else gal += g;
  }
  if (unknownFuel) { out.noMpgReason = 'a fill-up inside the span has no gallons'; return out; }

  out.gallonsOverSpan = gal;
  if (!(gal > 0)) out.noMpgReason = 'no fuel after the first reading';
  else out.mpg = out.odometerSpan / gal;
  return out;
}

async function fuelAdminDigest(c, opts = {}) {
  const days = Number.isFinite(Number(opts.days)) ? Math.min(Math.max(7, Number(opts.days)), 365) : 90;
  // Settled one by one so that "could not be read" stays with the part that
  // failed. A failed reconciliation read used to throw the fill-ups away with
  // it, and neither failure said what could not be read.
  //
  // mileage and gallons are selected as they are stored: COALESCE(.., 0) made
  // a blank reading look like a reading of 0, and a blank gallons like a fill
  // of no fuel. The alias stays `mileage`, and id comes along to order two
  // fills on one day.
  const [subs, stmts] = await Promise.allSettled([
    Promise.resolve().then(() => c.sql`
        SELECT id, status, balance_status, truck_number,
               gallons::float AS gallons,
               mileage::float AS mileage,
               work_date::text AS work_date
          FROM fuel_submissions
         WHERE company_code = ${c.companyCode}
           AND work_date >= CURRENT_DATE - (${days} || ' days')::interval
      `),
    Promise.resolve().then(() => c.sql`
        SELECT period_month, account,
               ours_total::float AS ours_total,
               statement_total::float AS statement_total,
               difference::float AS difference,
               variance_count, not_in_ours_count, not_on_statement_count
          FROM fuel_statement_matches
         WHERE company_code = ${c.companyCode}
         ORDER BY period_end DESC
         LIMIT 12
      `),
  ]);
  const base = {
    division: 'fuel_admin',
    divisionName: 'Fuel Administration',
    kind: 'fuel_admin',
    covers: COVERS.fuel_admin,
    windowDays: days,
  };
  if (subs.status === 'rejected' || !Array.isArray(subs.value)) {
    console.error('[mathis] fuel admin fill-ups read failed:',
      subs.status === 'rejected' ? subs.reason && subs.reason.message : 'not a list');
    return { ...base, error: true, unavailable: ['fill-ups'],
             limits: FUEL_UNREADABLE_LIMITS.concat(FUEL_ADMIN_LIMITS) };
  }
  const rows = subs.value;
  // A part read only in part is named in unavailableParts, as every other
  // digest names one. The error digest above, which carries no figures at all,
  // names what failed in `unavailable` with error: true; a digest read in part
  // repeats its parts there too, for panels loaded before the rename (below).
  const unavailableParts = [];
  let variance = null;
  if (stmts.status === 'rejected' || !Array.isArray(stmts.value)) {
    console.error('[mathis] fuel statement reconciliations read failed:',
      stmts.status === 'rejected' ? stmts.reason && stmts.reason.message : 'not a list');
    unavailableParts.push('statement reconciliations');
  } else {
    variance = stmts.value;
  }

  const byStatus = {}, byBalance = {};
  const perTruck = new Map();
  let gallons = 0, noMileage = 0, noGallons = 0;
  for (const r of rows) {
    byStatus[r.status || 'draft'] = (byStatus[r.status || 'draft'] || 0) + 1;
    byBalance[r.balance_status || 'pending'] = (byBalance[r.balance_status || 'pending'] || 0) + 1;
    const g = gallonsOf(r.gallons), odo = odometerOf(r.mileage);
    // Gallons add up only where there are some; a fill-up with none is
    // counted apart, so the total says it is a floor rather than passing a
    // blank off as no fuel.
    if (g > 0) gallons += g; else noGallons++;
    if (g > 0 && odo === null) noMileage++;
    const t = r.truck_number == null ? null : String(r.truck_number);
    if (!t) continue;
    if (!perTruck.has(t)) perTruck.set(t, { truck: t, gallons: 0, fillUps: 0, fills: [], drafts: [] });
    const e = perTruck.get(t);
    if (g > 0) e.gallons += g;
    e.fillUps += 1;
    // A draft is unchecked and may hold half a reading; the review grid
    // leaves drafts out, and so do miles and mpg. It was still a fill-up, so
    // it widens the jump check between the readings either side of it.
    if ((r.status || 'draft') !== 'draft') {
      e.fills.push({ id: r.id, workDate: r.work_date, odometer: odo, gallons: g });
    } else {
      e.drafts.push({ workDate: r.work_date });
    }
  }

  const problems = [];
  let fleetSpan = 0, fleetGal = 0, inFleet = 0;
  const trucks = [...perTruck.values()]
    .map(e => {
      const eco = truckEconomy(e.fills, e.drafts);
      const truck = safeText(e.truck, 20);
      if (eco.mpg !== null) { fleetSpan += eco.odometerSpan; fleetGal += eco.gallonsOverSpan; inFleet++; }
      if (eco.odometerProblem) problems.push({ truck, ...eco.odometerProblem });
      return {
        truck,
        fillUps: e.fillUps,
        gallons: round2(e.gallons),
        readings: eco.readings,
        firstOdometer: eco.firstOdometer,
        lastOdometer: eco.lastOdometer,
        odometerSpan: eco.odometerSpan === null ? null : round2(eco.odometerSpan),
        gallonsOverSpan: eco.gallonsOverSpan === null ? null : round2(eco.gallonsOverSpan),
        // Null, not zero: a truck without two good readings has no economy
        // to report, and 0 mpg reads as a truck in trouble.
        mpg: eco.mpg === null ? null : round2(eco.mpg),
        noMpgReason: eco.noMpgReason,
        odometerProblem: eco.odometerProblem,
      };
    })
    .sort((a, b) => (a.mpg === null ? (b.mpg === null ? 0 : 1) : b.mpg === null ? -1 : a.mpg - b.mpg));
  problems.sort((a, b) => String(a.truck).localeCompare(String(b.truck), 'en', { numeric: true }));

  return {
    ...base,
    fillUps: rows.length,
    gallons: round2(gallons),
    // Miles and mpg across only the trucks that have an mpg: the span of a
    // truck with one reading is unknown, not zero, and its gallons have no
    // miles to set against them.
    fleetOdometerSpan: inFleet ? round2(fleetSpan) : null,
    fleetGallonsOverSpan: inFleet ? round2(fleetGal) : null,
    fleetMpg: inFleet && fleetGal > 0 ? round2(fleetSpan / fleetGal) : null,
    trucksInFleetMpg: inFleet,
    trucksWithoutMpg: trucks.length - inFleet,
    fillUpsWithoutMileage: noMileage,
    fillUpsWithoutGallons: noGallons,
    byStatus,
    byBalanceStatus: byBalance,
    unbalanced: (byBalance.pending || 0) + (byBalance.issue || 0),
    trucks: capList(trucks),
    // Its own list: trucks is capped with the ones without an mpg last, so a
    // flagged truck could be cut from it.
    odometerProblems: capList(problems),
    statementPeriods: variance === null ? null : capList(variance.map(v => ({
      period:   safeText(v.period_month, 20),
      account:  safeText(v.account, 40),
      ours:     money(v.ours_total),
      statement: money(v.statement_total),
      difference: money(v.difference),
      variances: v.variance_count,
      missingFromOurs: v.not_in_ours_count,
      missingFromStatement: v.not_on_statement_count,
    }))),
    unavailableParts,
    // The same names again under `unavailable`, which is where a panel loaded
    // at ea462b9 looks for them (its renderFuelAdmin reads nothing else): without
    // it that panel dropped the "could not be read" row and note and showed
    // the statements section as simply not there. No `error` comes with it,
    // so no panel takes the digest for one with no figures; the current panel
    // reads both lists and names each part once.
    ...(unavailableParts.length ? { unavailable: unavailableParts.slice() } : {}),
    limits: FUEL_ADMIN_LIMITS,
  };
}

// ── Executive rollup ───────────────────────────────────────────────────────

const EXEC_LIMITS = [
  'This rollup covers ONLY the divisions this user can reach. It is not every division the company runs, so never describe it as a company-wide total — say which divisions it covers.',
  'These are the same figures each division page shows. The Executive Report leaves out jobs set to Hide from rollup on their job cards, which this does NOT, and whoever reads it can narrow it to a year, quarter or month, so its totals are legitimately different. If the user cites a figure from that report, both can be right — say which one you are quoting.',
  'A job division\'s figures are taken from every job on its job list, not only the most recent: totalJobs is how many. activeProjects, contract, actualCost and projectedProfit are the jobs among them that are In Progress; gpEarnedToDate adds up every job with a contract and spend, whatever its status — gpEarnedJobs of them, completedJobs of those complete.',
  'A job division\'s cost, projected profit and GP earned are here for anyone who holds the Executive division, as the Executive Report page gives them, even where this user holds only level 1 or level 2 in that division and its own figures (whose job pages open cost only at level 3 and admin) leave them out. Quote them as the executive rollup\'s totals; they do not open that division\'s job-by-job cost.',
  'A job division whose measure says "contract value only" is one where this user\'s level does not include job cost: its cost, projected profit and GP earned are deliberately absent. Never estimate them and never call them zero or unknown — say this user\'s access level does not include them.',
  'Each division means something different by its headline figure: job divisions report profit, quarry a per-ton contribution, dust and trucking revenue only, payroll hours. They cannot be added together, and a total across them would be meaningless.',
  'Every division\'s own limits still apply inside its section. Trucking in particular has no cost and therefore no profit at all.',
  'A division marked available: false could not be read this time. Say that it could not be read; never describe it as zero, as a quiet period or as having no activity.',
  'A section that lists unavailableBooks, unavailableRates or unavailableParts was read only in part. Dust revenue with an unavailable book is a floor, not the division\'s earnings. Any figure that is null because a rate or a part could not be read is unknown — not zero, and not priced at a default. Say which part could not be read.',
];

// Added only when some section carries a held note (decision 9).
const EXEC_HELD_LIMIT = 'A section that lists heldForIntercompany or heldFigures leaves intercompany money out at this login\'s level, which is level 3 and admin only: dust revenue there leaves out the lines billed to another company through Intercompany (heldForIntercompany names their customers), and when its measure says so it is the revenue of the other lines only, never the division\'s; an intercompany section\'s billed and notInvoiced are null. Not shown at this level: never zero, never "could not be read", and never estimated.';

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
    // Level 1 and 2: projected profit, cost and GP earned are absent — not
    // null, which a cached widget would read as "not on file" — and the
    // measure says why. Its headline cell is a dash, never $0.
    if (d.view === 'basic') return {
      measure: 'contract value only — cost and projected profit are on the Cost Tracking and Financials tabs, which this login\'s level does not open in this division',
      totalJobs: s.totalProjects, activeProjects: s.activeProjects,
      contract: s.contract == null ? null : money(s.contract),
    };
    return {
      measure: 'projected profit', totalJobs: s.totalProjects, activeProjects: s.activeProjects,
      contract: money(s.contract), actualCost: money(s.actual),
      projectedProfit: s.projProfit === null ? null : money(s.projProfit),
      gpEarnedToDate: s.gpEarned == null ? null : money(s.gpEarned),
      gpEarnedJobs: s.gpJobs, completedJobs: s.completedJobs,
    };
  }
  if (d.kind === 'quarry') return {
    // Its labor figures held below Quarry level 3: the measure says so.
    measure: Array.isArray(d.payHeld) && d.payHeld.length
      ? 'contribution per ton, not shown at this login\'s level (it includes labor, which level 3 or admin in Quarry shows)'
      : 'contribution per ton',
    sales: d.total && d.total.totalSales, tonsSold: d.total && d.total.tonsSold,
    contributionPerTon: d.breakEven && d.breakEven.contributionPerTon,
    breakEvenStatus: d.breakEven && d.breakEven.status && d.breakEven.status.state,
    ...partlyRead('unavailableParts', d.unavailableParts),
  };
  // Below Dust Control level 3 with lines billed through Intercompany this
  // year, the division's revenue is not shown; the headline is the other
  // lines', and its measure says so (the panel draws the measure beside it).
  const dustPart = d.kind === 'dust' && d.revenueYtd == null && d.withoutHeldLines && d.withoutHeldLines.revenueYtd != null;
  if (d.kind === 'dust') return {
    measure: dustPart ? 'revenue on the lines not billed through Intercompany (those are not shown at this login\'s level), plus a product margin'
      : 'revenue, plus a product margin',
    revenue: dustPart ? d.withoutHeldLines.revenueYtd : d.revenueYtd, gallons: d.gallonsYtd,
    marginPct: d.productMargin && d.productMargin.marginPct,
    ...partlyRead('unavailableBooks', d.unavailableBooks),
    ...partlyRead('unavailableRates', d.unavailableRates),
    ...partlyRead('unavailableParts', d.unavailableParts),
    ...partlyRead('heldForIntercompany', ((d.heldForIntercompany && d.heldForIntercompany.rows) || []).map(h => h && h.name).filter(Boolean)),
  };
  if (d.kind === 'trucking') return {
    measure: 'revenue only — no cost is captured, so no profit exists',
    revenue: d.revenue, hours: d.hours, cost: null, profit: null,
  };
  if (d.kind === 'intercompany') return {
    // Its money held below Intercompany level 3: the measure says so, beside
    // the dash the panel draws for it.
    measure: Array.isArray(d.heldFigures) && d.heldFigures.length
      ? 'billed between divisions, not shown at this login\'s level (level 3 or admin in Intercompany shows it)'
      : 'billed between divisions',
    billed: d.billed && d.billed.total, notInvoiced: d.notInvoiced && d.notInvoiced.amount,
    ...partlyRead('unavailableRates', d.unavailableRates),
    ...partlyRead('heldFigures', d.heldFigures),
  };
  if (d.kind === 'payroll') return {
    measure: 'hours only — no rate exists in this data',
    totalHours: d.totals && d.totals.totalHours, employees: d.totals && d.totals.employees,
    ...partlyRead('unavailableParts', d.unavailableParts),
  };
  if (d.kind === 'scheduler') return {
    measure: 'schedule health',
    behind: d.subCodes && d.subCodes.behind, atRisk: d.subCodes && d.subCodes.atRisk,
    // null when the saved assignments could not be read: unknown, not none.
    conflicts: d.conflicts ? d.conflicts.total : null,
    ...partlyRead('unavailableParts', d.unavailableParts),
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

  const heldSlices = {};
  const parts = await Promise.all(covered.map(async d => {
    try {
      // A job division's figures come from its whole job list (jobTotals), not
      // from the window of newest jobs its own digest lists.
      const digest = jobFin.jobDivision(d) ? await jobTotals(c, d) : await buildDigest(c, d);
      const slice = execSlice(digest);
      const held = execHeldKeys(c, d, digest, slice);
      if (held.length) heldSlices[d] = held;
      return { division: d, slice };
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
    limits: parts.some(p => p.slice && (p.slice.heldForIntercompany || p.slice.heldFigures))
      ? EXEC_LIMITS.concat([EXEC_HELD_LIMIT]) : EXEC_LIMITS,
    // For the panel only (api/ai/mathis.js strips it from the model's copy).
    ...(Object.keys(heldSlices).length ? { heldMarks: { slices: heldSlices } } : {}),
  };
}

/**
 * The figures of one executive slice that are blank only because of this
 * login's level, for the panel's "Not shown at your level": a job division
 * where it is sales (the rollup adds up none of a sales login's job money),
 * the intercompany section's billed and not invoiced below Intercompany
 * level 3 (its slice carries heldFigures), and the quarry's contribution per
 * ton below Quarry level 3. Keys only, never a value.
 */
function execHeldKeys(c, d, digest, slice) {
  if (!slice || slice.available === false) return [];
  const blank = k => slice[k] == null;
  if (jobFin.jobDivision(d)) {
    if (!digest || digest.kind !== 'jobs' || rollupView(c, d) !== 'sales') return [];
    return ['contract', 'actualCost', 'projectedProfit', 'gpEarnedToDate'].filter(blank);
  }
  if (d === 'intercompany' && Array.isArray(slice.heldFigures) && slice.heldFigures.length) {
    return ['billed', 'notInvoiced'].filter(blank);
  }
  // The quarry's contribution per ton below Quarry level 3 (it includes
  // labor: payHeld), as the slice's measure says. The quarry panel itself
  // draws its labor figures as held from payHeld.
  if (d === 'quarry' && digest && Array.isArray(digest.payHeld) && digest.payHeld.length) {
    return ['contributionPerTon'].filter(blank);
  }
  return [];
}

// ── The field queues: the asker's own records ──────────────────────────────

const OWN_LIMITS = [
  'These are ONLY the asking user\'s own records. Nobody else\'s are available through this or any other tool, and none should be described even in aggregate.',
];

async function fuelOwnDigest(c) {
  let rows = [];
  try {
    // mileage and gallons as stored: a blank reading is no reading, not a
    // reading of 0, and blank gallons (a draft half filled in, typically) are
    // fuel nobody has entered yet, not a fill of none.
    rows = await c.sql`
      SELECT work_date::text AS work_date, status, balance_status, truck_number,
             gallons::float AS gallons,
             mileage::float AS mileage,
             fueling_site, state
        FROM fuel_submissions
       WHERE company_code = ${c.companyCode} AND user_id = ${c.authz.userId}
         AND work_date >= CURRENT_DATE - INTERVAL '90 days'
       ORDER BY work_date DESC
       LIMIT 100
    `;
    if (!Array.isArray(rows)) throw new Error('not a list');
  } catch (err) {
    console.error('[mathis] own fuel digest failed:', err.message);
    return { division: 'fuel', kind: 'own_fuel', covers: COVERS.own_fuel, error: true,
             unavailable: ['your fill-ups'],
             limits: [
               'YOUR FILL-UPS COULD NOT BE READ just now, so this digest carries no figures at all. That is not zero: never say the user has no fill-ups or quote 0 gallons. Tell them their fill-ups could not be read and to ask again in a moment.',
             ].concat(OWN_LIMITS) };
  }
  const byStatus = {};
  // Gallons add up only where there are some, as fuelAdminDigest's do; a
  // fill-up with none is counted apart, so the total is said to be a floor.
  let gallons = 0, noGallons = 0;
  for (const r of rows) {
    byStatus[r.status || 'draft'] = (byStatus[r.status || 'draft'] || 0) + 1;
    const g = gallonsOf(r.gallons);
    if (g > 0) gallons += g; else noGallons++;
  }
  return {
    division: 'fuel', kind: 'own_fuel', window: 'the last 90 days',
    covers: COVERS.own_fuel,
    fillUps: rows.length, gallons: round2(gallons), fillUpsWithoutGallons: noGallons, byStatus,
    rows: capList(rows.map(r => ({
      workDate: r.work_date, status: safeText(r.status, 20),
      balanceStatus: safeText(r.balance_status, 20),
      truck: r.truck_number == null ? null : String(r.truck_number),
      // A blank stays null — round2 would make it 0 — and a panel draws it
      // as unknown, never as a fill of no fuel.
      gallons: gallonsOf(r.gallons) === null ? null : round2(r.gallons), odometer: odometerOf(r.mileage),
      site: safeText(r.fueling_site, 60), state: safeText(r.state, 8),
    }))),
    limits: OWN_LIMITS.concat([
      'A draft is a fill-up the user has not sent yet. Saying how many are still in draft is useful; describing one as missing or late is not — it may simply be today\'s.',
      'gallons on a row is null when none were entered (a draft half filled in, typically): that is fuel not yet entered, never 0 gallons. The gallons total adds up only the fill-ups that have some; fillUpsWithoutGallons counts the rest, and while it is above 0 the total is a floor, not all the fuel the user put in.',
      'odometer on a row is the truck\'s odometer reading at that fill-up (the form\'s Mileage box), not miles driven; null means none was entered — never add readings up or call one a distance.',
    ]),
  };
}

async function driverOwnDigest(c) {
  // The office's day, not the server's: Vercel runs on UTC, which from 7 PM
  // Eastern asked the board for tomorrow's hauls as "today".
  const now = new Date();
  const today = officeTime.localDate(now, officeTime.DEFAULT_TZ);
  const to = officeTime.localDate(now, officeTime.DEFAULT_TZ, 14);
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
    return { division: 'driver', kind: 'own_driver', covers: COVERS.own_driver, error: true,
             unavailable: ['your hauls'], limits: [unreadableLimit('your hauls')].concat(OWN_LIMITS) };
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
    return { division: 'quarry_sales', kind: 'own_quarry_sales', covers: COVERS.own_quarry_sales, error: true,
             unavailable: ['your scale-house loads'], limits: [unreadableLimit('your scale-house loads')].concat(OWN_LIMITS) };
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
    return { division: 'safety', kind: 'own_safety', covers: COVERS.own_safety, error: true,
             unavailable: ['your safety sign-offs'], limits: [unreadableLimit('your safety sign-offs')].concat(OWN_LIMITS) };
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
    // No rows and no byStatus: an empty list beside error: true read as "no
    // entries in 45 days", which is the one thing a failed read is not.
    return { division: null, kind: 'personal', covers: COVERS.personal, error: true,
             unavailable: ['your timesheet entries'],
             limits: [unreadableLimit('your timesheet entries')].concat(PERSONAL_LIMITS) };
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
  'When unavailableParts names a division\'s purchase orders, that list could not be read just now. The cross-division totals — count, totalValue, pending, generalCount, byStatus and bySupplier — are null rather than totals over the rest, and that division\'s byDivision count and value are null — unknown, not zero; byDivision gives figures for each division that was read, and rows lists only their orders. Never describe the unread division as having no orders.',
];

// Put first, and only into a digest none of whose lists could be read — see
// TRUCKING_UNREADABLE_LIMITS.
const PURCHASING_UNREADABLE_LIMITS = [
  'THE PURCHASE ORDERS COULD NOT BE READ just now, so this digest carries no figures at all. That is not zero: never say there are no orders, that nothing is pending, or quote $0 ordered. Tell the user the purchase orders could not be read and to ask again in a moment.',
];

const poListName = division => (division === auth.PO_GENERAL_DIVISION
  ? 'the general (non-job) purchase orders' : `${division} purchase orders`);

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

  // On listOrNull's terms: no row is no orders yet, and a list is the list. A
  // failed read, or a value that is not a list, is null — it used to be [], so
  // that division read as 0 orders worth $0 and the totals left it out
  // without a word.
  const lists = await Promise.all(divisions.map(async division => {
    try {
      const rows = await c.sql`
        SELECT value FROM app_data
        WHERE key = ${`${c.companyCode}:fct_purchase_orders:${division}`}
      `;
      if (!Array.isArray(rows)) return { division, list: null };
      if (!rows.length || rows[0].value == null) return { division, list: [] };
      return { division, list: Array.isArray(rows[0].value) ? rows[0].value : null };
    } catch (err) {
      console.error(`[mathis] purchasing read failed for ${division}:`, err.message);
      return { division, list: null };
    }
  }));

  const unread = lists.filter(l => l.list === null).map(l => l.division);
  const base = {
    division: 'purchase_orders',
    kind: 'purchasing',
    covers: COVERS.purchasing,
    divisionsCovered: divisions,
  };
  if (lists.length && unread.length === lists.length) {
    return { ...base, error: true, unavailable: unread.map(poListName),
             limits: PURCHASING_UNREADABLE_LIMITS.concat(PURCHASING_LIMITS) };
  }

  const byDivision = {}, byStatus = {}, bySupplier = new Map();
  let total = 0, count = 0, general = 0, pending = 0;
  const rows = [];

  for (const { division, list } of lists) {
    if (list === null) { byDivision[division] = { count: null, value: null }; continue; }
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

  // Read in part, a total over the rest looks exactly like the real one, so
  // every figure that spans the divisions is unknown and byDivision carries
  // what was read.
  const whole = unread.length === 0;
  const keep = v => (whole ? v : null);
  return {
    ...base,
    unavailableParts: unread.map(poListName),
    count: keep(count),
    pending: keep(pending),
    generalCount: keep(general),
    totalValue: keep(round2(total)),
    byDivision,
    byStatus: keep(byStatus),
    bySupplier: keep(capList([...bySupplier.entries()]
      .map(([supplier, value]) => ({ supplier, value }))
      .sort((a, b) => b.value - a.value))),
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
  jobView,
  execSlice,
  BASIC_JOB_LIMITS,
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
