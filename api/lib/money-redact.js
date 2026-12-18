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

/** An answer that depends on who asks: not stored by the browser for whoever signs in next. */
function noStore(res) {
  res.setHeader('Cache-Control', 'private, no-store');
}

module.exports = {
  DAILY_MONEY_KEYS,
  TRUCKING_MONEY_KEYS,
  COST_ROW_SHOWN_KEYS,
  dailyRowWithoutMoney,
  truckingEntryWithoutMoney,
  costRowShown,
  noStore,
};
