'use strict';
/**
 * Mathis's calls into the pages' own handlers (api/lib/mathis-actions/invoke.js),
 * read in one place, in two halves (PR 4, align R2):
 *
 *   Tightening checks apply to every Mathis call: invoke.js marks each one
 *   (req[Symbol.for('fct.mathis-call')] === true), with or without a
 *   `mathis` object, so a kind or an Undo that forgets to pass one still
 *   meets them. A request from a browser never carries the marker (a symbol
 *   key no JSON body or query can hold).
 *
 *   Loosening knobs need the marker AND `req.mathis` as an own property
 *   (invoke.js sets it only when a kind passes one): each loosens a check
 *   exactly to what the page lets the confirming login's level do there.
 *   A body or query that carries `mathis` gets nothing. Only the names in
 *   KNOBS are read; G2 has none of its own (G3, G4 and G5 add theirs).
 *
 * Both apply only to the versioned keys (job records, Construction
 * Schedules, the bonus settings: api/lib/job-version.js).
 */

const JV = require('./job-version');
const { divisionForKey } = require('./auth');
const tiers = require('./job-field-tiers');

const MATHIS_CALL = Symbol.for('fct.mathis-call');

// The loosening knobs a handler may read, by name.
const KNOBS = Object.freeze([
  // G4 (api/bid-items.js): a bid line taken out (bidLine: 'remove'), and a
  // line marked complete by a level the Schedule tab lets mark it.
  'bidLine',
  'markComplete',
]);

/** Is this request one of Mathis's (invoke.js marked it)? */
function isMathisCall(req) {
  return Boolean(req) && req[MATHIS_CALL] === true;
}

/**
 * A loosening knob's value: only on a Mathis call that passed a `mathis`
 * object of its own, only for a versioned key, only a name in KNOBS.
 * undefined otherwise. (`names` is for the tests: KNOBS was empty in G2.)
 */
function knob(req, key, name, names = KNOBS) {
  if (!isMathisCall(req) || !JV.isVersionedKey(key) || !names.includes(name)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(req, 'mathis')) return undefined;
  const m = req.mathis;
  if (!m || typeof m !== 'object' || Array.isArray(m) || !Object.prototype.hasOwnProperty.call(m, name)) return undefined;
  return m[name];
}

/**
 * Tightening (G2): a Mathis merge into a job record sets only keys in the
 * per-key tier table, at the confirming login's level in the job's division
 * (api/lib/job-field-tiers.js). Its words, or null (not a Mathis call, not a
 * job record, or allowed).
 */
function patchRefusal(req, key, fields, payload) {
  if (!isMathisCall(req) || !JV.isJobRecordKey(key)) return null;
  // A Turf key names no division (auth.divisionForKey answers null for it).
  return tiers.fieldsRefusal(payload, divisionForKey(key) || 'turf', fields);
}

module.exports = { MATHIS_CALL, KNOBS, isMathisCall, knob, patchRefusal };
