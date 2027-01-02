'use strict';
/**
 * Kiewit's 4-hour minimum (the owner's rule of 2026-12-29, for Kiewit
 * Pinetree and Kiewit Mansio): a machine that runs 4 hours or more in a day
 * is charged its hours × its rate; one that runs less is charged 4 hours.
 *
 *   - A day is one machine on one date in one division: its hours on every
 *     job of the division that day are added up. A day under 4 hours (and
 *     above 0) is topped up to 4, once, on one entry: the entry with the most
 *     hours on the job with the most hours that day (ties: the job id, then
 *     the entry id, in plain character order). The top-up is priced at that
 *     entry's own rate, so a past entry keeps the rate it was saved with.
 *   - Every machine on a daily entry counts, the register's or not, except:
 *     pickups (the owner's call, 2026-12-29: a pickup's hours are the drive
 *     to the site and back to the shop), told by the name as everywhere else
 *     ("Pickup", "Pick-up": api/lib/operator-rate.js PICKUP_RE), are charged
 *     the hours they ran; and Trucking keeps its own pricing: the Trucking
 *     tab's ticket rows (job class Trucking), payroll hauls (a "Haul — …"
 *     field type) and payroll's rows naming a truck (a Tri-Axle or Lowboy,
 *     isTruckName in api/daily-rows.js). None of these count or carry a
 *     top-up.
 *   - Entries of a job whose record was deleted are left out, as the job
 *     pages and the equipment figures leave them out.
 *   - Nothing is stored. The rule is worked out from the entries each time a
 *     cost is read, so a past day takes it, and an edit, a move or a delete
 *     of an entry moves the top-up with it.
 *
 * The rule is written three times and held equal by
 * scripts/test-equipment-day-minimum-sql.js:
 *   - here, for the server's readers that cost rows in JS;
 *   - as the view daily_equip_minimum (neon-schema.sql), which the SQL
 *     readers join on row_id: executive report, Mathis, equipment figures;
 *   - in kiewit-pinetree.html (_eqDayMinimums), which the page's calcDaily
 *     adds (kiewit-mansio.html is generated from it).
 */

const MIN_HOURS = 4;
const DIVISIONS = Object.freeze(['kiewit', 'mansio']);
const HAUL_RE = /^\s*haul\s*[—–-]\s/i;
const TRUCK_RE = /low[\s-]?boy|\btri[\s-]?axle/i;
const PICKUP_RE = /\bpick\s*-?\s*ups?\b/i;
const INJECTED_ID_RE = /^ts\d+-/;

const num = v => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
// Hours as daily_tracking holds them, NUMERIC(14,4): sums compared exactly.
const r4 = n => Math.round(n * 1e4) / 1e4;
const machineKey = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
const dateKey = v => {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const rowId = r => String(r.row_id != null ? r.row_id : (r.id != null ? r.id : ''));

function appliesTo(division) {
  return DIVISIONS.includes(String(division || '').toLowerCase());
}

/** Does this entry's machine count toward its day (and may it carry the top-up)? */
function counts(r) {
  if (!r || typeof r !== 'object') return false;
  if (!machineKey(r.equipment) || !dateKey(r.date)) return false;
  if (PICKUP_RE.test(String(r.equipment))) return false;
  if (String(r.job_class == null ? '' : r.job_class).trim().toLowerCase() === 'trucking') return false;
  if (HAUL_RE.test(String(r.field_type == null ? '' : r.field_type))) return false;
  const injected = (r.timesheet_entry_id != null && r.timesheet_entry_id !== '') || INJECTED_ID_RE.test(rowId(r));
  if (injected && TRUCK_RE.test(String(r.equipment))) return false;
  return true;
}

/**
 * The top-ups of a division's entries: Map(entry id → { hours, ran }), where
 * `hours` is what the day is short of 4 and `ran` the day's hours.
 *
 *   rows   the entries, each with its job as `project_id` (or `_projectId`),
 *          or given by jobOf(row)
 */
function dayMinimums(rows, jobOf) {
  const days = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!counts(r)) continue;
    const k = dateKey(r.date) + '\u0001' + machineKey(r.equipment);
    const job = String((jobOf ? jobOf(r) : (r.project_id != null ? r.project_id : r._projectId)) || '');
    if (!days.has(k)) days.set(k, []);
    days.get(k).push({ id: rowId(r), job, hrs: num(r.equip_hours) });
  }
  const out = new Map();
  for (const list of days.values()) {
    const ran = r4(list.reduce((s, e) => s + e.hrs, 0));
    if (!(ran > 0 && ran < MIN_HOURS)) continue;
    const byJob = new Map();
    for (const e of list) byJob.set(e.job, r4((byJob.get(e.job) || 0) + e.hrs));
    let best = null;
    for (const e of list) {
      if (!(e.hrs > 0)) continue;
      if (!best) { best = e; continue; }
      const a = byJob.get(e.job), b = byJob.get(best.job);
      if (a !== b ? a > b
        : e.job !== best.job ? e.job < best.job
        : e.hrs !== best.hrs ? e.hrs > best.hrs
        : e.id < best.id) best = e;
    }
    if (best) out.set(best.id, { hours: r4(MIN_HOURS - ran), ran });
  }
  return out;
}

/** What the top-up adds to an entry's equipment cost: its hours × the entry's rate (0 for none). */
function topUpCost(r, minimums) {
  const m = r && minimums ? minimums.get(rowId(r)) : null;
  return m ? m.hours * num(r.equip_unit_cost) : 0;
}

// The SQL readers' join and term, for a reader that builds its text (the
// sql`` tag readers write them out): `alias` is daily_tracking's alias in the
// reader's query, or the bare table name. The view's columns, each named
// dem_ so none shadows a column a reader names bare: dem_row_id,
// dem_company_code, dem_division, dem_date, dem_machine, dem_ran_hours,
// dem_min_hours.
const sqlJoin = alias => `LEFT JOIN daily_equip_minimum dem
         ON dem.dem_row_id = ${alias}.row_id AND dem.dem_company_code = ${alias}.company_code AND dem.dem_division = ${alias}.division`;
const sqlTopUp = alias => `COALESCE(dem.dem_min_hours, 0) * COALESCE(${alias}.equip_unit_cost, 0)`;

module.exports = { MIN_HOURS, DIVISIONS, appliesTo, counts, dayMinimums, topUpCost, machineKey, sqlJoin, sqlTopUp };
