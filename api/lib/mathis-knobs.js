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
const { keepYears } = require('./job-money-keep');

const MATHIS_CALL = Symbol.for('fct.mathis-call');

// The loosening knobs a handler may read, by name.
const KNOBS = Object.freeze([
  // G4 (api/bid-items.js): a bid line taken out (bidLine: 'remove'), and a
  // line marked complete by a level the Schedule tab lets mark it.
  'bidLine',
  'markComplete',
  // G3 (api/data/[key].js): a Mathis merge into a job record: a contract by
  // year's bid budgets worked out here, a key taken off, a card put back.
  'keepYears',
  'remove',
  'undoAction',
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
  // G3: keys taken off, or a card's keys put back, count as changed (patchKnobs).
  if (knob(req, key, 'remove') !== undefined || knob(req, key, 'undoAction') !== undefined) {
    return tiers.changeRefusal(payload, divisionForKey(key) || 'turf', fields, knob(req, key, 'remove'), knob(req, key, 'undoAction'));
  }
  // A Turf key names no division (auth.divisionForKey answers null for it).
  return tiers.fieldsRefusal(payload, divisionForKey(key) || 'turf', fields);
}

// ── G3: invoices, combined invoices and a job's contract by year ──────────
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// Two values the same, the order of an object's keys aside (a jsonb read).
const canon = v => (Array.isArray(v) ? v.map(canon)
  : isPlain(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const sameValue = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));

/**
 * What G3's knobs do to a Mathis merge into a job record, past patchRefusal
 * (which has held every key they name to the tier table). `onBase`: the
 * version the merge goes on; `scopedKey`: the record's row (company:key).
 *   remove: ['contract-years']   the key taken off as the merge lands (the
 *                                page deletes it: cyrClear, the last
 *                                cyrDropYear)
 *   keepYears: true              the split sent is stored with each year's
 *                                bid budget worked out by the server from the
 *                                stored record (job-money-keep.js keepYears),
 *                                at every level: a card never carries a bid in.
 *                                The handler's 403 on a contract by year below
 *                                level 3 is for every other caller
 *   undoAction: { remove, after } an Undo of a card, put back exactly: only
 *                                while the record still holds `after` (each
 *                                key its card changed, null for one it left
 *                                absent), the keys in `remove` taken off and
 *                                `fields` set as given (no keepYears: the
 *                                year bids as they were)
 * null (no knob: the merge as before), { answer: { status, body } } to
 * refuse, or { fields, remove, kept } for the merge: `kept` true where the
 * contract by year it sets is the server's (keepYears) or an Undo's.
 */
async function patchKnobs(sql, req, key, scopedKey, fields, onBase) {
  if (!isMathisCall(req) || !JV.isJobRecordKey(key)) return null;
  const keep = knob(req, key, 'keepYears') === true;
  const remove = knob(req, key, 'remove');
  const undo = knob(req, key, 'undoAction');
  if (!keep && remove === undefined && undo === undefined) return null;
  const off = [...new Set([].concat(Array.isArray(remove) ? remove : [], isPlain(undo) && Array.isArray(undo.remove) ? undo.remove : []))];
  let out = Object.assign({}, fields);
  if (!keep && undo === undefined) return { fields: out, remove: off, kept: false };
  const row = await JV.readVersioned(sql, scopedKey);
  // Not at the version the card read (or gone, or no object): the merge, on
  // `onBase` alone, writes nothing, and answers as it answers any merge
  // (Conflict, Deleted ...), never the level's 403.
  if (!onBase || !row.exists || !isPlain(row.value) || row.version !== onBase) return { fields: out, remove: off, kept: true };
  const stored = row.value;
  if (undo !== undefined) {
    const has = k => Object.prototype.hasOwnProperty.call(stored, k);
    const moved = Object.keys(undo.after).filter(k => !sameValue(has(k) ? stored[k] : null, undo.after[k]));
    if (moved.length) {
      return { answer: { status: 409, body: { error: 'Conflict', detail: 'The job changed since that change was made, so it was not put back.' } } };
    }
    return { fields: out, remove: off, kept: true };
  }
  if (keep && isPlain(out['contract-years'])) {
    const merged = Object.assign({}, stored, out);
    for (const k of off) delete merged[k];
    out = Object.assign({}, out, { 'contract-years': keepYears(merged, stored, stored.bidItems)['contract-years'] });
    return { fields: out, remove: off, kept: true };
  }
  return { fields: out, remove: off, kept: false };
}

// Paving has no Construction Schedule (job-field-tiers.js CONSCHEDULE_TIERS
// paving: none; job-version.js SCHEDULE_RE leaves its keys out): no kind
// writes one, and a Mathis save of one under Paving's prefix is refused.
const PAVING_SCHEDULE_RE = /^fct_paving_conschedule_(?!templates$)[a-zA-Z0-9_-]+$/;
/** A Construction Schedule's key, Paving's prefix included (the Mathis gates below). */
const isScheduleKeyAny = key => JV.isScheduleKey(key) || PAVING_SCHEDULE_RE.test(String(key || ''));

/**
 * Tightening (G6): a Mathis save of a job's Construction Schedule, only by
 * whom may change one from chat (job-field-tiers.js CONSCHEDULE_TIERS: Turf
 * level 3, admin and platform; Kiewit and Mansio level 2 and up; never
 * sales, level 1 or Turf level 2). No card deletes a schedule, so a Mathis
 * delete of one is refused at every level. Its words, or null (not a Mathis
 * call, not a schedule, or allowed). The handler asks it before it reads the
 * base version, so a login the tiers refuse is told so, never Conflict.
 */
function scheduleRefusal(req, key, payload, deleting) {
  if (!isMathisCall(req) || !isScheduleKeyAny(key)) return null;
  if (PAVING_SCHEDULE_RE.test(String(key))) return 'Paving has no Construction Schedule.';
  if (deleting) return 'A Construction Schedule is never deleted from chat.';
  // A Turf key names no division (auth.divisionForKey answers null for it).
  const d = divisionForKey(key) || 'turf';
  if (tiers.conscheduleAllowed(payload, d)) return null;
  return d === 'turf' ? 'A Turf Construction Schedule is changed from chat by level 3 and admin only.'
    : 'A Construction Schedule is changed from chat by level 2 and up only.';
}

/**
 * Tightening (G6): no Mathis merge into a Construction Schedule. Every card
 * sends the whole stored schedule with its one change (kinds/conschedule.js),
 * so a marked PATCH of one is refused at every level. Its words, or null.
 */
function schedulePatchRefusal(req, key) {
  if (!isMathisCall(req) || !isScheduleKeyAny(key)) return null;
  if (PAVING_SCHEDULE_RE.test(String(key))) return 'Paving has no Construction Schedule.';
  return 'A Construction Schedule is changed from chat by a whole save.';
}

module.exports = { MATHIS_CALL, KNOBS, isMathisCall, knob, patchRefusal, patchKnobs, scheduleRefusal, schedulePatchRefusal, isScheduleKeyAny };
