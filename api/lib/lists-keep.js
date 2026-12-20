'use strict';
/**
 * A division's lists saved below level 3 (api/data/[key].js): what is taken
 * from the caller, and what is kept as stored.
 *
 * Each job division keeps its pick lists in one record (fct_lists,
 * fct_paving_lists, fct_kiewit_lists, fct_mansio_lists), saved whole: the
 * employee roster with each man's pay rates, the equipment list with each
 * machine's rate, the suppliers with their contact details, and the plain
 * pick lists (field types, job classes, cost codes, the CRM's lists). Pay and
 * machine rates are level 3 and admin only (Manage Lists is theirs), yet the
 * pages below level 3 save the whole record too: the CRM adding a value, its
 * first-run seed, Procurement adding a supplier, and a tab opened before
 * Manage Lists was closed to them. Each sends back its own copy of the rates,
 * read minutes or days ago, and once the reads stop sending rates below
 * level 3 it would send none. So from a caller below level 3 in the key's
 * division:
 *
 *   employees, equipment    as stored, whatever was sent: no man or machine
 *   (and equipmentList,     added, dropped, renamed or re-priced. Where none
 *   turf's oldest one)      are stored, none are taken.
 *   suppliers               every stored supplier kept whole, its state,
 *                           address, phone and website never the caller's;
 *                           a supplier whose name is not stored (spaces
 *                           trimmed, case aside, as Procurement matches one)
 *                           is added as sent, once.
 *   everything else         as sent, as before (still under the list-wipe
 *                           check).
 */

// The lists taken as stored, whatever was sent.
const KEPT_LISTS = Object.freeze(['employees', 'equipment', 'equipmentList']);
// The lists of each record, by the list name, that a caller below level 3 may
// not merge in (a merge replaces a list whole).
const NOT_MERGED_BELOW_LEVEL3 = Object.freeze(['employees', 'equipment', 'equipmentList', 'suppliers']);

const isRecord = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** A supplier's name: a bare string, or the entry's `name`. */
const supplierName = s => (typeof s === 'string' ? s : isRecord(s) && typeof s.name === 'string' ? s.name : '');
/** How suppliers are matched (Procurement's _procSupKey): spaces collapsed, trimmed, case aside. */
const supplierKey = name => String(name == null ? '' : name).replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The stored suppliers, then each sent one whose name is not among them,
 * once. `undefined` when neither holds a list. A stored value that is not a
 * list is kept as it is.
 */
function keepSuppliers(sent, stored) {
  const storedHas = has(stored, 'suppliers');
  if (storedHas && !Array.isArray(stored.suppliers)) return stored.suppliers;
  const sentList = Array.isArray(sent.suppliers) ? sent.suppliers : null;
  if (!storedHas && !sentList) return undefined;
  const out = storedHas ? stored.suppliers.slice() : [];
  const known = new Set(out.map(s => supplierKey(supplierName(s))).filter(Boolean));
  for (const s of sentList || []) {
    const k = supplierKey(supplierName(s));
    if (!k || known.has(k)) continue;
    known.add(k);
    out.push(s);
  }
  return out;
}

/**
 * The record to store for a save below level 3: `sent` (an object) with the
 * employee and equipment lists as `stored` holds them, and the suppliers
 * stored plus the new ones sent. `stored` is the record as it stands (null
 * where there is none).
 */
function keepLists(sent, stored) {
  const was = isRecord(stored) ? stored : {};
  const out = Object.assign({}, sent);
  for (const k of KEPT_LISTS) {
    if (has(was, k)) out[k] = was[k];
    else delete out[k];
  }
  const suppliers = keepSuppliers(sent, was);
  if (suppliers === undefined) delete out.suppliers;
  else out.suppliers = suppliers;
  return out;
}

/** The lists of `fields` (a merge) a caller below level 3 may not merge in. */
const notMergedBelowLevel3 = fields => NOT_MERGED_BELOW_LEVEL3.filter(k => isRecord(fields) && has(fields, k));

// What the caller is told, in the shape of the job-money refusals
// (api/lib/job-money-keep.js REFUSALS).
const LIST_REFUSALS = Object.freeze({
  // A whole record that is not one (null, a list, text): what it would
  // replace holds the rates, which only level 3 and admin may set.
  whole: Object.freeze({
    status: 403, error: 'Refused',
    detail: 'The lists can be replaced or cleared by level 3 and admin only, so this was not saved.',
  }),
  merge: Object.freeze({
    status: 403, error: 'Refused',
    detail: 'The employee, equipment and supplier lists are changed by level 3 and admin only, so this was not saved.',
  }),
  // Saved by others between each read and write, every time. The page's
  // banner shows the detail (a 503 'Unavailable').
  busy: Object.freeze({
    status: 503, error: 'Unavailable',
    detail: 'Others were saving the lists at the same moment, so this change was not saved. Make it again in a moment.',
  }),
});

const logText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max);

/** Answer a refusal (`kind`, one of LIST_REFUSALS) for `what` (a key), logged with who sent it. */
function refuseLists(res, kind, who, what) {
  const r = LIST_REFUSALS[kind];
  try {
    const user = who && (who.username || who.userId);
    console.warn(`[lists] refused ${kind}: ${logText(what, 160)} — user ${logText(user, 80) || 'unknown'}`
      + `${who && who.companyCode ? ` (${logText(who.companyCode, 40)})` : ''}`);
  } catch { /* the log is not what the caller waits for */ }
  return res.status(r.status).json({ error: r.error, detail: r.detail });
}

module.exports = {
  KEPT_LISTS, NOT_MERGED_BELOW_LEVEL3,
  supplierName, supplierKey, keepSuppliers, keepLists, notMergedBelowLevel3,
  LIST_REFUSALS, refuseLists,
};
