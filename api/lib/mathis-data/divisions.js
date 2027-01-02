'use strict';
/* Mathis data — the single-division records: Quarry, Dust Control,
 * Intercompany and the Safety Center.
 *
 * Each dataset here reads the record its own page reads, not a copy of it:
 *
 *   Quarry        the fct_quarry_sales / _daily / _crushing blobs. The
 *                 quarry_*_entries tables are a write-through shadow of them
 *                 (sync-normalized.js), and an emptied blob never wipes its
 *                 table, so the table can hold rows the page has deleted.
 *                 quarryDigest reads the blobs for the same reason.
 *   Dust Control  its three billing books: dust_control_entries (Tracking,
 *                 whose table IS the record — api/dust-rows.js) and the Other
 *                 Billing and EES Other blobs, as dustDigest reads them.
 *   Intercompany  the fct_intercompany_billing_entries blob, deduplicated as
 *                 the page does on load. The intercompany_billing_entries
 *                 table keeps the duplicates and lacks payment_received_date,
 *                 so it over-reports (see api/lib/ic-metrics.js).
 *   Safety        safety_documents, safety_signatures, and the safety days in
 *                 timesheet_entries that api/safety-hours.js reads.
 *
 * Blobs are read through ctx.readBlob, which checks the caller's division off
 * the KEY and keeps "could not be read" apart from "nothing there". Tables are
 * read with fixed text, every value a parameter, scoped to the company.
 *
 * A record or a rate that could not be read is named in `unreadable` — never
 * folded into an empty list or a default rate. The money that depends on an
 * unread rate is null, as mathis-digests.js does it: a default-priced figure
 * looks exactly like a real one and is neither a floor nor a ceiling.
 */

const engine     = require('./engine');
const ctx        = require('../mathis-context');
const dustM      = require('../dust-metrics');
const icM        = require('../ic-metrics');
const { isDustSource, IC_SOURCES } = require('../ic-sources');
const icEnrol    = require('../ic-enrolment');
const safety     = require('../safety');
const officeTime = require('../report-schedule-time');

const LABEL = { quarry: 'Quarry', dust: 'Dust Control', intercompany: 'Intercompany', safety: 'Safety Center', trucking: 'Trucking' };
// Passes anything else through unchanged: `unreadable` also names a book or a
// rate ("the Other Billing book"), and the engine maps it through this.
const divisionLabel = d => LABEL[d] || d;

// One read's ceiling, per source. A year of any of these is far under it; a
// question that would need more is asked again with a narrower window, which
// the digest's loadCapped flag tells the model to do. A setting rather than a
// constant only so scripts/test-mathis-data-divisions.js can lower it.
const settings = { rowCap: 25000 };

const UNREADABLE_LIMIT = 'If `unreadable` is not empty, the records or rates it names could not be read just now: their rows are missing, or their amounts are null, so every count and total here is a floor. Never present a figure as complete, and never report a zero, while anything is listed there — say what could not be read and to ask again in a moment.';

// ── Shared helpers ─────────────────────────────────────────────────────────

const str = v => {
  if (v == null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

/** A number, or null for blank / unparseable — "not recorded", never 0. */
const numOrNull = v => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

// A day as the pages key it. A plain YYYY-MM-DD stays as it is; a stamp with
// a zone is the office's day of that moment (an evening's "…T01:30Z" is still
// the day before here), and a DATE that came back as midnight UTC keeps its
// date (engine.calendarDay).
const isoDate = v => {
  if (v instanceof Date) return engine.calendarDay(v);
  const s = String(v == null ? '' : v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? (engine.calendarDay(s) || m[1]) : null;
};

const shiftIso = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const round2 = n => Math.round(n * 100) / 100;
const mul = (a, b) => (a == null || b == null ? null : a * b);

/** Rows inside the query's window; with no window, every row. */
function inWindow(scope, d) {
  if (!scope.from && !scope.to) return true;
  if (!d) return false;
  return (!scope.from || d >= scope.from) && (!scope.to || d <= scope.to);
}

/** The newest `rowCap` rows of one source, and whether that cut any. */
function capRows(rows, dateOf) {
  if (rows.length <= settings.rowCap) return { rows, capped: false };
  const sorted = rows.slice().sort((a, b) => String(dateOf(b) || '').localeCompare(String(dateOf(a) || '')));
  return { rows: sorted.slice(0, settings.rowCap), capped: true };
}

/**
 * A blob that holds a list: [] when the company has none, null when it could
 * not be read, was refused, or holds something that is not a list.
 * listOrNull in mathis-digests.js, on the same guard (ctx.readBlob).
 */
async function readList(c, key) {
  const r = await ctx.readBlob(c, key);
  if (r.status === 'empty') return [];
  if (r.status === 'ok' && Array.isArray(r.value)) return r.value.filter(x => x && typeof x === 'object');
  return null;
}

// ── Quarry ─────────────────────────────────────────────────────────────────

const QUARRY_BLOBS = { sales: 'fct_quarry_sales', daily: 'fct_quarry_daily', crush: 'fct_quarry_crushing' };

const quarrySales = {
  key: 'quarry_sales',
  label: 'Quarry sales',
  about: 'every load sold at the quarry\'s scale, as the Quarry page\'s Sales Tracking tab holds it (scale-house submissions included) — date, pit, customer, product, tons, price per ton, the amount (tons × price, before sales tax), cash or credit, and who recorded it',
  divisions: ['quarry'],
  divisionLabel,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:          { type: 'date',   label: 'Date' },
    division:      { type: 'text',   label: 'Division' },
    location:      { type: 'text',   label: 'Pit' },
    customer:      { type: 'text',   label: 'Customer' },
    product:       { type: 'text',   label: 'Product' },
    tons:          { type: 'number', label: 'Tons' },
    price_per_ton: { type: 'price',  label: 'Price / ton',
      noSum: 'price_per_ton is a price per ton on one ticket, and prices do not add. Sales are sum of amount; the average price per ton sold is metric ratio amount per tons; avg is only the plain average of the tickets\' prices, a one-ton ticket weighing as much as a full load.' },
    amount:        { type: 'money',  label: 'Amount (net of tax)' },
    payment:       { type: 'text',   label: 'Payment' },
    employee:      { type: 'text',   label: 'Recorded by' },
    // 7B-3: what a Sales Tracking card needs to name one line (never shown
    // by default): its id on the tab, the version of its last change, and
    // where it came from (the office's own line, the scale house's form, or
    // Payroll).
    line_id:       { type: 'text',   label: 'Line id' },
    line_version:  { type: 'text',   label: 'Line version' },
    source:        { type: 'text',   label: 'Source' },
  },
  defaultColumns: ['date', 'location', 'customer', 'product', 'tons', 'price_per_ton', 'amount', 'payment'],
  limits: [
    'amount is tons × price_per_ton: net sales BEFORE sales tax, the figure the Quarry page\'s Home, Analytics, Inventory and Break-Even read. Sales tax and the total due are worked out in the browser from the sales-tax settings and are not in this data; if asked, say so.',
    'A load with no price or no tons has a null amount: not priced yet, not a $0 sale. When totalling revenue, also count the loads with amount is_empty and say the total leaves them out.',
    'Average price per ton is total amount over total tons (metric ratio, amount per tons) with a filter amount not_empty, so unpriced loads\' tons do not dilute it. Never average price_per_ton across loads — that weights a 2-ton load like a 30-ton one.',
    'location is the pit. tons are tons SOLD across the scale, not tons crushed — production is the quarry_production dataset.',
    'This is revenue, not profit. The quarry\'s per-ton contribution and break-even are in get_division_figures for quarry; never subtract anything from these amounts and call it profit or margin.',
    'line_id names one line on Sales Tracking (line_version is its last change; source is Office for a line added on the tab, Scale house for a sale from the Quarry Sales form, Payroll for a line from an approved timesheet). A Sales Tracking card takes line_id only to choose between lines the user\'s own words fit.',
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const list = await readList(c, QUARRY_BLOBS.sales);
    if (list === null) return { rows: [], unreadable: ['the Sales Tracking record'] };
    const rows = [];
    for (const r of list) {
      const date = isoDate(r.date);
      if (!inWindow(scope, date)) continue;
      const tons = numOrNull(r.tons);
      const price = numOrNull(r.pricePerTon);
      rows.push({
        date,
        division: 'quarry',
        location: str(r.locationName),
        customer: str(r.customerName),
        product:  str(r.productName),
        tons,
        price_per_ton: price,
        // quarry-metrics salesAmount: tons × price. Blank either side is a
        // load nobody has priced, so null rather than the page's 0.
        amount: mul(tons, price),
        payment: str(r.payment),
        employee: str(r.employeeName),
        line_id: str(r.id),
        line_version: str(r._t || r._l || ''),
        source: quarrySaleSource(r.id),
      });
    }
    return capRows(rows, r => r.date);
  },
};
/** Where a Sales Tracking line came from, by its id: the scale house's form (qss-), Payroll (tsq-, tst-, tso-), else the office. */
function quarrySaleSource(id) {
  const s = String(id == null ? '' : id);
  if (s.startsWith('qss-')) return 'Scale house';
  if (/^(?:tsq|tst|tso)-/.test(s)) return 'Payroll';
  return 'Office';
}

const quarryProduction = {
  key: 'quarry_production',
  label: 'Quarry production',
  about: 'every Daily Tracking and Crushing Tracking row on the Quarry page — date, pit, kind, equipment and task (daily), product, loads and tons crushed (crushing), labor hours, crusher hours and fuel; at level 3 and admin also who worked, their rate, and the labor and total cost of each row, worked out as the page does',
  divisions: ['quarry'],
  divisionLabel,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:           { type: 'date',   label: 'Date' },
    division:       { type: 'text',   label: 'Division' },
    kind:           { type: 'text',   label: 'Kind' },
    location:       { type: 'text',   label: 'Pit' },
    product:        { type: 'text',   label: 'Product' },
    equipment:      { type: 'text',   label: 'Equipment' },
    task:           { type: 'text',   label: 'Task' },
    hours:          { type: 'number', label: 'Labor hours' },
    hours_crushing: { type: 'number', label: 'Crusher hours' },
    loads:          { type: 'number', label: 'Loads to crusher' },
    tons_per_load:  { type: 'number', label: 'Tons / load',
      noSum: 'tons_per_load is the size of one load at the jaws, and load sizes do not add. Tons crushed is sum of tons_crushed; tons per load over a group is metric ratio tons_crushed per loads.' },
    tons_crushed:   { type: 'number', label: 'Tons crushed (est.)' },
    fuel_gallons:   { type: 'number', label: 'Fuel gallons' },
    fuel_price:     { type: 'price',  label: 'Fuel $/gal',
      noSum: 'fuel_price is a price per gallon, and prices do not add. Fuel spent is sum of fuel_cost; the price paid per gallon over a group is metric ratio fuel_cost per fuel_gallons.' },
    fuel_cost:      { type: 'money',  label: 'Fuel cost' },
    comments:       { type: 'text',   label: 'Comments' },
    employee:       { type: 'text',   need: 'full', label: 'Employee' },
    rate:           { type: 'price',  need: 'full', label: 'Rate',
      noSum: 'rate is an hourly pay rate, and rates do not add. Labor spent is sum of labor_cost; a rate weighted by hours is metric ratio labor_cost per hours.' },
    labor_cost:     { type: 'money',  need: 'full', label: 'Labor cost' },
    total_cost:     { type: 'money',  need: 'full', label: 'Total cost' },
  },
  defaultColumns: ['date', 'kind', 'location', 'product', 'equipment', 'task', 'hours', 'tons_crushed', 'fuel_gallons', 'employee', 'total_cost'],
  limits: [
    'kind is Daily (the pit\'s day work: loaders, trucks, tasks) or Crushing (the crusher crew\'s runs). Group or filter by kind: the two answer different questions, and only Crushing rows carry loads, tons and crusher hours.',
    'tons_crushed is the crusher estimate, loads × tons_per_load at the jaws. It is not tons sold (quarry_sales) and not the screened tons the Inventory tab may count after its loss %.',
    'hours is paid labor hours on both kinds. hours_crushing is how long the crusher ran; tons per hour as the page states it is tons_crushed over hours_crushing (metric ratio), never over hours.',
    'Cost per ton as the Quarry page states it: crushing cost per ton is total_cost over tons_crushed with kind eq Crushing (metric ratio). Average cost per ton SOLD is all Daily and Crushing total_cost over the tons sold in quarry_sales for the same pit and window — two queries; show both figures.',
    'total_cost is labor (hours × rate) plus fuel (fuel_gallons × fuel_price). A row with hours but no rate adds no labor, as on the page, so check labor_cost is_empty before trusting a low cost. There is no fixed cost and no royalty here; break-even is in get_division_figures for quarry.',
    'employee, rate, labor_cost and total_cost are level 3 and admin only (pay and per-person hours). Below that, hours, tons and fuel are here but no labor or total cost.',
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const [daily, crush] = await Promise.all([
      readList(c, QUARRY_BLOBS.daily),
      readList(c, QUARRY_BLOBS.crush),
    ]);
    const unreadable = [];
    if (daily === null) unreadable.push('the Daily Tracking record');
    if (crush === null) unreadable.push('the Crushing Tracking record');

    const cost = (labor, fuel) => (labor == null && fuel == null ? null : (labor || 0) + (fuel || 0));
    const dailyRows = [];
    for (const r of daily || []) {
      const date = isoDate(r.date);
      if (!inWindow(scope, date)) continue;
      const hours = numOrNull(r.hours);
      const rate = numOrNull(r.rate);
      const gallons = numOrNull(r.fuelGallons);
      const ppg = numOrNull(r.ppg);
      // quarry-metrics dailyCalc: hours × rate + fuelGallons × ppg.
      const labor = mul(hours, rate);
      const fuel = mul(gallons, ppg);
      dailyRows.push({
        date, division: 'quarry', kind: 'Daily',
        location: str(r.locationName), product: null,
        equipment: str(r.equipmentName), task: str(r.taskName),
        hours, hours_crushing: null, loads: null, tons_per_load: null, tons_crushed: null,
        fuel_gallons: gallons, fuel_price: ppg, fuel_cost: fuel, comments: null,
        employee: str(r.employeeName), rate, labor_cost: labor, total_cost: cost(labor, fuel),
      });
    }
    const crushRows = [];
    for (const r of crush || []) {
      const date = isoDate(r.date);
      if (!inWindow(scope, date)) continue;
      const hours = numOrNull(r.hours);
      const rate = numOrNull(r.hourlyRate);
      const gallons = numOrNull(r.fuelGallons);
      // fuelCost on a crushing row is a PER-GALLON price, as quarry.html and
      // crushCalc read it — not a dollar total.
      const ppg = numOrNull(r.fuelCost);
      const loads = numOrNull(r.loadsToCrusher);
      const perLoad = numOrNull(r.tonsPerLoad);
      const labor = mul(hours, rate);
      const fuel = mul(gallons, ppg);
      crushRows.push({
        date, division: 'quarry', kind: 'Crushing',
        location: str(r.locationName), product: str(r.productName),
        equipment: null, task: null,
        hours, hours_crushing: numOrNull(r.hoursCrushing),
        loads, tons_per_load: perLoad, tons_crushed: mul(loads, perLoad),
        fuel_gallons: gallons, fuel_price: ppg, fuel_cost: fuel, comments: str(r.comments),
        employee: str(r.employeeName), rate, labor_cost: labor, total_cost: cost(labor, fuel),
      });
    }
    const a = capRows(dailyRows, r => r.date);
    const b = capRows(crushRows, r => r.date);
    return { rows: a.rows.concat(b.rows), capped: a.capped || b.capped, unreadable };
  },
};

// ── Dust Control ───────────────────────────────────────────────────────────

const DUST_BOOKS = { other: 'dust_other_billing_rows', ees: 'dust_ees_other_rows' };

// A Dust Control line's money and invoice figures: what is held below level
// 3 on a line billed to another company through Intercompany (decision 9:
// intercompany rates, amounts, totals and invoices are level 3 and admin
// only). Its quantities, hours and identity stand.
// Whether a line is priced at all (unpriced) goes with them: on such a line
// it says whether there is a price, which is the same intercompany money.
const DUST_IC_MONEY = ['vehicle_1_rate', 'vehicle_2_rate', 'ub_rate', 'price_per_unit', 'trucking_rate', 'hourly_rate',
  'vehicle_total', 'ub_total', 'material_total', 'trucking_total', 'invoice_total',
  'invoice_number', 'invoice_sent', 'payment_received', 'invoice_status', 'unpriced'];

/**
 * The UB $/gal one Tracking row bills at, as dustM.ubRateResolver picks it —
 * the customer's own rate when it has one, else the division's — or the name
 * of the rate that could not be read and would have decided it.
 */
function dustUbRate(row, rates) {
  if (rates.companies === null) return { gap: 'the dust customers\' own UB rates' };
  const own = rates.byName.get(String(row.company == null ? '' : row.company));
  if (own != null) return { rate: own };
  if (rates.division === null) return { gap: 'the dust UB rate' };
  return { rate: rates.division };
}

const dustBilling = {
  key: 'dust_billing',
  label: 'Dust Control billing',
  about: 'every line Dust Control bills, across its three books (Tracking pad visits, Other Billing deliveries, EES Other standing work) — date, book, customer, location, vehicles and hours, UB gallons, material and quantity, rates, each line\'s invoice total, and on Tracking its invoice number, sent and paid dates and status',
  divisions: ['dust'],
  divisionLabel,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:           { type: 'date',   label: 'Date' },
    division:       { type: 'text',   label: 'Division' },
    book:           { type: 'text',   label: 'Book' },
    customer:       { type: 'text',   label: 'Customer' },
    location:       { type: 'text',   label: 'Location' },
    state:          { type: 'text',   label: 'State' },
    company_man:    { type: 'text',   label: 'Customer contact' },
    unit:           { type: 'text',   label: 'Unit #' },
    vehicle_1:      { type: 'text',   label: 'Vehicle 1' },
    vehicle_1_rate: { type: 'price',  label: 'Vehicle 1 $/hr',
      noSum: 'a vehicle rate is dollars per hour, and rates do not add. What vehicles billed is sum of vehicle_total.' },
    vehicle_2:      { type: 'text',   label: 'Vehicle 2' },
    vehicle_2_rate: { type: 'price',  label: 'Vehicle 2 $/hr',
      noSum: 'a vehicle rate is dollars per hour, and rates do not add. What vehicles billed is sum of vehicle_total.' },
    field_hours:    { type: 'number', label: 'Field hours (Tracking)' },
    vehicle_total:  { type: 'money',  label: 'Vehicle total' },
    ub_gallons:     { type: 'number', label: 'UB gallons' },
    ub_rate:        { type: 'price',  label: 'UB $/gal',
      noSum: 'ub_rate is a price per gallon, and prices do not add. What UB billed is sum of ub_total; the price per gallon over a group is metric ratio ub_total per ub_gallons.' },
    ub_total:       { type: 'money',  label: 'UB total' },
    material:       { type: 'text',   label: 'Material' },
    quantity:       { type: 'number', label: 'Quantity delivered' },
    measure:        { type: 'text',   label: 'Measure (MU)' },
    price_per_unit: { type: 'price',  label: 'Price / unit',
      noSum: 'price_per_unit is a price per unit of one material, and prices do not add. What materials billed is sum of material_total; a price per unit over a group is metric ratio material_total per quantity, within one measure.' },
    material_total: { type: 'money',  label: 'Material total' },
    trucking_hours: { type: 'number', label: 'Trucking hours (Other Billing)' },
    trucking_rate:  { type: 'price',  label: 'Trucking $/hr',
      noSum: 'trucking_rate is dollars per hour, and rates do not add. What trucking billed is sum of trucking_total; a rate over a group is metric ratio trucking_total per trucking_hours.' },
    trucking_total: { type: 'money',  label: 'Trucking total' },
    activity:       { type: 'text',   label: 'EES activity' },
    ees_name:       { type: 'text',   label: 'EES name' },
    job_number:     { type: 'text',   label: 'Job #' },
    billable:       { type: 'bool',   label: 'Billable (EES)' },
    worked_hours:   { type: 'number', label: 'Worked hours (EES)' },
    hourly_rate:    { type: 'price',  label: 'EES $/hr',
      noSum: 'hourly_rate is dollars per hour, and rates do not add. What the work billed is sum of invoice_total.' },
    invoice_total:  { type: 'money',  label: 'Invoice total' },
    unpriced:       { type: 'bool',   label: 'Unpriced' },
    invoice_number: { type: 'text',   label: 'Invoice #' },
    invoice_sent:   { type: 'date',   label: 'Invoice sent' },
    payment_received: { type: 'date', label: 'Payment received' },
    invoice_status: { type: 'text',   label: 'Invoice status' },
    cm_approval:    { type: 'text',   label: 'Customer contact approval' },
    driver:         { type: 'text',   need: 'full', label: 'Driver' },
    billed_through: { type: 'text',   label: 'Billed through Intercompany' },
  },
  defaultColumns: ['date', 'book', 'customer', 'location', 'field_hours', 'ub_gallons', 'invoice_total', 'invoice_number', 'invoice_status'],
  limits: [
    'Three billing books in one list; book says which. Tracking is pad visits billed by vehicle rate × field hours plus UB gallons × the UB rate. Other Billing is deliveries billed as quantity × price_per_unit plus trucking_hours × trucking_rate. EES Other is standing pre-load and wash work billed worked_hours × hourly_rate when Billable. The books are disjoint, so invoice_total adds across them: the division\'s revenue is its sum over all three.',
    'Nothing else adds across books. field_hours (the clock window on the pad), trucking_hours and worked_hours are three different measures, each blank outside its own book. ub_gallons is UB product applied (Tracking only); quantity is a delivered quantity in its own measure — gallons on one row, bags on the next — so group by measure before summing it, and never add it to ub_gallons.',
    'A "job" is a pad visit: count Tracking rows only (filter book eq Tracking). Average revenue per job is Tracking invoice_total over Tracking rows, never all books over Tracking visits.',
    'Only Tracking carries an invoice state. invoice_status is the page\'s: paid, overdue (a 2026-or-later visit more than 45 days old with no payment received), or what the office set. Invoice dates were not tracked before 2026, so an older row with no invoice_sent is not an unsent invoice. Other Billing has an invoice number only; EES Other is billed between divisions, outside this list, so it has no invoice state here.',
    'invoice_total is null when the line could not be priced: a billable line with no rate or price yet (unpriced is true — work nobody has priced, not $0), or a Tracking line with UB gallons whose UB rate could not be read (see `unreadable`). A Non-Billable EES line bills nobody and is $0 by design.',
    'This is billed revenue, not profit. The product margin per gallon is in get_division_figures for dust; nothing here is a cost.',
    'driver is level 3 and admin only (who worked, and so per-person hours).',
    'billed_through names the company a line is billed to through Intercompany: its customer is a company enrolled for Dust Control on the Intercompany page, or the line was sent there. It is blank on every other line.',
    { text: 'A line billed through Intercompany is intercompany money, which is level 3 and admin only: its rates, totals, unpriced and invoice number, dates and status are null here, and `heldFigures` names its customers. Its date, customer, quantities and hours stand. Never work its money out from them, and never count those lines as nothing billed or as unpriced.', payOut: 'dust' },
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const from = scope.from || null;
    const to = scope.to || null;
    const cap = settings.rowCap + 1;
    const failed = (what, err) => { console.error(`[mathis-data] dust ${what} failed:`, err.message); return null; };

    // Lines billed to another company through Intercompany: below level 3
    // their money is held (decision 9). The enrolment is read only when the
    // query touches a figure it could hold, or asks which lines it names.
    const touched = new Set(Array.isArray(scope.fields) ? scope.fields : Object.keys(dustBilling.fields));
    const full = Boolean(scope.tiers && scope.tiers.get('dust') === 'full');
    const holds = !full && DUST_IC_MONEY.some(f => touched.has(f));
    const wantEnrol = holds || touched.has('billed_through');

    const [tracking, companies, divisionRate, obList, eesList, enrol] = await Promise.all([
      c.sql`
        SELECT id, date::text AS date, start_time, end_time, company, company_man, location, state,
               vehicle1, v1_unit, v1_rate::float8 AS v1_rate, vehicle2, v2_unit, v2_rate::float8 AS v2_rate,
               gallons_ub::float8 AS gallons_ub, inv_number,
               inv_sent::text AS inv_sent, inv_received::text AS inv_received, inv_status, cm_approval
          FROM dust_control_entries
         WHERE company_code = ${c.companyCode}
           AND (${from}::date IS NULL OR date >= ${from}::date)
           AND (${to}::date IS NULL OR date <= ${to}::date)
         ORDER BY date DESC NULLS LAST, id DESC
         LIMIT ${cap}
      `.then(r => r, err => failed('tracking rows', err)),
      c.sql`SELECT name, ub_rate::float8 AS ub_rate FROM dust_companies WHERE company_code = ${c.companyCode}`
        .then(r => r, err => failed('customer UB rates', err)),
      // No settings row is a rate of 0, as the Dust page reads it
      // (api/dust-config.js); a failed read is no rate at all.
      c.sql`SELECT ub_rate::float8 AS v FROM dust_settings WHERE company_code = ${c.companyCode}`
        .then(r => (r[0] && Number.isFinite(Number(r[0].v)) ? Number(r[0].v) : 0), err => failed('UB rate', err)),
      readList(c, DUST_BOOKS.other),
      readList(c, DUST_BOOKS.ees),
      wantEnrol ? icEnrol.readDustEnrolment(c, ctx.readBlob) : null,
    ]);

    const unreadable = [];
    const unreadFigures = [];
    // Their fields, blank on every line (engine unreadFields: the panel's
    // "could not be read" cells).
    const unreadFields = [];
    const enrolUnread = Boolean(enrol && enrol.unread.length);
    if (enrolUnread) {
      // Short: the engine caps each line. Which lines are intercompany money
      // is unknown, so no line's money is shown on a guess.
      if (holds) {
        unreadFigures.push('Rates, totals and invoice figures, on every line: the intercompany lists could not be read just now');
        unreadFields.push(...DUST_IC_MONEY);
      }
      if (touched.has('billed_through')) {
        unreadFigures.push('billed_through, on every line: the intercompany lists could not be read just now');
        unreadFields.push('billed_through');
      }
    }
    // A line's billed_through, and (as _through, which the engine never
    // shapes into an answer: rows go out through the field list) the company.
    const through = (book, raw) => {
      const co = enrol && !enrolUnread ? enrol.companyFor(book, raw) : null;
      return co ? { billed_through: icEnrol.billedThrough(co), _through: co } : { billed_through: null };
    };
    if (tracking === null) unreadable.push('the Tracking book');
    if (obList === null)   unreadable.push('the Other Billing book');
    if (eesList === null)  unreadable.push('the EES Other book');

    // dustM.ubRateResolver, keeping a failed read apart from "no override".
    const byName = new Map();
    for (const co of companies || []) {
      if (!co || co.name == null) continue;
      const r = parseFloat(co.ub_rate);
      if (Number.isFinite(r)) byName.set(String(co.name), r);
    }
    const rates = { companies, division: divisionRate, byName };
    const rateGaps = new Set();
    // The office's today, as the page ages an invoice from its own midnight:
    // noon UTC on the office's date, so invoiceStatus's whole-day count is the
    // count of calendar days, never a day ahead after 7 pm Eastern.
    const today = new Date(`${engine.officeToday()}T12:00:00Z`);

    let capped = false;
    const rows = [];

    // Tracking — dustM.rowTotals, row by row.
    const trackRows = tracking || [];
    if (trackRows.length > settings.rowCap) capped = true;
    for (const r of trackRows.slice(0, settings.rowCap)) {
      const date = isoDate(r.date);
      const hasTimes = dustM.parseMins(r.start_time) !== null && dustM.parseMins(r.end_time) !== null;
      const hours = dustM.rowHours(r);
      const v1Total = round2((numOrNull(r.v1_rate) || 0) * hours);
      const v2Total = round2((numOrNull(r.v2_rate) || 0) * hours);
      const vehTotal = round2(v1Total + v2Total);
      const gallons = numOrNull(r.gallons_ub);
      let ubRate = null, ubTotal = 0;
      if (gallons) {
        const ub = dustUbRate(r, rates);
        if (ub.gap) { rateGaps.add(ub.gap); ubTotal = null; }
        else { ubRate = ub.rate; ubTotal = round2(gallons * ub.rate); }
      } else {
        const ub = dustUbRate(r, rates);
        ubRate = ub.gap ? null : ub.rate;
      }
      rows.push({
        date, division: 'dust', book: 'Tracking',
        customer: str(r.company), location: str(r.location), state: str(r.state),
        company_man: str(r.company_man), unit: str(r.v1_unit),
        vehicle_1: str(r.vehicle1), vehicle_1_rate: numOrNull(r.v1_rate),
        vehicle_2: str(r.vehicle2), vehicle_2_rate: numOrNull(r.v2_rate),
        field_hours: hasTimes ? hours : null,
        vehicle_total: vehTotal,
        ub_gallons: gallons, ub_rate: ubRate, ub_total: ubTotal,
        invoice_total: ubTotal == null ? null : round2(vehTotal + ubTotal),
        unpriced: false,
        invoice_number: str(r.inv_number),
        invoice_sent: isoDate(r.inv_sent),
        payment_received: isoDate(r.inv_received),
        invoice_status: str(dustM.invoiceStatus({ ...r, date: date || '' }, today)),
        cm_approval: str(r.cm_approval),
        ...through('Tracking', r),
      });
    }

    // Other Billing — dustM.obRowTotals.
    const obRows = [];
    for (const r of obList || []) {
      const date = isoDate(r.date);
      if (!inWindow(scope, date)) continue;
      const t = dustM.obRowTotals(r);
      const qty = numOrNull(r.gallons_bags);
      const price = numOrNull(r.price_per_unit);
      const hrs = numOrNull(r.trucking_hrs);
      const rate = numOrNull(r.trucking_rate);
      // The page's own test for "quantity with nobody's price on it": no
      // material price and no trucking money either (dustMetrics' unpriced).
      const unpriced = t.quantity > 0 && !price && !(t.hours && rate);
      obRows.push({
        date, division: 'dust', book: 'Other Billing',
        customer: str(r.customer), location: str(r.destination), state: str(r.state),
        unit: str(r.truck_number),
        material: str(r.material), quantity: qty, measure: str(r.mu),
        price_per_unit: price, material_total: t.matTotal,
        trucking_hours: hrs, trucking_rate: rate, trucking_total: t.trkTotal,
        invoice_total: unpriced ? null : t.invTotal,
        unpriced,
        invoice_number: str(r.inv_number),
        driver: str(r.driver),
        ...through('Other Billing', r),
      });
    }
    const ob = capRows(obRows, r => r.date);

    // EES Other — dustM.eesRowTotals.
    const eesRows = [];
    for (const r of eesList || []) {
      const date = isoDate(r.actual_date);
      if (!inWindow(scope, date)) continue;
      const t = dustM.eesRowTotals(r);
      eesRows.push({
        date, division: 'dust', book: 'EES Other',
        customer: str(r.customer), location: str(r.location),
        unit: str(r.unit),
        activity: str(r.activity), ees_name: str(r.name), job_number: str(r.job_number),
        billable: t.billable,
        worked_hours: numOrNull(r.actual_hours),
        hourly_rate: numOrNull(r.rate),
        invoice_total: t.unpriced ? null : t.invTotal,
        unpriced: t.unpriced,
        driver: str(r.driver),
        ...through('EES Other', r),
      });
    }
    const ees = capRows(eesRows, r => r.date);

    // Below level 3 every line's money is held when the enrolment could not
    // be read (never shown on a guess), and an enrolled line's always.
    const all = rows.concat(ob.rows, ees.rows);
    if (holds) {
      for (const row of all) {
        if (!enrolUnread && !row._through) continue;
        for (const f of DUST_IC_MONEY) row[f] = null;
        // Off the field list, so never in an answer: the note below names
        // only the matched lines' customers.
        if (row._through) row._held = true;
      }
    }
    const heldFigures = matched => {
      const customers = new Map();
      let n = 0;
      for (const row of matched) {
        if (!row || !row._held) continue;
        n++;
        const name = row.customer || row._through;
        const k = String(name).trim().toLowerCase();
        if (!customers.has(k)) customers.set(k, name);
      }
      if (!customers.size) return [];
      const names = [...customers.values()];
      const shown = names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : '');
      return [{
        what: `Rates, totals, whether priced, and invoice number, dates and status, on ${n} line${n === 1 ? '' : 's'} billed to another company through Intercompany (customers: ${shown})`,
        why: 'not shown at this login\'s level; level 3 or admin in Dust Control shows them',
      }];
    };
    // Which fields a line holds back: a filter on one is not checked there.
    const heldOn = row => (row && row._held ? DUST_IC_MONEY : []);

    for (const g of rateGaps) unreadable.push(g);
    return {
      rows: all,
      capped: capped || ob.capped || ees.capped,
      unreadable,
      ...(unreadFigures.length ? { unreadFigures, unreadFields } : {}),
      ...(holds ? { heldFigures, heldOn } : {}),
    };
  },
};

// ── Intercompany ───────────────────────────────────────────────────────────

const IC_BLOB = 'fct_intercompany_billing_entries';
const IC_RATES_BLOB = 'fct_intercompany_rates';

const IC_SOURCE_LABEL = {
  [IC_SOURCES.TRUCKING]: 'Trucking',
  [IC_SOURCES.DUST_TRACKING]: 'Dust Tracking',
  [IC_SOURCES.DUST_OTHER_BILLING]: 'Dust Other Billing',
  [IC_SOURCES.DUST_EES_OTHER]: 'EES Other',
};

/**
 * Which unread rate one entry's IC amount would have depended on, or null
 * when its amount stands. Walks icRates' order: a flat-total source uses no
 * rate; trucking uses the saved truck rate (or the page's $121 default when
 * none was ever saved — which needs the saved rates READ to know); dust
 * tracking prices its UB gallons at the customer's own rate, else a non-zero
 * saved UB rate, else dust's shared one.
 */
function icRateGap(e, reads) {
  if (icM.DUST_FLAT_TOTAL_SOURCES.includes(e && e.source)) return null;
  if (icM.isTruckSource(e)) {
    return !reads.savedOk && numOrNull(e.total_hours) ? 'the saved intercompany rates' : null;
  }
  if (!numOrNull(e.gallons_ub)) return null;
  if (reads.dustCompanies === null) return 'the dust customers\' own UB rates';
  if (reads.overrides.has(String(e.company_name == null ? '' : e.company_name).trim().toLowerCase())) return null;
  if (!reads.savedOk) return 'the saved intercompany rates';
  if (reads.savedUb) return null;
  if (reads.dustUbRate === null) return 'the dust UB rate';
  return null;
}

// Who reads the intercompany list besides Intercompany: the divisions that
// send their entries into it, whose pages read it whole (api/lib/auth.js
// CROSS_DIVISION_CONTRIBUTORS). Never Paving, never a sales value.
const IC_VIA = ['trucking', 'dust'];

// An entry's figures that need level 3 or admin in Intercompany or in the
// division the entry came from (decision 9, D3 of PR 7's plan): what the
// customer was charged and at what fee, the UB gallons it bills, who drove,
// and its invoice state. The intercompany amount itself needs Intercompany
// (payIn); hours, the sent date and the entry's identity are level 1 up.
const IC_ENTRY_FULL = ['driver', 'ub_gallons', 'haul_fee', 'customer_total', 'ic_status', 'invoice_sent', 'payment_received', 'aged'];

/** The division an entry came from: 'trucking', 'dust', or null for any other source. */
const icSourceDivision = e => (icM.isTruckSource(e) ? 'trucking' : (isDustSource(e && e.source) ? 'dust' : null));

const num0 = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

/**
 * An entry's IC status worked out without its amount, for a reader the
 * amount is not offered to (decision 9): the amount is 0 exactly when the
 * entry carries nothing to price — a trucking entry with no hours (the truck
 * rate is never 0), a flat-total entry with a zero total, a Dust Tracking
 * entry with no vehicle totals and no UB gallons. A Dust Tracking entry whose
 * only charge is UB gallons turns on the UB rate, so it is null (held), not
 * guessed. Paid and Awaiting payment are decided before this.
 */
function icStatusUnpriced(e) {
  if (icM.DUST_FLAT_TOTAL_SOURCES.includes(e && e.source)) return num0(e.total) === 0 ? 'Nothing to bill' : 'Not invoiced';
  if (icM.isTruckSource(e)) return num0(e.total_hours) === 0 ? 'Nothing to bill' : 'Not invoiced';
  const vehicles = num0(e.v1_total) + num0(e.v2_total);
  if (num0(e.gallons_ub) === 0) return vehicles === 0 ? 'Nothing to bill' : 'Not invoiced';
  return vehicles === 0 ? null : 'Not invoiced';
}

const intercompanyBilling = {
  key: 'intercompany_billing',
  label: 'Intercompany billing',
  about: 'every billing entry Trucking and Dust Control sent to Intercompany, duplicates collapsed as the Intercompany page does — date, sending division and book, the company billed, customer, hours, what the customer was charged, the intercompany amount, and its invoice-sent and payment-received dates and status',
  divisions: ['intercompany'],
  // Trucking and Dust Control logins read the list too, without money below
  // level 3 (the owner's decision 9): their pages read it whole.
  readVia: IC_VIA,
  tierIn: (authz, d) => (d === 'intercompany' ? engine.tierVia(authz, d, IC_VIA) : null),
  needWords: 'level 3 or admin in Intercompany or in the division the entry came from',
  // Two logins at the same tier can be shown different figures (a Trucking
  // level 3 sees its own entries' charges, a Dust Control level 3 its own):
  // a shared answer may reach only a reader shown at least as much. Read by
  // Sharing (../mathis-share.js); the engine ignores both. Only the levels
  // that decide the rows (load() below) are named: Intercompany's level 3
  // alone when the asker has it, since it shows every entry's money whatever
  // their Trucking and Dust Control levels, as tier:intercompany:full;
  // otherwise each of Trucking and Dust Control the asker is level 3 in, as
  // icvia:<division>:full, which level 3 or admin in that division or in
  // Intercompany meets (Intercompany's level 3 is shown that division's
  // entries' money too). Level 1 and 2 in all three are shown the same rows,
  // so they name none.
  askerShaped: true,
  shapedBy: authz => (engine.tierIn(authz, 'intercompany') === 'full' ? [{ key: 'tier:intercompany:full' }]
    : IC_VIA.filter(d => engine.tierIn(authz, d) === 'full').map(d => ({ key: `icvia:${d}:full` }))),
  divisionLabel,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:             { type: 'date',   label: 'Date' },
    division:         { type: 'text',   label: 'Division' },
    from_division:    { type: 'text',   label: 'From' },
    source:           { type: 'text',   label: 'Book' },
    company:          { type: 'text',   label: 'Company billed' },
    customer:         { type: 'text',   label: 'Customer' },
    location:         { type: 'text',   label: 'Location' },
    description:      { type: 'text',   label: 'Description' },
    task_number:      { type: 'text',   label: 'Task #' },
    unit:             { type: 'text',   label: 'Unit' },
    job_number:       { type: 'text',   label: 'Job #' },
    billing:          { type: 'text',   label: 'Billing (EES)' },
    hours:            { type: 'number', label: 'Hours' },
    ub_gallons:       { type: 'number', need: 'full', label: 'UB gallons' },
    haul_fee:         { type: 'price',  need: 'full', label: 'Haul fee $/hr',
      noSum: 'haul_fee is a fee per hour, and hourly fees do not add. What was billed is sum of customer_total (or ic_amount); avg is only the plain average of the entries\' fees.' },
    customer_total:   { type: 'money',  need: 'full', label: 'Customer charge' },
    ic_amount:        { type: 'money',  need: 'full', payIn: 'intercompany', label: 'IC amount' },
    ic_status:        { type: 'text',   need: 'full', label: 'IC status' },
    invoice_sent:     { type: 'date',   need: 'full', label: 'Invoice sent' },
    payment_received: { type: 'date',   need: 'full', label: 'Payment received' },
    aged:             { type: 'bool',   need: 'full', label: 'Aged over 30 days' },
    sent_date:        { type: 'date',   label: 'Sent to IC' },
    driver:           { type: 'text',   need: 'full', label: 'Driver' },
  },
  defaultColumns: ['date', 'from_division', 'company', 'customer', 'hours', 'customer_total', 'ic_amount', 'ic_status', 'invoice_sent', 'payment_received'],
  limits: [
    { text: 'ic_amount is what the sending division bills the other company — the Intercompany page\'s IC Total. customer_total is what the end customer was charged. They are different figures: never add them, and never call either one profit.', payIn: 'intercompany' },
    { text: 'Trucking entries bill hours at the saved intercompany truck rate ($121 an hour when none has ever been saved, as the page does). Dust Tracking entries bill their vehicle totals plus UB gallons at the customer\'s UB rate. Dust Other Billing and EES Other entries carry their whole amount as sent.', payIn: 'intercompany' },
    { text: 'The intercompany amount, and the rates it is priced at, are level 3 and admin only in Intercompany; they are not offered here. Never work one out from hours or totals. customer_total is what the end customer was charged: never call it the intercompany amount, and never call it profit.', payOut: 'intercompany' },
    'Re-sent and replaced entries are already collapsed the way the page collapses them on load, so these rows and totals are the page\'s, not the raw record\'s.',
    'ic_status is the page\'s: Not invoiced (something to bill, no invoice sent date), Awaiting payment (invoice sent, no payment received date), Paid, or Nothing to bill ($0). aged means invoiced more than 30 days ago and still unpaid, as of the office\'s today.',
    { text: 'A null ic_amount with a rate named in `unreadable` means that rate could not be read: the amount is unknown — not $0 and not priced at a default. Hours and customer_total still stand.', payIn: 'intercompany' },
    'Only entries sent from Trucking and Dust Control are here. Labor the Intercompany page pulls in by itself from other records is not in this dataset.',
    'driver is level 3 and admin only, in Intercompany or in the division the entry came from (per-person hours).',
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const failed = (what, err) => { console.error(`[mathis-data] intercompany ${what} failed:`, err.message); return null; };
    // Decision 9: the intercompany amount, and the rates it is priced at, are
    // Intercompany's level 3 and admin. An entry's other level-3 figures are
    // shown where the login is level 3 or admin in Intercompany or in the
    // division the entry came from.
    const fullIn = { intercompany: engine.tierIn(c.authz, 'intercompany') === 'full',
      trucking: engine.tierIn(c.authz, 'trucking') === 'full', dust: engine.tierIn(c.authz, 'dust') === 'full' };
    const icFull = fullIn.intercompany;
    const entryFull = e => icFull || Boolean(fullIn[icSourceDivision(e)]);
    const [entries, ratesRead, dustUbRate, dustCompanies] = await Promise.all([
      readList(c, IC_BLOB),
      // Never read below Intercompany's level 3: nothing here is priced then.
      icFull ? ctx.readBlob(c, IC_RATES_BLOB) : null,
      icFull ? c.sql`SELECT ub_rate::float8 AS v FROM dust_settings WHERE company_code = ${c.companyCode}`
        .then(r => (r[0] && r[0].v) || 0, err => failed('dust UB rate', err)) : 0,
      icFull ? c.sql`SELECT name, ub_rate::float8 AS ub_rate FROM dust_companies WHERE company_code = ${c.companyCode}`
        .then(r => r, err => failed('dust customer UB rates', err)) : [],
    ]);
    if (entries === null) return { rows: [], unreadable: ['the intercompany billing record'] };

    // As icDigest: only an error or a refusal is an unread rate. A record that
    // was never saved means the page's own fallback, which the server shares.
    const savedOk = Boolean(ratesRead) && (ratesRead.status === 'ok' || ratesRead.status === 'empty');
    const blob = ratesRead && ratesRead.status === 'ok' && ratesRead.value && typeof ratesRead.value === 'object'
      && !Array.isArray(ratesRead.value) ? ratesRead.value : null;
    const rates = icM.icRates({ ratesBlob: blob, dustUbRate: dustUbRate || 0, dustCompanies: dustCompanies || [] });
    const overrides = new Set();
    for (const co of dustCompanies || []) {
      if (!co || co.name == null || co.ub_rate == null || co.ub_rate === '') continue;
      if (Number.isFinite(parseFloat(co.ub_rate))) overrides.add(String(co.name).trim().toLowerCase());
    }
    const reads = {
      savedOk, dustUbRate, dustCompanies, overrides,
      savedUb: Boolean(blob && blob.ub != null && (parseFloat(blob.ub) || 0) > 0),
    };

    // Aged against the office's today, as icDigest ages them: Vercel's UTC
    // turns the day over at 7 PM Eastern.
    const asOf = officeTime.localDate(new Date(), officeTime.DEFAULT_TZ);
    const agedCutoff = shiftIso(asOf, -icM.AR_AGED_DAYS);

    // Deduplicated over the WHOLE record first: which copy of an entry wins
    // is decided across every copy, whatever window is asked for.
    const deduped = icM.dedupeBillingEntries(entries);
    const gaps = new Set();
    const rows = [];
    const touched = new Set(Array.isArray(scope.fields) ? scope.fields : Object.keys(intercompanyBilling.fields));
    for (const e of deduped) {
      const date = isoDate(e.actual_date);
      if (!inWindow(scope, date)) continue;
      let amount = null;
      if (icFull) {
        const gap = icRateGap(e, reads);
        if (gap) gaps.add(gap);
        amount = gap ? null : icM.icAmount(e, rates);
      }
      const sent = isoDate(e.invoice_sent_date);
      const paid = isoDate(e.payment_received_date);
      const source = String(e.source || IC_SOURCES.TRUCKING);
      let status;
      if (paid) status = 'Paid';
      else if (sent) status = 'Awaiting payment';
      else if (icFull) status = amount === 0 ? 'Nothing to bill' : 'Not invoiced';
      else status = icStatusUnpriced(e);
      const row = {
        date,
        division: 'intercompany',
        from_division: isDustSource(source) ? 'Dust Control' : (icM.isTruckSource(e) ? 'Trucking' : str(source)),
        source: IC_SOURCE_LABEL[source] || str(source),
        company: str(e.company_name),
        customer: str(e.customer),
        location: str(e.location) || str(e.destination),
        description: str(e.description),
        task_number: str(e.task_number),
        unit: str(e.unit) || str(e.truck_number),
        job_number: str(e.job_number),
        billing: str(e.billing),
        hours: numOrNull(e.total_hours),
        ub_gallons: numOrNull(e.gallons_ub),
        haul_fee: numOrNull(e.haul_fee),
        customer_total: numOrNull(e.total),
        ic_amount: amount,
        ic_status: status,
        invoice_sent: sent,
        payment_received: paid,
        aged: Boolean(sent && sent < agedCutoff && !paid),
        // A stamp (when the bill went out): the office's day of it.
        sent_date: engine.officeDayOf(e.sent_at),
        driver: str(e.driver),
      };
      const from = icSourceDivision(e);
      // Which of its touched figures this login is not shown (`_held`, off
      // the field list, so never in an answer): the note below counts only
      // the entries the query matched.
      const heldHere = [];
      if (!entryFull(e)) {
        // Level 3 in neither Intercompany nor the division it came from: its
        // level-3 figures are not shown (the engine refuses them outright to
        // a login that is level 3 in none of the three).
        for (const f of IC_ENTRY_FULL) {
          row[f] = null;
          if (touched.has(f)) heldHere.push(`${f}|${from || 'other'}`);
        }
      } else if (!icFull && status === null && touched.has('ic_status')) {
        // A Dust Tracking entry whose whole charge is UB gallons: Nothing to
        // bill or Not invoiced turns on the UB rate, which is not read here.
        heldHere.push('ic_status|ub');
      }
      if (heldHere.length) row._held = heldHere;
      rows.push(row);
    }
    const out = capRows(rows, r => r.date);
    // One note per source: the figures held on its entries (the same ones on
    // each, those the query touched) and how many entries, as { what, why }:
    // the panel lists it under the table as "Not included: what — why".
    const heldFigures = matched => {
      const groups = new Map();
      for (const r of matched) {
        const keys = (r && r._held) || [];
        if (!keys.length) continue;
        const from = keys[0].split('|')[1];
        const fields = keys.map(k => k.split('|')[0]);
        const g = `${from}|${fields.join(',')}`;
        if (!groups.has(g)) groups.set(g, { from, fields, n: 0 });
        groups.get(g).n++;
      }
      const notes = [];
      for (const { from, fields, n } of groups.values()) {
        const labels = fields.map(f => intercompanyBilling.fields[f].label);
        const what = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels[0];
        const entries = `${n} entr${n === 1 ? 'y' : 'ies'}`;
        if (from === 'ub') {
          notes.push({ what: `${what}, on ${entries} whose only charge is UB gallons`,
            why: 'whether there is anything to bill turns on a price this login\'s level does not show; level 3 or admin in Intercompany shows it' });
        } else {
          const where = from === 'other' ? 'Intercompany' : `Intercompany or ${divisionLabel(from)}`;
          notes.push({ what: `${what}, on ${entries} sent from ${from === 'other' ? 'another source' : divisionLabel(from)}`,
            why: `not shown at this login's level; level 3 or admin in ${where} shows ${labels.length > 1 ? 'them' : 'it'}` });
        }
      }
      return notes;
    };
    // Which fields an entry holds back: a filter on one is not checked there.
    const heldOn = r => ((r && r._held) || []).map(k => k.split('|')[0]);
    return { rows: out.rows, capped: out.capped, unreadable: [...gaps], heldFigures, heldOn };
  },
};

// ── Safety Center ──────────────────────────────────────────────────────────

/**
 * The Safety Center's own level, not the engine's: an explicit safety grant
 * wins over the platform-admin default (safetyLevelFor in api/lib/safety.js),
 * so a platform admin set to "Read & sign" is crew here, as on the page. Only
 * canManage — level3 or admin — reads the report side (api/safety-signatures.js
 * and api/safety-hours.js), which is 'full'; a signer is 'basic' and so is
 * refused by these datasets' floor.
 */
function safetyTierIn(authz, division) {
  if (division !== safety.SAFETY_DIVISION) return null;
  if (ctx.resolveDivision(division, authz) !== division) return null;
  const caps = safety.safetyCapabilities(authz);
  if (!caps.canView) return null;
  return caps.canManage ? 'full' : 'basic';
}

const SAFETY_SCOPE_LIMIT = 'This is the Safety Center\'s supervisor side, for level 3 and admin in Safety only.';

const safetyDocuments = {
  key: 'safety_documents',
  label: 'Safety documents',
  about: 'every document the safety supervisor posted to the Safety Center — the week it covers, title, who posted it and when, whether it is archived or left out of the sign rate, and how many have signed it against how many are expected to',
  divisions: ['safety'],
  divisionLabel,
  tierIn: safetyTierIn,
  minTier: 'full',
  dateField: 'week_of',
  fields: {
    week_of:            { type: 'date',   need: 'full', label: 'Week of' },
    division:           { type: 'text',   need: 'full', label: 'Division' },
    title:              { type: 'text',   need: 'full', label: 'Title' },
    description:        { type: 'text',   need: 'full', label: 'Description' },
    posted_by:          { type: 'text',   need: 'full', label: 'Posted by' },
    posted_date:        { type: 'date',   need: 'full', label: 'Posted on' },
    archived:           { type: 'bool',   need: 'full', label: 'Archived' },
    excluded_from_rate: { type: 'bool',   need: 'full', label: 'Left out of sign rate' },
    signatures:         { type: 'number', need: 'full', label: 'Signatures' },
    roster_signed:      { type: 'number', need: 'full', label: 'Signed (expected people)' },
    expected_signers:   { type: 'number', need: 'full', label: 'Expected' },
    outstanding:        { type: 'number', need: 'full', label: 'Outstanding' },
    percent_signed:     { type: 'number', need: 'full', label: '% signed',
      noSum: 'percent_signed is one document\'s share of its roster that has signed, so percents of different documents do not add. A share over a group is metric ratio roster_signed per expected_signers (×100); avg is only the plain average of the documents\' shares.' },
  },
  defaultColumns: ['week_of', 'title', 'posted_by', 'roster_signed', 'expected_signers', 'outstanding', 'percent_signed', 'archived'],
  limits: [
    'One row per document, by the week it covers (week_of, always a Monday). The sign-off report leaves archived documents out unless asked: filter archived eq false to match it.',
    'expected_signers is everyone whose role grants them the Safety Center TODAY, not who was on the crew that week, so a form posted before somebody joined counts them as outstanding. roster_signed counts only those people; signatures counts every signature, including platform admins and people whose access was removed since, so it can be higher.',
    'outstanding is a count only. The names of who has not signed are on the Safety Center\'s sign-off report and are not in this data; point the user there rather than guessing who.',
    'excluded_from_rate means a supervisor left the document out of the Employee Sign Rate (a test form, say). Its signatures and everything else about it stand.',
    SAFETY_SCOPE_LIMIT,
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const from = scope.from || null;
    const to = scope.to || null;
    const tz = officeTime.DEFAULT_TZ;
    const docs = await c.sql`
      SELECT id, title, description, week_of::text AS week_of, uploaded_by,
             to_char(uploaded_at AT TIME ZONE ${tz}::text, 'YYYY-MM-DD') AS posted_date,
             (archived_at IS NOT NULL) AS archived,
             (rate_excluded_at IS NOT NULL) AS excluded_from_rate
        FROM safety_documents
       WHERE company_code = ${c.companyCode}
         AND (${from}::date IS NULL OR week_of >= ${from}::date)
         AND (${to}::date IS NULL OR week_of <= ${to}::date)
       ORDER BY week_of DESC, uploaded_at DESC
       LIMIT ${settings.rowCap + 1}
    `;
    const capped = docs.length > settings.rowCap;
    const kept = capped ? docs.slice(0, settings.rowCap) : docs;
    if (!kept.length) return { rows: [], capped };

    const ids = kept.map(d => d.id);
    // Who signed what, never how: no image, address or device is selected.
    const sigs = await c.sql`
      SELECT document_id, user_id
        FROM safety_signatures
       WHERE company_code = ${c.companyCode}
         AND document_id = ANY(${ids})
    `;
    // The roster the report counts against (requiredSigners, the report's own
    // read). Only ids leave it, and only as counts.
    let roster = null;
    try {
      roster = new Set((await safety.requiredSigners(c.sql, c.companyCode)).map(r => r.userId));
    } catch (err) {
      console.error('[mathis-data] safety roster failed:', err.message);
    }

    const byDoc = new Map(ids.map(id => [id, []]));
    for (const s of sigs) if (byDoc.has(s.document_id)) byDoc.get(s.document_id).push(s.user_id);

    const rows = kept.map(d => {
      const signers = byDoc.get(d.id) || [];
      const covered = roster ? signers.filter(u => roster.has(u)).length : null;
      return {
        week_of: d.week_of,
        division: 'safety',
        title: d.title,
        description: d.description,
        posted_by: d.uploaded_by,
        posted_date: d.posted_date,
        archived: d.archived,
        excluded_from_rate: d.excluded_from_rate,
        signatures: signers.length,
        roster_signed: covered,
        expected_signers: roster ? roster.size : null,
        outstanding: roster ? Math.max(0, roster.size - covered) : null,
        percent_signed: roster && roster.size ? Math.round((covered / roster.size) * 100) : null,
      };
    });
    return { rows, capped, unreadable: roster ? [] : ['the sign-off roster'] };
  },
};

const safetySignatures = {
  key: 'safety_signatures',
  label: 'Safety signatures',
  about: 'every signature on a Safety Center document — who signed (the full name they typed), which document and the week it covers, and the day and time they signed',
  divisions: ['safety'],
  divisionLabel,
  tierIn: safetyTierIn,
  minTier: 'full',
  dateField: 'signed_date',
  fields: {
    signed_date:       { type: 'date', need: 'full', label: 'Signed on' },
    signed_time:       { type: 'text', need: 'full', label: 'Time' },
    division:          { type: 'text', need: 'full', label: 'Division' },
    signer:            { type: 'text', need: 'full', label: 'Signer' },
    document:          { type: 'text', need: 'full', label: 'Document' },
    week_of:           { type: 'date', need: 'full', label: 'Week of' },
    document_archived: { type: 'bool', need: 'full', label: 'Document archived' },
    drew_signature:    { type: 'bool', need: 'full', label: 'Drew a signature' },
  },
  defaultColumns: ['signed_date', 'signed_time', 'signer', 'document', 'week_of'],
  limits: [
    'One row per signature, dated in the office\'s time (Eastern). A person signs a document once; a second tap adds no row.',
    'This lists signatures that exist. Who has NOT signed is not here: safety_documents carries the outstanding count, and the names are on the Safety Center sign-off report.',
    'signer is the full name the person typed when signing. drew_signature says whether they also drew a mark; the typed name and the acknowledgement are the signature either way.',
    SAFETY_SCOPE_LIMIT,
  ],
  async load(c, scope) {
    const from = scope.from || null;
    const to = scope.to || null;
    const tz = officeTime.DEFAULT_TZ;
    const raw = await c.sql`
      SELECT s.full_name, d.title, d.week_of::text AS week_of,
             (d.archived_at IS NOT NULL) AS archived,
             (s.signature_image IS NOT NULL) AS drew,
             to_char(s.signed_at AT TIME ZONE ${tz}::text, 'YYYY-MM-DD') AS signed_date,
             to_char(s.signed_at AT TIME ZONE ${tz}::text, 'HH24:MI') AS signed_time
        FROM safety_signatures s
        JOIN safety_documents d ON d.id = s.document_id AND d.company_code = s.company_code
       WHERE s.company_code = ${c.companyCode}
         AND (${from}::date IS NULL OR (s.signed_at AT TIME ZONE ${tz}::text)::date >= ${from}::date)
         AND (${to}::date IS NULL OR (s.signed_at AT TIME ZONE ${tz}::text)::date <= ${to}::date)
       ORDER BY s.signed_at DESC, s.id DESC
       LIMIT ${settings.rowCap + 1}
    `;
    const capped = raw.length > settings.rowCap;
    const rows = (capped ? raw.slice(0, settings.rowCap) : raw).map(r => ({
      signed_date: r.signed_date,
      signed_time: r.signed_time,
      division: 'safety',
      signer: r.full_name,
      document: r.title,
      week_of: r.week_of,
      document_archived: r.archived,
      drew_signature: r.drew,
    }));
    return { rows, capped };
  },
};

const SAFETY_ACTIVITY = new Map(safety.SAFETY_JOBS.map(j => [j.id, j.label]));

const safetyHours = {
  key: 'safety_hours',
  label: 'Safety hours',
  about: 'the safety days the crew filed on the Timesheet under the Safety Center — who, which day, which safety activity, hours and travel hours, and whether payroll has approved it, as the Safety Center\'s Hours tab reads them',
  divisions: ['safety'],
  divisionLabel,
  tierIn: safetyTierIn,
  minTier: 'full',
  dateField: 'date',
  fields: {
    date:         { type: 'date',   need: 'full', label: 'Date' },
    division:     { type: 'text',   need: 'full', label: 'Division' },
    employee:     { type: 'text',   need: 'full', label: 'Employee' },
    activity:     { type: 'text',   need: 'full', label: 'Activity' },
    hours:        { type: 'number', need: 'full', label: 'Hours' },
    travel_hours: { type: 'number', need: 'full', label: 'Travel hours' },
    status:       { type: 'text',   need: 'full', label: 'Status' },
    supervisor:   { type: 'text',   need: 'full', label: 'Supervisor' },
  },
  defaultColumns: ['date', 'employee', 'activity', 'hours', 'travel_hours', 'status'],
  limits: [
    'One row per person per safety day. status Approved is what the Safety Center\'s Hours tab logs; Submitted is still waiting on payroll. Filter status eq Approved for the log\'s figures, and say so when Submitted days are left out.',
    'hours is the day\'s worked hours as payroll computes them; travel_hours is on top of it, not inside it.',
    'There is no pay rate or dollar figure here: hours are hours.',
    'employee is the full name the person last signed a Safety Center form with, else their login name, as the Hours tab shows them.',
    SAFETY_SCOPE_LIMIT,
  ],
  async load(c, scope) {
    const from = scope.from || null;
    const to = scope.to || null;
    const raw = await c.sql`
      SELECT id, user_id, username, status, work_date::text AS work_date, job_id, job_label,
             computed_hours::float8 AS hours, travel_hours::float8 AS travel_hours, supervisor_name
        FROM timesheet_entries
       WHERE company_code = ${c.companyCode}
         AND entry_type = 'daily'
         AND division = ${safety.SAFETY_DIVISION}
         AND status IN ('submitted', 'approved')
         AND (${from}::date IS NULL OR work_date >= ${from}::date)
         AND (${to}::date IS NULL OR work_date <= ${to}::date)
       ORDER BY work_date DESC, id DESC
       LIMIT ${settings.rowCap + 1}
    `;
    const capped = raw.length > settings.rowCap;
    const kept = capped ? raw.slice(0, settings.rowCap) : raw;

    // The name each person last signed with — best effort, as
    // api/safety-hours.js does it: a failed read costs the names, not the hours.
    const names = new Map();
    const ids = [...new Set(kept.map(r => Number(r.user_id)).filter(Number.isInteger))];
    if (ids.length) {
      try {
        const rows = await c.sql`
          SELECT DISTINCT ON (user_id) user_id, full_name
            FROM safety_signatures
           WHERE company_code = ${c.companyCode}
             AND user_id = ANY(${ids}::int[])
           ORDER BY user_id, signed_at DESC
        `;
        for (const r of rows) {
          const n = String(r.full_name || '').trim();
          if (n) names.set(Number(r.user_id), n);
        }
      } catch (err) {
        console.warn('[mathis-data] safety signer names unavailable:', err.message);
      }
    }

    const rows = kept.map(r => ({
      date: r.work_date,
      division: 'safety',
      employee: names.get(Number(r.user_id)) || r.username,
      activity: r.job_label || SAFETY_ACTIVITY.get(r.job_id) || r.job_id,
      hours: r.hours,
      travel_hours: r.travel_hours,
      status: r.status === 'approved' ? 'Approved' : 'Submitted',
      supervisor: r.supervisor_name,
    }));
    return { rows, capped };
  },
};

module.exports = {
  datasets: [quarrySales, quarryProduction, dustBilling, intercompanyBilling, safetyDocuments, safetySignatures, safetyHours],
  divisionLabel,
  safetyTierIn,
  icRateGap,
  DUST_IC_MONEY,
  _settings: settings,
};
