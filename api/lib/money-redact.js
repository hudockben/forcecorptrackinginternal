'use strict';
/**
 * Job money left out of a read for a caller who is not sent it.
 *
 * The sales level follows the jobs it sold: when they run, what is hauled to
 * them and when. What a job costs is not its to see (SALES_LEVEL,
 * api/lib/auth.js), so its reads of Daily Tracking rows and trucking entries
 * come without their money. The keys are left out, not sent as 0 or blank:
 *   - a page tells "not sent" from "nothing charged" (intercompany.html
 *     draws "Hidden at your level", not $0);
 *   - a save of what was read leaves the stored money as it is: a money key
 *     a daily row does not carry keeps the stored column (api/daily-rows.js),
 *     and a rate sales sends, or leaves out, is not taken
 *     (api/lib/trucking-keep.js).
 * Such an answer is not kept by the browser either (noStore): the next login
 * on the same browser asks the server again.
 *
 * Below level 3 (level 1, level 2 and sales) a job's record is read the same
 * way: without what its bid is priced at (redactJob below). A save of such a
 * copy keeps the stored prices (api/lib/job-money-keep.js keepBid). The
 * sales level is sent a job's identity alone: its contract, change orders,
 * invoices and retention go too (salesJobShown below), and a sales save keeps
 * them as stored (keepSalesHidden there). So is a
 * division's lists record: without pay rates, machine rates or supplier
 * details (redactLists below). And so are Daily Tracking rows, each with its
 * "no price on file" flags in their place (dailyRowShown below); level 1 and
 * 2 still see a payroll haul's truck price and total (payrollHaulShown).
 */

// A Daily Tracking row's money, as api/daily-rows.js sends a row
// (dbRowToFrontend): the pay rate, the machine's price, a material's unit cost
// and cost, and the two totals an import may set.
const DAILY_MONEY_KEYS = Object.freeze(['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost']);
// A trucking entry's: its rate, and the rate the server replaced when it
// filled one from the equipment list (api/lib/trucking-keep.js).
const TRUCKING_MONEY_KEYS = Object.freeze(['rate', 'rate_was']);

function without(keys) {
  return item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const out = Object.assign({}, item);
    for (const k of keys) delete out[k];
    return out;
  };
}

/** A daily row as api/daily-rows.js sends it, without its money keys. */
const dailyRowWithoutMoney = without(DAILY_MONEY_KEYS);
/** A trucking entry without its rate. */
const truckingEntryWithoutMoney = without(TRUCKING_MONEY_KEYS);

// ── Daily Tracking rows below level 3 ───────────────────────────────────
// Below level 3 (level 1, level 2 and sales, in the row's division) a Daily
// Tracking row is read without its money keys (DAILY_MONEY_KEYS above), and
// says instead where it has no price on file (noPrice): the job pages mark
// those entries "No price on file", whose hours or units add nothing to the
// job's cost, so that someone who cannot see or set a rate knows to ask a
// level 3 or an admin. Worked out from the row as stored, never from the
// lists: a row stored at 0 keeps its mark once the list has a rate, since
// nothing prices it again until an input that sets its price changes
// (api/lib/daily-money.js). A price of 0 is "none" here, as the server stores
// a blank one as 0; a haul's rate of 0 is its price (the truck pays the
// driver), and a total an import set covers every part of its row:
//   labor     labour hours, and a pay rate of 0
//   equip     machine hours, a machine price of 0, and no machine total
//   material  units purchased, a unit cost of 0, and no material cost

// Read when called: api/lib/daily-money.js is not loaded with this file.
const isHaulRow = row => require('./daily-money').isHaul(row && row.field_type);
const amount = v => { const f = parseFloat(v); return Number.isFinite(f) ? f : 0; };

/** A daily row's "no price on file" flags, from the row as api/daily-rows.js sends it (with its money). */
function dailyNoPrice(row) {
  const out = { labor: false, equip: false, material: false };
  if (!row || typeof row !== 'object' || Array.isArray(row)) return out;
  if (amount(row.total_cost) > 0 || isHaulRow(row)) return out;
  out.labor    = amount(row.labor_hours) > 0 && amount(row.rate) === 0;
  out.equip    = amount(row.equip_hours) > 0 && amount(row.equip_unit_cost) === 0 && !(amount(row.equip_total_override) > 0);
  out.material = amount(row.units_purchased) > 0 && amount(row.unit_cost) === 0 && !(amount(row.material_cost) > 0);
  return out;
}

/** A daily row as sent below level 3: without its money keys, with its noPrice flags. */
function dailyRowShown(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  return Object.assign(dailyRowWithoutMoney(row), { noPrice: dailyNoPrice(row) });
}

// A payroll haul as the Trucking tab lists it (api/daily-rows.js
// ?trucking=1): level 1 and 2 see trucking money, so the truck's price and
// its total stay; the driver's pay rate and the material money go. (Sales is
// sent none of it: dailyRowWithoutMoney.)
const PAYROLL_HAUL_HIDDEN_KEYS = Object.freeze(DAILY_MONEY_KEYS.filter(k => k !== 'equip_unit_cost' && k !== 'equip_total_override'));
/** A payroll haul as sent to level 1 and 2: its truck's price and total, no other money. */
const payrollHaulShown = without(PAYROLL_HAUL_HIDDEN_KEYS);

// ── Daily Tracking rows read by the sales level ─────────────────────────
// What a row says of who worked and with what: the employee, the job class,
// the labour hours, the machine and its hours, and the crew size. The sales
// level is not sent them, as Mathis gives it no daily entry's people or hours:
// none of its tabs is Daily Tracking, and the Schedule it has draws a job's
// pace from the quantities. The keys are left out, not sent blank: a page
// tells "not sent" from "nobody", and a save of a row read so keeps what is
// stored under each of them (api/daily-rows.js PUT, peopleLeftOut).
const DAILY_PEOPLE_KEYS = Object.freeze(['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers']);
/** A daily row as sent to the sales level: as below level 3 (dailyRowShown), without DAILY_PEOPLE_KEYS. */
function salesDailyRowShown(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = dailyRowShown(row);
  for (const k of DAILY_PEOPLE_KEYS) delete out[k];
  return out;
}
// A payroll haul as the sales level's Trucking tab lists it: the driver, the
// truck and its hours stay, as on the tab's own entries (api/trucking.js),
// with no money; the job class, labour hours and crew size go.
const SALES_HAUL_HIDDEN_KEYS = Object.freeze(['job_class', 'labor_hours', 'num_laborers']);
/** A payroll haul as sent to the sales level: no money, no job class, labour hours or crew size. */
const salesHaulShown = row => without(SALES_HAUL_HIDDEN_KEYS)(dailyRowWithoutMoney(row));

// What a caller below level 3 is sent of a Cost Tracking row
// (fct_*cost_rows): which row it is and its status, nothing it is bid at.
// Enough for what those levels do with the rows: Paving's and Kiewit's Home
// lists the rows At Risk or On Hold, and a job set Complete completes its
// rows, saved back by id (api/lib/job-money-keep.js keepCostRows).
const COST_ROW_SHOWN_KEYS = Object.freeze(['id', 'cost_code', 'sub_code', 'status']);

/** A Cost Tracking row as sent below level 3: the keys of COST_ROW_SHOWN_KEYS it has, nothing else. */
function costRowShown(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = {};
  for (const k of COST_ROW_SHOWN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(row, k)) out[k] = row[k];
  }
  return out;
}

// ── A job's record below level 3 ────────────────────────────────────────
// What a job is bid at is level 3 and admin's: each bid line's price, and
// each year's share of the bid budget in the split by year. Below level 3 a
// job is read without them (api/data/[key].js), and each bid line carries in
// their place what the job pages draw from at that level (READ_MARKERS in
// api/lib/job-money-keep.js, never stored):
//   priced     true where the line has a price: the bid view locks a priced
//              line, as it did when it read the price;
//   pctWeight  the line's weight in percent complete, which weighs each line
//              by its bid dollars at every level (bidWeights below): its
//              share of the bid to 0.1%, so a line's dollars are not to be
//              worked back from the contract to the cent; and a line with no
//              bid dollars 0.001, whatever the bid comes to.
// The Daily Tracking rows a record still carries go without their money.
//
// A line is weighed at the quantity level 3 or admin last left it at. Turf's
// level 2 sets a line's quantity and change orders, and a weight that moved
// with them would say what the line's price is next to another's: set one
// line to 1 and another to 1,000, read the weights, and so on. So where a
// save below level 3 changes a priced line's quantity or change orders, the
// line keeps the ones it had for its weight (`pctBasis`, { quantity,
// change_orders }, put there by api/lib/job-money-keep.js keepBid and
// api/bid-items.js, never taken from what a save below level 3 sends), until
// a level 3 or admin sets them again (the job pages drop it then). Its own
// percent, the quantity run against the quantity bid, follows the quantity as
// it stands.

// The job-money rules (the price keys, what a price is). Read when called:
// api/lib/job-money-keep.js reads this file when it loads.
const keep = () => require('./job-money-keep');
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// The line as it is weighed: at the quantity and change orders level 3 or
// admin last left it at (pctBasis above), where a save below level 3 has
// changed them since.
function weighedLine(b) {
  if (!isObj(b) || !isObj(b.pctBasis)) return b;
  return Object.assign({}, b, { quantity: b.pctBasis.quantity, change_orders: b.pctBasis.change_orders });
}

// Whole units of 0.1% at or under `x` (a hair over a whole one is that one).
const tenthsUnder = x => Math.floor(x + 1e-9);

/**
 * Each bid line's weight in percent complete (pctWeight above), in the
 * lines' order. Level 3's page weighs a line by its bid dollars, |its
 * quantity, change orders in, at its unit_cost|, and a line with none (no
 * price, or no quantity) as one dollar (bidGroupPct); a cost code by its
 * lines' sum, and the job by its cost codes'. Here, over the bid's dollars
 * (each line's at the quantity it is weighed at, weighedLine):
 *   - each cost code (the lines' cost_code, as the pages group a bid) its
 *     share of them in whole tenths of a percent, adding up to 100.0 (the
 *     tenths left over go to the cost codes with the largest remainders);
 *   - each line with bid dollars the whole tenths its own share holds, and
 *     an even part of what its cost code has beyond its lines' whole tenths
 *     (where that comes to nothing, 0.001);
 *   - a line with no bid dollars 0.001, as is every line of a bid with none.
 * So a line's dollars are to be read to 0.1% of the bid and no closer, and a
 * cost code and the job read within about a point of what level 3 reads. The
 * weights are percents, rounded to six places; they add up to 100 over the
 * lines with bid dollars.
 *
 * Every weight is a share of the bid, never a figure worked from what the bid
 * comes to: the same bid at twice its prices weighs each line alike. Level 3's
 * one dollar for a line with none would not be: 100 over the bid's dollars,
 * to any figure, says what the bid comes to, and beside the contract, what
 * the job is to make. So where level 3 weighs such a line one dollar, this
 * weighs it 0.001, the share of one dollar in a $100,000 bid: on a bid of
 * some thousands of dollars the percents still read within a point of level
 * 3's (a $20,000 line half done beside twenty lines with no price: 49.99
 * against 49.95), and only a bid of a few dollars reads far off.
 */
const NO_DOLLARS_WEIGHT = 0.001;
function bidWeights(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const dollars = list.map(b => {
    if (!isObj(b)) return null;
    const d = Math.abs(keep().lineBudget(weighedLine(b)));
    return Number.isFinite(d) ? d : 0;
  });
  const total = dollars.reduce((s, d) => s + (d > 0 ? d : 0), 0);
  const out = list.map(() => NO_DOLLARS_WEIGHT);
  if (!(total > 0) || !Number.isFinite(total)) return out;
  const groups = new Map();
  list.forEach((b, i) => {
    if (!(dollars[i] > 0)) return;
    const cc = b.cost_code || '';
    if (!groups.has(cc)) groups.set(cc, []);
    groups.get(cc).push(i);
  });
  const gs = [...groups.values()].map(idx => {
    const exact = idx.reduce((s, i) => s + dollars[i], 0) * 1000 / total;
    return { idx, exact, tenths: tenthsUnder(exact) };
  });
  let left = 1000 - gs.reduce((s, g) => s + g.tenths, 0);
  gs.map((g, n) => ({ rem: g.exact - g.tenths, n }))
    .sort((a, b) => b.rem - a.rem || a.n - b.n)
    .forEach(({ n }) => { if (left > 0) { gs[n].tenths++; left--; } });
  gs.forEach(g => {
    const own = g.idx.map(i => tenthsUnder(dollars[i] * 1000 / total));
    const spread = Math.max(0, g.tenths - own.reduce((s, t) => s + t, 0)) / g.idx.length;
    g.idx.forEach((i, n) => {
      const w = Math.round((own[n] + spread) / 10 * 1e6) / 1e6;
      out[i] = w > 0 ? w : NO_DOLLARS_WEIGHT;
    });
  });
  return out;
}

/**
 * The weights by line id ({ <id>: pctWeight }), for an answer that says what
 * the bid now weighs: each line an id names alone (one with no id, or one
 * whose id two lines share, cannot be named, and keeps what it was read with).
 */
function bidWeightsById(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const w = bidWeights(list);
  const idOf = b => (isObj(b) && b.id !== undefined && b.id !== null && String(b.id) !== '' ? String(b.id) : null);
  const count = new Map();
  list.forEach(b => { const id = idOf(b); if (id !== null) count.set(id, (count.get(id) || 0) + 1); });
  const out = {};
  list.forEach((b, i) => { const id = idOf(b); if (id !== null && count.get(id) === 1) out[id] = w[i]; });
  return out;
}

/**
 * A job's record as sent below level 3: its bid lines without their price
 * keys (nor the quantity a line is weighed at, pctBasis), marked priced where
 * they have a price and each with its weight; its
 * split by year without each year's bid budget; the Daily Tracking rows it
 * carries without their money. Everything else as stored. Anything that is
 * not a record (a deleted job's null) as it is.
 */
function redactJob(record) {
  if (!isObj(record)) return record;
  const out = Object.assign({}, record);
  if (Array.isArray(record.bidItems)) {
    const { PRICE_KEYS, READ_MARKERS, hasPrice } = keep();
    const w = bidWeights(record.bidItems);
    out.bidItems = record.bidItems.map((b, i) => {
      if (!isObj(b)) return b;
      const line = Object.assign({}, b);
      for (const k of PRICE_KEYS) delete line[k];
      for (const k of READ_MARKERS) delete line[k];
      delete line.pctBasis;
      if (hasPrice(b)) line.priced = true;
      line.pctWeight = w[i];
      return line;
    });
  }
  const split = record['contract-years'];
  if (isObj(split) && Array.isArray(split.years)) {
    out['contract-years'] = Object.assign({}, split, {
      years: split.years.map(y => {
        if (!isObj(y)) return y;
        const year = Object.assign({}, y);
        delete year.bid;
        return year;
      }),
    });
  }
  if (Array.isArray(record.dailyRows)) out.dailyRows = record.dailyRows.map(dailyRowWithoutMoney);
  return out;
}

// ── A job's record read by the sales level ──────────────────────────────
// The sales level sees a job's identity on the pages: its name, number,
// client, place, dates and status. None of its money: Home, the job card
// and the Financials, which draw the contract and the invoices, are not
// among its tabs. Level 1 and 2 still see the contract, the invoices, what
// is invoiced to date and the retention, so these go for sales alone:
//   contract-amount, contract-value   the contract (Paving keys it in either);
//   revised-amount                    the contract with its change orders;
//   contract-cos                      the change orders, each an amount;
//   contract-years                    the contract split by year;
//   retention                         the percent held back;
//   invoices, invoiced                the invoices and what is billed to date;
//   invoiceCombosGone                 the combined invoices let go of here.
// And the same three under the snake_case names an older record may carry
// (api/executive/report.js reads them as the contract too). The keys are left
// out, not sent as 0 or blank: a page tells "not sent" from "nothing
// billed", and a sales save keeps what is stored under each of them
// (api/lib/job-money-keep.js keepSalesHidden).
// Nor what the job card holds beyond the job's identity (SALES_CARD_JOB_KEYS):
// the job's people (GC, PM, superintendent, estimator, client contact), its
// terms (contract type, prevailing wage, contract days), the crew and
// machines assigned to it, and the card's address, scope, notes, square
// footage, site, Home year and report switches; the Projection Planner's
// planned crews and the bid view's group measures. The card and the planner
// are level 1 and up (the Info tab, perm.canEdit), and none of the sales
// level's tabs (CRM, Schedule, Construction Schedule, purchase orders,
// Documents, Trucking) reads them: they read the name, number, client, dates,
// status and bid lines. The Construction Schedule fills a blank PM from the
// job's; a schedule's saved PM is not sent to the sales level either
// (scheduleShownToSales below). Nor is the job's Home pin (`pinned`, the
// star on the Home and Jobs cards, tracker.html togglePin), which no sales
// tab reads. Kept on a sales save as the money is. Payroll's split window,
// which offers a job's machines, reads them from the payroll endpoint
// (api/lib/payroll-machines.js). Nor the card's Field Type and Scope of
// Work (`field-type`, `scope-of-work`: Turf's and Paving's Project Details,
// picked from Manage Lists' Field Types and Scope of Work), which Mathis
// gives from level 1 up (mathis-data/jobs.js) and Custom Reporting, which a
// sales login cannot open, reads.
const SALES_CARD_JOB_KEYS = Object.freeze([
  'gc', 'pm', 'super', 'superintendent', 'estimator', 'client-contact',
  'contract-type', 'contract_type', 'prevailing_wage', 'contract-days', 'contract_days',
  'assigned_employees', 'assigned_equipment',
  'address', 'scope', 'field-type', 'scope-of-work', 'notes', 'sqft', 'site', 'home-year',
  'exclude-from-executive', 'exclude_from_executive', 'exclude-from-scheduler',
  'ppSchedule', 'bid-group-measures', 'pinned',
]);
const SALES_HIDDEN_JOB_KEYS = Object.freeze([
  'contract-amount', 'contract_amount', 'contract-value', 'contract_value',
  'revised-amount', 'revised_amount', 'contract-cos', 'contract-years',
  'retention', 'invoices', 'invoiced', 'invoiceCombosGone',
  ...SALES_CARD_JOB_KEYS,
]);
// What such a copy is marked with (`contractHidden: true`), as a bid line read
// without its price is (job-money-keep.js READ_MARKERS): a page keeps it in
// the job it holds, and in the browser's storage, and sends it back with
// every save of the job. Saved by anyone, a login moved up since that tab
// read it among them, the stored contract and invoices are kept. Never stored.
const SALES_COPY_MARKER = 'contractHidden';

// ── A bid line's change orders, read by the sales level ─────────────────
// Each change order says when the bid moved, by how much and why (its date,
// quantity and note). The sales level sees none of them: only the net
// quantity its Schedule adds to a line's bid quantity, which every page reads
// by summing qty_delta (tracker.html _schedCalcRow and _schedStatusHistory,
// paving.html the same). So a line's change orders go to it as one entry,
// { id: 'net', qty_delta, net: true }, the sum to six places. A line that
// has change orders carries the entry even where they come to nothing
// (qty_delta 0, which no page labels: each shows "CO +n" only where the net
// is not 0), so that every line read so is known as such a copy; a line with
// none stored gets none. A save of such a line keeps the stored ones
// (api/lib/job-money-keep.js keptLine; api/bid-items.js and a partial
// update refuse a line that carries the entry: hasNetChangeOrder there).
// (Sent none, a line whose change orders netted to 0 read as one that had
// none: its own save by its login moved up since stored none, and they were
// gone.)
const SALES_NET_CO_ID = 'net';
/**
 * A line's change orders as the sales level is sent them: none where none are
 * stored (no list, or an empty one), else one net entry, 0 where they net to
 * nothing (or to no number).
 */
function salesChangeOrders(cos) {
  if (cos === undefined || cos === null || (Array.isArray(cos) && !cos.length)) return [];
  const list = Array.isArray(cos) ? cos : [];
  const sum = list.reduce((s, co) => s + (isObj(co) ? (parseFloat(co.qty_delta) || 0) : 0), 0);
  const net = Number.isFinite(sum) ? Math.round(sum * 1e6) / 1e6 : 0;
  return [{ id: SALES_NET_CO_ID, qty_delta: net === 0 ? 0 : net, net: true }];
}
/** A bid line as the sales level is sent it: its change orders as salesChangeOrders gives them (a line with none as it is). */
function salesBidLineShown(b) {
  if (!isObj(b) || !Object.prototype.hasOwnProperty.call(b, 'change_orders')) return b;
  return Object.assign({}, b, { change_orders: salesChangeOrders(b.change_orders) });
}

// ── A job's construction schedule, read by the sales level ──────────────
// Its header names the job's project manager (header.pm), as the job card
// does, which the sales level is not sent (SALES_CARD_JOB_KEYS). So a
// schedule goes to it without that one field, marked so (`pmHidden: true`,
// never stored): the page shows "Not shown at your level" there, and a save
// of the schedule by the sales level, or of a copy so marked by anyone, keeps
// the stored PM (api/lib/job-money-keep.js keepSchedulePm). The rows, dates
// and the rest of the header as stored.
const SCHEDULE_PM_MARKER = 'pmHidden';
/** A construction schedule as the sales level is sent it (above); anything that is not a record (none stored) as it is. */
function scheduleShownToSales(value) {
  if (!isObj(value)) return value;
  const out = Object.assign({}, value);
  if (isObj(value.header)) {
    out.header = Object.assign({}, value.header);
    delete out.header.pm;
  }
  out[SCHEDULE_PM_MARKER] = true;
  return out;
}

/**
 * A job's record as the sales level is sent it: as below level 3
 * (redactJob), without its contract, change orders, invoices and retention
 * (SALES_HIDDEN_JOB_KEYS), and marked so (SALES_COPY_MARKER). Each bid line
 * with its change orders as one net entry (salesBidLineShown): its weight in
 * percent complete was worked out from them as stored. Anything that is not
 * a record (a deleted job's null) as it is.
 * The Daily Tracking rows an old record still carries (from before each row
 * was stored on its own) go as from /api/daily-rows: without who worked
 * (DAILY_PEOPLE_KEYS). The page that moves one out sends it as read, and the
 * row takes those keys from the record (api/daily-rows.js carriedPeople).
 */
function salesJobShown(record) {
  if (!isObj(record)) return record;
  const out = redactJob(record);
  if (Array.isArray(out.bidItems)) out.bidItems = out.bidItems.map(salesBidLineShown);
  for (const k of SALES_HIDDEN_JOB_KEYS) delete out[k];
  if (Array.isArray(out.dailyRows)) {
    out.dailyRows = out.dailyRows.map(r => {
      if (!isObj(r)) return r;
      const row = Object.assign({}, r);
      for (const k of DAILY_PEOPLE_KEYS) delete row[k];
      return row;
    });
  }
  out[SALES_COPY_MARKER] = true;
  return out;
}

// ── A division's lists below level 3 ────────────────────────────────────
// Each job division keeps its pick lists in one record (fct_lists,
// fct_paving_lists, fct_kiewit_lists, fct_mansio_lists): the employee roster
// with each man's pay rates, the equipment list with each machine's rate, the
// suppliers with their details, and the plain lists. Pay and machine rates
// are level 3 and admin money, and a supplier's details are drawn only on
// Admin → Suppliers, which is theirs too. Below level 3 the lists are read
// (api/data/[key].js) with:
//   employees            each man without his rates (the names the pages and
//                        the server have read them under, older ones too);
//   equipment            each machine without its rate (Turf's oldest list,
//   (and equipmentList)  equipmentList, the same);
//   suppliers            each one as its name alone;
//   the rest             as stored.
// A name stored as a bare string stays one. The pages read a missing rate as
// 0 and price nothing from it below level 3: the server prices those rows
// (api/lib/daily-money.js) and trucking entries (api/lib/trucking-keep.js)
// from the lists as stored, and a save of what was read keeps the stored
// rates and details (api/lib/lists-keep.js).
const EMPLOYEE_RATE_KEYS = Object.freeze(['non_prevailing_rate', 'prevailing_rate', 'rate', 'pw_rate', 'non_pw_rate', 'pwRate', 'nonPwRate']);
// register_rate: the sheet's rate beside a division's own (equipment-rename.js registerEl).
// own_rate: the mark that the division typed a rate of its own, which says
// which machines have one: not sent where the rate is not.
const EQUIPMENT_RATE_KEYS = Object.freeze(['unit_cost', 'unitCost', 'register_rate', 'own_rate']);
const LIST_RATE_KEYS = Object.freeze({ employees: EMPLOYEE_RATE_KEYS, equipment: EQUIPMENT_RATE_KEYS, equipmentList: EQUIPMENT_RATE_KEYS });

/** A supplier as sent below level 3: its name alone (a bare string as it is). */
function supplierShown(s) {
  if (!isObj(s)) return s;
  return Object.prototype.hasOwnProperty.call(s, 'name') ? { name: s.name } : {};
}

/**
 * A division's lists record as sent below level 3 (above). Anything that is
 * not a record (null where none is stored) as it is: a page reads an
 * answered null as "no lists yet", so a record is never made one.
 */
function redactLists(value) {
  if (!isObj(value)) return value;
  const out = Object.assign({}, value);
  for (const [list, keys] of Object.entries(LIST_RATE_KEYS)) {
    if (Array.isArray(value[list])) out[list] = value[list].map(without(keys));
  }
  if (Array.isArray(value.suppliers)) out.suppliers = value.suppliers.map(supplierShown);
  return out;
}

/** An answer that depends on who asks: not stored by the browser for whoever signs in next. */
function noStore(res) {
  res.setHeader('Cache-Control', 'private, no-store');
}

module.exports = {
  DAILY_MONEY_KEYS,
  TRUCKING_MONEY_KEYS,
  COST_ROW_SHOWN_KEYS,
  dailyRowWithoutMoney,
  dailyNoPrice,
  dailyRowShown,
  PAYROLL_HAUL_HIDDEN_KEYS,
  payrollHaulShown,
  DAILY_PEOPLE_KEYS,
  salesDailyRowShown,
  SALES_HAUL_HIDDEN_KEYS,
  salesHaulShown,
  truckingEntryWithoutMoney,
  costRowShown,
  bidWeights,
  bidWeightsById,
  redactJob,
  SALES_CARD_JOB_KEYS,
  SALES_HIDDEN_JOB_KEYS,
  SALES_COPY_MARKER,
  SALES_NET_CO_ID,
  salesChangeOrders,
  salesBidLineShown,
  SCHEDULE_PM_MARKER,
  scheduleShownToSales,
  salesJobShown,
  EMPLOYEE_RATE_KEYS,
  EQUIPMENT_RATE_KEYS,
  supplierShown,
  redactLists,
  noStore,
};
