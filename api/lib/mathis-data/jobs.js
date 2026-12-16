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

// Job money is Cost Tracking's and Financials', which no job page opens below
// level 3 (mathis-context.js JOB_PAGE_TABS, the owner's decision of
// 2026-12-16): level 1 and 2 get none of it, whatever their level's tier.
const MONEY_TABS = ctx.JOB_MONEY_TABS;

const JOB_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
const LABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const divisionLabel = d => LABEL[d] || d;

// The daily read's ceiling. A year of a busy division is well under it; a
// question that would need more is asked again with a narrower window, which
// the digest's loadCapped flag tells the model to do.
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
};

const str = v => (v == null ? '' : String(v)).trim();

/** Each allowed division's listed jobs, read once per query. */
async function readJobLists(c, divisions) {
  const out = new Map();
  const unreadable = [];
  await Promise.all(divisions.map(async d => {
    const div = deps.jobDivision(d);
    if (!div) return;
    try {
      const list = (await div.read(c.sql, c.companyCode)) || [];
      out.set(d, list.filter(p => p && typeof p === 'object' && p.id != null));
    } catch (err) {
      console.error(`[mathis-data] job list ${d} failed:`, err.message);
      unreadable.push(d);
    }
  }));
  return { lists: out, unreadable };
}

// ── jobs ───────────────────────────────────────────────────────────────────

const jobs = {
  key: 'jobs',
  label: 'Jobs',
  about: 'every job on the job divisions\' job lists — identity, people and dates; at level 1 and above the contract, as the Project Dashboard shows it; and at level 3 and admin the bid budget, cost to date, projected final cost, projected profit and margin, GP earned to date and percent complete, exactly as the division pages work them out',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  minTier: 'sales',
  // Which job it is, and its people and dates, are on every tab of every level.
  tabs: 'any',
  dateField: 'start_date',
  fields: {
    division:     { type: 'text', need: 'sales', label: 'Division' },
    job:          { type: 'text', need: 'sales', label: 'Job' },
    job_number:   { type: 'text', need: 'sales', label: 'Job #' },
    status:       { type: 'text', need: 'sales', label: 'Status' },
    complete:     { type: 'bool', need: 'sales', label: 'Complete' },
    client:       { type: 'text', need: 'sales', label: 'Client' },
    gc:           { type: 'text', need: 'sales', label: 'GC' },
    pm:           { type: 'text', need: 'sales', label: 'PM' },
    superintendent: { type: 'text', need: 'sales', label: 'Superintendent' },
    estimator:    { type: 'text', need: 'sales', label: 'Estimator' },
    location:     { type: 'text', need: 'sales', label: 'City/State' },
    contract_type: { type: 'text', need: 'sales', label: 'Contract type' },
    prevailing_wage: { type: 'bool', need: 'sales', label: 'Prevailing wage' },
    start_date:   { type: 'date', need: 'sales', label: 'Start' },
    end_date:     { type: 'date', need: 'sales', label: 'End' },
    // The Project Dashboard's Contract Value, which level 1 and 2 open.
    contract:     { type: 'money', need: 'basic', label: 'Contract', tabs: ['info', 'cost', 'financials'] },
    bid_budget:   { type: 'money', need: 'basic', label: 'Bid budget', tabs: MONEY_TABS },
    cost_to_date: { type: 'money', need: 'basic', label: 'Cost to date', tabs: MONEY_TABS },
    projected_final_cost: { type: 'money', need: 'basic', label: 'Projected final cost', tabs: MONEY_TABS },
    variance:     { type: 'money', need: 'basic', label: 'Variance (budget − cost)', tabs: MONEY_TABS },
    projected_profit: { type: 'money', need: 'basic', label: 'Projected profit', tabs: MONEY_TABS },
    projected_margin_pct: { type: 'number', need: 'basic', label: 'Projected margin %', tabs: MONEY_TABS,
      noSum: 'a margin is a percent of each job\'s own contract, so margins of different jobs do not add. A group\'s margin is metric ratio projected_profit per contract (×100); avg is only the plain average of the jobs\' margins, a small job weighing as much as a big one.' },
    gp_earned_to_date: { type: 'money', need: 'basic', label: 'GP earned to date', tabs: MONEY_TABS },
    // Cost to date over projected final cost: both are money it would give away.
    percent_complete: { type: 'number', need: 'basic', label: '% complete', tabs: MONEY_TABS,
      noSum: 'percent_complete is each job\'s own cost-to-cost share done (cost to date over projected final cost), so percents of different jobs do not add. A group\'s % complete is metric ratio cost_to_date per projected_final_cost (×100); avg is only the plain average of the jobs\' percents.' },
  },
  defaultColumns: ['division', 'job', 'job_number', 'status', 'contract', 'cost_to_date', 'projected_final_cost', 'projected_profit', 'percent_complete'],
  limits: [
    'Projected profit is contract minus PROJECTED FINAL cost, and projected_margin_pct is that over the contract — the pages\' meaning of profit. A job with no contract on file has null profit and margin: unknown, not zero and not a loss.',
    'A bid line settles at its actual cost once it is done — the Schedule tab marks it complete, or every Construction Schedule task on its sub code is Complete — exactly as the division pages project it. If a division\'s schedules could not be read, its jobs are in `unreadable` rather than projected without them.',
    'GP earned to date is the profit the work in place has earned so far (the WIP-schedule figure the pages label GP Earned to Date); it is not contract minus cost to date.',
    'start_date is the date this dataset windows on, so date_from/date_to select jobs by when they START. To total cost booked in a period, query daily_entries for that period instead.',
    'These are today\'s figures. For how a job has moved over time, use get_job_history.',
    'Level 1 and 2 get a job\'s contract (the Project Dashboard shows it) and none of its money beyond that: bid budget, cost to date, projected cost and profit, margin, GP earned and % complete are on Cost Tracking and Financials, which no job page opens below level 3. Where excludedDivisions says so, tell the user their level does not include those figures in that division — never that the job has none, and never estimate one.',
  ],
  async load(c, scope) {
    const { lists, unreadable } = await readJobLists(c, scope.divisions);
    const rows = [];
    for (const d of scope.divisions) {
      const projects = lists.get(d);
      if (!projects) continue;
      const tier = scope.tiers.get(d);
      let fin = null;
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
          fin = await deps.buildFinancials(c.sql, c.companyCode, d, projects, null, { csComplete });
        } catch (err) {
          console.error(`[mathis-data] financials ${d} failed:`, err.message);
          unreadable.push(d);
          continue;
        }
      }
      const div = deps.jobDivision(d);
      const fins = fin ? jobFin.rowsFor(div, projects, fin, false) : null;
      projects.forEach((p, i) => {
        const r = fins ? fins[i] : null;
        // Without the financials, the contract as rowsFor reads it
        // (report.projContract); 0 is a contract not on file, so null.
        const contractOnly = !r && tier !== 'sales' ? (jobFin.num(report.projContract(p)) || null) : null;
        const contract = r ? r.contract : null;
        rows.push({
          division: d,
          job: report.projName(p),
          job_number: report.projJob(p) || null,
          status: report.projStatus(p) || null,
          complete: report.projIsComplete(p),
          client: str(p.client) || null,
          gc: str(p.gc) || null,
          pm: str(p.pm) || null,
          superintendent: str(p.super || p.superintendent) || null,
          estimator: str(p.estimator) || null,
          location: str(p['city-state']) || null,
          contract_type: str(p['contract-type']) || null,
          prevailing_wage: p.prevailing_wage === true,
          start_date: str(p['start-date']) || null,
          end_date: str(p['end-date'] || p['target-completion']) || null,
          ...(contractOnly != null ? { contract: contractOnly } : {}),
          ...(r ? {
            // A contract of 0 is a contract not on file, as rowsFor reads it.
            contract: contract || null,
            bid_budget: r.bid,
            cost_to_date: r.actual,
            projected_final_cost: r.projected,
            variance: r.variance,
            projected_profit: r.profit,
            projected_margin_pct: r.profit != null && contract ? Math.round((r.profit / contract) * 1000) / 10 : null,
            gp_earned_to_date: r.gpEarned,
            percent_complete: r.pctDone == null ? null : Math.round(r.pctDone * 1000) / 10,
          } : {}),
        });
      });
    }
    return { rows, unreadable };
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

function bidLinesOf(p) {
  const items = Array.isArray(p.bidItems) ? p.bidItems : [];
  const num = v => {
    if (v == null || v === '') return null;
    const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) ? n : null;
  };
  return items.filter(b => b && typeof b === 'object').map(b => {
    const cos = Array.isArray(b.change_orders) ? b.change_orders : [];
    const coQty = cos.reduce((s, co) => s + (num(co && co.qty_delta) || 0), 0);
    const qty = num(b.quantity);
    const unitCost = num(b.unit_cost ?? b.unitCost ?? b.bid_item_cost ?? b.bidItemCost);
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
  about: 'every bid line on every listed job: cost code, sub code, description, unit, the bid quantity with change orders included, the planned quantity per working day (Plan / Day), status and start and target dates — as the Schedule tab shows them, and at level 1 as the Job Summary Report prints the bid items\' schedule — and at level 3 and admin its unit cost and budget',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  // The Schedule tab (level 2 up; Turf's, Paving's and Kiewit's level 1 has
  // none) shows each line's codes, quantities, plan, status and dates;
  // Cost Tracking shows the rest. The Project Dashboard ('info', every
  // level) carries the Job Summary Report, which prints the bid items'
  // schedule — codes, unit, start and target dates, status and progress —
  // for any job with no Construction Schedule (every Paving job): the
  // schedule the owner kept open to level 1. unit_cost and budget stay on
  // MONEY_TABS, so level 1 and 2 never read them.
  tabs: ['schedule', 'cost', 'info'],
  dateField: 'target_date',
  fields: {
    division:    { type: 'text', label: 'Division' },
    job:         { type: 'text', label: 'Job' },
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
    planned_rate: { type: 'number', label: 'Plan / Day',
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
    'unit_cost and budget are level 3 and admin only, on Cost Tracking; level 1 and 2 read a line\'s codes, quantities, plan, status and dates — the schedule, as the Schedule tab and the Job Summary Report show it. Where excludedDivisions says so, say the user\'s level does not include it there — never that the line is unpriced.',
  ],
  async load(c, scope) {
    const { lists, unreadable } = await readJobLists(c, scope.divisions);
    const rows = [];
    for (const d of scope.divisions) {
      for (const p of lists.get(d) || []) {
        const job = report.projName(p);
        const job_number = report.projJob(p) || null;
        for (const b of bidLinesOf(p)) rows.push({ division: d, job, job_number, ...b });
      }
    }
    return { rows, unreadable };
  },
};

// ── daily_entries ──────────────────────────────────────────────────────────

const dailyEntries = {
  key: 'daily_entries',
  label: 'Daily entries',
  about: 'every daily entry booked to a listed job — the date, job, cost code and sub code, the quantity put in place, labor hours and the site hours production rates divide by (labor less hauling), equipment hours, crew size, equipment and material; at level 3 and admin also who worked, their rate, and what each entry cost (labor, equipment, material and total, costed exactly as the job\'s Actual Cost is)',
  divisions: JOB_DIVISIONS,
  divisionLabel,
  minTier: 'basic',
  // Daily Entry (every level but sales, on a phone) and the Schedule tab's
  // production show these; what an entry cost is Cost Tracking's.
  tabs: ['mob-entry', 'schedule', 'cost'],
  dateField: 'date',
  fields: {
    date:        { type: 'date', label: 'Date' },
    division:    { type: 'text', label: 'Division' },
    job:         { type: 'text', label: 'Job' },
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
    material:    { type: 'text', label: 'Material' },
    supplier:    { type: 'text', label: 'Supplier' },
    po_number:   { type: 'text', label: 'PO #' },
    units_purchased: { type: 'number', label: 'Units bought' },
    employee:    { type: 'text', need: 'full', label: 'Employee', tabs: MONEY_TABS },
    job_class:   { type: 'text', need: 'full', label: 'Job class', tabs: MONEY_TABS },
    rate:        { type: 'price', need: 'full', label: 'Rate', tabs: MONEY_TABS,
      noSum: 'rate is an hourly pay rate, and rates do not add. A rate weighted by hours is metric ratio labor_cost per labor_hours; avg is only the plain average of the entries\' rates.' },
    labor_cost:  { type: 'money', need: 'full', label: 'Labor cost', tabs: MONEY_TABS },
    equip_cost:  { type: 'money', need: 'full', label: 'Equipment cost', tabs: MONEY_TABS },
    material_cost: { type: 'money', need: 'full', label: 'Material cost', tabs: MONEY_TABS },
    total_cost:  { type: 'money', need: 'full', label: 'Total cost', tabs: MONEY_TABS },
  },
  defaultColumns: ['date', 'division', 'job', 'cost_code', 'sub_code', 'quantity', 'labor_hours', 'crew_size', 'equipment', 'equip_hours', 'employee', 'total_cost'],
  limits: [
    'Units per man-hour, as Cost Tracking works it, is total quantity over total site_hours: metric ratio quantity per site_hours — NEVER quantity per labor_hours. site_hours is labor_hours less the hours on hauling rows (field_type "Haul — On Site" or "Haul — To/From Site"): a driver\'s hours were worked and paid, and labor_hours and Labor Hours on the page keep them, but they are not men on the work, so the page leaves them out of the rate. A hauling row has site_hours null, and so does a row with no labor hours. Where a group\'s site_hours total is zero or below the page shows no rate (—), and the ratio comes back null there too. A ratio of quantity per labor_hours (or labor_hours per quantity) is refused.',
    'Units per day is metric per_day of quantity: total quantity over the days with entries. That is the figure a bid line\'s planned_rate (bid_lines, the bid\'s Plan / Day) is set against — compare the two for the same job, cost_code and sub_code, where the line has a planned_rate. Group by job, cost_code and sub_code (Cost Tracking\'s rows are a sub code across all jobs, and each job under it) so different units are never added together — a ton and a square foot do not sum.',
    'quantity is what was put in place on that entry, in the unit of the bid line with the same cost and sub code. Many entries (equipment, material, other crew members) carry no quantity; that is normal, not missing work.',
    'total_cost is what the entry adds to the job\'s Actual Cost: an imported total where one was keyed in, else labor hours × rate, plus equipment (an imported equipment total, else hours × its rate), plus material. Labor, equipment and material cost add up to total_cost only on entries with no imported total.',
    'Cost booked in a period is the sum of total_cost over entries dated in it. That is NOT projected profit or projected cost — those come from get_division_figures or the jobs dataset, which apply the page\'s projection.',
    'employee, job_class, rate and every cost field are level 3 and admin only: what a daily entry cost is not given below level 3 (the owner\'s decision for level 1 and 2).',
  ],
  async load(c, scope) {
    const { lists, unreadable } = await readJobLists(c, scope.divisions);
    const names = new Map();
    for (const [, list] of lists) {
      for (const p of list) names.set(String(p.id), { job: report.projName(p), job_number: report.projJob(p) || null });
    }
    const ids = [...names.keys()];
    const divisions = scope.divisions.filter(d => lists.has(d));
    if (!ids.length || !divisions.length) return { rows: [], unreadable };

    const from = scope.from || null;
    const to = scope.to || null;
    const cap = DAILY_ROW_CAP + 1;
    // Fixed text; every value a parameter. The cost expressions are
    // buildFinancials' (api/executive/report.js), which is itself a port of
    // the page's dailyRowCost/calcDaily — written out once more here only
    // because this read returns them per entry rather than summed.
    const raw = await c.sql`
      SELECT date::text AS date, division, project_id, cost_code, sub_code, field_type,
             quantity::float8 AS quantity, labor_hours::float8 AS labor_hours,
             num_laborers::float8 AS crew_size, equipment, equip_hours::float8 AS equip_hours,
             material, supplier, po_num, units_purchased::float8 AS units_purchased,
             employee, job_class, rate::float8 AS rate,
             (COALESCE(labor_hours, 0) * COALESCE(rate, 0))::float8 AS labor_cost,
             COALESCE(NULLIF(equip_total_override, 0),
                      COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))::float8 AS equip_cost,
             COALESCE(material_cost, 0)::float8 AS material_cost,
             (CASE WHEN total_cost_override > 0 THEN total_cost_override ELSE
                COALESCE(labor_hours, 0) * COALESCE(rate, 0)
                + COALESCE(NULLIF(equip_total_override, 0),
                           COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))
                + COALESCE(material_cost, 0)
              END)::float8 AS total_cost
        FROM daily_tracking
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
    return { rows, capped, unreadable };
  },
};

module.exports = {
  datasets: [jobs, bidLines, dailyEntries],
  JOB_DIVISIONS,
  DAILY_ROW_CAP,
  divisionLabel,
  bidLinesOf,
  planRateOf,
  isHaulRow,
  readJobLists,
  _deps: deps,
};
