'use strict';
/**
 * The row kinds (PR 3): every change Mathis can make outside purchase orders,
 * one module per family. G1 holds Turf Procurement (with "Create PO from
 * selected") and Turf supplier contacts; G2 a job's Documents (a file put on
 * a purchase order or taken off one, its delete, a new folder), the Home
 * tab's deadlines, and the company's hours a work day. G3 the office records:
 * the Team Directory and the Scheduler's crew list, vacation hours (people),
 * Custom Reporting's reports, schedules and contacts, the Auto Reports and the
 * report branding (reports), the Safety Center's documents (safety) and the
 * Scheduler board's rows (scheduler). G4 one's own timesheet entries
 * (timesheet) and payroll's paths on everyone's: an entry's edit, the lunch
 * break, the rate refresh, and the coding (payroll). G5 one's own fuel
 * entries (fuel), the fuel office's paths on everyone's with the vehicle list
 * and the statement matches (fuel-admin), a driver's haul report (driver) and
 * one's own Quarry Sales drafts (quarry-sales). PR 5 G6 Manage Lists' pick
 * lists and the supplier list (lists). PR 5 G7 the CRM: a division's
 * contacts, companies and schools, opportunities and Turf's fields, and
 * Turf's CRM pick lists (crm). PR 5 G8 the Construction Schedule's templates
 * and the Scale of Economy's entries (templates). 7B-3 the quarry office's
 * Sales Tracking lines (quarry-lines). Each later group adds its own.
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
 *     landed(sql, row, item[, ctx])  did an interrupted attempt land? (no
 *                           sign-in; ctx, on Confirm again: the login's)
 *     touched               { kind, divisions, ids } for the console's message
 *     inverse(item)         the kind its Undo runs, or null (no Undo)
 *     noUndoNote(item)      optional: what a done card says when inverse is null
 *     undoCheck / buildUndo  Undo only while the record is as the change left it
 *     multi, label(item)    optional (G6): several records on one card, at most
 *                           multi.max, all or nothing (./multi.js); multi.list
 *                           names the tool's list field, offered only to a
 *                           console that draws such a card
 *     readerSees(row, authz)  optional: may a reader other than the asker see
 *                           this card in the change log (a private report's,
 *                           an Auto Report of a division the reader cannot use)
 */

const MODULES = [require('./procurement'), require('./supplier-contacts'),
  require('./documents'), require('./deadlines'), require('./equipment'),
  require('./people'), require('./reports'), require('./safety'), require('./scheduler'),
  require('./timesheet'), require('./payroll'),
  require('./fuel'), require('./fuel-admin'), require('./driver'), require('./quarry-sales'),
  require('./lists'),
  require('./crm'),
  require('./templates'),
  require('./sched-bookings'),
  require('./jobs'),
  require('./bid-lines'),
  require('./invoices'),
  require('./conschedule'),
  require('./fin-settings'),
  // docs8 B: a chat file filed in the library, and the report logo from one
  // (places, offered by placeToolsFor), after every other module's.
  require('./library'), require('./reports').LOGO,
  // docs8 D: a file Mathis made, saved in the library (offered by makeToolsFor).
  require('./library-save'),
  // docs8 E: people tagged on a library file (offered by tagToolsFor).
  require('./tags'),
  // 7B-3: the quarry office's Sales Tracking lines (the drafts' family, home
  // quarry), last, so every earlier kind, tool and records kind keeps its place.
  require('./quarry-lines')];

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

/** May this reader see a row kind's card in the change log? (Its own readerSees, where it has one.) */
function readerSees(row, authz) {
  const K = row ? spec(row.kind) : null;
  if (!K || typeof K.readerSees !== 'function') return true;
  try { return Boolean(K.readerSees(row, authz)); } catch { return false; }
}

/** Why these items cannot be one card of `kind` for this reader now (null: they can). See ./multi.js. */
function multiProblem(kind, items, authz, division) {
  return require('./multi').multiProblem(KINDS, kind, items, authz, division);
}

module.exports = { KINDS, TOOLS, BUILDERS, FAMILIES, spec, isRowKind, tierFor, readerSees, multiProblem };
