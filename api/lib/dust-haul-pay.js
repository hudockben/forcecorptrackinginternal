'use strict';
/**
 * Haul prices in the payroll approve window, below Payroll level 3.
 *
 * Payroll's approve and Edit Row windows for a trucking day or a dust
 * customer haul used to be handed every price the day could carry: each
 * Truck Tracking row's haul fee (and the office's backup fee beside it), each
 * Dust Control Tracking row's vehicle rates, each Other Billing row's price
 * and trucking rate, and every dust customer's default vehicle rates and the
 * equipment's own rates. The trucking office's per-customer haul rates came
 * down /api/truck-division?lists=1 for the fee pre-fill. Those are money the
 * Payroll page shows only at level 3 and admin, as it does the quarry pay
 * rates (api/lib/quarry-pay.js).
 *
 * Below Payroll level 3 (a payroll approver whose role map says level 1 or
 * level 2), none of it is sent:
 *
 *   splitForCaller    GET ?action=split, trucking and dust days: the rows
 *                     and the customers come without a price on them, and
 *                     the answer says moneyHidden.
 *   listsForCaller    GET /api/truck-division?lists=1: the rosters without
 *                     the customers' rates, and the answer says ratesHidden.
 *   entryAnswerForCaller, auditEventsForCaller
 *                     an entry as /api/timesheet-entries answers it, and the
 *                     copies of entries /api/timesheet-audit-log answers: the
 *                     split a day was approved with carries no price on a row
 *                     it sent to Trucking or Dust Control.
 *
 * and the approval or re-split that login makes is priced on the server
 * (priceBodyForCaller), whatever its window sent, by the figures a level 3
 * window opens a haul with:
 *
 *   - a haul already posted for this day, on the same leg, to the same
 *     customer (and, for a vehicle rate, the same vehicle) keeps the figure
 *     it was posted at — a price a level 3 login typed is never replaced by
 *     one that cannot see it (the quarry rule since 65bfcda2);
 *   - anything else takes what the server fills in when no price is sent:
 *     the customer's haul rate from the trucking office's Manage Lists for a
 *     Truck Tracking row, the customer's default vehicle rate (else the
 *     equipment's own rate) for a Dust Control Tracking row, and a blank
 *     price and trucking rate for an Other Billing row — what a level 3
 *     window opens a fresh haul with;
 *   - a posted haul with no fee on it takes its customer's rate, as the
 *     level 3 window's fee pre-fill does.
 *
 * One difference, on purpose: a posted haul moved to another customer (or,
 * for a vehicle rate, another vehicle) is priced as a fresh haul for that
 * customer — its haul rate or vehicle rate, and a blank price and trucking
 * rate for an Other Billing row. A level 3 window keeps whatever its boxes
 * held, and the approver there sees it and can change it; below level 3
 * nobody sees it, so the haul is never left billing the new customer at the
 * old customer's price.
 *
 * Which posted haul a leg is: the one the window says it built the leg from
 * while that haul is still as the window read it, else the posted haul that
 * is (a retry, a second tab, an older tab whose colleague removed a haul),
 * each posted haul given to one leg at most (claimPosted).
 *
 * A page opened before this change (it may hold prices it was sent then)
 * is treated the same way: whatever it sends below level 3 is priced here.
 * A page opened below level 3 whose login has since been promoted says
 * moneyHidden in its body; its prices are set here too, so the blank boxes
 * it showed are never saved as cleared prices.
 *
 * Level 3, admin and a platform admin are unchanged.
 *
 * No price is ever written from what the caller cannot see: when the posted
 * rows cannot be read the approval is refused (the caller answers 503) and
 * nothing is written.
 */
const QP = require('./quarry-pay');

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const norm = v => String(v == null ? '' : v).trim().toLowerCase();

/** Whether this login is shown haul prices in the approve window. */
const seesHaulPrices = payload => QP.seesPayrollPay(payload);

// The prices on each kind of row the window reads.
const TRUCK_ROW_MONEY = ['haul_fee', 'haul_fee_override', 'haul_fee_payroll', 'rate', 'total'];
const DUST_ROW_MONEY  = ['v1_rate', 'v2_rate', 'haul_fee', 'rate', 'total', 'v1_total', 'v2_total', 'ub_total'];
const OB_ROW_MONEY    = ['price_per_unit', 'trucking_rate', 'trucking_rate_shown',
  'price_per_unit_override', 'price_per_unit_payroll', 'trucking_rate_override', 'trucking_rate_payroll', 'total'];
const EES_ROW_MONEY   = ['rate', 'total'];
const CO_MONEY        = ['v1_rate', 'v2_rate', 'ub_rate'];
// The prices a body can carry on a haul (a trucking leg, a dust leg, a
// split row sent to Trucking or Dust Control).
const LEG_PRICES = ['haul_fee', 'v1_rate', 'v2_rate', 'price_per_unit', 'trucking_rate', 'trucking_rate_shown'];

function omit(obj, keys) {
  if (!isObj(obj)) return obj;
  const out = {};
  for (const k of Object.keys(obj)) if (!keys.includes(k)) out[k] = obj[k];
  return out;
}
const omitAll = (list, keys) => (Array.isArray(list) ? list.map(r => omit(r, keys)) : list);

/**
 * GET ?action=split for a trucking or dust day, as `payload` may read it.
 * Below Payroll level 3: every price off the rows, the customers and the
 * equipment, and moneyHidden: true.
 */
function splitForCaller(answer, payload) {
  if (!isObj(answer) || seesHaulPrices(payload)) return answer;
  const out = { ...answer, moneyHidden: true };
  if (isObj(answer.trucking)) {
    out.trucking = {
      ...answer.trucking,
      row:  answer.trucking.row ? omit(answer.trucking.row, TRUCK_ROW_MONEY) : answer.trucking.row,
      rows: omitAll(answer.trucking.rows, TRUCK_ROW_MONEY),
    };
  }
  if (isObj(answer.dust)) {
    const d = answer.dust;
    const options = isObj(d.options)
      ? { ...omit(d.options, CO_MONEY),
          equipment: Array.isArray(d.options.equipment) ? d.options.equipment.map(e => omit(e, ['vehicle_rate'])) : d.options.equipment }
      : d.options;
    out.dust = {
      ...d,
      row:       d.row ? omit(d.row, DUST_ROW_MONEY) : d.row,
      rows:      omitAll(d.rows, DUST_ROW_MONEY),
      ob_rows:   omitAll(d.ob_rows, OB_ROW_MONEY),
      ees_rows:  omitAll(d.ees_rows, EES_ROW_MONEY),
      options,
      companies: omitAll(d.companies, CO_MONEY),
    };
  }
  return out;
}

/**
 * The rows a turf day sent to another division (GET ?action=split), as
 * `payload` may read them: below Payroll level 3, a row sent to Trucking or
 * Dust Control carries no price.
 */
function splitDestsForCaller(rows, payload) {
  if (!Array.isArray(rows) || seesHaulPrices(payload)) return rows;
  return rows.map(r => {
    if (!isObj(r) || !isObj(r.dest) || !isObj(r.dest.extras)) return r;
    const div = norm(r.dest.division);
    if (div !== 'trucking' && div !== 'dust') return r;
    return { ...r, dest: { ...r.dest, extras: omit(r.dest.extras, LEG_PRICES) } };
  });
}

/**
 * A timesheet entry as an answer hands it to `payload`: the split it was
 * approved with (proposed_split) without the price on a row sent to
 * Trucking or Dust Control, below Payroll level 3 (splitDestsForCaller).
 */
function entryForCaller(entry, payload) {
  if (!isObj(entry) || !Array.isArray(entry.proposed_split) || seesHaulPrices(payload)) return entry;
  return { ...entry, proposed_split: splitDestsForCaller(entry.proposed_split, payload) };
}

/** An answer of /api/timesheet-entries ({ entry } or { entries }), as `payload` may read it. */
function entryAnswerForCaller(body, payload) {
  if (!isObj(body) || seesHaulPrices(payload)) return body;
  let out = body;
  if (isObj(body.entry)) out = { ...out, entry: entryForCaller(body.entry, payload) };
  if (Array.isArray(body.entries)) out = { ...out, entries: body.entries.map(e => entryForCaller(e, payload)) };
  return out;
}

/** The events /api/timesheet-audit-log answers, as `payload` may read them:
 *  each copy of an entry (snapshot) on the same terms as entryForCaller. */
function auditEventsForCaller(events, payload) {
  if (!Array.isArray(events) || seesHaulPrices(payload)) return events;
  return events.map(ev => (isObj(ev) && isObj(ev.snapshot) ? { ...ev, snapshot: entryForCaller(ev.snapshot, payload) } : ev));
}

/**
 * GET /api/truck-division?lists=1, as `payload` may read it: the customers'
 * haul rates only at Payroll level 3 and admin.
 */
function listsForCaller(answer, payload) {
  if (!isObj(answer) || !isObj(answer.lists) || seesHaulPrices(payload)) return answer;
  const { rates, ...lists } = answer.lists;   // eslint-disable-line no-unused-vars
  return { ...answer, lists, ratesHidden: true };
}

/** The legs of a body's `dust` (the three shapes validateDustInjection takes), or null. */
function dustLegsOf(raw) {
  if (Array.isArray(raw)) return raw;
  if (isObj(raw) && Array.isArray(raw.rows)) return raw.rows;
  if (isObj(raw)) return [raw];
  return null;
}

const blankNum = v => v == null || String(v).trim() === '';
const hhmm = v => String(v == null ? '' : v).trim().slice(0, 5);
// A haul as the payroll window can tell one from another: its clock window
// and the customer it bills.
const ident = (start, end, who) => `${hhmm(start)}|${hhmm(end)}|${norm(who)}`;

/** The posted haul a leg says it was built from: the leg number the window
 *  read it at (posted_leg) and the haul as it read it there (posted_as). */
function markOf(leg) {
  if (!isObj(leg) || !isObj(leg.posted_as)) return null;
  const n = Number(leg.posted_leg);
  if (!Number.isInteger(n) || n < 1) return null;
  const a = leg.posted_as;
  return { n, as: ident(a.start, a.end, a.company) };
}

/**
 * Which posted row of one kind (Truck Tracking, Dust Control Tracking or
 * Other Billing) each leg of a body was built from, each posted row given to
 * one leg at most. `stored` maps leg number → posted row; `storedIdent` and
 * `legIdent` say what a posted row and a body leg are (ident).
 *
 * The posted rows may have changed since the window read them: a retry after
 * an answer was lost, a second tab, an older tab whose colleague removed a
 * haul. So a leg's mark is taken only while the row at that leg is still the
 * haul the window read there; else the row that is that haul now, wherever it
 * went; else (a leg that came from a posted haul, or any leg of a window that
 * sends no marks) a row that is exactly the haul the leg now describes; and a
 * window that sends no marks and kept every haul is read by position, as
 * before. Anything else is a haul the posted rows do not have, priced as new.
 */
function claimPosted(legs, stored, storedIdent, legIdent, { unmarked, sameCount, at = null, timeless = false }) {
  const got = legs.map(() => null);
  const taken = new Set();
  const order = [...stored.keys()].sort((a, b) => a - b);
  // `timeless`: the posted rows carry the day's window, not each haul's (a
  // day posted as one haul), so a haul is told by its customer alone.
  const key = id => (timeless ? id.split('|').slice(2).join('|') : id);
  const same = (r, id) => key(storedIdent(r)) === key(id);
  const take = (i, n) => { got[i] = stored.get(n); taken.add(n); };
  const find = id => order.find(n => !taken.has(n) && same(stored.get(n), id));
  const marks = legs.map(markOf);
  marks.forEach((m, i) => {
    if (m && stored.has(m.n) && !taken.has(m.n) && same(stored.get(m.n), m.as)) take(i, m.n);
  });
  marks.forEach((m, i) => {
    if (got[i] || !m) return;
    const n = find(m.as);
    if (n != null) take(i, n);
  });
  legs.forEach((leg, i) => {
    if (got[i] || !(marks[i] || unmarked)) return;
    const n = find(legIdent(leg));
    if (n != null) take(i, n);
  });
  // By position: leg i of the day (`at` says where each leg given sits in
  // the day, when they are one grid's legs) is posted leg i + 1.
  if (unmarked && sameCount) {
    legs.forEach((leg, i) => {
      const n = (at ? at[i] : i) + 1;
      if (!got[i] && stored.has(n) && !taken.has(n)) take(i, n);
    });
  }
  return got;
}

/**
 * Price an approval or re-split of entry `entryId` on the server (see the
 * header). `body` is changed in place. `H` is the handful of helpers in
 * api/timesheet-entries.js that read what a day has posted:
 *
 *   needsTruckTrackingRow, needsDustTrackingRow, legDest,
 *   truckingSplitForEntry, dustSplitForEntry, obSplitForEntry,
 *   dustOptionsForEntry
 *
 * Throws when the entry or its posted rows cannot be read.
 */
async function priceBodyForCaller(sql, companyCode, entryId, body, H) {
  if (!isObj(body)) return 0;
  const pageHid = body.moneyHidden === true;
  delete body.moneyHidden;

  // A turf day's rows sent to Trucking or Dust Control: the window sends no
  // price on them at any level (the server fills each in), so none is taken.
  if (Array.isArray(body.split)) {
    for (const r of body.split) {
      if (!isObj(r) || !isObj(r.dest)) continue;
      for (const k of ['trucking', 'dust']) if (isObj(r.dest[k])) for (const f of LEG_PRICES) delete r.dest[k][f];
    }
  }

  const truck = isObj(body.trucking) ? body.trucking : null;
  const truckLegs = truck && Array.isArray(truck.rows) ? truck.rows : null;
  const dustLegs = dustLegsOf(body.dust);
  // Where each leg came from, as a window opened below level 3 says it: the
  // posted haul it was built from (posted_leg, and posted_as: that haul as
  // the window read it), or nothing for a haul added in the window. A window
  // that says nothing of the kind at all (one opened before this change) is
  // read by what each leg is, and by position while it kept every haul
  // (claimPosted).
  const anyMark = [...(truckLegs || []), ...(dustLegs || [])].some(l => isObj(l) && l.posted_leg !== undefined);
  const unmarked = !pageHid && !anyMark;
  const dropMarks = () => {
    for (const l of (truckLegs || [])) if (isObj(l)) { delete l.posted_leg; delete l.posted_as; }
    for (const l of (dustLegs || [])) if (isObj(l)) { delete l.posted_leg; delete l.posted_as; }
  };
  if (!truck && !dustLegs) return 0;

  // Strip every price first: whatever happens below, nothing the caller sent
  // is written.
  if (truck) {
    delete truck.haul_fee;
    for (const l of (truckLegs || [])) if (isObj(l)) delete l.haul_fee;
  }
  for (const l of (dustLegs || [])) if (isObj(l)) for (const f of LEG_PRICES) delete l[f];

  const entryRows = entryId ? await sql`
    SELECT id, entry_type, division, job_id, job_label, split_destinations, truck_unit
    FROM timesheet_entries WHERE id = ${entryId} AND company_code = ${companyCode}
  ` : [];
  const entry = entryRows[0];
  if (!entry) { dropMarks(); return 0; }
  const truckDay = H.needsTruckTrackingRow(entry) || H.needsDustTrackingRow(entry);
  const dustDay = H.needsDustTrackingRow(entry);

  const [postedTruck, postedDust, postedOb, dayOpts] = await Promise.all([
    truck && truckDay ? H.truckingSplitForEntry(sql, companyCode, entry) : { rows: [] },
    dustLegs && dustDay ? H.dustSplitForEntry(sql, companyCode, entry) : { rows: [] },
    dustLegs && dustDay ? H.obSplitForEntry(sql, companyCode, entry) : { rows: [] },
    dustLegs && dustDay ? H.dustOptionsForEntry(sql, companyCode, entry, '') : null,
  ]);
  const byLeg = list => {
    const m = new Map();
    for (const r of ((list && list.rows) || [])) if (isObj(r) && Number.isInteger(Number(r.leg))) m.set(Number(r.leg), r);
    return m;
  };
  const truckAt = byLeg(postedTruck), dustAt = byLeg(postedDust), obAt = byLeg(postedOb);
  // How many hauls the day has posted, whichever grid each went to.
  const postedCount = new Set([...truckAt.keys(), ...dustAt.keys(), ...obAt.keys()]).size;

  // ── Truck Tracking: the haul fee ────────────────────────────────────────
  // The customer a leg bills is the one insertTruckingRows writes: the name
  // on the leg, else the timesheet's.
  if (truck && truckDay) {
    const dayCustomer = String(entry.job_label || entry.job_id || '');
    const companyOf = leg => (isObj(leg) && leg.company !== undefined && String(leg.company).trim() !== '' ? leg.company : dayCustomer);
    const split = Boolean(truckLegs && truckLegs.length);
    // A day saved as one haul (no rows) is the day's one posted haul.
    const prevs = split
      ? claimPosted(truckLegs, truckAt, r => ident(r.actual_start, r.actual_end, r.customer),
          leg => ident(isObj(leg) ? leg.start_time : '', isObj(leg) ? leg.end_time : '', companyOf(leg)),
          // A day posted as one haul wrote that haul with the day's own window
          // (insertTruckingRows: one leg is not a split).
          { unmarked, sameCount: truckLegs.length === postedCount, timeless: postedCount === 1 })
      : [postedCount === 1 ? truckAt.get(1) || null : null];
    (split ? truckLegs : [null]).forEach((leg, i) => {
      const prev = prevs[i];
      if (!prev || blankNum(prev.haul_fee)) return;   // the customer's rate, filled in by the insert
      if (norm(companyOf(leg)) !== norm(prev.customer)) return;
      if (isObj(leg)) leg.haul_fee = String(prev.haul_fee);
      else truck.haul_fee = String(prev.haul_fee);
    });
  }

  // ── Dust Control Tracking and Other Billing ─────────────────────────────
  if (dustLegs && dustDay) {
    const dayCompany = dayOpts && dayOpts.company ? String(dayOpts.company) : String(entry.job_label || '');
    const companyOf = leg => (isObj(leg) && own(leg, 'company') && String(leg.company).trim() !== '' ? leg.company : dayCompany);
    const rowIdent = r => ident(r.start_time, r.end_time, r.company);
    const legIdent = leg => ident(isObj(leg) ? leg.start_time : '', isObj(leg) ? leg.end_time : '', companyOf(leg));
    const opts = { unmarked, sameCount: dustLegs.length === postedCount };
    // Each grid's posted rows claimed by the legs sent to that grid.
    const destOf = leg => (isObj(leg) ? H.legDest(leg) : null);
    const claimFor = (dest, stored) => {
      const at = [];
      const legs = [];
      dustLegs.forEach((leg, i) => { if (destOf(leg) === dest) { at.push(i); legs.push(leg); } });
      const got = claimPosted(legs, stored, rowIdent, legIdent, { ...opts, at });
      const out = new Map();
      at.forEach((i, k) => { if (got[k]) out.set(i, got[k]); });
      return out;
    };
    const dustPrev = claimFor('dust', dustAt), obPrev = claimFor('ob', obAt);
    dustLegs.forEach((leg, i) => {
      if (!isObj(leg)) return;
      const company = companyOf(leg);
      const dest = destOf(leg);
      if (dest === 'dust') {
        const prev = dustPrev.get(i);
        if (!prev || norm(prev.company) !== norm(company)) return;
        for (const k of [1, 2]) {
          const v = leg['vehicle' + k];
          if (typeof v !== 'string' || norm(v) !== norm(prev['vehicle' + k])) continue;
          leg[`v${k}_rate`] = prev[`v${k}_rate`] == null ? '' : String(prev[`v${k}_rate`]);
        }
      } else if (dest === 'ob') {
        const prev = obPrev.get(i);
        if (!prev || norm(prev.company) !== norm(company)) return;
        leg.price_per_unit = prev.price_per_unit == null ? '' : String(prev.price_per_unit);
        leg.trucking_rate = prev.trucking_rate == null ? '' : String(prev.trucking_rate);
        // Left as it was, as far as the office's backup rate is concerned
        // (api/lib/dust-ob-injected.js obTruckingRateOverrideOutranked).
        leg.trucking_rate_shown = leg.trucking_rate;
      }
    });
  }
  dropMarks();
  return 1;
}

module.exports = {
  seesHaulPrices, splitForCaller, splitDestsForCaller, listsForCaller, priceBodyForCaller,
  entryForCaller, entryAnswerForCaller, auditEventsForCaller,
  TRUCK_ROW_MONEY, DUST_ROW_MONEY, OB_ROW_MONEY, EES_ROW_MONEY, CO_MONEY, LEG_PRICES,
};
