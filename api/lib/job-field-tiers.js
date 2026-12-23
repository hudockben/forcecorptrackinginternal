'use strict';
/**
 * Which job record fields a Mathis change may set, by division and level
 * (PR 4 G2, the spec's per-key tier table), and who may change a
 * Construction Schedule from chat (CONSCHEDULE_TIERS, G6).
 *
 * One table for both sides: the data handler refuses a Mathis-marked merge
 * into a job record that sets a key not in it, or one above the login's
 * level (api/lib/mathis-knobs.js), and the job kinds' policies read the same
 * rows (kinds/jobs.js), so a card's policy and the handler cannot drift.
 *
 * Mathis follows the documented tier where a page's boxes are looser (D1):
 * the Info boxes are level 2 and up in every division, though the Turf page
 * leaves some of them open to level 1. Nothing here applies to a person's
 * own save from a page.
 *
 * `who` is a token payload or a Mathis authz: the same divisionRoles, role
 * and isPlatformAdmin (api/lib/auth.js levelFor).
 */

const auth = require('./auth');

const DIVISIONS = Object.freeze(['turf', 'paving', 'kiewit', 'mansio']);
const L2_UP = Object.freeze(['level2', 'level3', 'admin', 'platform']);
const L3_UP = Object.freeze(['level3', 'admin', 'platform']);

// The job card's Info and Project Details boxes every division has.
const INFO_KEYS = Object.freeze([
  'project-name', 'job-number', 'status', 'contract-type', 'contract-value', 'contract-amount', 'revised-amount',
  'retention', 'contract-days', 'start-date', 'end-date', 'sqft', 'address', 'city-state', 'scope', 'notes',
  'client', 'gc', 'pm', 'super', 'estimator', 'client-contact', 'prevailing_wage', 'exclude-from-executive',
  'exclude-from-scheduler', 'assigned_employees', 'assigned_equipment',
]);

// One row per key and division set; a key may have a row per division.
const TABLE = Object.freeze([
  { keys: INFO_KEYS, divisions: DIVISIONS, levels: L2_UP },
  // The Site box is on Turf's card only.
  { keys: ['site'], divisions: ['turf'], levels: L2_UP },
  // The Field Type and Scope of Work selects (Project Details) are on Turf's
  // and Paving's cards only.
  { keys: ['field-type'], divisions: ['turf', 'paving'], levels: L2_UP },
  { keys: ['scope-of-work'], divisions: ['turf', 'paving'], levels: L2_UP },
  // The year a job counts in on the Home tab: Turf's Home is level 3 and admin.
  { keys: ['home-year'], divisions: ['turf'], levels: L3_UP },
  { keys: ['home-year'], divisions: ['paving'], levels: L2_UP },
  // A job's invoices and their total, only together (G3).
  { keys: ['invoices', 'invoiced'], divisions: DIVISIONS, levels: L2_UP, together: true },
  { keys: ['invoiceCombosGone'], divisions: ['turf'], levels: L2_UP },
  { keys: ['contract-years'], divisions: ['turf'], levels: L2_UP },
  // The Projection Planner's days.
  { keys: ['ppSchedule'], divisions: DIVISIONS, levels: L2_UP },
].map(r => Object.freeze(Object.assign({}, r, { keys: Object.freeze(r.keys.slice()), divisions: Object.freeze(r.divisions.slice()) }))));

// Never from chat, at any level: the bid (bid-items, G4), the daily rows
// (PR 6), and the archive (a whole save, G5).
const REFUSED_KEYS = Object.freeze(['bidItems', 'dailyRows', 'archived', 'archivedAt']);

/** The level that counts here: 'platform', the division level, or null (no access, or sales outside Turf and Paving). */
function levelOf(who, division) {
  if (!who || !DIVISIONS.includes(division)) return null;
  if (who.isPlatformAdmin) return 'platform';
  if (!auth.hasDivisionAccess(who, division)) return null;
  const l = auth.levelFor(who, division);
  return l && l !== 'no_access' ? l : null;
}

/** The table's row for one key in one division, or null. */
function rowFor(key, division) {
  return TABLE.find(r => r.keys.includes(key) && r.divisions.includes(division)) || null;
}

/** May `who` set this one key of a job record in `division` from chat? */
function keyAllowed(who, division, key) {
  if (REFUSED_KEYS.includes(key)) return false;
  const row = rowFor(key, division);
  const l = levelOf(who, division);
  return Boolean(row && l && row.levels.includes(l));
}

/**
 * Why a Mathis merge of `fields` into a job record of `division` is refused
 * for `who` (words), or null. Every key must be in the table for the
 * division, at the login's level; keys kept together come together.
 */
function fieldsRefusal(who, division, fields) {
  if (!DIVISIONS.includes(division)) return 'This is not a job record of a job division.';
  const keys = fields && typeof fields === 'object' && !Array.isArray(fields) ? Object.keys(fields) : [];
  if (!keys.length) return 'Nothing to change.';
  const l = levelOf(who, division);
  if (!l) return 'You do not have access to this division.';
  for (const k of keys) {
    if (REFUSED_KEYS.includes(k)) return `"${k}" is not changed from chat.`;
    const row = rowFor(k, division);
    if (!row) return `"${k}" is not a field a change from chat sets in this division.`;
    if (!row.levels.includes(l)) return `Your level in this division cannot change "${k}" from chat.`;
    if (row.together && !row.keys.every(x => keys.includes(x))) return `${row.keys.map(x => `"${x}"`).join(' and ')} are changed together.`;
  }
  return null;
}

// ── The Construction Schedule (G6) ──────────────────────────────────────────
// Turf level 3, admin and platform (Turf level 2 has no tab; Turf sales is
// view-only); Kiewit Pinetree and Mansio level 2 and up; Paving has none.
const CONSCHEDULE_TIERS = Object.freeze({
  turf: Object.freeze(['level3', 'admin', 'platform']),
  paving: Object.freeze([]),
  kiewit: L2_UP,
  mansio: L2_UP,
});

/** May `who` change a Construction Schedule of `division` from chat? */
function conscheduleAllowed(who, division) {
  const l = levelOf(who, division);
  return Boolean(l && (CONSCHEDULE_TIERS[division] || []).includes(l));
}

module.exports = { DIVISIONS, INFO_KEYS, TABLE, REFUSED_KEYS, L2_UP, L3_UP, CONSCHEDULE_TIERS,
  levelOf, rowFor, keyAllowed, fieldsRefusal, conscheduleAllowed };
