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
 *     daily_operator_rate_backup; and an entry held at 75 there that is no
 *     longer an operator's goes back to that kept rate
 *   - api/lib/equipment-rename.js: a rename, a tie or an undo that makes a
 *     machine a pickup, or a pickup a machine, re-rates the entries it
 *     renamed, in its own transaction (renameStatements, below)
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

// An operator entry in SQL: alias `t` a daily_tracking row, its machine
// `equip` (a column, or the name a rename's backup kept). The three tests
// are parameters $2 (pickup), $3 (travel) and $4 (haul).
const sqlOperator = (t, equip) => `(COALESCE(${t}.employee, '') ~ '\\S'
      AND COALESCE(${equip}, '') ~ '\\S' AND COALESCE(${equip}, '') !~* $2::text
      AND COALESCE(${t}.sub_code, '') !~* $3::text AND COALESCE(${t}.cost_code, '') !~* $3::text
      AND lower(btrim(COALESCE(${t}.field_type, ''))) <> 'travel'
      AND COALESCE(${t}.field_type, '') !~* $4::text)`;

/**
 * A machine renamed so that it is now a pickup, or no longer one (the
 * register sheet's Type changed from Service Truck to Pickup, say), changes
 * which of its entries are an operator's. The equipment rename's statements
 * (api/lib/equipment-rename.js: a rename, a tie, an undo of either) keep
 * every daily entry they rename in equipment_rename_backup under the batch
 * (`batchId`, an SQL expression: the batch the transaction is writing), with
 * the name it had. These two statements run after them, in the same
 * transaction, over the Kiewit Pinetree and Mansio entries the batch renamed:
 *
 *   back  an entry that was an operator's under its old name and is not
 *         under its new one (it is now on a pickup), still at 75, with labour
 *         hours: its rate goes back to the one kept when 75 was set
 *         (daily_operator_rate_backup), else, for an entry saved at 75 from
 *         the start, to the employee's own rate as the page would fill it
 *         (the division's list, by the job's prevailing wage: daily-money.js
 *         autoRate). An employee not on the list keeps 75: there is nothing
 *         to price him from. The kept rate goes once it is used.
 *   set   an entry that is an operator's under its new name, with labour
 *         hours, not at 75: 75, its rate kept first, as the deploy's backfill.
 *
 * Each answers its count as `rerated` (not `n`: the rename's counts are of
 * records renamed, and these were counted there already).
 */
function renameStatements(co, batchId) {
  // The number a list's rate starts with, as the page reads it. Read here,
  // not at load: trucking-keep.js requires equipment-rename.js, which
  // requires this file, and a load-time require would close that circle.
  const { SQL_RATE_LEAD_RE } = require('./trucking-keep');
  const changed = `daily_tracking t
        JOIN equipment_rename_backup bk
          ON bk.batch_id = ${batchId} AND bk.company_code = t.company_code
         AND bk.source = 'daily_tracking.equipment' AND bk.row_key = t.id::text
       WHERE t.company_code = $1::text AND t.division IN ('kiewit', 'mansio') AND t.row_id IS NOT NULL
         AND COALESCE(t.labor_hours, 0) > 0`;
  const truthy = v => `CASE jsonb_typeof(${v}) WHEN 'boolean' THEN ${v} = 'true'::jsonb
                 WHEN 'number' THEN (${v})::text::numeric <> 0 WHEN 'string' THEN ${v} #>> '{}' <> ''
                 WHEN 'object' THEN true WHEN 'array' THEN true ELSE false END`;
  return [
    {
      label: 'operator_rate.back',
      text: `
        WITH ch AS (
          SELECT t.id, t.row_id, t.division, t.project_id, t.employee
            FROM ${changed}
             AND t.rate = $5::numeric
             AND ${sqlOperator('t', `bk.before ->> 'equipment'`)}
             AND NOT ${sqlOperator('t', 't.equipment')}
        ), pr AS (
          SELECT ch.id, ch.row_id, (ob.row_id IS NOT NULL) AS kept, ob.old_rate,
                 (SELECT CASE WHEN abs(x.r) < 10000000000 THEN x.r END FROM (
                    SELECT round(COALESCE(substring(
                             CASE WHEN jsonb_typeof(e.v) = 'string' THEN '0'
                                  WHEN pw.prevailing THEN COALESCE(e.v ->> 'prevailing_rate', '')
                                  ELSE COALESCE(e.v ->> 'non_prevailing_rate', '') END
                             from $6::text)::numeric, 0), 4) AS r
                      FROM app_data la,
                           jsonb_array_elements(CASE WHEN jsonb_typeof(la.value -> 'employees') = 'array'
                                                     THEN la.value -> 'employees' ELSE '[]'::jsonb END) WITH ORDINALITY e(v, n)
                     WHERE la.key = $1::text || ':fct_' || ch.division || '_lists'
                       AND CASE jsonb_typeof(e.v) WHEN 'string' THEN e.v #>> '{}' = ch.employee
                                                  WHEN 'object' THEN e.v ->> 'name' = ch.employee ELSE false END
                     ORDER BY e.n LIMIT 1) x) AS list_rate
            FROM ch
            LEFT JOIN daily_operator_rate_backup ob ON ob.row_id = ch.row_id AND ob.company_code = $1::text
            LEFT JOIN LATERAL (
              SELECT ${truthy(`ja.value -> 'prevailing_wage'`)} AS prevailing
                FROM app_data ja
               WHERE ja.key = $1::text || ':fct_' || ch.division || '_project_' || COALESCE(ch.project_id, '')
                 AND jsonb_typeof(ja.value) = 'object'
            ) pw ON true
        ), u AS (
          UPDATE daily_tracking t
             SET rate = CASE WHEN pr.kept THEN pr.old_rate ELSE pr.list_rate END, updated_at = NOW()
            FROM pr
           WHERE t.id = pr.id AND t.rate = $5::numeric AND (pr.kept OR pr.list_rate IS NOT NULL)
          RETURNING t.row_id
        ), gone AS (
          DELETE FROM daily_operator_rate_backup ob USING u
           WHERE ob.row_id = u.row_id AND ob.company_code = $1::text
          RETURNING 1
        )
        SELECT (SELECT COUNT(*) FROM u)::int AS rerated, (SELECT COUNT(*) FROM gone)::int AS unkept`,
      params: [co, SQL_PICKUP_RE, SQL_TRAVEL_WORD_RE, SQL_HAUL_RE, OPERATOR_RATE, SQL_RATE_LEAD_RE],
    },
    {
      label: 'operator_rate.set',
      text: `
        WITH ch AS (
          SELECT t.id, t.row_id, t.division, t.rate
            FROM ${changed}
             AND ${sqlOperator('t', 't.equipment')}
             AND t.rate IS DISTINCT FROM $5::numeric
        ), keep AS (
          INSERT INTO daily_operator_rate_backup (row_id, company_code, division, old_rate)
          SELECT row_id, $1::text, division, rate FROM ch
          ON CONFLICT (row_id) DO NOTHING
          RETURNING 1
        ), u AS (
          UPDATE daily_tracking t SET rate = $5::numeric, updated_at = NOW()
            FROM ch WHERE t.id = ch.id
          RETURNING 1
        )
        SELECT (SELECT COUNT(*) FROM u)::int AS rerated`,
      params: [co, SQL_PICKUP_RE, SQL_TRAVEL_WORD_RE, SQL_HAUL_RE, OPERATOR_RATE],
    },
  ];
}

module.exports = {
  OPERATOR_RATE, DIVISIONS, PICKUP_RE, appliesTo, isPickup, runsMachine, isTravelRow, isHaulRow, isOperatorRow, rateFor,
  SQL_PICKUP_RE, SQL_TRAVEL_WORD_RE, SQL_HAUL_RE, renameStatements,
};
