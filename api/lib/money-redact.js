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

/** An answer that depends on who asks: not stored by the browser for whoever signs in next. */
function noStore(res) {
  res.setHeader('Cache-Control', 'private, no-store');
}

module.exports = {
  DAILY_MONEY_KEYS,
  TRUCKING_MONEY_KEYS,
  dailyRowWithoutMoney,
  truckingEntryWithoutMoney,
  noStore,
};
