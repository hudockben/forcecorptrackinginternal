'use strict';
/* Mathis data — the job divisions: their jobs, bid lines and daily entries.
 *
 * Turf, Paving, Kiewit Pinetree and Kiewit Mansio keep the same ledger: a job
 * list, each job's bid lines, and the daily entries booked against them. These
 * three datasets read that ledger the way the pages do — the job list through
 * the readers the Executive Report and Mathis's own digests use (so a job the
 * page does not list is not counted), a job's money through buildFinancials
 * (so its projected cost and profit are the page's, not a second opinion),
 * and daily entries off daily_tracking costed exactly as the page's
 * calcDaily/dailyRowCost costs them.
 *
 * A job's projection reads its Construction Schedule the way the Executive
 * tiers hand it to buildFinancials (api/executive/report.js
 * buildTierDivision): a bid line whose sub code has every schedule task
 * Complete settles at its actual cost, as the page's bidItemComplete()
 * settles it.
 */

const report = require('../../executive/report');
const jobFin = require('../job-financials');
const ctx = require('../mathis-context');
// A job's invoices, read with the job pages' own readers (word for word).
const jobInv = require('../job-invoices');
const engine = require('./engine');

// Job money is Cost Tracking's and Financials', which no job page opens below
// level 3 (mathis-context.js JOB_PAGE_TABS, the owner's decision of
// 2026-12-16): level 1 and 2 get none of it, whatever their level's tier.
const MONEY_TABS = ctx.JOB_MONEY_TABS;
// The Bid Items view ('bid', mathis-context.js JOB_PAGE_TABS) and Cost Tracking.
const BID_VIEW_TABS = ['bid', 'cost'];
// Where a job's contract, and what it billed against it, are drawn: the
// Project Dashboard's card at level 1 and up (Contract & Financials), Cost
// Tracking and Financials at level 3. The sales level opens none of them, and
// the server sends it none of these keys (money-redact.js
// SALES_HIDDEN_JOB_KEYS).
const BILLING_TABS = ['info', 'cost', 'financials'];
// A job's people and terms: the card's Parties (GC, Project Manager,
// Superintendent, Estimator), its Contract Type and its Prevailing Wage &
// Workforce section, on the Project Dashboard, which every job page opens at
// level 1 and up and never to the sales level. The owner's call of
// 2026-12-21: these are given from level 1 up only. Client, city/state,
// dates and status stay the sales level's job identity.
const CARD_TABS = ['info'];
// Who worked a daily entry and as what: Daily Tracking, opened from each
// job's card on the Project Dashboard, and Daily Entry's list of the day's
// entries draw each entry's employee and job class at every level that opens
// them (level 1 and up); Cost Tracking at level 3. The owner's call of
// 2026-12-21: level 1 and 2 get who worked, their job class and their hours,
// as those pages show them; the rate and every cost stay level 3 and admin's
// (MONEY_TABS), as Daily Tracking leaves them out below level 3.
const DAILY_PEOPLE_TABS = ['info', 'mob-entry', 'cost'];
// What each job page's card calls a job's field area (FIN_AREA_LABEL).
const AREA_UNIT = { turf: 'Sq Ft', paving: 'Sq Yd', kiewit: 'Sq Yd', mansio: 'Sq Yd' };
// How much of a job's Project Scope / Description or Special Conditions /
// Notes is read: the card's boxes run longer than a name.
const LONG_TEXT_CAP = 600;

const JOB_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
const LABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const divisionLabel = d => LABEL[d] || d;

// The daily read's ceiling. A year of a busy division is well under it; a
// question that would need more is asked again with a narrower window, which
// the digest's loadCapped flag tells the model to do. A question about one
// job (or a few) reads only those jobs' entries (engine.js jobsWantedFor)
// when every job name it asks for is on the job lists, so there the ceiling
// counts those jobs' entries, not the company's. A name that is not on them
// (misspelt, archived, unknown), even beside a listed one, reads every listed
// job as before, and there the ceiling counts every listed job's entries.
const DAILY_ROW_CAP = 25000;

// Where each division keeps a job's Construction Schedule (the pages'
// _csKey), from the Executive report's own list; Paving keeps none.
const CS_PREFIX = new Map(report.TIER_DIVISIONS.map(d => [d.key, d.cs || null]));

// The pages' HAUL_FIELD_TYPE_RE (tracker.html, paving.html, kiewit-pinetree.html,
// kiewit-mansio.html; api/daily-rows.js and api/timesheet-entries.js keep the
// same), word for word: the field types payroll stamps on a row a driver
// called a haul — "Haul — On Site", "Haul — To/From Site" — matched on the
// separator, so a company's own "Haul Off" type is not one.
const HAUL_FIELD_TYPE_RE = /^haul\s*[—–-]\s/i;
const isHaulRow = fieldType => HAUL_FIELD_TYPE_RE.test(String(fieldType || '').trim());

// Swapped out by scripts/test-mathis-data.js, never at run time.
const deps = {
  jobDivision: jobFin.jobDivision,
  buildFinancials: report.buildFinancials,
  readCsComplete: report.readCsComplete,
  // Financials' job-close figures (readCloseFigures below).
  readFinSettings: (c, d) => readFinSettings(c, d),
  readOvertime: (c, d) => readOvertime(c, d),
  readManHours: (c, d, ids) => readManHours(c, d, ids),
  // Turf's archived jobs (readArchivedJobs below) and their daily entries.
  readArchived: (c, d) => readArchivedJobs(c, d),
  readArchivedEntries: (c, d, ids) => readArchivedEntries(c, d, ids),
  readInfill: c => readInfillEntries(c),
};

const str = v => (v == null ? '' : String(v)).trim();

/**
 * A division's job list as read for this question (R1): where the caller's
 * context carries a memo (c.memo, a Map made for one request by the Mathis
 * handler and never kept past it), the list is read from the database once
 * per question and division, and each read after gets its own copy. Nothing
 * Mathis does inside one question writes a job (a change tool only makes a
 * card; a confirm is another request), so the copy is what a fresh read
 * would return. A read that fails is not kept: the next one tries again.
 */
function readJobList(c, d, div) {
  const memo = c && c.memo instanceof Map ? c.memo : null;
  if (!memo) return Promise.resolve().then(() => div.read(c.sql, c.companyCode));
  const key = `jobList|${c.companyCode}|${d}`;
  let held = memo.get(key);
  if (!held) {
    held = Promise.resolve().then(() => div.read(c.sql, c.companyCode));
    memo.set(key, held);
    held.catch(() => { if (memo.get(key) === held) memo.delete(key); });
  }
  return held.then(list => (list == null ? list : structuredClone(list)));
}

/** Each allowed division's listed jobs, read once per query (and once per question, R1). */
async function readJobLists(c, divisions) {
  const out = new Map();
  const unreadable = [];
  await Promise.all(divisions.map(async d => {
    const div = deps.jobDivision(d);
    if (!div) return;
    try {
      const list = (await readJobList(c, d, div)) || [];
      out.set(d, list.filter(p => p && typeof p === 'object' && p.id != null));
    } catch (err) {
      console.error(`[mathis-data] job list ${d} failed:`, err.message);
      unreadable.push(d);
    }
  }));
  return { lists: out, unreadable };
}

/**
 * The job lists, and a way to the archived jobs' names (Turf, and only for a
 * login whose Jobs tab lists them: level 1 and up), so that a job filter
 * naming an archived job is answered "that job is archived" (engine.js)
 * rather than with the nearest listed job. The names are read only when the
 * engine asks — a job name was asked for and nothing matched — never on a
 * question the rows answer, so an ordinary job question reads the job blobs
 * once. A failed read of the archive only loses that note.
 */
async function readJobListsAndArchive(c, scope) {
  const read = await readJobLists(c, scope.divisions);
  return { ...read, archived: () => archivedNamesFor(c, scope.divisions) };
}
async function archivedNamesFor(c, divisions) {
  const out = [];
  for (const d of (divisions || []).filter(x => ARCHIVE_DIVISIONS.includes(x))) {
    const tier = engine.tierIn(c.authz, d);
    if (!tier || tier === 'sales' || !ctx.tabVisible(c.authz, d, 'info')) continue;
    try { for (const p of await deps.readArchived(c, d)) out.push(report.projName(p)); }
    catch (err) { console.error(`[mathis-data] archived jobs ${d} failed:`, err.message); }
  }
  return out;
}

/**
 * The name of every job on the lists read, for the engine's job-name check
 * (engine.js jobNameCorrection): a job that is listed but has no rows here is
 * a real job with nothing on it, never a mistyped one.
 */
function listedNames(lists) {
  const out = [];
  for (const list of lists.values()) for (const p of list) out.push(report.projName(p));
  return out;
}

/**
 * A job's contract as its own page reads it. Paving's page quotes the
 * original contract plus its contract change orders whenever it has any
 * (paving.html projectContract, which the Executive tiers port as
 * report.tierContract) — not the cached 'revised-amount', which can fall
 * behind. The other job pages read the revised amount, the contract amount or
 * the contract value, as report.projContract does.
 *
 * Paving's change orders are counted from the entries that are records — the
 * ones the change_orders dataset lists (changeOrdersOf) — so one stray null
 * in the list is skipped rather than throwing inside the jobs read and losing
 * every division's jobs with it.
 */
function contractOf(division, p) {
  if (division !== 'paving') return jobFin.num(report.projContract(p));
  const cos = p && p['contract-cos'];
  const q = Array.isArray(cos) && cos.some(x => !x || typeof x !== 'object')
    ? Object.assign({}, p, { 'contract-cos': cos.filter(x => x && typeof x === 'object') })
    : p;
  return jobFin.num(report.tierContract('paving', q));
}

/**
 * A rowsFor row with the page's contract in it, and every figure worked from
 * the contract — profit, GP earned to date and % complete — worked again from
 * it, exactly as rowsFor works them. Exported with contractOf, so any other
 * reader of rowsFor rows (Mathis's division figures) can quote the page's
 * contract the same way: withContract(row, contractOf(division, job)).
 */
function withContract(r, contract) {
  if (contract === r.contract) return r;
  const g = report.gpEarnedToDate(contract, r.actual, r.projected);
  return Object.assign({}, r, {
    contract,
    profit: contract ? contract - r.projected : null,
    gpEarned: g ? g.gp : null,
    earned: g ? g.earned : 0,
    pctDone: g ? g.pct : null,
  });
}

/**
 * The three contract boxes on the job's card (Contract & Financials), each as
 * the card shows it: Original Contract Amount, Revised Contract Amount and the
 * Contract Value under Project Details. 0 or blank is not on file, null.
 *
 * Paving's card fills two of them in: the original is the contract amount, or
 * the contract value where that is blank (the box's own note says so, as
 * report's originalContract reads it); the revised amount is the original
 * plus the contract change orders whenever there are any (the box is locked
 * to that, as report's revisedContract works it), else as typed. One stray
 * null among the change orders is skipped, as contractOf skips it.
 */
function contractBoxes(division, p) {
  const n = v => { const x = parseFloat(v); return Number.isFinite(x) && x !== 0 ? x : null; };
  const value = n(p['contract-value']);
  if (division !== 'paving') {
    return { original: n(p['contract-amount']), revised: n(p['revised-amount']), value };
  }
  const cos = (Array.isArray(p['contract-cos']) ? p['contract-cos'] : []).filter(x => x && typeof x === 'object');
  const q = Object.assign({}, p, { 'contract-cos': cos });
  return {
    original: n(report.pavingOriginalContract(q)),
    revised: cos.length ? n(Math.round(report.pavingRevisedContract(q) * 100) / 100) : n(p['revised-amount']),
    value,
  };
}

// ── Financials' job-close figures ──────────────────────────────────────────
//
// Analytics ▸ Financials (level 3 and admin) closes each job with Net Profit,
// Bonus Amount, Man Hours and OT Hours. These are its rules, word for word
// from tracker.html (paving.html, kiewit-pinetree.html and kiewit-mansio.html
// keep the same): scripts/test-mathis-job-invoices.js lifts each one from the
// pages and checks these agree.

// Per division: where the bonus percentages are kept (FIN_SETTINGS_KEY).
const FIN_SETTINGS_KEYS = {
  turf: 'fct_fin_settings', paving: 'fct_paving_fin_settings',
  kiewit: 'fct_kiewit_fin_settings', mansio: 'fct_mansio_fin_settings',
};

const FIN_BONUS_DEFAULTS = { overhead: 6, target: 15, share: 50 };

// Every figure a percentage from 0 to 100. A missing or unreadable one falls
// back to its default rather than to zero — a blank overhead would otherwise
// be paid straight out as bonus.
function _finCleanBonus(v) {
  const out = { ...FIN_BONUS_DEFAULTS };
  if (v && typeof v === 'object') Object.keys(out).forEach(k => {
    const n = parseFloat(v[k]);
    if (Number.isFinite(n)) out[k] = Math.min(100, Math.max(0, n));
  });
  return out;
}

const _finCents = v => Math.round(v * 100) / 100 + 0;

// The spreadsheet's "50% Excess Bonus" for one job.
function _finBonusFor(net, invoiced, s) {
  return _finCents((s.share / 100) * (net - (s.overhead + s.target) / 100 * invoiced));
}

const FIN_TRAVEL_RE = /\btravel\b/i;
function _finIsTravel(r) {
  return r.field_type === 'Travel'
    || FIN_TRAVEL_RE.test(String(r.sub_code || ''))
    || FIN_TRAVEL_RE.test(String(r.cost_code || ''));
}

/**
 * The division's bonus percentages as Financials reads them: the server's
 * copy, the defaults where none is saved yet (the page's "nothing saved yet
 * is the defaults"). A read that fails throws: the bonus is then unknown,
 * never worked from figures this division may not use.
 */
async function readFinSettings(c, d) {
  const key = FIN_SETTINGS_KEYS[d];
  const r = await ctx.readBlob(c, key);
  if (r.status === 'ok') return _finCleanBonus(r.value);
  if (r.status === 'empty') return _finCleanBonus(null);
  throw new Error(`${key} ${r.status}`);
}

/** Each job's OT hours as the OT Hours column reads them (/api/job-overtime,
 *  through its own reader): Map of job id → hours. Throws where it fails. */
async function readOvertime(c, d) {
  const ot = require('../../job-overtime');
  const entries = await ot.readOvertimeEntries(c.sql, c.companyCode, d);
  const jobs = ot.jobOvertime(entries, d);
  return new Map(Object.entries(jobs).map(([id, j]) => [id, j.otHours]));
}

/**
 * Each job's Man Hours as Financials counts them: every daily entry's labor
 * hours but travel (_finIsTravel). Added up per job, field type and codes in
 * the database, and each group's travel rule applied here, word for word.
 * Map of job id → hours; throws where it fails.
 */
async function readManHours(c, d, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await c.sql`
    SELECT project_id, field_type, cost_code, sub_code,
           SUM(COALESCE(labor_hours, 0))::float8 AS hours
      FROM daily_tracking
     WHERE company_code = ${c.companyCode}
       AND division = ${d}
       AND project_id = ANY(${ids})
     GROUP BY project_id, field_type, cost_code, sub_code
  `;
  for (const r of rows) {
    const id = String(r.project_id);
    if (!out.has(id)) out.set(id, 0);
    if (!_finIsTravel(r)) out.set(id, out.get(id) + (Number(r.hours) || 0));
  }
  return out;
}

// ── jobs ───────────────────────────────────────────────────────────────────

const jobs = {
  key: 'jobs',
  label: 'Jobs',
  about: 'every job on the job divisions\' job lists — name, number, status, client, city/state and dates; at level 1 and above what the job\'s card on the Project Dashboard shows: its GC, PM, superintendent, estimator, contract type and prevailing-wage setting, the contract (and its original, revised and contract-value boxes), what the job has invoiced to date and how many invoices, its retention %, field area, contract days, address, client contact, site, scope, notes, whether it is hidden from the rollup report or the schedule board, and whether it is pinned; and at level 3 and admin the bid budget, cost to date, projected final cost, how far it is projected over budget, projected profit and margin, GP earned to date, percent complete, what is left to bill against the contract or billed over it, and the Financials tab\'s net profit, bonus amount, man hours, OT hours and the year set by hand on Home, exactly as the division pages work them out',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  minTier: 'sales',
  // Which job it is, where and when, are on every tab of every level; its
  // people and terms are on the card (CARD_TABS).
  tabs: 'any',
  dateField: 'start_date',
  fields: {
    division:     { type: 'text', need: 'sales', label: 'Division' },
    job:          { type: 'text', need: 'sales', label: 'Job', jobName: true },
    job_number:   { type: 'text', need: 'sales', label: 'Job #' },
    // The Field Type picked on the job's card (Project Details, Turf and
    // Paving): what kind of field the job built. The card is the Project
    // Dashboard's, which the sales level does not open.
    field_type:   { type: 'text', need: 'basic', label: 'Field type', tabs: ['info'] },
    // And its Scope of Work (tear out & replace, full conversion…), the same
    // way.
    scope_of_work: { type: 'text', need: 'basic', label: 'Scope of work', tabs: ['info'] },
    status:       { type: 'text', need: 'sales', label: 'Status' },
    complete:     { type: 'bool', need: 'sales', label: 'Complete' },
    client:       { type: 'text', need: 'sales', label: 'Client' },
    gc:           { type: 'text', need: 'basic', label: 'GC', tabs: CARD_TABS },
    pm:           { type: 'text', need: 'basic', label: 'PM', tabs: CARD_TABS },
    superintendent: { type: 'text', need: 'basic', label: 'Superintendent', tabs: CARD_TABS },
    estimator:    { type: 'text', need: 'basic', label: 'Estimator', tabs: CARD_TABS },
    location:     { type: 'text', need: 'sales', label: 'City/State' },
    contract_type: { type: 'text', need: 'basic', label: 'Contract type', tabs: CARD_TABS },
    prevailing_wage: { type: 'bool', need: 'basic', label: 'Prevailing wage', tabs: CARD_TABS },
    start_date:   { type: 'date', need: 'sales', label: 'Start' },
    end_date:     { type: 'date', need: 'sales', label: 'End' },
    // The Project Dashboard's Contract Value, which level 1 and 2 open.
    contract:     { type: 'money', need: 'basic', label: 'Contract', tabs: ['info', 'cost', 'financials'] },
    bid_budget:   { type: 'money', need: 'basic', label: 'Bid budget', tabs: MONEY_TABS },
    cost_to_date: { type: 'money', need: 'basic', label: 'Cost to date', tabs: MONEY_TABS },
    projected_final_cost: { type: 'money', need: 'basic', label: 'Projected final cost', tabs: MONEY_TABS },
    variance:     { type: 'money', need: 'basic', label: 'Variance (budget − cost)', tabs: MONEY_TABS },
    // Projected final cost over the bid budget: positive is a job projected
    // to finish over budget. Null where the job has no budget to be over.
    projected_overrun: { type: 'money', need: 'basic', label: 'Projected over budget by', tabs: MONEY_TABS },
    projected_profit: { type: 'money', need: 'basic', label: 'Projected profit', tabs: MONEY_TABS },
    projected_margin_pct: { type: 'number', need: 'basic', label: 'Projected margin %', tabs: MONEY_TABS,
      noSum: 'a margin is a percent of each job\'s own contract, so margins of different jobs do not add. A group\'s margin is metric ratio projected_profit per contract (×100); avg is only the plain average of the jobs\' margins, a small job weighing as much as a big one.' },
    gp_earned_to_date: { type: 'money', need: 'basic', label: 'GP earned to date', tabs: MONEY_TABS },
    // Cost to date over projected final cost: both are money it would give away.
    percent_complete: { type: 'number', need: 'basic', label: '% complete', tabs: MONEY_TABS,
      noSum: 'percent_complete is each job\'s own cost-to-cost share done (cost to date over projected final cost), so percents of different jobs do not add. A group\'s % complete is metric ratio cost_to_date per projected_final_cost (×100); avg is only the plain average of the jobs\' percents.' },
    // The card's Contract & Financials, where the contract is: level 1 and
    // up on the Project Dashboard. The owner's call (2026-12-16): level 1
    // and 2 keep invoices, invoiced to date and retention, as they keep the
    // contract. The sales level reads none of it (BILLING_TABS).
    original_contract: { type: 'money', need: 'basic', label: 'Original contract amount', tabs: BILLING_TABS },
    revised_contract:  { type: 'money', need: 'basic', label: 'Revised contract amount', tabs: BILLING_TABS },
    contract_value:    { type: 'money', need: 'basic', label: 'Contract value', tabs: BILLING_TABS },
    invoiced_to_date:  { type: 'money', need: 'basic', label: 'Invoiced to date', tabs: BILLING_TABS },
    invoice_count:     { type: 'number', need: 'basic', label: 'Invoices', tabs: BILLING_TABS },
    retention_pct:     { type: 'number', need: 'basic', label: 'Retention %', tabs: BILLING_TABS,
      noSum: 'retention_pct is the percent held back on each job\'s own billing, so percents of different jobs do not add; avg is only the plain average of the jobs\' percents. No dollar figure of retention is kept.' },
    // Home's billing, job by job: each contract less what its job has
    // invoiced to date. Only the money Home and Financials draw it, which no
    // job page opens below level 3 (Paving's and Kiewit's level 2 Home has
    // no invoices), so it is on MONEY_TABS.
    left_to_bill:      { type: 'money', need: 'basic', label: 'Left to bill', tabs: MONEY_TABS },
    over_contract:     { type: 'money', need: 'basic', label: 'Billed over contract', tabs: MONEY_TABS },
    // Analytics ▸ Financials' job-close figures and Home's Set years, level 3
    // and admin (the Financials tab and the money Home).
    net_profit:        { type: 'money', need: 'basic', label: 'Net profit (invoiced − actual)', tabs: MONEY_TABS },
    bonus_amount:      { type: 'money', need: 'basic', label: 'Bonus amount', tabs: MONEY_TABS },
    man_hours:         { type: 'number', need: 'basic', label: 'Man hours', tabs: MONEY_TABS },
    ot_hours:          { type: 'number', need: 'basic', label: 'OT hours', tabs: MONEY_TABS },
    home_year:         { type: 'text', need: 'basic', label: 'Home year (set by hand)', tabs: MONEY_TABS },
    // The card's Project Details, Location and Scope & Notes: level 1 and up.
    field_area:        { type: 'number', need: 'basic', label: 'Field area', tabs: ['info'] },
    field_area_unit:   { type: 'text', need: 'basic', label: 'Area unit', tabs: ['info'] },
    contract_days:     { type: 'number', need: 'basic', label: 'Contract days', tabs: ['info'],
      noSum: 'contract_days is each job\'s own allowance of days, so the days of different jobs do not add; avg is only the plain average of the jobs\' allowances.' },
    address:           { type: 'text', need: 'basic', label: 'Project address', tabs: ['info'] },
    client_contact:    { type: 'text', need: 'basic', label: 'Client contact', tabs: ['info'] },
    site:              { type: 'text', need: 'basic', label: 'Site', tabs: ['info'] },
    scope:             { type: 'text', need: 'basic', label: 'Project scope / description', tabs: ['info'], cap: LONG_TEXT_CAP },
    notes:             { type: 'text', need: 'basic', label: 'Special conditions / notes', tabs: ['info'], cap: LONG_TEXT_CAP },
    hidden_from_rollup:    { type: 'bool', need: 'basic', label: 'Hidden from rollup', tabs: ['info'] },
    hidden_from_scheduler: { type: 'bool', need: 'basic', label: 'Hidden from the schedule board', tabs: ['info'] },
    pinned:            { type: 'bool', need: 'basic', label: 'Pinned to Home', tabs: ['info'] },
  },
  defaultColumns: ['division', 'job', 'job_number', 'status', 'contract', 'cost_to_date', 'projected_final_cost', 'projected_profit', 'percent_complete'],
  limits: [
    'Archived jobs are off the job list, so they are in none of these rows or totals; Cost Tracking\'s per-code rates still count their entries. archived_jobs lists them.',
    'Projected profit is contract minus PROJECTED FINAL cost, and projected_margin_pct is that over the contract — the pages\' meaning of profit. A job with no contract on file has null profit and margin: unknown, not zero and not a loss.',
    'contract is the job page\'s own contract figure: where a job carries contract change orders, the original contract plus those change orders.',
    'bid_budget is null when the job has no priced bid lines (no line with a quantity and a unit cost). Such a job has no budget, so it can be neither over nor under budget: its variance and projected_overrun are null too — never count it as over budget, and never as on budget.',
    'field_type is the Field Type picked on the job\'s card, e.g. Football or Baseball; it is null where none is picked, and on every job of a division whose cards have no Field Type. It is picked from the same Field Types list as daily_entries\' field_type, but it is the job\'s own: a job\'s field_type says what the job is, an entry\'s says what that entry was, and the two need not agree. For "average contract for a football field" filter field_type eq that type (or group_by field_type) with metric avg of contract. A job with no field type set is null: never count it as a type, and say how many jobs had none where that changes the answer. A multi-sport job carries one type (e.g. Multi-Sport), so its contract covers every field it built.',
    'scope_of_work is the Scope of Work picked on the job\'s card, e.g. Tear Out & Replace or Full Conversion; it is null where none is picked, and on every job of a division whose cards have no Scope of Work. It is not the card\'s free-text project scope / description. For "average contract for a full conversion" filter scope_of_work eq that scope (or group_by scope_of_work) with metric avg of contract; it combines with field_type (e.g. football fields that were tear out & replace). A job with no scope of work set is null: never count it as a scope, and say how many jobs had none where that changes the answer.',
    '"Projected to finish over budget" is projected_overrun gt 0 (projected_final_cost above bid_budget); projected_overrun is by how much. "Over budget to date" is variance lt 0 (cost to date above bid_budget). Answer such a question with the jobs that match and the columns that show it — filter for them rather than listing every job.',
    'A bid line settles at its actual cost once it is done — the Schedule tab marks it complete, or every Construction Schedule task on its sub code is Complete — exactly as the division pages project it. If a division\'s schedules could not be read, its jobs are in `unreadable` rather than projected without them.',
    'GP earned to date is the profit the work in place has earned so far (the WIP-schedule figure the pages label GP Earned to Date); it is not contract minus cost to date.',
    'start_date is the date this dataset windows on, so date_from/date_to select jobs by when they START. To total cost booked in a period, query daily_entries for that period instead.',
    'These are today\'s figures. For how a job has moved over time, use get_job_history.',
    'Level 1 and 2 get a job\'s contract (the Project Dashboard shows it) and none of its money beyond that: bid budget, cost to date, projected cost and profit, margin, GP earned and % complete are on Cost Tracking and Financials, which no job page opens below level 3. Where excludedDivisions says so, tell the user their level does not include those figures in that division — never that the job has none, and never estimate one.',
    'gc, pm, superintendent, estimator, contract_type and prevailing_wage are the job card\'s, given from level 1 up; the sales level is not given them (its job identity is the name, number, status, client, city/state and dates). Where excludedDivisions says so, tell the user their level does not include a job\'s people or terms in that division — never that the job has none, no PM or no superintendent.',
    'Every job keeps what it billed its owner: invoiced_to_date is the job card\'s Invoiced to Date, its invoices added up to the cent (the job_invoices dataset lists them one by one), and invoice_count how many there are. invoiced_to_date 0 with invoice_count 0 is a job with no invoices yet — known, not a failed read. Never say a job\'s billing is not tracked.',
    'retention_pct is the card\'s Retention %: a percent only. No dollar figure of retention is kept; never work one out and present it as the record\'s.',
    'contract is the figure Home and Financials use (the revised amount, else the original, else the contract value; on a page that keeps contract change orders, the original plus them where it has any). original_contract, revised_contract and contract_value are the card\'s three boxes as shown. Where the card\'s header shows a Contract badge, that badge is contract_value.',
    'left_to_bill is the contract less what the job has invoiced to date, never below 0, and over_contract what it billed past the contract — Home\'s Left to Bill, job by job, whatever the invoices\' dates. A job with no contract on file has both null: unknown, never $0 left to bill.',
    'net_profit is the Financials tab\'s Net Profit: invoiced to date less cost to date. bonus_amount is its Bonus Amount: the share of the net profit left once the overhead and target percentages come off the invoiced amount (each division sets the three percentages on that tab). Both are null on a job with nothing invoiced yet, as the tab leaves them blank. man_hours is every daily entry\'s labor hours but travel; ot_hours is payroll\'s overtime credited to the job (each employee\'s hours past 40 in a Monday to Sunday week).',
    'home_year is the year set by hand for the job on Home (Set years), null where none was set: Home then counts the job by its own dates.',
    'field_area is the card\'s field area in field_area_unit (Sq Ft or Sq Yd, as that division\'s card names it). site is kept on one division\'s cards only; elsewhere it is null because the card has no such box. scope and notes are the card\'s text, cut at 600 characters — a value ending in "…" was cut. The card\'s Working Days Logged is the number of different dates with a daily entry: daily_entries metric count_distinct of date for that job.',
  ],
  async load(c, scope) {
    const { lists, unreadable, archived } = await readJobListsAndArchive(c, scope);
    const rows = [];
    const unreadFigures = [];
    // The fields this query touches, where the engine says (scope.fields):
    // Financials' job-close figures each need a read of their own, made only
    // when one of them is asked for.
    const asked = f => !Array.isArray(scope.fields) || scope.fields.includes(f);
    // Each division's reads (R2): every division's are made at the same time
    // (as buildExecutiveTiers builds its divisions), each division's in the
    // same order as before. The rows, `unreadable` and `unreadFigures` are
    // then put together in division order, whichever read ended first.
    const readDivision = async d => {
      const projects = lists.get(d);
      if (!projects) return null;
      const tier = scope.tiers.get(d);
      const got = { d, projects, tier, fin: null, failed: false, missing: [], close: { settings: null, ot: null, manHours: null } };
      // The financials are built only where a figure past the contract could
      // be given: the sales level reads none, and level 1 and 2 read only the
      // contract, which is on the job itself.
      const money = tier === 'full' || (tier === 'basic' && ctx.tabVisible(c.authz, d, MONEY_TABS));
      if (money && projects.length) {
        // As buildTierDivision does: each job's Construction Schedule
        // completion first, then the financials with it. A schedule read
        // that fails fails the division there too (buildExecutiveTiers marks
        // it failed), so it is unreadable here — never projected from the
        // Schedule tab's flag alone.
        try {
          const csComplete = await deps.readCsComplete(c.sql, c.companyCode, CS_PREFIX.get(d) || null,
            projects.map(p => String(p.id)));
          got.fin = await deps.buildFinancials(c.sql, c.companyCode, d, projects, null, { csComplete });
        } catch (err) {
          console.error(`[mathis-data] financials ${d} failed:`, err.message);
          got.failed = true;
          return got;
        }
      }
      // Financials' job-close figures, each its own read. One that fails
      // leaves its figure unknown (null) on every job of the division and is
      // named in `unreadFigures` — never a bonus worked from the defaults, or
      // no overtime, in its place. The jobs themselves are all here, so it
      // is not `unreadable`, which says rows are missing.
      const close = got.close;
      if (money && projects.length) {
        const ids = projects.map(p => String(p.id));
        const name = divisionLabel(d);
        const reads = [];
        const slots = [];
        if (asked('bonus_amount')) {
          const at = slots.push(null) - 1;
          reads.push(deps.readFinSettings(c, d).then(v => { close.settings = v; },
            err => { console.error(`[mathis-data] bonus percentages ${d} failed:`, err.message); slots[at] = `${name}'s bonus percentages`; }));
        }
        if (asked('ot_hours')) {
          const at = slots.push(null) - 1;
          reads.push(deps.readOvertime(c, d).then(v => { close.ot = v; },
            err => { console.error(`[mathis-data] overtime ${d} failed:`, err.message); slots[at] = `${name}'s overtime from payroll`; }));
        }
        if (asked('man_hours')) {
          const at = slots.push(null) - 1;
          reads.push(deps.readManHours(c, d, ids).then(v => { close.manHours = v; },
            err => { console.error(`[mathis-data] man hours ${d} failed:`, err.message); slots[at] = `${name}'s man hours`; }));
        }
        await Promise.all(reads);
        got.missing = slots.filter(Boolean);
      }
      return got;
    };
    const read = await Promise.all(scope.divisions.map(readDivision));
    for (const got of read) {
      if (!got) continue;
      const { d, projects, tier, fin, close } = got;
      if (got.failed) { unreadable.push(d); continue; }
      unreadFigures.push(...got.missing);
      const div = deps.jobDivision(d);
      const fins = fin ? jobFin.rowsFor(div, projects, fin, false) : null;
      projects.forEach((p, i) => {
        const r0 = fins ? fins[i] : null;
        // The contract as the job's own page reads it (contractOf); 0 is a
        // contract not on file, so null.
        const pageContract = contractOf(d, p);
        const contractOnly = !r0 && tier !== 'sales' ? (pageContract || null) : null;
        const r = r0 ? withContract(r0, pageContract) : null;
        const contract = r ? r.contract : null;
        // A job with no priced bid lines has no budget (0 on the page's
        // total): it is neither over nor under one, so its budget, variance
        // and overrun are unknown rather than a $0 budget it overran.
        const budget = r && Number.isFinite(r.bid) && r.bid !== 0 ? r.bid : null;
        // What the job billed, as its card adds it up (_invTotal).
        const invoiced = jobInv._invTotal(p);
        const boxes = contractBoxes(d, p);
        const bill = jobInv.billing(pageContract, invoiced);
        const id = String(p.id);
        const netProfit = r && invoiced ? jobInv._invCents(invoiced - r.actual) : null;
        rows.push({
          division: d,
          job: report.projName(p),
          job_number: report.projJob(p) || null,
          // The card's, at level 1 and up (the sales level opens no card).
          ...(tier !== 'sales' ? { field_type: str(p['field-type']) || null, scope_of_work: str(p['scope-of-work']) || null } : {}),
          status: report.projStatus(p) || null,
          complete: report.projIsComplete(p),
          client: str(p.client) || null,
          location: str(p['city-state']) || null,
          start_date: str(p['start-date']) || null,
          end_date: str(p['end-date'] || p['target-completion']) || null,
          ...(contractOnly != null ? { contract: contractOnly } : {}),
          // The card, at level 1 and up. The sales level is given none of it
          // (its tabs do not reach these fields either way): not its people
          // and terms, and not what it billed.
          ...(tier !== 'sales' ? {
            gc: str(p.gc) || null,
            pm: str(p.pm) || null,
            superintendent: str(p.super || p.superintendent) || null,
            estimator: str(p.estimator) || null,
            contract_type: str(p['contract-type']) || null,
            prevailing_wage: p.prevailing_wage === true,
            original_contract: boxes.original,
            revised_contract: boxes.revised,
            contract_value: boxes.value,
            invoiced_to_date: invoiced,
            invoice_count: jobInv._invLines(p).length,
            retention_pct: jobInv.retentionOf(p),
            field_area: (() => { const n = parseFloat(p.sqft); return Number.isFinite(n) && n !== 0 ? n : null; })(),
            field_area_unit: AREA_UNIT[d] || null,
            contract_days: (() => { const n = parseFloat(p['contract-days']); return Number.isFinite(n) ? n : null; })(),
            address: str(p.address) || null,
            client_contact: str(p['client-contact']) || null,
            // Only Turf's card has a Site box.
            site: d === 'turf' ? (str(p.site) || null) : null,
            scope: str(p.scope) || null,
            notes: str(p.notes) || null,
            hidden_from_rollup: Boolean(p['exclude-from-executive']),
            hidden_from_scheduler: Boolean(p['exclude-from-scheduler']),
            pinned: Boolean(p.pinned),
          } : {}),
          ...(r ? {
            // A contract of 0 is a contract not on file, as rowsFor reads it.
            contract: contract || null,
            bid_budget: budget,
            cost_to_date: r.actual,
            projected_final_cost: r.projected,
            variance: budget == null ? null : r.variance,
            projected_overrun: budget == null || r.projected == null ? null : r.projected - budget,
            projected_profit: r.profit,
            projected_margin_pct: r.profit != null && contract ? Math.round((r.profit / contract) * 1000) / 10 : null,
            gp_earned_to_date: r.gpEarned,
            percent_complete: r.pctDone == null ? null : Math.round(r.pctDone * 1000) / 10,
            left_to_bill: bill.leftToBill,
            over_contract: bill.overContract,
            // Nothing invoiced is nothing to take a profit or a bonus from
            // yet: both blank, as the Financials tab leaves them.
            net_profit: netProfit,
            bonus_amount: netProfit != null && close.settings ? _finBonusFor(netProfit, invoiced, close.settings) : null,
            man_hours: close.manHours ? (close.manHours.get(id) || 0) : null,
            ot_hours: close.ot ? (close.ot.get(id) || 0) : null,
            home_year: str(p['home-year']) || null,
          } : {}),
        });
      });
    }
    return { rows, unreadable, unreadFigures, jobNames: listedNames(lists), archivedJobs: archived };
  },
};

// ── job_invoices ───────────────────────────────────────────────────────────
//
// What each job billed its owner, invoice by invoice, as the job card's
// Invoices list shows them (Contract & Financials, every job page): each
// line's date (or none), invoice #, amount (a credit is negative), note, and
// whether it is a share of a combined invoice. A job keyed in before invoice
// lines existed carries one figure, Invoiced to Date, which the pages read as
// one line with no date (carried_over). Read with the pages' own readers
// (api/lib/job-invoices.js), so the lines and their total are the card's.

const jobInvoices = {
  key: 'job_invoices',
  label: 'Job invoices',
  about: 'every invoice on every listed job, one row each, as the job card\'s Invoices list shows them — the date it was billed (or none), invoice #, amount (a credit is negative), note, whether it is one job\'s share of a combined invoice, and whether it is the old Invoiced to Date figure carried over as one undated line. These are what each job billed its owner',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  // Level 1 and up (the owner's call: billing, like the contract). The
  // sales level is held below the floor, and told so; the server sends it no
  // invoices (money-redact.js SALES_HIDDEN_JOB_KEYS).
  minTier: 'basic',
  tabs: BILLING_TABS,
  dateField: 'date',
  fields: {
    division:       { type: 'text', label: 'Division' },
    job:            { type: 'text', label: 'Job', jobName: true },
    job_number:     { type: 'text', label: 'Job #' },
    date:           { type: 'date', label: 'Date' },
    invoice_number: { type: 'text', label: 'Invoice #' },
    amount:         { type: 'money', label: 'Amount' },
    note:           { type: 'text', label: 'Note' },
    combined:       { type: 'bool', label: 'Share of a combined invoice' },
    carried_over:   { type: 'bool', label: 'Carried over from Invoiced to Date' },
  },
  defaultColumns: ['job', 'date', 'invoice_number', 'amount', 'note'],
  // A list of one job's invoices carries their total: its Invoiced to Date.
  listTotals: ['amount'],
  limits: [
    'These rows are what each job billed its OWNER, invoice by invoice — the job card\'s Invoices list. Their total for a job is its Invoiced to Date (jobs.invoiced_to_date). A list with the amount column carries it in `totals.amount`, over every row matched (all the listed jobs together when more than one); grouped, it is metric sum of amount.',
    'A job with no rows here has no invoices yet, as its card says ("No invoices yet"). Never say a job\'s billing or invoicing is not tracked or not kept.',
    'A credit is a negative amount and counts as one: a total already nets it off. An amount the card\'s box holds no number for is null (not recorded) and adds nothing, as on the card.',
    'An invoice with no date is its own group (date null, the card\'s "No date" row): it falls outside any date_from/date_to window and in no year, quarter or month. Mention it only in an answer by year or by period, as the card\'s note does.',
    'Invoiced by year, as the card\'s table shows it: group_by date:year with metric sum of amount — the null group is No date, and the groups add up to the job\'s invoiced to date. A year whose invoices net to $0 (a bill and its credit) comes back as a 0 group; the card\'s table leaves such a year out unless it has cost, so leave it out of an answer by year too. At level 3 and admin the card sets each year against Cost: daily_entries metric sum of total_cost for the same job, grouped by date:year (cost by each entry\'s own date); Invoiced minus Cost is the one less the other, year by year.',
    'combined marks one job\'s share of an invoice billed for several jobs: the shares are already split, so each job\'s rows add up to its own part of the bill, and the jobs\' parts add up to the bill. Never add the whole bill to a job.',
    'carried_over marks the old single Invoiced to Date figure of a job keyed in before invoices were listed one by one: one line, no date, no number.',
    'Invoice numbers on purchase orders and their deliveries are what SUPPLIERS billed the company — not this. A question about what a job billed, or what was invoiced on a job, is these rows.',
  ],
  async load(c, scope) {
    const { lists, unreadable, archived } = await readJobListsAndArchive(c, scope);
    const rows = [];
    for (const d of scope.divisions) {
      for (const p of lists.get(d) || []) {
        const job = report.projName(p);
        const job_number = report.projJob(p) || null;
        // Each amount handed on as the number the card counts (or null):
        // never the stored string, which the engine would read more kindly
        // than the page ('$12,500' is 0 there).
        for (const l of jobInv.invoiceRows(p)) rows.push({ division: d, job, job_number, ...l });
      }
    }
    // Every listed job's name: a real job with no invoices gets the empty
    // answer, never a correction to another job's name.
    return { rows, unreadable, jobNames: listedNames(lists), archivedJobs: archived };
  },
};

// ── contract_years ─────────────────────────────────────────────────────────
//
// A job's contract split by year by hand on Turf's card ("Contract by year"):
// each year before the last its part, the last year the rest. Home's
// Completed and In Progress cards count each year's part in that year. Kept
// on the job as p['contract-years'] = { rest: 'YYYY', years: [{ year, amount,
// bid }] }. The readers below are tracker.html's, word for word
// (scripts/test-mathis-job-invoices.js lifts and compares them). Only Turf's
// card has the editor; Paving's and Kiewit's cards draw no such table.

/** The contract and bid budget a split divides, as Home's stages read them:
 *  the revised amount where there is one; the budget, change orders in. */
function _cyrWhole(p) {
  const contract = parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0;
  const _effBidQty = b => (parseFloat(b.quantity)||0) + (b.change_orders||[]).reduce((s,co)=>s+(parseFloat(co.qty_delta)||0),0);
  const bid = (p.bidItems||[]).reduce((s,b) => s + _effBidQty(b) * (parseFloat(b.unit_cost)||0), 0);
  return { contract, bid };
}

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

/** A job's contract by year as its card's table lists it, oldest first, or
 *  [] where it has no split (or one that cannot be read: Home then counts
 *  the contract in the job's one year, as the card says). */
function contractYearsOf(p) {
  if (!p || !p['contract-years']) return [];
  let whole, split;
  try {
    whole = _cyrWhole(p);
    split = _homeContractYears(p, whole.contract, whole.bid);
  } catch { return []; }
  if (!split) return [];
  return Object.keys(split.parts).sort().map(y => ({
    year: y,
    contract: split.parts[y].contract,
    share_pct: whole.contract ? Math.round(split.parts[y].contract / whole.contract * 1000) / 10 : null,
    takes_rest: y === split.rest,
    bid: split.parts[y].bid,
  }));
}

const contractYears = {
  key: 'contract_years',
  label: 'Contract by year',
  about: 'each job\'s contract split by year by hand on its card ("Contract by year"), one row per year: the year, its part of the contract, that part\'s share of the whole, and which year takes the rest — and at level 3 and admin that year\'s part of the bid budget',
  divisions: ['turf'],
  divisionLabel,
  minTier: 'basic',
  tabs: BILLING_TABS,
  fields: {
    division:   { type: 'text', label: 'Division' },
    job:        { type: 'text', label: 'Job', jobName: true },
    job_number: { type: 'text', label: 'Job #' },
    year:       { type: 'text', label: 'Year' },
    contract:   { type: 'money', label: 'Contract part' },
    share_pct:  { type: 'number', label: 'Share',
      noSum: 'share_pct is one year\'s part as a percent of its own job\'s contract, so the shares of different jobs do not add.' },
    takes_rest: { type: 'bool', label: 'Takes the rest' },
    // Each year's bid budget: level 3 and admin, as the server sends a
    // job's split without it below level 3 (money-redact.js redactJob).
    bid:        { type: 'money', label: 'Bid budget part', tabs: MONEY_TABS },
  },
  defaultColumns: ['job', 'year', 'contract', 'share_pct', 'takes_rest'],
  limits: [
    'Home\'s Completed and In Progress cards count each year\'s part of the contract in that year; the job itself still counts in its one year. The year that takes the rest gets whatever the other years leave, so a change to the contract lands there.',
    'A job with no rows here has no split: Home counts its whole contract in the one year it counts the job in — also where the split kept on it cannot be read, as its card then says.',
    'The parts add up to the contract Home splits (the revised amount, else the contract amount, else the contract value). A year before the rest can be keyed above the contract, leaving the rest year below zero; the card flags that.',
  ],
  async load(c, scope) {
    const { lists, unreadable, archived } = await readJobListsAndArchive(c, scope);
    const rows = [];
    for (const d of scope.divisions) {
      for (const p of lists.get(d) || []) {
        const job = report.projName(p);
        const job_number = report.projJob(p) || null;
        for (const y of contractYearsOf(p)) rows.push({ division: d, job, job_number, ...y });
      }
    }
    return { rows, unreadable, jobNames: listedNames(lists), archivedJobs: archived };
  },
};

// ── bid_lines ──────────────────────────────────────────────────────────────

/**
 * A bid line as the page reads it for the bid budget: change orders in its
 * quantity. A quantity or unit cost that was never entered is null here, not
 * 0 — the page's budget total treats a blank as nothing, and so does a sum
 * here (nulls are skipped), but one line's budget shown as $0 would say the
 * line is free rather than unpriced.
 */
/**
 * The bid's "Plan / Day" as the pages read it (_bidPlanRateValue): a finite
 * number of zero or more; anything else — blank, a typo, a negative — is no
 * plan, null.
 */
function planRateOf(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  const s = String(v).trim().replace(/,/g, '');
  if (!s) return null;
  if (!/^\d*\.?\d*(e[+-]?\d+)?$/i.test(s) || !/\d/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** A keyed figure as a number, or null where none was entered: never 0 for a blank. */
function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** A bid line's unit cost, under any of the names the pages have kept it. */
const lineUnitCost = b => numOrNull(b.unit_cost ?? b.unitCost ?? b.bid_item_cost ?? b.bidItemCost);

function bidLinesOf(p) {
  const items = Array.isArray(p.bidItems) ? p.bidItems : [];
  const num = numOrNull;
  return items.filter(b => b && typeof b === 'object').map(b => {
    const cos = Array.isArray(b.change_orders) ? b.change_orders : [];
    const coQty = cos.reduce((s, co) => s + (num(co && co.qty_delta) || 0), 0);
    const qty = num(b.quantity);
    const unitCost = lineUnitCost(b);
    const quantity = qty == null && !coQty ? null : (qty || 0) + coQty;
    return {
      cost_code: str(b.cost_code || b.costCode) || null,
      sub_code: str(b.sub_code || b.subCode) || null,
      description: str(b.description) || null,
      unit: str(b.unit) || null,
      original_quantity: qty,
      change_order_quantity: cos.length ? coQty : null,
      quantity,
      unit_cost: unitCost,
      budget: quantity == null || unitCost == null ? null : quantity * unitCost,
      planned_rate: planRateOf(b.planned_rate),
      status: str(b.status) || 'Active',
      complete: !!(b.is_complete || b.isComplete),
      start_date: str(b.start_date || b.startDate) || null,
      target_date: str(b.target_date || b.targetDate) || null,
    };
  });
}

const bidLines = {
  key: 'bid_lines',
  label: 'Bid lines',
  about: 'every bid line on every listed job: cost code, sub code, description, unit, the bid quantity with change orders included, status and start and target dates — as the Schedule tab shows them, and at level 1 as the Job Summary Report prints the bid items\' schedule — the planned quantity per working day (Plan / Day) at a level that opens the Bid Items view, and at level 3 and admin its unit cost and budget',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  // The Schedule tab (every level of the four job pages; level 1 to look
  // at) shows each line's codes, quantities, status and dates; its Plan /
  // Day is in the Bid Items view (planned_rate's own tabs), and Cost
  // Tracking shows the rest. The Project Dashboard ('info', every
  // level) also carries the Job Summary Report, which prints the bid items'
  // schedule — codes, unit, start and target dates, status and progress —
  // for any job with no Construction Schedule (every Paving job). unit_cost
  // and budget stay on MONEY_TABS, so level 1 and 2 never read them.
  tabs: ['schedule', 'cost', 'info'],
  dateField: 'target_date',
  fields: {
    division:    { type: 'text', label: 'Division' },
    job:         { type: 'text', label: 'Job', jobName: true },
    job_number:  { type: 'text', label: 'Job #' },
    cost_code:   { type: 'text', label: 'Cost code' },
    sub_code:    { type: 'text', label: 'Sub code' },
    description: { type: 'text', label: 'Description' },
    unit:        { type: 'text', label: 'Unit' },
    original_quantity:     { type: 'number', label: 'Bid qty' },
    change_order_quantity: { type: 'number', label: 'CO qty' },
    quantity:    { type: 'number', label: 'Qty (with COs)' },
    unit_cost:   { type: 'price', label: 'Unit cost', tabs: MONEY_TABS,
      noSum: 'unit_cost is a price per unit of each line, and prices do not add. A group\'s budget is sum of budget; its average unit cost is metric ratio budget per quantity (within one unit); avg is only the plain average of the lines\' prices.' },
    budget:      { type: 'money', label: 'Budget', tabs: MONEY_TABS },
    // Shown in the Bid Items view (Turf level 2 up; Paving, Kiewit and Mansio
    // level 3 up) and Cost Tracking, and nowhere else below level 3.
    planned_rate: { type: 'number', label: 'Plan / Day', tabs: BID_VIEW_TABS,
      noSum: 'planned_rate is one line\'s planned quantity per working day, in that line\'s own unit, so the plans of different lines do not add. Set it against daily_entries metric per_day of quantity for the same job, cost_code and sub_code.' },
    status:      { type: 'text', label: 'Status' },
    complete:    { type: 'bool', label: 'Complete' },
    start_date:  { type: 'date', label: 'Start' },
    target_date: { type: 'date', label: 'Target' },
  },
  defaultColumns: ['division', 'job', 'cost_code', 'sub_code', 'description', 'quantity', 'unit', 'unit_cost', 'budget', 'planned_rate', 'status'],
  limits: [
    'quantity already includes change orders (original_quantity + change_order_quantity), as the pages read a line\'s quantity. budget is that quantity times unit_cost — the bid budget, the cost side, not the contract price.',
    'To compare work done against a line, total daily_entries.quantity for the same job, cost_code and sub_code; the unit is the bid line\'s unit.',
    'planned_rate is the bid\'s "Plan / Day": what the line is planned to put down in a working day, in its own unit; null where none was typed (the line is planned from its Start and Target dates instead). Production against it is daily_entries metric per_day of quantity for the same job, cost_code and sub_code — units per day worked. Units per man-hour is a different figure: daily_entries metric ratio quantity per site_hours (hauling hours left out), never quantity per labor_hours. Custom Reporting\'s Planned vs Actual uses a planned_rate only above 0, on a line that has a quantity and is not lump sum (LS).',
    'complete is the Schedule tab\'s own flag on the line. The pages also count a line done when every Construction Schedule task on its sub code is Complete (schedule_tasks), which settles its projected cost in the jobs dataset; a line can be done that way with complete false here.',
    'unit_cost and budget are level 3 and admin only, on Cost Tracking; level 1 and 2 read a line\'s codes, quantities, status and dates — the schedule, as the Schedule tab and the Job Summary Report show it. planned_rate (Plan / Day) is in the Bid Items view, which some job pages open from level 2 and others only from level 3. Where it is refused, say their level does not include it, never that the line has no plan. Where excludedDivisions says so, say the user\'s level does not include it there — never that the line is unpriced.',
  ],
  async load(c, scope) {
    const { lists, unreadable, archived } = await readJobListsAndArchive(c, scope);
    const rows = [];
    for (const d of scope.divisions) {
      for (const p of lists.get(d) || []) {
        const job = report.projName(p);
        const job_number = report.projJob(p) || null;
        for (const b of bidLinesOf(p)) rows.push({ division: d, job, job_number, ...b });
      }
    }
    return { rows, unreadable, jobNames: listedNames(lists), archivedJobs: archived };
  },
};

// ── change_orders ──────────────────────────────────────────────────────────
//
// Two different things share the name on the job pages (paving.html's own
// note above contractCOs says so):
//   • a bid line's change orders — bidItems[i].change_orders[], each
//     { id, date, qty_delta, note } — move that line's QUANTITY. Every job
//     division keeps them (tracker.html, paving.html, kiewit-pinetree.html,
//     kiewit-mansio.html showCOModal / _addCO), listed in the order added;
//   • a job's contract change orders — p['contract-cos'][], each
//     { id, date, number, amount, note } — move its CONTRACT. Only Paving's
//     page keeps them (showContractCOModal / _addContractCO), and only its
//     contract counts them (report.tierContract).
// Neither carries a status, an approval or who entered it.

// The divisions whose page keeps contract change orders on a job.
const CONTRACT_CO_DIVISIONS = new Set(['paving']);

/**
 * A change order's number, normalised so the ways people write one agree:
 * "CO-010", "#10", "No. 10", "C.O. 10" and "10" are all "10". It is the first
 * run of digits without its leading zeros, keeping a ".n" or a single letter
 * straight after it ("10.1", "10A"). Null where the text carries no digit.
 */
function coNumber(v) {
  const s = str(v);
  if (!s) return null;
  const m = /(\d+)(\.\d+|[a-z](?![a-z]))?/i.exec(s);
  if (!m) return null;
  return m[1].replace(/^0+(?=\d)/, '') + (m[2] ? m[2].toUpperCase() : '');
}

// An explicit change-order marker in free text, and the number after it:
// "CO #10", "CO-010", "C.O. 10", "PCO 3", "Change Order 10", "change order
// no. 10". A bare "#10" is not one — a note can number anything — and nor
// is "CO2", which is carbon dioxide. Groups: 1 the marker word, 2 a "#",
// "no." or "number" after it, 3 a separator, 4 the number.
const CO_MARKER = /(?:^|[^a-z0-9])(change\s*order|c\s*\.\s*o\s*\.?|p?co(?!2(?![0-9a-z.])))\s*(#|no\b\.?|number\b)?\s*([-:#.])?\s*(\d+(?:\.\d+)?[a-z]?)(?![a-z0-9])/gi;

/**
 * The change-order number a note names explicitly, normalised; null for none.
 * "Co" or "co" written as a word is as often a company ("Smith Co. 5 extra
 * loads", "ABC Co 12 tons"), so it counts only with a "#", "-" or "no."
 * after it ("co #10", "co-10", "co no. 10"); the capitals "CO 10" and
 * "PCO 3", "C.O." and "change order" count as they stand. A skipped one does
 * not hide a real marker later in the note.
 */
function coMarkerIn(text) {
  for (const m of str(text).matchAll(CO_MARKER)) {
    const word = m[1];
    if (/^p?co$/i.test(word) && word !== word.toUpperCase() && !m[2] && m[3] !== '-' && m[3] !== '#') continue;
    return coNumber(m[4]);
  }
  return null;
}

/**
 * Every change order on one job, as its page lists them: the contract change
 * orders (where the division keeps them) in their list's order, then each
 * bid line's quantity change orders in the order the lines and their lists
 * have them. `seq` is the place in its own list, 1 first.
 */
function changeOrdersOf(division, p) {
  const out = [];
  const isObj = x => x && typeof x === 'object';
  const blankLine = { cost_code: null, sub_code: null, line_description: null, unit: null };
  if (CONTRACT_CO_DIVISIONS.has(division)) {
    const cos = (Array.isArray(p['contract-cos']) ? p['contract-cos'] : []).filter(isObj);
    cos.forEach((co, i) => {
      const number = str(co.number) || null;
      out.push({
        kind: 'Contract',
        number,
        co_no: coNumber(number) || (number ? null : coMarkerIn(co.note)),
        seq: i + 1,
        date: str(co.date) || null,
        description: str(co.note) || null,
        ...blankLine,
        qty_change: null,
        amount: numOrNull(co.amount),
        line_unit_cost: null,
        bid_cost_change: null,
      });
    });
  }
  const items = (Array.isArray(p.bidItems) ? p.bidItems : []).filter(isObj);
  for (const b of items) {
    const cos = (Array.isArray(b.change_orders) ? b.change_orders : []).filter(isObj);
    if (!cos.length) continue;
    const unitCost = lineUnitCost(b);
    const line = {
      cost_code: str(b.cost_code || b.costCode) || null,
      sub_code: str(b.sub_code || b.subCode) || null,
      line_description: str(b.description) || null,
      unit: str(b.unit) || null,
    };
    cos.forEach((co, i) => {
      const qty = numOrNull(co.qty_delta);
      out.push({
        kind: 'Quantity',
        number: null,
        co_no: coMarkerIn(co.note),
        seq: i + 1,
        date: str(co.date) || null,
        description: str(co.note) || null,
        ...line,
        qty_change: qty,
        amount: null,
        line_unit_cost: unitCost,
        bid_cost_change: qty == null || unitCost == null ? null : qty * unitCost,
      });
    });
  }
  return out;
}

const changeOrders = {
  key: 'change_orders',
  label: 'Change orders',
  about: 'every change order on every listed job, one row each: contract change orders, which move the job\'s contract (CO number, date, amount and description), and bid-line quantity change orders, which move one bid line\'s quantity (date, the line\'s cost code, sub code, description and unit, the quantity change and its note) — and at level 3 and admin the line\'s unit cost and what the change does to the bid budget',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  // A bid line's change orders are part of its quantity, on the Schedule
  // tab, Cost Tracking and the Project Dashboard's Job Summary Report, as
  // bid_lines' change_order_quantity is; a contract change order's amount
  // is part of the contract, which is wherever the contract is.
  tabs: ['schedule', 'cost', 'info'],
  dateField: 'date',
  fields: {
    division:    { type: 'text', label: 'Division' },
    job:         { type: 'text', label: 'Job', jobName: true },
    job_number:  { type: 'text', label: 'Job #' },
    kind:        { type: 'text', label: 'Kind' },
    number:      { type: 'text', label: 'CO #' },
    co_no:       { type: 'text', label: 'CO no.' },
    seq:         { type: 'number', label: 'Place in list',
      noSum: 'seq is a change order\'s place in its own list, and places do not add. To count change orders use metric count.' },
    date:        { type: 'date', label: 'Date' },
    description: { type: 'text', label: 'Description' },
    // A quantity change order's own figures: shown in the Bid Items view and
    // Cost Tracking only (the Schedule shows a line's net change, which is
    // bid_lines' change_order_quantity).
    cost_code:   { type: 'text', label: 'Cost code', tabs: BID_VIEW_TABS },
    sub_code:    { type: 'text', label: 'Sub code', tabs: BID_VIEW_TABS },
    line_description: { type: 'text', label: 'Bid line', tabs: BID_VIEW_TABS },
    unit:        { type: 'text', label: 'Unit', tabs: BID_VIEW_TABS },
    qty_change:  { type: 'number', label: 'Qty change', tabs: BID_VIEW_TABS },
    amount:      { type: 'money', label: 'Amount', tabs: ['info', 'cost', 'financials'] },
    line_unit_cost: { type: 'price', label: 'Line unit cost', tabs: MONEY_TABS,
      noSum: 'line_unit_cost is the bid line\'s price per unit, and prices do not add. What the changes add to the bid budget is sum of bid_cost_change.' },
    bid_cost_change: { type: 'money', label: 'Bid budget change', tabs: MONEY_TABS },
  },
  defaultColumns: ['job', 'kind', 'number', 'date', 'cost_code', 'sub_code', 'description', 'qty_change', 'unit', 'amount'],
  // Quantity change orders are rows only where the Bid Items view or Cost
  // Tracking is open (load, below), which two logins of one level can
  // differ on (Turf level 1 and level 2): recorded with the answer as a
  // tab key for each division read where they were open (../mathis-share.js).
  askerShaped: true,
  shapedBy: (authz, divisions) => (divisions || [])
    .filter(d => ctx.tabVisible(authz, d, BID_VIEW_TABS))
    .map(d => ({ key: `tab:${d}:bid|cost` })),
  limits: [
    'Two kinds of change order are kept. kind "Contract" moves the job\'s CONTRACT, what the owner is billed, by amount. kind "Quantity" moves ONE bid line\'s QUANTITY by qty_change, in that line\'s unit; cost_code, sub_code, line_description and unit say which line.',
    'amount is already inside the job\'s contract (jobs.contract), and qty_change is already inside the bid line\'s quantity (bid_lines.quantity and change_order_quantity). Never add either to those figures again.',
    'Only contract change orders carry a number as typed (number). co_no is a number normalised — "CO-010", "#10", "No. 10" and "C.O. 10" are all co_no "10"; a quantity change order has a co_no only where its note names one ("CO #10", "Change Order 10"). "Change order #10" means co_no eq "10". Where no change order of that job has it, say so and list the job\'s change orders by date. Never take the tenth change order in a list (seq 10) for #10: seq is only a place in a list, not a number.',
    'To answer about one change order, filter on its job and co_no and show that change order\'s own columns — not the job\'s other change orders or its figures.',
    'No status, approval or author is kept for a change order: none is pending or approved here. description is free text, typed with it.',
    'A division that keeps no contract change orders has no Contract rows. That does not mean its jobs\' contracts never changed — say the record does not keep them there, never that there were none.',
    'line_unit_cost and bid_cost_change (qty_change × the line\'s unit cost: what the change adds to the bid budget) are level 3 and admin only, as the bid budget is. amount is given wherever the contract is.',
    'date_from/date_to select change orders by the date typed on them; one with no date falls outside any window.',
    'Quantity change orders, one by one, are shown only in the Bid Items view and Cost Tracking. A login whose level opens neither gets the Contract change orders only, and no Quantity rows: say a line\'s quantity change orders are not shown at their level, never that there are none. A line\'s net change is bid_lines\' change_order_quantity, which the Schedule shows.',
  ],
  async load(c, scope) {
    const { lists, unreadable, archived } = await readJobListsAndArchive(c, scope);
    const rows = [];
    // A row cannot be gated by field: a division whose level opens neither
    // the Bid Items view nor Cost Tracking gets no Quantity rows at all. They
    // are handed to the engine as held back, with the reason, so an answer
    // they could have been in names the division as left out — never reads
    // as the job having no change orders. Only which job has them is kept on
    // them (the Schedule shows a line's net change, so that much is open):
    // never their dates, numbers or notes, which only the Bid Items view
    // shows.
    const withheld = [];
    const withheldReason = {};
    for (const d of scope.divisions) {
      const quantities = ctx.tabVisible(c.authz, d, BID_VIEW_TABS);
      if (!quantities) {
        withheldReason[d] = ctx.tabReason(c.authz, d, 'Quantity change orders, one by one,', BID_VIEW_TABS, true)
          + ', so none of them is in these rows';
      }
      for (const p of lists.get(d) || []) {
        const job = report.projName(p);
        const job_number = report.projJob(p) || null;
        for (const co of changeOrdersOf(d, p)) {
          if (co.kind === 'Quantity' && !quantities) {
            withheld.push({ division: d, job, job_number, kind: co.kind });
            continue;
          }
          rows.push({ division: d, job, job_number, ...co });
        }
      }
    }
    return { rows, unreadable, withheld, withheldReason, jobNames: listedNames(lists), archivedJobs: archived };
  },
};

// ── daily_entries ──────────────────────────────────────────────────────────

const dailyEntries = {
  key: 'daily_entries',
  label: 'Daily entries',
  about: 'every daily entry booked to a listed job — the date, job, cost code and sub code, who worked it (employee) and as what (job class), the quantity put in place, labor hours and the site hours production rates divide by (labor less hauling), equipment hours, crew size, equipment and material; who worked a job and how many hours is this dataset, grouped by employee with metric sum of labor_hours. At level 3 and admin also each entry\'s pay rate and what it cost (labor, equipment, material and total, costed exactly as the job\'s Actual Cost is)',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  // Daily Entry (every level but sales, on a phone) and the Schedule tab's
  // production show these; what an entry cost is Cost Tracking's.
  tabs: ['mob-entry', 'schedule', 'cost'],
  dateField: 'date',
  // A row's job and job number are its job's (load: names), so a filter on
  // them narrows the read to the jobs it can match (engine.js jobsWantedFor).
  jobFields: ['job', 'job_number'],
  fields: {
    date:        { type: 'date', label: 'Date' },
    division:    { type: 'text', label: 'Division' },
    job:         { type: 'text', label: 'Job', jobName: true },
    job_number:  { type: 'text', label: 'Job #' },
    cost_code:   { type: 'text', label: 'Cost code' },
    sub_code:    { type: 'text', label: 'Sub code' },
    field_type:  { type: 'text', label: 'Type' },
    quantity:    { type: 'number', label: 'Quantity',
      notPer: { labor_hours: 'labor_hours keeps the drivers\' hauling hours, which Cost Tracking leaves out of units per man-hour, so a rate over it reads lower than the page shows. Units per man-hour is metric ratio quantity per site_hours (labor less hauling).' } },
    labor_hours: { type: 'number', label: 'Labor hours',
      notPer: { quantity: 'labor_hours keeps the drivers\' hauling hours, which Cost Tracking leaves out of its man-hour rates. Man-hours per unit is metric ratio site_hours per quantity (labor less hauling).' } },
    site_hours:  { type: 'number', label: 'Site hours (no hauling)',
      rateNeedsPositive: 'where correction rows leave a group\'s site hours at zero or below, Cost Tracking shows no units per man-hour (—), so neither does a ratio over them.' },
    crew_size:   { type: 'number', label: 'Crew' },
    equipment:   { type: 'text', label: 'Equipment' },
    equip_hours: { type: 'number', label: 'Equipment hours' },
    equip_min_hours: { type: 'number', label: 'Hours added by the 4-hour minimum' },
    material:    { type: 'text', label: 'Material' },
    supplier:    { type: 'text', label: 'Supplier' },
    po_number:   { type: 'text', label: 'PO #' },
    units_purchased: { type: 'number', label: 'Units bought' },
    // Who worked, and as what: Daily Tracking and Daily Entry, level 1 and up.
    employee:    { type: 'text', need: 'basic', label: 'Employee', tabs: DAILY_PEOPLE_TABS },
    job_class:   { type: 'text', need: 'basic', label: 'Job class', tabs: DAILY_PEOPLE_TABS },
    // What they were paid and what the entry cost: level 3 and admin.
    rate:        { type: 'price', need: 'full', label: 'Rate', tabs: MONEY_TABS,
      noSum: 'rate is an hourly pay rate, and rates do not add. A rate weighted by hours is metric ratio labor_cost per labor_hours; avg is only the plain average of the entries\' rates.' },
    labor_cost:  { type: 'money', need: 'full', label: 'Labor cost', tabs: MONEY_TABS },
    equip_cost:  { type: 'money', need: 'full', label: 'Equipment cost', tabs: MONEY_TABS },
    material_cost: { type: 'money', need: 'full', label: 'Material cost', tabs: MONEY_TABS },
    total_cost:  { type: 'money', need: 'full', label: 'Total cost', tabs: MONEY_TABS },
  },
  defaultColumns: ['date', 'division', 'job', 'cost_code', 'sub_code', 'quantity', 'labor_hours', 'crew_size', 'equipment', 'equip_hours', 'employee', 'total_cost'],
  limits: [
    'An archived job\'s entries are not here: it is off the job list. Cost Tracking\'s per-code rates still count them, so a per-code figure there can be more than these rows add up to; archived_jobs has each archived job\'s entries and their cost.',
    'Units per man-hour, as Cost Tracking works it, is total quantity over total site_hours: metric ratio quantity per site_hours — NEVER quantity per labor_hours. site_hours is labor_hours less the hours on hauling rows (field_type "Haul — On Site" or "Haul — To/From Site"): a driver\'s hours were worked and paid, and labor_hours and Labor Hours on the page keep them, but they are not men on the work, so the page leaves them out of the rate. A hauling row has site_hours null, and so does a row with no labor hours. Where a group\'s site_hours total is zero or below the page shows no rate (—), and the ratio comes back null there too. A ratio of quantity per labor_hours (or labor_hours per quantity) is refused.',
    'Units per day is metric per_day of quantity: total quantity over the days with entries. That is the figure a bid line\'s planned_rate (bid_lines, the bid\'s Plan / Day) is set against — compare the two for the same job, cost_code and sub_code, where the line has a planned_rate. Group by job, cost_code and sub_code (Cost Tracking\'s rows are a sub code across all jobs, and each job under it) so different units are never added together — a ton and a square foot do not sum.',
    'quantity is what was put in place on that entry, in the unit of the bid line with the same cost and sub code. Many entries (equipment, material, other crew members) carry no quantity; that is normal, not missing work.',
    'total_cost is what the entry adds to the job\'s Actual Cost: an imported total where one was keyed in, else labor hours × rate, plus equipment (an imported equipment total, else hours × its rate), plus material. Labor, equipment and material cost add up to total_cost only on entries with no imported total.',
    // Kiewit's 4-hour minimum, said only to those who see what an entry
    // cost there, naming only that division, and only on a read of it.
    ...['kiewit', 'mansio'].map(d => ({ payIn: d, onlyIn: d, text: `${divisionLabel(d)} charges a machine at least 4 hours a day (the owner's rule): a machine's hours on all of its jobs that day are added up, and a day under 4 is topped up to 4 on one entry — the one with the most hours on the job that ran it most. That entry's equip_min_hours are the hours added, and its equip_cost and total_cost include them at its own rate; equip_hours stays the hours the machine ran. Pickups (their hours are the drive to the site and back), truck tickets' rows, payroll hauls and payroll rows naming a Tri-Axle or Lowboy have no minimum.` })),
    'Cost booked in a period is the sum of total_cost over entries dated in it. That is NOT projected profit or projected cost — those come from get_division_figures or the jobs dataset, which apply the page\'s projection.',
    'rate and every cost field (labor_cost, equip_cost, material_cost, total_cost) are level 3 and admin only: a pay rate and what a daily entry cost are not given below level 3 (the owner\'s decision for level 1 and 2). employee and job_class are given from level 1 up, as Daily Tracking shows them: who worked a job and how many hours is group_by employee (and job_class) with metric sum of labor_hours, never with a rate or a cost.',
  ],
  async load(c, scope) {
    const { lists, unreadable, archived } = await readJobListsAndArchive(c, scope);
    const names = new Map();
    for (const [, list] of lists) {
      for (const p of list) names.set(String(p.id), { job: report.projName(p), job_number: report.projJob(p) || null });
    }
    const divisions = scope.divisions.filter(d => lists.has(d));
    const jobNames = listedNames(lists);
    // One-job reads (engine.js jobsWantedFor): a job whose own name and
    // number fail the query's job filters has no row in the answer, so its
    // id is left out of the read — and out of the row ceiling below, which
    // a company's other jobs could otherwise fill before this job's older
    // entries. The test is handed exactly what each of the job's rows
    // carries (names, as the rows below take it).
    const wanted = typeof scope.jobsWanted === 'function' ? scope.jobsWanted(jobNames) : null;
    const ids = wanted ? [...names.keys()].filter(id => wanted(names.get(id))) : [...names.keys()];
    if (!ids.length || !divisions.length) return { rows: [], unreadable, jobNames, archivedJobs: archived };

    const from = scope.from || null;
    const to = scope.to || null;
    const cap = DAILY_ROW_CAP + 1;
    // Fixed text; every value a parameter. The cost expressions are
    // buildFinancials' (api/executive/report.js), which is itself a port of
    // the page's dailyRowCost/calcDaily — written out once more here only
    // because this read returns them per entry rather than summed. A Kiewit
    // 4-hour minimum's top-up is in the equipment and total cost of the
    // entry that carries it (daily_equip_minimum), its hours as
    // equip_min_hours.
    const raw = await c.sql`
      SELECT date::text AS date, division, project_id, cost_code, sub_code, field_type,
             quantity::float8 AS quantity, labor_hours::float8 AS labor_hours,
             num_laborers::float8 AS crew_size, equipment, equip_hours::float8 AS equip_hours,
             material, supplier, po_num, units_purchased::float8 AS units_purchased,
             employee, job_class, rate::float8 AS rate,
             (COALESCE(labor_hours, 0) * COALESCE(rate, 0))::float8 AS labor_cost,
             (COALESCE(NULLIF(equip_total_override, 0),
                       COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))
              + COALESCE(dem.dem_min_hours, 0) * COALESCE(equip_unit_cost, 0))::float8 AS equip_cost,
             COALESCE(dem.dem_min_hours, 0)::float8 AS equip_min_hours,
             COALESCE(material_cost, 0)::float8 AS material_cost,
             (CASE WHEN total_cost_override > 0 THEN total_cost_override ELSE
                COALESCE(labor_hours, 0) * COALESCE(rate, 0)
                + COALESCE(NULLIF(equip_total_override, 0),
                           COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))
                + COALESCE(material_cost, 0)
              END
              + COALESCE(dem.dem_min_hours, 0) * COALESCE(equip_unit_cost, 0))::float8 AS total_cost
        FROM daily_tracking
        LEFT JOIN daily_equip_minimum dem
               ON dem.dem_row_id = daily_tracking.row_id AND dem.dem_company_code = daily_tracking.company_code
              AND dem.dem_division = daily_tracking.division
       WHERE company_code = ${c.companyCode}
         AND division = ANY(${divisions})
         AND project_id = ANY(${ids})
         AND (${from}::date IS NULL OR date >= ${from}::date)
         AND (${to}::date IS NULL OR date <= ${to}::date)
       ORDER BY date DESC, id DESC
       LIMIT ${cap}
    `;
    const capped = raw.length > DAILY_ROW_CAP;
    const rows = (capped ? raw.slice(0, DAILY_ROW_CAP) : raw).map(r => {
      const j = names.get(String(r.project_id)) || { job: null, job_number: null };
      const zeroToNull = v => (v == null || Number(v) === 0 ? null : v);
      const labor = zeroToNull(r.labor_hours);
      return {
        date: r.date,
        division: r.division,
        job: j.job,
        job_number: j.job_number,
        cost_code: r.cost_code,
        sub_code: r.sub_code,
        field_type: r.field_type,
        // A zero on an entry that did not record the thing is "not recorded",
        // not "none": quantities, hours and crew are zero by column default.
        quantity: zeroToNull(r.quantity),
        labor_hours: labor,
        // The pages' rowHaulHours: every labor hour on a hauling row is a
        // hauling hour, so such a row has no site hours at all; on any other
        // row the site hours are its labor hours. Summed, that is the page's
        // labor_hours − haul_hours.
        site_hours: isHaulRow(r.field_type) ? null : labor,
        crew_size: zeroToNull(r.crew_size),
        equipment: r.equipment,
        equip_hours: zeroToNull(r.equip_hours),
        equip_min_hours: zeroToNull(r.equip_min_hours),
        material: r.material,
        supplier: r.supplier,
        po_number: r.po_num,
        units_purchased: zeroToNull(r.units_purchased),
        employee: r.employee,
        job_class: r.job_class,
        rate: zeroToNull(r.rate),
        labor_cost: r.labor_cost,
        equip_cost: r.equip_cost,
        material_cost: r.material_cost,
        total_cost: r.total_cost,
      };
    });
    return { rows, capped, unreadable, jobNames, archivedJobs: archived };
  },
};

// ── archived_jobs ──────────────────────────────────────────────────────────
//
// Turf's Archive Job takes a job off the job list — Home, Financials, the
// schedules and every other job read here — and keeps its record, its bid and
// its daily entries, so its rates still count in Cost Tracking. The Jobs tab
// lists them under "Archived jobs" (tracker.html _projArchiveHTML): name,
// job #, status, client, when and by whom it was archived, and its entries
// (their cost to those who see job cost). The page reads them from the job
// index's `archived` ids and any listed job whose record is marked archived
// (loadProjects); so does this. Turf's alone: no other page archives a job.

const ARCHIVE_DIVISIONS = ['turf'];

/** Turf's archived jobs, as the Jobs tab reads them. Throws where it fails. */
async function readArchivedJobs(c, d) {
  const keys = report.PROJECT_KEYS[d];
  if (!keys || !ARCHIVE_DIVISIONS.includes(d)) return [];
  const idxRow = await c.sql`SELECT value FROM app_data WHERE key = ${`${c.companyCode}:${keys.index}`}`;
  const idx = idxRow[0] && idxRow[0].value;
  const listed = Array.isArray(idx) ? idx : (idx && Array.isArray(idx.ids) ? idx.ids : []);
  const archived = idx && typeof idx === 'object' && !Array.isArray(idx) && Array.isArray(idx.archived) ? idx.archived : [];
  const ids = [...new Set([...listed, ...archived].filter(Boolean).map(String))];
  if (!ids.length) return [];
  // Only the records marked archived come back: a listed job's record is
  // never fetched twice over just to be put down again.
  const rows = await c.sql`SELECT key, value FROM app_data WHERE key = ANY(${ids.map(id => `${c.companyCode}:${keys.prefix}${id}`)}) AND value->'archived' = 'true'::jsonb`;
  return rows.map(r => r.value).filter(v => v && typeof v === 'object' && !Array.isArray(v) && v.archived === true && v.id != null);
}

/** Each archived job's daily entries: how many, and what they cost (costed as daily_entries does). Throws where it fails. */
async function readArchivedEntries(c, d, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await c.sql`
    SELECT project_id, COUNT(*)::int AS entries,
           SUM(CASE WHEN total_cost_override > 0 THEN total_cost_override ELSE
                 COALESCE(labor_hours, 0) * COALESCE(rate, 0)
                 + COALESCE(NULLIF(equip_total_override, 0),
                            COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))
                 + COALESCE(material_cost, 0)
               END)::float8 AS cost
      FROM daily_tracking
     WHERE company_code = ${c.companyCode}
       AND division = ${d}
       AND project_id = ANY(${ids})
     GROUP BY project_id
  `;
  for (const r of rows) out.set(String(r.project_id), { entries: Number(r.entries) || 0, cost: r.cost == null ? null : Number(r.cost) });
  return out;
}

const archivedJobs = {
  key: 'archived_jobs',
  label: 'Archived jobs',
  about: 'the jobs archived off the job list, as the Jobs tab lists them under Archived jobs — name, job #, status, client, the day it was archived and by whom, how many daily entries it keeps, and (level 3 and admin) what those entries cost. An archived job is off the job list, Home and Financials; its bid and daily entries are kept, and still count in Cost Tracking',
  divisions: ARCHIVE_DIVISIONS,
  divisionLabel,
  // The Jobs tab's list, open to level 1 and up; what the entries cost is
  // shown only to those who see job cost.
  minTier: 'basic',
  tabs: ['info'],
  dateField: 'archived_on',
  fields: {
    division:    { type: 'text', label: 'Division' },
    job:         { type: 'text', label: 'Job', jobName: true },
    job_number:  { type: 'text', label: 'Job #' },
    status:      { type: 'text', label: 'Status' },
    client:      { type: 'text', label: 'Client' },
    archived_on: { type: 'date', label: 'Archived' },
    archived_by: { type: 'text', label: 'Archived by' },
    entries:     { type: 'number', label: 'Daily entries' },
    cost:        { type: 'money', need: 'full', tabs: MONEY_TABS, label: 'Cost of its entries' },
  },
  defaultColumns: ['job', 'job_number', 'status', 'client', 'archived_on', 'archived_by', 'entries'],
  limits: [
    'These jobs are OFF the job list: no other job read (jobs, job_invoices, daily_entries and the rest) and no division total includes them. Never add them to those figures. Their bids and daily entries are kept, so Cost Tracking\'s per-code rates still count them.',
    'entries is every daily entry the job keeps (the tab may say "last 90 days" until it has read them all); cost is what they cost, costed as each entry\'s total is. A job whose entries could not be read is named in unreadable, its entries and cost null — never 0.',
    'Restoring a job puts it back on the job list; deleting one for good takes its record. Both are done on the Jobs tab, by those who may delete a job.',
  ],
  async load(c, scope) {
    const rows = [];
    const unreadable = [];
    const names = [];
    const wantEntries = !scope.fields || scope.fields.includes('entries') || scope.fields.includes('cost');
    // Every division's reads at the same time (R2); put together in division
    // order, as before.
    const read = await Promise.all(scope.divisions.map(async d => {
      let list;
      try { list = await deps.readArchived(c, d); }
      catch (err) {
        console.error(`[mathis-data] archived jobs ${d} failed:`, err.message);
        return { d, failed: true };
      }
      let entries = null, entriesFailed = false;
      if (wantEntries && list.length) {
        try { entries = await deps.readArchivedEntries(c, d, list.map(p => String(p.id))); }
        catch (err) {
          console.error(`[mathis-data] archived jobs' entries ${d} failed:`, err.message);
          entriesFailed = true;
        }
      }
      return { d, list, entries, entriesFailed };
    }));
    for (const { d, failed, list, entries, entriesFailed } of read) {
      if (failed) { unreadable.push(d); continue; }
      if (entriesFailed) unreadable.push(`${divisionLabel(d)}'s archived jobs' daily entries`);
      for (const p of list) {
        const e = entries ? (entries.get(String(p.id)) || { entries: 0, cost: null }) : null;
        const job = report.projName(p);
        names.push(job);
        rows.push({
          division: d,
          job,
          job_number: report.projJob(p) || null,
          status: str(p.status) || null,
          client: str(p.client) || null,
          archived_on: typeof p.archivedAt === 'string' && engine.calendarDay(p.archivedAt) ? engine.calendarDay(p.archivedAt) : null,
          archived_by: str(p.archivedBy) || null,
          entries: e ? e.entries : null,
          cost: e ? (e.entries ? e.cost : 0) : null,
        });
      }
    }
    return { rows, unreadable, jobNames: names };
  },
};

// ── infill_entries ─────────────────────────────────────────────────────────
//
// Turf's Infill Inventory tab: every entry, as its table lists it. An entry
// with a job is bags used on that job; one without is bags produced (and its
// poundage), as the tab's stock cards count them (tracker.html invByType,
// report.js buildRubberInventory). Level 3 and admin only: the owner keeps
// rubber inventory there, and no level 1 or 2 tab list opens it.

/** A figure the tab reads with parseFloat, or null where none was entered. */
function pfOrNull(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

async function readInfillEntries(c) {
  const rows = await c.sql`SELECT value FROM app_data WHERE key = ${`${c.companyCode}:fct_inventory`}`;
  const v = rows[0] && rows[0].value;
  return Array.isArray(v) ? v.filter(e => e && typeof e === 'object' && !Array.isArray(e)) : [];
}

const PRICE_SUM = what => `${what} is a per-unit figure, and those do not add. Use sum of the entries' own totals, or a ratio of two sums.`;

const infillEntries = {
  key: 'infill_entries',
  label: 'Infill inventory entries',
  about: 'every entry on the Infill Inventory tab — inv #, date, the job the bags went to (none for bags produced), rubber type, bags and their poundage, the material bought (supplier, PO #, units and unit cost), who ran it (employee, job class, rate and hours) and the equipment (its hours and unit cost)',
  divisions: ['turf'],
  divisionLabel,
  minTier: 'full',
  tabs: ['inventory'],
  dateField: 'date',
  fields: {
    division:        { type: 'text', label: 'Division' },
    inv_number:      { type: 'text', label: 'INV #' },
    date:            { type: 'date', label: 'Date' },
    job:             { type: 'text', label: 'Job', jobName: true },
    job_number:      { type: 'text', label: 'Job #' },
    on_job:          { type: 'bool', label: 'Used on a job' },
    rubber_type:     { type: 'text', label: 'Rubber type' },
    bags:            { type: 'number', label: 'Bags' },
    poundage:        { type: 'number', label: 'Total poundage' },
    material:        { type: 'text', label: 'Material' },
    supplier:        { type: 'text', label: 'Supplier' },
    po_number:       { type: 'text', label: 'PO #' },
    units:           { type: 'number', label: 'Units purchased' },
    unit_cost:       { type: 'price', label: 'Unit cost', noSum: PRICE_SUM('unit_cost') },
    employee:        { type: 'text', label: 'Employee' },
    job_class:       { type: 'text', label: 'Job class' },
    rate:            { type: 'price', label: 'Rate', noSum: PRICE_SUM('rate') },
    hours:           { type: 'number', label: 'Hours' },
    equipment:       { type: 'text', label: 'Equipment' },
    equip_hours:     { type: 'number', label: 'Equipment hours' },
    equip_unit_cost: { type: 'price', label: 'Equipment unit cost', noSum: PRICE_SUM('equip_unit_cost') },
  },
  defaultColumns: ['inv_number', 'date', 'job', 'rubber_type', 'bags', 'poundage', 'employee', 'hours', 'equipment', 'equip_hours'],
  limits: [
    'An entry with a job (on_job true) is bags USED on that job; one without is bags PRODUCED, with their poundage. In stock for a rubber type is bags produced less bags used, as the tab\'s cards count it: filter on_job and group by rubber_type.',
    'A blank figure was not entered; it is not zero. Bags and poundage are the tab\'s own; never add bags across rubber types as one stock.',
    'An entry on a job also writes a row to that job\'s Daily Tracking, so its cost is already in the job\'s cost: never add these figures to jobs or daily_entries.',
  ],
  async load(c, scope) {
    if (!scope.divisions.includes('turf')) return { rows: [], unreadable: [] };
    let entries;
    try { entries = await deps.readInfill(c); }
    catch (err) {
      console.error('[mathis-data] infill inventory failed:', err.message);
      return { rows: [], unreadable: ['turf'] };
    }
    // The job each entry went to, by its id, from the job list (an entry on a
    // job no longer listed keeps its job's id, and no name). A job list that
    // could not be read leaves every entry's job unknown, and says so: the
    // entries are all here, but no answer by job can be given from them, and
    // no job name is checked against a list that was not read.
    const { lists, unreadable: listUnread } = await readJobLists(c, ['turf']);
    const listRead = !listUnread.length && lists.has('turf');
    const byId = new Map((lists.get('turf') || []).map(p => [String(p.id), p]));
    const rows = [];
    for (const e of entries) {
      const pid = e.project_id ? String(e.project_id) : '';
      const p = pid ? byId.get(pid) : null;
      const date = typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(e.date) ? e.date.slice(0, 10) : null;
      if ((scope.from && (!date || date < scope.from)) || (scope.to && (!date || date > scope.to))) continue;
      rows.push({
        division: 'turf',
        inv_number: str(e.inv_number) || null,
        date,
        job: p ? report.projName(p) : null,
        job_number: p ? (report.projJob(p) || null) : null,
        on_job: Boolean(pid),
        rubber_type: str(e.rubber_type) || null,
        bags: pfOrNull(e.bags_produced),
        poundage: pfOrNull(e.total_poundage),
        material: str(e.material) || null,
        supplier: str(e.supplier) || null,
        po_number: str(e.po_num) || null,
        units: pfOrNull(e.units_purchased),
        unit_cost: pfOrNull(e.unit_cost),
        employee: str(e.employee) || null,
        job_class: str(e.job_class) || null,
        rate: pfOrNull(e.rate),
        hours: pfOrNull(e.hours),
        equipment: str(e.equipment) || null,
        equip_hours: pfOrNull(e.equip_hours),
        equip_unit_cost: pfOrNull(e.equip_unit_cost),
      });
    }
    if (!listRead) {
      return { rows, unreadable: [], unreadFigures: [`${divisionLabel('turf')}'s job list (which job each entry went to)`] };
    }
    return { rows, unreadable: [], jobNames: listedNames(lists) };
  },
};

// Level 3 and admin, every field of it.
for (const f of Object.values(infillEntries.fields)) f.need = 'full';

module.exports = {
  datasets: [jobs, jobInvoices, contractYears, bidLines, changeOrders, dailyEntries, archivedJobs, infillEntries],
  JOB_DIVISIONS,
  DAILY_ROW_CAP,
  divisionLabel,
  bidLinesOf,
  changeOrdersOf,
  coNumber,
  coMarkerIn,
  contractOf,
  withContract,
  planRateOf,
  isHaulRow,
  readJobLists,
  listedNames,
  contractBoxes,
  contractYearsOf,
  _cyrWhole,
  _homeContractYears,
  _finCleanBonus,
  _finBonusFor,
  _finIsTravel,
  FIN_SETTINGS_KEYS,
  BILLING_TABS,
  readArchivedJobs,
  _deps: deps,
};
