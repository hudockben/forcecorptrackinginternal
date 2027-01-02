'use strict';
/* Mathis data — operations: purchase orders, trucking, fuel and timesheets.
 *
 * Seven datasets, each read the way the page that shows it reads it and gated
 * the way that page's endpoint is gated:
 *
 *   purchase_orders, po_deliveries — the Purchase Orders tabs and central
 *     purchasing (api/purchase-orders.js). Gate: canAccessPODivision.
 *   job_trucks — the Trucking tab on each job division's page
 *     (api/trucking.js). Gate: requireDivision, i.e. a role in the division.
 *   truck_hauls — the Trucking division's haul log (api/truck-division.js,
 *     tested against the trucking role the way Mathis's trucking digest is).
 *   driver_reports — drivers' reports against dispatched hauls
 *     (api/trucking-driver-reports.js). Gate: a trucking role.
 *   fuel — the Fuel Admin review grid (api/fuel-submissions.js). Gate:
 *     fuel_admin.
 *   timesheets — Payroll's review grid (api/timesheet-entries.js). Gate: a
 *     payroll APPROVER; a payroll coder is refused, as mayAskAbout refuses him
 *     the payroll digest.
 *
 * Every read is a fixed, parameterised query scoped to the caller's company.
 * Where a page reads a JSON blob in app_data as its source of truth and the
 * normalized table only as a fallback, this does the same, in the same order,
 * and never reads an unprefixed (shared-across-companies) key.
 *
 * Free-text notes columns are left out everywhere: they answer no question a
 * total is asked for, and every field like them that reaches the model is
 * surface for nothing.
 */

const auth    = require('../auth');
const ctx     = require('../mathis-context');
const engine  = require('./engine');
const jobsMod = require('./jobs');
const report  = require('../../executive/report');
const poSync  = require('../po-sync');
const truckM  = require('../trucking-metrics');
const truckInj = require('../truck-injected');
const payrollM = require('../payroll-metrics');
const { numeric } = require('../numeric');

// Ceilings on one read. A table read takes cap + 1 rows so a read that hit
// the ceiling is known to have, and the digest's loadCapped tells the model
// to narrow the window rather than report a floor as the figure.
const TABLE_ROW_CAP = 25000;
// A blob is one row, already in memory once read; the cap here bounds what is
// handed to the engine, newest first, and is reported the same way.
const BLOB_ROW_CAP = 25000;
// The purchase-order table is read only as a fallback, a division at a time.
const PO_TABLE_CAP = 5000;
const PO_LINE_CAP  = 25000;

// Swapped out by scripts/test-mathis-data-ops.js, never at run time.
const deps = {
  readJobLists: (c, divisions) => jobsMod.readJobLists(c, divisions),
};

const LABEL = {
  turf: 'Turf Management',
  paving: 'Paving',
  kiewit: 'Kiewit Pinetree',
  mansio: 'Kiewit Mansio',
  quarry: 'Quarry',
  purchase_orders: 'General purchasing',
};
const divisionLabel = d => LABEL[d] || d;

// ── Small readers ──────────────────────────────────────────────────────────

const str = v => (v == null ? '' : String(v)).trim();
const strOrNull = v => str(v) || null;

/** A number the way the PO tabs read one (decimal commas and all), or null for blank. */
function poNum(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : numeric(v);
  return Number.isFinite(n) ? n : null;
}

/** A number the way the trucking pages read one (parseFloat), or null for blank. */
function pf(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// A zero in a column that defaults to zero is a figure nobody entered: the
// po_deliveries quantities, and the odometer a card purchase leaves at 0.
const zeroToNull = v => (v == null || Number(v) === 0 ? null : v);

/**
 * A calendar day as YYYY-MM-DD. Blobs carry whatever the page wrote: ISO
 * dates, ISO timestamps, and on older truck rows M/D/YYYY — the same shapes
 * api/truck-division.js's safeDate accepts. Anything else is no date.
 */
function isoDay(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return engine.calendarDay(v);
  const s = String(v).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  // A plain day stays as it is; a stamp with a zone (an order made at 8:30 pm
  // Eastern is "…T01:30Z" the next day) is the office's day, not UTC's.
  if (m) return engine.calendarDay(s) || `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}

const inWindow = (scope, d) =>
  (!scope.from && !scope.to) || (Boolean(d) && (!scope.from || d >= scope.from) && (!scope.to || d <= scope.to));

/** Newest first, cut at the ceiling, and say so. */
function capByDate(rows, cap, dateKey) {
  if (rows.length <= cap) return { rows, capped: false };
  const sorted = rows.slice().sort((a, b) => String(b[dateKey] || '').localeCompare(String(a[dateKey] || '')));
  return { rows: sorted.slice(0, cap), capped: true };
}

/**
 * Read a company-scoped blob that holds a list. 'empty' (no row, or an empty
 * list) and 'error' are different facts: the first sends the page to its
 * table fallback, the second is a read that failed and is reported as such.
 * A stored value that is not a list is treated as unreadable, as the Mathis
 * digests' listOrNull does — never as no records. `stored`: a list is stored
 * (empty or not), as against no row at all.
 */
async function readListBlob(c, key) {
  const rows = await c.sql`SELECT value FROM app_data WHERE key = ${`${c.companyCode}:${key}`}`;
  if (!rows.length || rows[0].value == null) return { status: 'empty', stored: false, list: [] };
  const v = rows[0].value;
  if (!Array.isArray(v)) throw new Error(`${key} is not a list`);
  return { status: v.length ? 'ok' : 'empty', stored: true, list: v.filter(x => x && typeof x === 'object') };
}

/** Job names for the job divisions among `divisions`, by division then id. Never fatal. */
async function jobNames(c, divisions) {
  const wanted = divisions.filter(d => auth.PO_JOB_DIVISIONS.includes(d));
  const out = new Map();
  if (!wanted.length) return out;
  let lists;
  try { ({ lists } = await deps.readJobLists(c, wanted)); }
  catch (err) {
    console.error('[mathis-data] job names failed:', err.message);
    return out;
  }
  for (const [d, list] of lists || []) {
    const m = new Map();
    for (const p of list || []) {
      m.set(String(p.id), { job: report.projName(p), job_number: report.projJob(p) || null });
    }
    out.set(d, m);
  }
  return out;
}

/**
 * The name of every job on the job lists jobNames read for `divisions`, for
 * the engine's job-name check — or null where a list could not be read, so
 * no job is ever called mistyped for want of its list.
 */
function listedJobNames(names, divisions) {
  const wanted = divisions.filter(d => auth.PO_JOB_DIVISIONS.includes(d));
  if (wanted.some(d => !names.has(d))) return null;
  const out = [];
  for (const d of wanted) for (const v of names.get(d).values()) out.push(v.job);
  return out;
}

function jobOf(names, d, projectId) {
  const id = str(projectId);
  if (!id) return { job: null, job_number: null, job_id: null };
  const hit = names.get(d) && names.get(d).get(id);
  return { job: hit ? hit.job : null, job_number: hit ? hit.job_number : null, job_id: id };
}

// ── Purchase orders ────────────────────────────────────────────────────────

/**
 * This caller's level in one division's purchase orders, or null.
 *
 * canAccessPODivision is the gate api/purchase-orders.js applies to a read
 * (its _guardDivision), and it reaches a division two ways: a role in that
 * division, or a role in central purchasing for one of the divisions
 * purchasing raises orders against. The engine's default tierIn asks only the
 * first, which would refuse a buyer the very lists their page shows them.
 *
 * The level is the better of the two roles, as poCapabilities combines them.
 * Every field here is open to the sales level: the job pages show the
 * Purchase Orders tab, values included, to sales, and Mathis's own job digest
 * already gives a sales caller its purchase orders (mathis-digests.js,
 * jobDigest).
 */
function poTierIn(authz, d) {
  if (!authz || !auth.canAccessPODivision(authz, d)) return null;
  const levels = [];
  if (auth.hasDivisionAccess(authz, d)) {
    levels.push(auth.isSalesIn(authz, d) ? 'sales' : (ctx.canSeePay(authz, d) ? 'full' : 'basic'));
  }
  if (d !== auth.PO_GENERAL_DIVISION && auth.hasDivisionAccess(authz, auth.PO_GENERAL_DIVISION)) {
    levels.push(ctx.canSeePay(authz, auth.PO_GENERAL_DIVISION) ? 'full' : 'basic');
  }
  if (!levels.length) return null;
  return levels.reduce((m, t) => (engine.TIER_RANK[t] > engine.TIER_RANK[m] ? t : m), 'sales');
}

const PO_DIVISIONS = auth.PO_SOURCE_DIVISIONS.concat([auth.PO_GENERAL_DIVISION]);

/**
 * One division's orders from the normalized tables, in the shape the blob
 * holds — api/purchase-orders.js's own GET fallback, used only when the blob
 * has nothing. po_deliveries is scoped by company_code as well as by order:
 * purchase_orders.id is one key across every company.
 */
async function readPOTable(c, d) {
  const orders = await c.sql`
    SELECT id, po_num, title, supplier, status, project_id, cost_code, sub_code,
           date_created::text AS date_created, origin, created_by, splits
      FROM purchase_orders
     WHERE company_code = ${c.companyCode} AND division = ${d}
     ORDER BY created_at DESC, id
     LIMIT ${PO_TABLE_CAP + 1}
  `;
  let capped = orders.length > PO_TABLE_CAP;
  const kept = capped ? orders.slice(0, PO_TABLE_CAP) : orders;
  if (!kept.length) return { list: [], capped };
  const ids = kept.map(r => r.id);
  const lines = await c.sql`
    SELECT po_id, id, line_id, invoice_num, delivery_date::text AS delivery_date,
           units_delivered::float8 AS units_delivered, unit_cost::float8 AS unit_cost,
           tax::float8 AS tax, employee, split_id
      FROM po_deliveries
     WHERE company_code = ${c.companyCode} AND po_id = ANY(${ids})
     ORDER BY po_id, created_at, id
     LIMIT ${PO_LINE_CAP + 1}
  `;
  if (lines.length > PO_LINE_CAP) capped = true;
  const byPO = new Map();
  for (const l of lines.slice(0, PO_LINE_CAP)) {
    if (!byPO.has(l.po_id)) byPO.set(l.po_id, []);
    byPO.get(l.po_id).push({
      id: l.line_id || String(l.id),
      invoice_num: l.invoice_num || '',
      date: l.delivery_date || '',
      // NOT NULL DEFAULT 0 in the table: a 0 there is a figure the line never
      // had, which the blob it mirrors would hold as a blank.
      qty: zeroToNull(l.units_delivered),
      unit_cost: zeroToNull(l.unit_cost),
      tax: l.tax,
      employee: l.employee || '',
      ...(l.split_id ? { split: String(l.split_id) } : {}),
    });
  }
  return {
    list: kept.map(r => ({
      id: r.id,
      po_number: r.po_num || '',
      date_created: r.date_created || '',
      project_id: r.project_id || '',
      cost_code: r.cost_code || '',
      sub_code: r.sub_code || '',
      title: r.title || '',
      supplier: r.supplier || '',
      status: r.status || '',
      origin: r.origin || undefined,
      created_by: r.created_by || undefined,
      ...(Array.isArray(r.splits) && r.splits.length ? { splits: r.splits } : {}),
      lines: byPO.get(r.id) || [],
    })),
    capped,
  };
}

/**
 * Each division's purchase-order list.
 *
 * The SOURCE is the blob `{company}:fct_purchase_orders:{division}` — what the
 * GET handler in api/purchase-orders.js serves whenever it holds any orders,
 * and the only thing the division tabs, purchase-orders.html and Mathis's
 * purchasing digest read. The normalized tables are read only when the blob
 * is empty, which is exactly when that handler reads them.
 *
 * A failed read is a division in `unreadable`, never an empty list —
 * purchasingDigest's old `catch → []` is the confident zero this avoids.
 */
async function readPOLists(c, divisions) {
  const lists = new Map();
  const unreadable = [];
  let capped = false;
  await Promise.all(divisions.map(async d => {
    try {
      const blob = await readListBlob(c, `fct_purchase_orders:${d}`);
      if (blob.status === 'ok') { lists.set(d, blob.list); return; }
      const t = await readPOTable(c, d);
      if (t.capped) capped = true;
      lists.set(d, t.list);
    } catch (err) {
      console.error(`[mathis-data] purchase orders ${d} failed:`, err.message);
      unreadable.push(d);
    }
  }));
  return { lists, unreadable, capped };
}

/** One delivery line's figures, exactly as the PO tabs work them (_lineAmt, _lineTax). */
function lineFigures(l) {
  const qty  = poNum(l && l.qty);
  const unit = poNum(l && l.unit_cost);
  const amount = qty != null && unit != null ? qty * unit : null;
  // Tax is typed as a percentage of the line and mirrored into a dollar
  // figure; a line saved before the percentage existed has only the dollars.
  const pct = poNum(l && l.tax_pct);
  const tax = pct != null ? (qty || 0) * (unit || 0) * pct / 100 : poNum(l && l.tax);
  const total = amount == null && tax == null ? null : (amount || 0) + (tax || 0);
  return { qty, unit, amount, tax, total };
}

const PO_COMMON_LIMITS = [
  'Orders are filed under the division whose list holds them — the same order that division\'s own Purchase Orders tab shows. Central purchasing files a job order straight into that division\'s list, never a second copy, so nothing here is double counted across divisions. "General purchasing" is purchasing\'s own list of non-job orders. A division that runs no jobs files its orders in its own list too, and they never carry a job.',
  'NEVER add purchase-order money to a job\'s cost (jobs, daily_entries). A delivery on a job order already posts a material row to that job\'s Daily Tracking, so it is counted in the job\'s cost once already.',
  'job is the job\'s name and job_id its id. A job_id with no job name is a job whose name could not be read or that is no longer on the division\'s job list — not an order without a job. With neither, the order books to no job (a general purchase), which is normal.',
  'Only the divisions this user can reach are here. Say which divisions a total covers; never call it company-wide.',
  'An invoice on a purchase order — a delivery\'s invoice or ticket #, an order marked invoiced — is what a SUPPLIER billed the company for what it delivered. It is never what a job billed its owner: that is job_invoices (the job card\'s Invoices). Never answer a question about a job\'s invoicing or billing from purchase orders.',
];

const purchaseOrders = {
  key: 'purchase_orders',
  label: 'Purchase orders',
  about: 'every purchase order in the divisions this user can reach and the general (non-job) purchasing list — PO number, title, supplier, status, job and codes, date raised, who raised it, and its running quantity and running total (deliveries and invoices logged against it so far, with tax)',
  divisions: PO_DIVISIONS,
  divisionLabel,
  tierIn: poTierIn,
  minTier: 'sales',
  // Every level of every job page opens Purchase Orders, values and all.
  tabs: ['po'],
  dateField: 'date',
  fields: {
    date:         { type: 'date',  need: 'sales', label: 'Date raised' },
    division:     { type: 'text',  need: 'sales', label: 'Filed under' },
    po_number:    { type: 'text',  need: 'sales', label: 'PO #' },
    title:        { type: 'text',  need: 'sales', label: 'Title' },
    supplier:     { type: 'text',  need: 'sales', label: 'Supplier' },
    status:       { type: 'text',  need: 'sales', label: 'Status' },
    job:          { type: 'text',  need: 'sales', label: 'Job', jobName: true },
    job_number:   { type: 'text',  need: 'sales', label: 'Job #' },
    job_id:       { type: 'text',  need: 'sales', label: 'Job id' },
    cost_code:    { type: 'text',  need: 'sales', label: 'Cost code' },
    sub_code:     { type: 'text',  need: 'sales', label: 'Sub code' },
    raised_by:    { type: 'text',  need: 'sales', label: 'Raised from' },
    created_by:   { type: 'text',  need: 'sales', label: 'Raised by' },
    // The stamp under the order's Status on the tab: who last changed it, and when.
    status_changed_by: { type: 'text', need: 'sales', label: 'Status changed by' },
    status_changed_on: { type: 'date', need: 'sales', label: 'Status changed on' },
    split:        { type: 'bool',  need: 'sales', label: 'Split between jobs or sub codes' },
    deliveries:   { type: 'number', need: 'sales', label: 'Deliveries' },
    last_delivery: { type: 'date', need: 'sales', label: 'Last delivery' },
    running_qty:  { type: 'number', need: 'sales', label: 'Running qty' },
    running_amount: { type: 'money', need: 'sales', label: 'Running amount' },
    running_tax:  { type: 'money', need: 'sales', label: 'Running tax' },
    running_total: { type: 'money', need: 'sales', label: 'Running total' },
  },
  defaultColumns: ['date', 'division', 'po_number', 'title', 'supplier', 'status', 'job', 'cost_code', 'sub_code', 'deliveries', 'running_total'],
  limits: PO_COMMON_LIMITS.concat([
    'running_total is the tab\'s Running Total: every delivery or invoice line logged against the order so far, quantity × unit cost plus tax. It grows as deliveries are logged; it is not a budget or a ceiling for the order. An order with deliveries 0 has nothing logged yet — its running_total of 0 means nothing delivered or invoiced, not a free order.',
    'running_qty adds every delivery\'s quantity, as the tab\'s Running Qty does, so it only means something for an order of one material in one unit.',
    'date is the date the order was raised (its Date on the tab), which is what date_from/date_to select on. To total what was delivered in a period, query po_deliveries for that period instead.',
    'status_changed_by and status_changed_on are the stamp under the order\'s Status on the tab: who last changed its status, and the day. Blank on an order whose status was never changed by hand.',
    'A split order (split true) books to several jobs, or to one job under several sub codes; job, cost_code and sub_code here are the order\'s OWN job and codes only. For money by job or by code, use po_deliveries, where each delivery carries the job and codes it books to.',
  ]),
  async load(c, scope) {
    const [{ lists, unreadable, capped }, names] = await Promise.all([
      readPOLists(c, scope.divisions),
      jobNames(c, scope.divisions),
    ]);
    let rows = [];
    for (const d of scope.divisions) {
      for (const po of lists.get(d) || []) {
        const date = isoDay(po.date_created);
        if (!inWindow(scope, date)) continue;
        const lines = Array.isArray(po.lines) ? po.lines.filter(l => l && typeof l === 'object') : [];
        let qty = 0, amt = 0, tax = 0, last = null;
        for (const l of lines) {
          const f = lineFigures(l);
          // The tab's _poTotals: a blank figure adds nothing.
          qty += f.qty || 0;
          amt += f.amount || 0;
          tax += f.tax || 0;
          const ld = isoDay(l.date);
          if (ld && (!last || ld > last)) last = ld;
        }
        rows.push({
          date,
          division: d,
          po_number: strOrNull(po.po_number),
          title: strOrNull(po.title),
          supplier: strOrNull(po.supplier),
          status: strOrNull(po.status),
          ...jobOf(names, d, po.project_id),
          cost_code: strOrNull(po.cost_code),
          sub_code: strOrNull(po.sub_code),
          raised_by: po.origin === 'purchasing' ? 'purchasing' : 'division',
          created_by: strOrNull(po.created_by),
          status_changed_by: strOrNull(po.status_changed_by),
          status_changed_on: isoDay(po.status_changed_at),
          split: poSync.poSplits(po).some(s => s.project_id),
          deliveries: lines.length,
          last_delivery: last,
          running_qty: qty,
          running_amount: amt,
          running_tax: tax,
          running_total: amt + tax,
        });
      }
    }
    const cut = capByDate(rows, BLOB_ROW_CAP, 'date');
    rows = cut.rows;
    return { rows, unreadable, capped: capped || cut.capped, jobNames: listedJobNames(names, scope.divisions) };
  },
};

const poDeliveries = {
  key: 'po_deliveries',
  label: 'PO deliveries',
  about: 'every delivery or invoice line logged on a purchase order, in the divisions this user can reach and the general purchasing list — delivery date, PO number, supplier, the job and codes THIS delivery books to (a split order\'s deliveries each carry their own job), invoice or ticket #, quantity, unit cost, amount, tax and total',
  divisions: PO_DIVISIONS,
  divisionLabel,
  tierIn: poTierIn,
  minTier: 'sales',
  tabs: ['po'],
  dateField: 'date',
  fields: {
    date:           { type: 'date',  need: 'sales', label: 'Delivery date' },
    division:       { type: 'text',  need: 'sales', label: 'Filed under' },
    po_number:      { type: 'text',  need: 'sales', label: 'PO #' },
    title:          { type: 'text',  need: 'sales', label: 'PO title' },
    supplier:       { type: 'text',  need: 'sales', label: 'Supplier' },
    order_status:   { type: 'text',  need: 'sales', label: 'PO status' },
    job:            { type: 'text',  need: 'sales', label: 'Job', jobName: true },
    job_number:     { type: 'text',  need: 'sales', label: 'Job #' },
    job_id:         { type: 'text',  need: 'sales', label: 'Job id' },
    cost_code:      { type: 'text',  need: 'sales', label: 'Cost code' },
    sub_code:       { type: 'text',  need: 'sales', label: 'Sub code' },
    invoice_number: { type: 'text',  need: 'sales', label: 'Invoice / ticket #' },
    employee:       { type: 'text',  need: 'sales', label: 'Employee' },
    quantity:       { type: 'number', need: 'sales', label: 'Qty' },
    unit_cost:      { type: 'price', need: 'sales', label: 'Unit cost',
      noSum: 'unit_cost is a price per unit of one material, and prices do not add. What was spent is sum of amount or total; an average price paid is metric ratio amount per quantity, within one supplier and one material; avg is only the plain average of the lines\' prices.' },
    amount:         { type: 'money', need: 'sales', label: 'Amount' },
    tax:            { type: 'money', need: 'sales', label: 'Tax' },
    total:          { type: 'money', need: 'sales', label: 'Total' },
  },
  defaultColumns: ['date', 'division', 'po_number', 'supplier', 'job', 'cost_code', 'sub_code', 'invoice_number', 'quantity', 'unit_cost', 'total'],
  limits: PO_COMMON_LIMITS.concat([
    'One row per delivery/invoice line. total is amount (quantity × unit_cost) plus tax, as the tab totals a line, and the totals of an order\'s lines add up to its running_total in purchase_orders. A line with no quantity or no unit cost typed has a null amount (not recorded), though its tax may still be there.',
    'job, cost_code and sub_code are the job and codes THIS delivery books to: on an order split between jobs or sub codes each delivery names its own, so money by job or code is a sum of total grouped by them here, never purchase_orders\' running_total.',
    'Different materials come in different units: total quantity, or average unit_cost, only within one supplier and one order or material (group by po_number or title), never across them.',
  ]),
  async load(c, scope) {
    const [{ lists, unreadable, capped }, names] = await Promise.all([
      readPOLists(c, scope.divisions),
      jobNames(c, scope.divisions),
    ]);
    let rows = [];
    for (const d of scope.divisions) {
      for (const po of lists.get(d) || []) {
        const lines = Array.isArray(po.lines) ? po.lines.filter(l => l && typeof l === 'object') : [];
        for (const l of lines) {
          const date = isoDay(l.date);
          if (!inWindow(scope, date)) continue;
          const j = poSync.lineJob(po, l);
          // A Daily Tracking delivery is charged on its row, under the row's
          // codes — which need not be any of the order's own.
          const codes = poSync.isDailyLine(l) ? { cost_code: l.cost_code, sub_code: l.sub_code } : j;
          const f = lineFigures(l);
          rows.push({
            date,
            division: d,
            po_number: strOrNull(po.po_number),
            title: strOrNull(po.title),
            supplier: strOrNull(po.supplier),
            order_status: strOrNull(po.status),
            ...jobOf(names, d, j.project_id),
            cost_code: strOrNull(codes.cost_code),
            sub_code: strOrNull(codes.sub_code),
            invoice_number: strOrNull(l.invoice_num),
            employee: strOrNull(l.employee),
            quantity: f.qty,
            unit_cost: f.unit,
            amount: f.amount,
            tax: f.tax,
            total: f.total,
          });
        }
      }
    }
    const cut = capByDate(rows, BLOB_ROW_CAP, 'date');
    rows = cut.rows;
    return { rows, unreadable, capped: capped || cut.capped, jobNames: listedJobNames(names, scope.divisions) };
  },
};

// ── Job-division trucking tabs ─────────────────────────────────────────────

// The pages that carry a Trucking tab and read /api/trucking?division=.
const TRUCKING_TAB_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];

/**
 * One division's trucking-tab entries, as api/trucking.js's GET reads them:
 * the list stored, empty or not; the table only where no list is stored. A
 * row of the table that a stored list does not hold is a leftover, not a
 * ticket: never counted (the morning list's pending tickets, the module's
 * trucks today follow).
 */
async function readTruckingTab(c, d, scope) {
  const blob = await readListBlob(c, `fct_trucking:${d}`);
  if (blob.status === 'ok' || blob.stored) return { list: blob.list, capped: false };
  const from = scope.from || null;
  const to = scope.to || null;
  const raw = await c.sql`
    SELECT id, tr_number, driver, truck_type, project_id, date::text AS date,
           material_hauled, loads::float8 AS loads, rate::float8 AS rate,
           hours::float8 AS hours, status, cost_code, sub_code
      FROM trucking_entries
     WHERE company_code = ${c.companyCode} AND division = ${d}
       AND (${from}::date IS NULL OR date >= ${from}::date)
       AND (${to}::date IS NULL OR date <= ${to}::date)
     ORDER BY date DESC NULLS LAST, id
     LIMIT ${TABLE_ROW_CAP + 1}
  `;
  const capped = raw.length > TABLE_ROW_CAP;
  return { list: capped ? raw.slice(0, TABLE_ROW_CAP) : raw, capped };
}

const jobTrucking = {
  key: 'job_trucks',
  label: 'Trucks on jobs',
  about: 'the entries on each job\'s own Trucking tab: trucks logged against a job — TR #, date, job and codes, driver, truck, material hauled, loads, hours, status, and (above the sales level) the hourly rate and the total. This is the job\'s own record of trucks, not any division\'s haul log',
  divisions: TRUCKING_TAB_DIVISIONS,
  divisionLabel,
  minTier: 'sales',
  // Every level of every job page opens Trucking; rates and totals from
  // level 1 up (the fields below).
  tabs: ['trucking'],
  dateField: 'date',
  fields: {
    date:       { type: 'date',   need: 'sales', label: 'Date' },
    division:   { type: 'text',   need: 'sales', label: 'Division' },
    tr_number:  { type: 'text',   need: 'sales', label: 'TR #' },
    job:        { type: 'text',   need: 'sales', label: 'Job', jobName: true },
    job_number: { type: 'text',   need: 'sales', label: 'Job #' },
    job_id:     { type: 'text',   need: 'sales', label: 'Job id' },
    cost_code:  { type: 'text',   need: 'sales', label: 'Cost code' },
    sub_code:   { type: 'text',   need: 'sales', label: 'Sub code' },
    driver:     { type: 'text',   need: 'sales', label: 'Driver' },
    truck:      { type: 'text',   need: 'sales', label: 'Truck type' },
    material:   { type: 'text',   need: 'sales', label: 'Material hauled' },
    loads:      { type: 'number', need: 'sales', label: 'Loads' },
    hours:      { type: 'number', need: 'sales', label: 'Hours' },
    status:     { type: 'text',   need: 'sales', label: 'Status' },
    // The stamp under the entry's Status, and its Notes box: every level.
    status_changed_by: { type: 'text', need: 'sales', label: 'Status changed by' },
    status_changed_on: { type: 'date', need: 'sales', label: 'Status changed on' },
    notes:      { type: 'text',   need: 'sales', label: 'Notes', cap: 300 },
    // The tab shows these from level 1 up and not to the sales level. They
    // are the hourly cost of the truck to the job — the same figure the
    // linked Daily Tracking row carries as equipment cost — and a sales grant
    // is job identity, not job cost (SALES in api/lib/auth.js). Level 1 and
    // 2 keep them: the owner counts them as trucking money, which their
    // Trucking tab shows.
    rate:       { type: 'price',  need: 'basic', label: 'Rate',
      noSum: 'rate is a truck\'s hourly rate, and rates do not add. What the trucks cost is sum of total; a rate weighted by hours is metric ratio total per hours; avg is only the plain average of the entries\' rates.' },
    total:      { type: 'money',  need: 'basic', label: 'Total' },
  },
  defaultColumns: ['date', 'division', 'tr_number', 'job', 'driver', 'truck', 'material', 'loads', 'hours', 'rate', 'total', 'status'],
  limits: [
    'These are the jobs\' own Trucking tabs, not a haul log kept for billing customers (truck_hauls, where that dataset is offered): a different record, never added to this one.',
    'total is rate × hours, the tab\'s own Total column. An entry on a job also writes a Daily Tracking row carrying that truck, its hours and its rate, so its cost is ALREADY in the job\'s cost: never add total to the jobs or daily_entries figures.',
    'Haul rows that payroll posted into Daily Tracking from approved timesheets (marked TS on the tab) are not entries here; they are daily_entries rows.',
    'status is the tab\'s own pending / approved / invoiced. A blank loads, hours or rate was not entered; it is not zero.',
    'status_changed_by and status_changed_on are the stamp under the entry\'s Status: who last changed it, and the day. notes is the entry\'s Notes box, cut at 300 characters.',
  ],
  async load(c, scope) {
    const [names, reads] = await Promise.all([
      jobNames(c, scope.divisions),
      Promise.all(scope.divisions.map(async d => {
        try { return { d, ...(await readTruckingTab(c, d, scope)) }; }
        catch (err) {
          console.error(`[mathis-data] trucking tab ${d} failed:`, err.message);
          return { d, failed: true };
        }
      })),
    ]);
    const unreadable = [];
    let capped = false;
    let rows = [];
    for (const r of reads) {
      if (r.failed) { unreadable.push(r.d); continue; }
      if (r.capped) capped = true;
      for (const tr of r.list) {
        const date = isoDay(tr.date);
        if (!inWindow(scope, date)) continue;
        const rate = pf(tr.rate), hours = pf(tr.hours);
        rows.push({
          date,
          division: r.d,
          tr_number: strOrNull(tr.tr_number),
          ...jobOf(names, r.d, tr.project_id),
          cost_code: strOrNull(tr.cost_code),
          sub_code: strOrNull(tr.sub_code),
          driver: strOrNull(tr.driver),
          truck: strOrNull(tr.truck_type),
          material: strOrNull(tr.material_hauled),
          loads: pf(tr.loads),
          hours,
          status: strOrNull(tr.status),
          status_changed_by: strOrNull(tr.status_changed_by),
          status_changed_on: isoDay(tr.status_changed_at),
          notes: strOrNull(tr.notes),
          rate,
          total: rate != null && hours != null ? rate * hours : null,
        });
      }
    }
    const cut = capByDate(rows, BLOB_ROW_CAP, 'date');
    rows = cut.rows;
    return { rows, unreadable, capped: capped || cut.capped, jobNames: listedJobNames(names, scope.divisions) };
  },
};

// ── The Trucking division ──────────────────────────────────────────────────

/**
 * The trucking division's level, through the same check Mathis's trucking
 * digest gets (resolveDivision → hasDivisionAccess). api/trucking-driver-reports.js
 * requires exactly that role, and so does api/truck-division.js for the haul
 * log (its rosters alone, ?lists=1, also go to payroll and timesheet users,
 * who fill a dropdown from them).
 */
const truckingAccess = authz => engine.tierIn(authz, 'trucking');

const truckHauls = {
  key: 'truck_hauls',
  label: 'Truck hauls',
  about: 'the Trucking division\'s haul log (its Truck Tracking tab) — date, task #, driver, unit, start and end, hours, haul fee, revenue (hours × fee), customer, description, and the invoice: QuickBooks #, sent, paid and its state',
  access: truckingAccess,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:          { type: 'date',  label: 'Date' },
    task_number:   { type: 'text',  label: 'Task #' },
    driver:        { type: 'text',  label: 'Driver' },
    unit:          { type: 'text',  label: 'Unit' },
    start:         { type: 'text',  label: 'Start' },
    end:           { type: 'text',  label: 'End' },
    hours:         { type: 'number', label: 'Hours' },
    haul_fee:      { type: 'price', label: 'Haul fee',
      noSum: 'haul_fee is a haul\'s fee per hour, and hourly fees do not add. What hauls bill is sum of revenue; a fee weighted by hours is metric ratio revenue per hours; avg is only the plain average of the hauls\' fees.' },
    revenue:       { type: 'money', label: 'Revenue' },
    customer:      { type: 'text',  label: 'Customer' },
    description:   { type: 'text',  label: 'Description' },
    haul_division: { type: 'text',  label: 'Division (on the haul)' },
    invoice_number: { type: 'text', label: 'QB invoice #' },
    invoiced_date: { type: 'date',  label: 'Invoiced' },
    invoice_sent_date: { type: 'date', label: 'Invoice sent' },
    date_paid:     { type: 'date',  label: 'Paid' },
    invoice_status: { type: 'text', label: 'Invoice status' },
    invoice_state: { type: 'text',  label: 'Invoice state' },
    from_payroll:  { type: 'bool',  label: 'Posted from a timesheet' },
  },
  defaultColumns: ['date', 'task_number', 'driver', 'unit', 'hours', 'haul_fee', 'revenue', 'customer', 'invoice_state'],
  limits: [
    'THERE IS NO TRUCKING COST IN THIS RECORD. revenue is what a haul bills — hours × haul_fee, worked out at read time exactly as the Trucking page does — and is never profit. Trucking profit and margin cannot be computed from anything here; say the system does not capture what a haul costs.',
    'A haul with no fee or no hours has null revenue: unpriced, not $0. The Trucking page\'s average haul fee counts unpriced hauls as $0, so an average of haul_fee here, which skips them, can read higher than the page\'s.',
    'invoice_state is the page\'s reading of the invoice fields: uninvoiced (not sent), awaiting (sent, not paid), paid, or none for a haul with no money on it. The screen that bills work between divisions writes those fields back onto these rows.',
    'from_payroll marks a haul posted from a driver\'s approved timesheet; the others were typed on the tab. haul_division is the free-text Division column typed on the haul.',
    'Only this company\'s own haul record is read. job_trucks (the job pages\' own Trucking tabs) is a different record and is never added to this one.',
  ],
  async load(c, scope) {
    // The company's own blob is the source of truth (the GET handler serves it
    // whenever it holds entries). Never the unprefixed 'fct_truck_division':
    // app_data has no company_code, so that row is whichever company's wrote
    // it last. Only when the company's own blob is empty is its own,
    // company-scoped table read, as the handler's fallback does.
    const blob = await readListBlob(c, 'fct_truck_division');
    let list, capped = false;
    if (blob.status === 'ok') {
      list = blob.list;
    } else {
      const from = scope.from || null;
      const to = scope.to || null;
      const raw = await c.sql`
        SELECT id, task_number, actual_date::text AS actual_date, driver, unit,
               actual_start, actual_end, total_hours::float8 AS total_hours,
               haul_fee::float8 AS haul_fee, customer, description, division,
               qb_invoice, invoiced_date::text AS invoiced_date,
               invoice_sent_date::text AS invoice_sent_date, invoice_status,
               date_paid::text AS date_paid
          FROM truck_division_entries
         WHERE company_code = ${c.companyCode}
           AND (${from}::date IS NULL OR actual_date >= ${from}::date)
           AND (${to}::date IS NULL OR actual_date <= ${to}::date)
         ORDER BY actual_date DESC NULLS LAST, id
         LIMIT ${TABLE_ROW_CAP + 1}
      `;
      capped = raw.length > TABLE_ROW_CAP;
      list = capped ? raw.slice(0, TABLE_ROW_CAP) : raw;
    }
    let rows = [];
    for (const e of list) {
      const date = isoDay(e.actual_date);
      if (!inWindow(scope, date)) continue;
      const hours = pf(e.total_hours), fee = pf(e.haul_fee);
      rows.push({
        date,
        task_number: strOrNull(e.task_number),
        driver: strOrNull(e.driver),
        unit: strOrNull(e.unit),
        start: strOrNull(e.actual_start),
        end: strOrNull(e.actual_end),
        hours,
        haul_fee: fee,
        revenue: hours != null && fee != null ? hours * fee : null,
        customer: strOrNull(e.customer),
        description: strOrNull(e.description),
        haul_division: strOrNull(e.division),
        invoice_number: strOrNull(e.qb_invoice),
        invoiced_date: isoDay(e.invoiced_date),
        invoice_sent_date: isoDay(e.invoice_sent_date),
        date_paid: isoDay(e.date_paid),
        invoice_status: strOrNull(e.invoice_status),
        invoice_state: truckM.invoiceState(e),
        from_payroll: truckInj.isInjectedTruckRowId(e.id),
      });
    }
    const cut = capByDate(rows, BLOB_ROW_CAP, 'date');
    rows = cut.rows;
    return { rows, capped: capped || cut.capped };
  },
};

const driverReports = {
  key: 'driver_reports',
  label: 'Driver reports',
  about: 'what drivers reported back against the hauls they were dispatched on — date, driver, tons, loads, start and end, ticket numbers, and whether it was submitted',
  access: truckingAccess,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:      { type: 'date',   label: 'Date' },
    driver:    { type: 'text',   label: 'Driver' },
    tons:      { type: 'number', label: 'Tons' },
    loads:     { type: 'number', label: 'Loads' },
    start:     { type: 'text',   label: 'Start' },
    end:       { type: 'text',   label: 'End' },
    tickets:   { type: 'text',   label: 'Tickets' },
    submitted: { type: 'bool',   label: 'Submitted' },
  },
  defaultColumns: ['date', 'driver', 'tons', 'loads', 'start', 'end', 'tickets', 'submitted'],
  limits: [
    'Each row is a driver\'s own account of one dispatched haul, as they typed it. It is not the billed record (truck_hauls) and the two are not reconciled here; a haul can be on either without the other.',
    'A report carries no customer, job, fee or cost. tons and loads are null where the driver left them blank — not reported, not zero.',
  ],
  async load(c, scope) {
    const from = scope.from || null;
    const to = scope.to || null;
    const raw = await c.sql`
      SELECT work_date::text AS work_date, driver_name, tons::float8 AS tons, loads,
             actual_start, actual_end, tickets, (submitted_at IS NOT NULL) AS submitted
        FROM trucking_driver_reports
       WHERE company_code = ${c.companyCode}
         AND (${from}::date IS NULL OR work_date >= ${from}::date)
         AND (${to}::date IS NULL OR work_date <= ${to}::date)
       ORDER BY work_date DESC, driver_name
       LIMIT ${TABLE_ROW_CAP + 1}
    `;
    const capped = raw.length > TABLE_ROW_CAP;
    const rows = (capped ? raw.slice(0, TABLE_ROW_CAP) : raw).map(r => ({
      date: r.work_date,
      driver: r.driver_name,
      tons: r.tons,
      loads: r.loads,
      start: r.actual_start,
      end: r.actual_end,
      tickets: r.tickets,
      submitted: r.submitted === true,
    }));
    return { rows, capped };
  },
};

// ── Fuel ───────────────────────────────────────────────────────────────────

/**
 * The review side only. api/fuel-submissions.js reads past the caller's own
 * fill-ups for `fuel_admin` (or a platform admin) and nobody else; a field
 * user's own fill-ups are another tool's. engine.tierIn on fuel_admin is that
 * same check (resolveDivision → hasDivisionAccess, which passes platform
 * admins).
 */
const fuel = {
  key: 'fuel',
  label: 'Fuel fill-ups',
  about: 'every submitted or approved fill-up in the company, as Fuel Admin\'s review grid lists them — date, who fueled, truck #, gallons, odometer, card, fuel type, site, city and state, tank #, approval and balancing state, and the truck\'s make, year and IFTA flag from the fleet list',
  access: authz => engine.tierIn(authz, 'fuel_admin'),
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:           { type: 'date',   label: 'Date' },
    employee:       { type: 'text',   label: 'Employee' },
    truck_number:   { type: 'text',   label: 'Truck #' },
    gallons:        { type: 'number', label: 'Gallons' },
    odometer:       { type: 'number', label: 'Odometer',
      noSum: 'an odometer is the reading on one truck\'s clock, not miles driven, so readings never add up. Miles driven by a truck over the window is its highest reading minus its lowest: group by truck_number with metrics max and min of odometer, and subtract — that is Fuel Admin\'s Odometer span. It is the truck\'s miles only while its readings rise in date order; list its fill-ups by date to check, and if one goes backwards or jumps further than its fill-ups could carry, give no miles or MPG and say those readings need checking.',
      noAvg: 'an odometer is the reading on one truck\'s clock, and the average of readings is no distance. Miles driven by a truck over the window is its highest reading minus its lowest: group by truck_number with metrics max and min of odometer, and subtract — that is Fuel Admin\'s Odometer span. It is the truck\'s miles only while its readings rise in date order; list its fill-ups by date to check.' },
    fuel_card:      { type: 'text',   label: 'Fuel card' },
    fuel_type:      { type: 'text',   label: 'Fuel type' },
    fueling_site:   { type: 'text',   label: 'Fueling site' },
    city:           { type: 'text',   label: 'City' },
    state:          { type: 'text',   label: 'State' },
    tank_number:    { type: 'text',   label: 'Tank #' },
    status:         { type: 'text',   label: 'Status' },
    balance_status: { type: 'text',   label: 'Balance' },
    approved_by:    { type: 'text',   label: 'Approved by' },
    imported:       { type: 'bool',   label: 'Imported' },
    vehicle_make:   { type: 'text',   label: 'Make' },
    vehicle_year:   { type: 'number', label: 'Model year' },
    ifta:           { type: 'bool',   label: 'IFTA' },
    vehicle_active: { type: 'bool',   label: 'Vehicle active' },
  },
  defaultColumns: ['date', 'employee', 'truck_number', 'gallons', 'odometer', 'fuel_card', 'fuel_type', 'fueling_site', 'status', 'balance_status'],
  limits: [
    'Fill-ups that were SUBMITTED or APPROVED, as Fuel Admin\'s review grid lists them. Drafts somebody is still filling in are not here.',
    'status (submitted / approved) and balance_status (pending / balanced / issue) are two separate reviews: the daily approval and the monthly reconciliation against the fuel accounts. Approved but pending is where most of a month sits and is not a problem.',
    'odometer is the truck\'s odometer reading at the fill-up, NOT miles driven. Never sum or average it. Miles driven by one truck over a window is its last reading minus its first in date order, which is its highest odometer minus its lowest (group by truck_number with metrics max and min of odometer) only while the readings rise — Fuel Admin\'s Odometer span, which misses the distance between the last fill before the window and the first in it. List that truck\'s fill-ups by date before quoting it: a reading that goes backwards, or jumps further than its fill-ups could carry (about 2,500 miles for each fill-up dated after the day of the reading before, through the day of the later reading — a fill-up on the reading before\'s own day is part of that one, not another tank; a guess), is a reading to check, and then the truck has no miles and no MPG — say which readings need checking, never that one was mistyped.',
    'Miles per gallon for one truck, the way Mathis\'s fuel figures work it out: that span over the gallons of the fill-ups AFTER the last one that still shows the first reading, up to and including the last reading. Leave out the fuel of every fill-up at the first reading (burned before the span began) and of every fill-up after the last reading (burned after it). A fill-up with no odometer on the day of the first reading counts as part of that first fill-up (left out), one on the day of the last reading as part of that one (counted). If any fill-up inside the span has no gallons (null or 0), the span\'s fuel is unknown and there is no MPG. Say it is approximate. A null odometer was not recorded: a 0 is read as no reading.',
    'There is no price or cost of fuel in this data; it is gallons. vehicle_make, vehicle_year, ifta and vehicle_active come from the fleet list by truck number and are null for a truck not on it. ifta false means off-road (dyed) fuel that is left out of IFTA totals.',
  ],
  async load(c, scope) {
    const from = scope.from || null;
    const to = scope.to || null;
    const raw = await c.sql`
      SELECT s.work_date::text AS work_date, s.employee_username, s.truck_number,
             s.gallons::float8 AS gallons, s.mileage::float8 AS mileage,
             s.fuel_card, s.fuel_type, s.fueling_site, s.city_fueled, s.state,
             s.tank_number, s.status, s.balance_status, s.approved_by_name,
             (s.import_batch IS NOT NULL) AS imported,
             v.make AS vehicle_make, v.model_year AS vehicle_year,
             v.ifta, v.active AS vehicle_active
        FROM fuel_submissions s
        LEFT JOIN fuel_vehicles v
          ON v.company_code = ${c.companyCode} AND v.truck_number = s.truck_number
       WHERE s.company_code = ${c.companyCode}
         AND s.status IN ('submitted', 'approved')
         AND (${from}::date IS NULL OR s.work_date >= ${from}::date)
         AND (${to}::date IS NULL OR s.work_date <= ${to}::date)
       ORDER BY s.work_date DESC, s.id DESC
       LIMIT ${TABLE_ROW_CAP + 1}
    `;
    const capped = raw.length > TABLE_ROW_CAP;
    const rows = (capped ? raw.slice(0, TABLE_ROW_CAP) : raw).map(r => ({
      date: r.work_date,
      employee: r.employee_username,
      truck_number: r.truck_number == null ? null : String(r.truck_number),
      gallons: r.gallons,
      // The form's Mileage box is the odometer (Fuel Admin reads it as one);
      // a card purchase or a skipped box leaves 0, which is no reading at all.
      odometer: zeroToNull(r.mileage),
      fuel_card: r.fuel_card,
      fuel_type: r.fuel_type,
      fueling_site: r.fueling_site,
      city: r.city_fueled,
      state: r.state,
      tank_number: r.tank_number == null ? null : String(r.tank_number),
      status: r.status,
      balance_status: r.balance_status,
      approved_by: r.approved_by_name,
      imported: r.imported === true,
      vehicle_make: r.vehicle_make,
      vehicle_year: r.vehicle_year,
      ifta: r.ifta == null ? null : r.ifta === true,
      vehicle_active: r.vehicle_active == null ? null : r.vehicle_active === true,
    }));
    return { rows, capped };
  },
};

// ── Timesheets ─────────────────────────────────────────────────────────────

/**
 * Payroll APPROVERS only. A company-wide read of timesheet_entries is
 * canApprove's (`companyWide = canAdmin && … scope === 'all'` in
 * api/timesheet-entries.js, canAdmin being canApprove), and a payroll CODER is
 * refused it — as mathis-context.js mayAskAbout refuses him the payroll
 * digest. engine.tierIn goes through mayAskAbout already; payrollAccess is
 * asked as well so the rule reads here and cannot be lost if that changes.
 *
 * Who each row belongs to still needs level 3 or admin in payroll. The gate
 * above already narrows the dataset to approvers, and Manage Users offers
 * payroll only no access or level 3 — so every approver it can make reaches
 * the names. The 'full' on employee, supervisor and approved_by is the
 * stricter choice for an account given payroll level 1 by other means: it can
 * total hours by job, division and week, but not read them per person.
 */
function timesheetAccess(authz) {
  if (!authz || !auth.payrollAccess(authz).canApprove) return null;
  return engine.tierIn(authz, 'payroll');
}

const timesheets = {
  key: 'timesheets',
  label: 'Timesheets',
  about: 'every submitted and approved timesheet entry in the company, as Payroll\'s review grid reads them — date, division and job filed under, work, travel and total hours, hours in a truck, haul type, lunch, time off and its hours, status, and (level 3 and admin) the employee, supervisor and approver. Hours only: no rate and no dollar figure',
  access: timesheetAccess,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:          { type: 'date',   label: 'Date' },
    entry_type:    { type: 'text',   label: 'Entry type' },
    status:        { type: 'text',   label: 'Status' },
    division:      { type: 'text',   label: 'Division' },
    job:           { type: 'text',   label: 'Job', jobName: true },
    start_time:    { type: 'text',   label: 'Start' },
    end_time:      { type: 'text',   label: 'End' },
    work_hours:    { type: 'number', label: 'Work hours' },
    travel_hours:  { type: 'number', label: 'Travel hours' },
    total_hours:   { type: 'number', label: 'Total hours' },
    truck_hours:   { type: 'number', label: 'Truck hours' },
    haul_type:     { type: 'text',   label: 'Haul type' },
    truck_unit:    { type: 'text',   label: 'Truck unit' },
    lunch_break:   { type: 'bool',   label: 'Lunch taken' },
    operated_equipment: { type: 'bool', label: 'Operated equipment' },
    time_off_type: { type: 'text',   label: 'Time off type' },
    leave_hours:   { type: 'number', label: 'Leave hours' },
    employee:      { type: 'text',   need: 'full', label: 'Employee' },
    supervisor:    { type: 'text',   need: 'full', label: 'Supervisor' },
    approved_by:   { type: 'text',   need: 'full', label: 'Approved by' },
  },
  defaultColumns: ['date', 'employee', 'entry_type', 'division', 'job', 'work_hours', 'travel_hours', 'total_hours', 'leave_hours', 'status'],
  limits: [
    'THIS DATA CARRIES NO PAY RATE AND NO DOLLAR FIGURE. Hours are hours: wages, labor cost or payroll spend cannot be answered from it — say the rates are not in this data rather than estimating.',
    'Entries that were SUBMITTED (awaiting approval) or APPROVED. A draft an employee has not sent is not here and is not missing time. One row per entry: a day split across jobs is one row per job.',
    'work_hours is clock time on the job; travel_hours is driving to the site and back; total_hours is the two together — what the employee is owed for the day and what counts toward the 40. truck_hours is the part of work_hours spent in a truck hauling, on site or off: it is already inside work_hours, so never add it.',
    'OVERTIME IS PER MONDAY-TO-SUNDAY WEEK, never per pay period or month. To find it, group by employee and date:week and sum total_hours on daily entries; the hours past 40 in each week are overtime. Never subtract 40 from a longer period\'s total. Paid leave does not count toward the 40.',
    'entry_type time_off rows are days off: no work hours, and leave_hours is what the day is worth — 8 when the entry does not say, 0 for an UNPAID day off (a recorded day off, not a missing figure). Only an APPROVED time_off entry is paid; a submitted one is a request owed nothing yet.',
    'Prevailing-wage and standard hours are not split out here: travel and off-site hauling move hours out of prevailing by rules this list does not apply. For the current pay period\'s split, use the payroll division figures.',
    'job is the job label the employee picked when filing, and division the division they filed under. employee, supervisor and approved_by need level 3 or admin in Payroll.',
  ],
  async load(c, scope) {
    const from = scope.from || null;
    const to = scope.to || null;
    const raw = await c.sql`
      SELECT work_date::text AS work_date, username, entry_type, status, division,
             job_label, start_time, end_time,
             computed_hours::float8 AS computed_hours,
             travel_hours::float8 AS travel_hours,
             haul_type, haul_hours::float8 AS haul_hours, truck_unit,
             lunch_break, operated_equipment,
             time_off_type, time_off_hours::float8 AS time_off_hours,
             supervisor_name, approved_by_name
        FROM timesheet_entries
       WHERE company_code = ${c.companyCode}
         AND status IN ('submitted', 'approved')
         AND (${from}::date IS NULL OR work_date >= ${from}::date)
         AND (${to}::date IS NULL OR work_date <= ${to}::date)
       ORDER BY work_date DESC, id DESC
       LIMIT ${TABLE_ROW_CAP + 1}
    `;
    const capped = raw.length > TABLE_ROW_CAP;
    const rows = (capped ? raw.slice(0, TABLE_ROW_CAP) : raw).map(r => {
      const daily = r.entry_type === 'daily';
      const work = daily && r.computed_hours != null ? Number(r.computed_hours) : null;
      const travel = daily && r.travel_hours != null ? Number(r.travel_hours) : null;
      return {
        date: r.work_date,
        entry_type: r.entry_type,
        status: r.status,
        division: r.division,
        job: r.job_label,
        start_time: daily ? r.start_time : null,
        end_time: daily ? r.end_time : null,
        work_hours: work,
        travel_hours: travel,
        // payroll-metrics.js counts a blank as 0 in both, so the total is
        // known whenever either is.
        total_hours: daily && (work != null || travel != null) ? (work || 0) + (travel || 0) : null,
        // payroll-metrics.js's own rule, so this and the Payroll page agree.
        truck_hours: daily ? payrollM.haulWorkHours(r, work || 0) : null,
        haul_type: daily ? r.haul_type : null,
        truck_unit: daily ? r.truck_unit : null,
        lunch_break: daily && r.lunch_break != null ? r.lunch_break === true : null,
        operated_equipment: daily && r.operated_equipment != null ? r.operated_equipment === true : null,
        time_off_type: daily ? null : r.time_off_type,
        leave_hours: r.entry_type === 'time_off' ? payrollM.leaveHoursOf(r) : null,
        employee: r.username,
        supervisor: r.supervisor_name,
        approved_by: r.approved_by_name,
      };
    });
    return { rows, capped };
  },
};

module.exports = {
  datasets: [purchaseOrders, poDeliveries, jobTrucking, truckHauls, driverReports, fuel, timesheets],
  PO_DIVISIONS,
  TRUCKING_TAB_DIVISIONS,
  TABLE_ROW_CAP,
  poTierIn,
  timesheetAccess,
  lineFigures,
  isoDay,
  divisionLabel,
  _deps: deps,
};
