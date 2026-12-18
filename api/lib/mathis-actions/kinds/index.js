'use strict';
/**
 * The row kinds (PR 3): every change Mathis can make outside purchase orders,
 * one module per family. G1 holds Turf Procurement (with "Create PO from
 * selected") and Turf supplier contacts; G2 a job's Documents (a file put on
 * a purchase order or taken off one, its delete, a new folder), the Home
 * tab's deadlines, and the company's hours a work day. Each later group adds
 * its own.
 *
 * Each module gives:
 *   TOOLS     the propose tools: { name, kind, family, verb, danger, ledger,
 *             description, schema } (registry.js checks every input strictly)
 *   BUILDERS  tool name -> builder (b, input) => { kind, division, card, items }
 *             | { needs } | { refused } | { error }, as preview.BUILDERS
 *   KINDS     kind -> spec:
 *     family, records       the intent family (intent.js) and the 'fct-records'
 *                           kind open pages listen for (touched)
 *     verb, danger, tool    danger: a delete, red, with a typed confirm
 *     policy(authz, div)    { ok, tier, reason }: never looser than the handler
 *                           or what the page offers that level
 *     cardTier(authz, div)  optional: the reader's card tier where the kind's
 *                           page shows its records to fewer levels than the
 *                           division (a deadline is on the Home tab only)
 *     cardFields            per tier { rows, sections }: anything else is
 *                           dropped before a reader sees the card
 *     confirmText(record)   a delete's typed text (its number, else its name)
 *     preflight / run       the confirm: re-read and compare the fingerprint,
 *                           then the page's own handler (../invoke.js)
 *     landed(sql, row, item)  did an interrupted attempt land? (no sign-in)
 *     touched               { kind, divisions, ids } for the console's message
 *     inverse(item)         the kind its Undo runs, or null (no Undo)
 *     undoCheck / buildUndo  Undo only while the record is as the change left it
 */

const MODULES = [require('./procurement'), require('./supplier-contacts'),
  require('./documents'), require('./deadlines'), require('./equipment')];

const KINDS = {};
const TOOLS = [];
const BUILDERS = {};
for (const m of MODULES) {
  Object.assign(KINDS, m.KINDS);
  TOOLS.push(...m.TOOLS);
  Object.assign(BUILDERS, m.BUILDERS);
}
const FAMILIES = [...new Set(Object.values(KINDS).map(k => k.family))];

function spec(kind) {
  return Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind] : null;
}

function isRowKind(kind) {
  return Boolean(spec(kind));
}

/** A row kind's card tier for this reader now: the kind's own card tier where it has one, else the division tier. */
function tierFor(kind, authz, division) {
  const policy = require('../policy');
  const K = spec(kind);
  if (K && typeof K.cardTier === 'function') return K.cardTier(authz, division);
  return policy.rowTier(authz, division);
}

module.exports = { KINDS, TOOLS, BUILDERS, FAMILIES, spec, isRowKind, tierFor };
