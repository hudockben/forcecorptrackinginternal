'use strict';
/**
 * Kiewit's operator rate (the owner's rule, 2026-12-29): in Kiewit Pinetree
 * and Kiewit Mansio, an entry where the employee ran a machine other than a
 * pickup is charged at $75 an hour, whatever the employee's own rate (a $60
 * rate goes up, an $80 one comes down). Past entries take it too.
 *
 * An operator entry: an employee named, a machine named that is not a pickup
 * (by its name, as timesheets and payroll tell a pickup: "Pickup", "Pick-up",
 * "F-250 Pickup"), and not travel or a haul, which keep their own pricing:
 *   travel  the word "travel" in the sub code or cost code, or the field
 *           type Travel (payroll's stamp): the drive is not the machine work,
 *           and it keeps its travel rate
 *   haul    a field type "Haul — …": the truck's hourly rate already pays the
 *           driver, so his labour stays at 0
 *
 * Where it is applied, each with this rule:
 *   - the job pages (kiewit-pinetree.html, kiewit-mansio.html): picking the
 *     employee or the machine fills in 75 (dailyRowAutoRate's _opRow), the
 *     rate cell of such an entry is locked at 75, and the phone form's
 *     operator row takes it
 *   - api/lib/daily-money.js autoRate: a level 1 or 2 entry, priced by the
 *     server
 *   - api/daily-rows.js: every save of an entry with labour hours stores 75,
 *     whoever sends it (a tab opened before this, a copy, an import)
 *   - api/timesheet-entries.js: the rows payroll posts, and its rate refresh
 *   - neon-schema.sql: every entry already stored is set to 75 on each
 *     deploy (a no-op once they are), the rate it had kept in
 *     daily_operator_rate_backup
 * scripts/test-operator-rate.js holds the copies equal.
 */

const OPERATOR_RATE = 75;
const DIVISIONS = Object.freeze(['kiewit', 'mansio']);

const PICKUP_RE = /\bpick\s*-?\s*ups?\b/i;
const TRAVEL_WORD_RE = /\btravel\b/i;
const HAUL_RE = /^haul\s*[—–-]\s/i;

const str = v => (v == null ? '' : String(v));
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

const appliesTo = division => DIVISIONS.includes(str(division));
const isPickup = name => PICKUP_RE.test(str(name));
/** A machine is named, and it is not a pickup. */
const runsMachine = equipment => str(equipment).replace(/\s+/g, ' ').trim() !== '' && !isPickup(equipment);
const isTravelRow = row => TRAVEL_WORD_RE.test(str(row && row.sub_code)) || TRAVEL_WORD_RE.test(str(row && row.cost_code))
  || str(row && row.field_type).trim().toLowerCase() === 'travel';
const isHaulRow = row => HAUL_RE.test(str(row && row.field_type).trim());

/** An operator entry, whatever its hours: who, with what, and not travel or a haul. */
function isOperatorRow(row) {
  if (!row || typeof row !== 'object') return false;
  return str(row.employee).trim() !== '' && runsMachine(row.equipment) && !isTravelRow(row) && !isHaulRow(row);
}

/** The rate an entry of `division` is stored at by this rule: 75 for an operator entry with labour hours, else null (its own). */
function rateFor(row, division) {
  return appliesTo(division) && isOperatorRow(row) && num(row.labor_hours) > 0 ? OPERATOR_RATE : null;
}

// The same tests in SQL, on values as stored: passed as parameters where a
// statement takes them, and written out in neon-schema.sql's backfill.
const SQL_PICKUP_RE = '\\mpick\\s*-?\\s*ups?\\M';
const SQL_TRAVEL_WORD_RE = '\\mtravel\\M';
const SQL_HAUL_RE = '^\\s*haul\\s*[—–-]\\s+\\S';

module.exports = {
  OPERATOR_RATE, DIVISIONS, PICKUP_RE, appliesTo, isPickup, runsMachine, isTravelRow, isHaulRow, isOperatorRow, rateFor,
  SQL_PICKUP_RE, SQL_TRAVEL_WORD_RE, SQL_HAUL_RE,
};
