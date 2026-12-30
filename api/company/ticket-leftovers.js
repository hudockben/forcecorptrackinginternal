'use strict';
/**
 * GET /api/company/ticket-leftovers — the truck ticket leftovers, for Manage
 * System → Data Check (divisions.html). Read only: every statement here is a
 * SELECT (scripts/test-ticket-leftovers-sql.js runs it on a read-only
 * session and records each statement).
 *
 * What a leftover is. Each job division keeps its tickets in one stored list
 * (app_data <company>:fct_trucking:<division>, the source of truth) and a
 * second copy, one row each (trucking_entries), that the list is mirrored to.
 * A row of the second copy that the division's stored list (a JSON array)
 * does not hold is a leftover: an old save that emptied the list, or a
 * forced wipe, left it there. Since the leftovers were hidden (api/trucking.js
 * GET, Mathis's job_trucks), no page shows one and no save writes one back
 * (linked-entries.js leftoversOf). A division with no stored list is no
 * leftover: there the second copy is the list. A stored value that is not a
 * list is left alone (the CASE keeps the array functions off it, whatever
 * order the planner picks).
 *
 * Two lists per job division (Turf, Paving, Kiewit Pinetree, Kiewit Mansio):
 *   still there: the leftovers in the second copy now, each with whether its
 *     Daily Tracking cost row is still there and the last nightly backup of
 *     the list that still held it;
 *   set aside: the copies kept whole in trucking_entries_cleared when a
 *     ticket save took a leftover away (reason 'left-on-write', from PR 675
 *     on) or, later, when an admin clears them (reason 'leftover'), each with
 *     when and why, and whether the ticket is back on the list since.
 * Divisions outside the four (no page shows them) are only counted, by
 * the same rule.
 *
 * Company admins only — the Users tab's rule, as deleted-came-back.js and
 * hidden-archived-jobs.js — and only the divisions they can open. Only the
 * caller's own company: every statement binds its code whole.
 *
 * GET → { ok, checkedAt, cap, divisions: [{
 *           division, label, listStored, listCount, listSavedAt,
 *           stillThere: { count, truncated, tickets: [TICKET + { costRow, heldAt }] },
 *           setAside:   { count, truncated, tickets: [TICKET + { costRow, setAsideAt, reason, listSavedAt, backOnList }] } }],
 *         otherDivisions: [{ division, label, count, onEmptyList }] }
 *   TICKET: { id, trNumber, jobId, jobName, jobNumber, driver, truck, date,
 *             material, loads, hours, status }
 *   heldAt: the last nightly backup of the list that still held the ticket
 *   (null: none in the backups kept, which go back 30 days).
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('../lib/auth');
const { RECORD_PREFIX } = require('../lib/job-index');

const DIVISIONS = [
  { division: 'turf',   label: 'Turf' },
  { division: 'paving', label: 'Paving' },
  { division: 'kiewit', label: 'Kiewit Pinetree' },
  { division: 'mansio', label: 'Kiewit Mansio' },
];
const JOB_DIVISIONS = DIVISIONS.map(d => d.division);
const OTHER_LABELS = { dust: 'Dust Control', trucking: 'Trucking', quarry: 'Quarry', purchase_orders: 'Purchase Orders' };

// Tickets listed one by one, per list, at most. The counts are always whole.
const CAP = 1000;

/** The same rule as the Users tab: a company admin, or a platform admin. */
function isCompanyAdmin(payload) {
  return Boolean(payload && (payload.role === 'admin' || payload.isPlatformAdmin));
}

const iso = v => (v == null ? null : new Date(v).toISOString());
const str = v => (v == null ? '' : String(v));

/** Per division of the company: whether a list is stored, its size and save time, and its leftovers' count. */
async function counts(sql, co) {
  return sql`
    WITH lists AS MATERIALIZED (
      SELECT substring(a.key from ':fct_trucking:(.+)$') AS division,
             jsonb_typeof(a.value) = 'array' AS is_list,
             CASE WHEN jsonb_typeof(a.value) = 'array' THEN jsonb_array_length(a.value) END AS list_count,
             a.updated_at AS list_saved_at,
             (SELECT COALESCE(jsonb_object_agg(e->>'id', true), '{}'::jsonb)
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) e
               WHERE jsonb_typeof(e) = 'object' AND e->>'id' IS NOT NULL) AS ids
        FROM app_data a
       WHERE split_part(a.key, ':', 1) = ${co}::text
         AND a.key ~ '^[^:]+:fct_trucking:[a-z_]+$'
    )
    SELECT l.division, l.is_list, l.list_count, l.list_saved_at,
           (SELECT count(*)::int FROM trucking_entries t
             WHERE t.company_code = ${co}::text AND t.division = l.division AND l.is_list AND NOT (l.ids ? t.id)) AS leftovers
      FROM lists l
     ORDER BY 1
  `;
}

/** Per division of the company: how many copies are kept of tickets set aside (with or without a list row). */
async function keptCounts(sql, co) {
  return sql`
    SELECT c.division, count(*)::int AS n FROM trucking_entries_cleared c
     WHERE c.company_code = ${co}::text AND jsonb_typeof(c.entry) = 'object'
     GROUP BY c.division
  `;
}

// Each stored list is read once per statement, into an object keyed by the
// ticket ids it holds, and each nightly backup once; a ticket is then looked
// up by its id, never matched against a whole list once per row (lists of
// thousands of tickets beside thousands of rows answer in well under a
// second). Only a stored value that is a list is read, and the CASE keeps
// the array function off any other, whatever order the planner runs the
// conditions in.

/** The leftovers still in the second copy, in the divisions given: CAP + 1 at most per division. */
async function stillThere(sql, co, divs, prefixes) {
  return sql`
    WITH lists AS MATERIALIZED (
      SELECT a.key, substring(a.key from ':fct_trucking:(.+)$') AS division,
             (SELECT COALESCE(jsonb_object_agg(e->>'id', true), '{}'::jsonb)
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) e
               WHERE jsonb_typeof(e) = 'object' AND e->>'id' IS NOT NULL) AS ids
        FROM app_data a
       WHERE a.key = ANY(SELECT ${co}::text || ':fct_trucking:' || d FROM unnest(${divs}::text[]) d)
         AND jsonb_typeof(a.value) = 'array'
    ), lo AS MATERIALIZED (
      SELECT t.*, l.key AS list_key
        FROM trucking_entries t
        JOIN lists l ON l.division = t.division
       WHERE t.company_code = ${co}::text AND t.division = ANY(${divs}::text[])
         AND NOT (l.ids ? t.id)
    ), wanted AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(id, true), '{}'::jsonb) AS ids FROM lo
    ), held AS MATERIALIZED (
      SELECT h.key, jsonb_object_agg(h.id, h.taken_at) AS at
        FROM (SELECT s.key, e->>'id' AS id, max(s.taken_at) AS taken_at
                FROM app_data_snapshots s,
                     jsonb_array_elements(CASE WHEN jsonb_typeof(s.value) = 'array' THEN s.value ELSE '[]'::jsonb END) e
               WHERE s.key IN (SELECT list_key FROM lo) AND jsonb_typeof(s.value) = 'array'
                 AND jsonb_typeof(e) = 'object' AND (SELECT w.ids FROM wanted w) ? (e->>'id')
               GROUP BY s.key, e->>'id') h
       GROUP BY h.key
    )
    SELECT x.* FROM (
      SELECT t.division, t.id, t.tr_number, t.driver, t.truck_type, t.project_id,
             to_char(t.date, 'YYYY-MM-DD') AS date, t.material_hauled, t.loads::text AS loads, t.hours::text AS hours, t.status,
             EXISTS (SELECT 1 FROM daily_tracking d
                      WHERE d.company_code = t.company_code AND d.division = t.division
                        AND d.row_id = t.tr_row_id AND COALESCE(t.tr_row_id, '') <> '') AS cost_row,
             j.value->>'project-name' AS job_name, j.value->>'job-number' AS job_number,
             (SELECT (h.at ->> t.id)::timestamptz FROM held h WHERE h.key = t.list_key) AS held_at,
             row_number() OVER (PARTITION BY t.division ORDER BY t.date NULLS LAST, t.id) AS n
        FROM lo t
        LEFT JOIN app_data j ON j.key = ${co}::text || ':' || (${JSON.stringify(prefixes)}::jsonb ->> t.division) || t.project_id
                            AND COALESCE(t.project_id, '') <> '' AND jsonb_typeof(j.value) = 'object'
    ) x
     WHERE x.n <= ${CAP + 1}
     ORDER BY x.division, x.n
  `;
}

/** The copies kept whole when a leftover was taken away, in the divisions given: CAP + 1 at most per division. */
async function setAside(sql, co, divs, prefixes) {
  return sql`
    WITH lists AS MATERIALIZED (
      SELECT substring(a.key from ':fct_trucking:(.+)$') AS division,
             (SELECT COALESCE(jsonb_object_agg(e->>'id', true), '{}'::jsonb)
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) e
               WHERE jsonb_typeof(e) = 'object' AND e->>'id' IS NOT NULL) AS ids
        FROM app_data a
       WHERE a.key = ANY(SELECT ${co}::text || ':fct_trucking:' || d FROM unnest(${divs}::text[]) d)
         AND jsonb_typeof(a.value) = 'array'
    )
    SELECT x.* FROM (
      SELECT c.division, c.id, c.reason, c.cleared_at, c.list_saved_at,
             c.entry->>'tr_number' AS tr_number, c.entry->>'driver' AS driver, c.entry->>'truck_type' AS truck_type,
             c.entry->>'project_id' AS project_id, left(c.entry->>'date', 10) AS date, c.entry->>'material_hauled' AS material_hauled,
             c.entry->>'loads' AS loads, c.entry->>'hours' AS hours, c.entry->>'status' AS status,
             EXISTS (SELECT 1 FROM daily_tracking d
                      WHERE d.company_code = c.company_code AND d.division = c.division
                        AND d.row_id = c.entry->>'tr_row_id' AND COALESCE(c.entry->>'tr_row_id', '') <> '') AS cost_row,
             COALESCE((SELECT l.ids ? c.id FROM lists l WHERE l.division = c.division), false) AS back_on_list,
             j.value->>'project-name' AS job_name, j.value->>'job-number' AS job_number,
             row_number() OVER (PARTITION BY c.division ORDER BY c.cleared_at DESC, c.id) AS n
        FROM trucking_entries_cleared c
        LEFT JOIN app_data j ON j.key = ${co}::text || ':' || (${JSON.stringify(prefixes)}::jsonb ->> c.division) || (c.entry->>'project_id')
                            AND COALESCE(c.entry->>'project_id', '') <> '' AND jsonb_typeof(j.value) = 'object'
       WHERE c.company_code = ${co}::text AND c.division = ANY(${divs}::text[]) AND jsonb_typeof(c.entry) = 'object'
    ) x
     WHERE x.n <= ${CAP + 1}
     ORDER BY x.division, x.n
  `;
}

const ticketOut = r => ({
  id:        str(r.id),
  trNumber:  str(r.tr_number),
  jobId:     str(r.project_id),
  jobName:   str(r.job_name),
  jobNumber: str(r.job_number),
  driver:    str(r.driver),
  truck:     str(r.truck_type),
  date:      r.date ? String(r.date).slice(0, 10) : '',
  material:  str(r.material_hauled),
  loads:     str(r.loads),
  hours:     str(r.hours),
  status:    str(r.status),
  costRow:   r.cost_row === true,
});

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }
  const payload = await requireAuth(req, res);
  if (!payload) return;
  if (!isCompanyAdmin(payload)) return res.status(403).json({ ok: false, error: 'Company admin access required' });
  const co = payload.companyCode;
  if (!co) return res.status(400).json({ ok: false, error: 'No company on this login' });

  const mine = DIVISIONS.filter(d => hasDivisionAccess(payload, d.division));
  const divs = mine.map(d => d.division);
  const prefixes = Object.fromEntries(divs.map(d => [d, RECORD_PREFIX[d]]));
  const sql = neon(process.env.DATABASE_URL);
  try {
    const per = await counts(sql, co);
    const keptN = new Map((await keptCounts(sql, co)).map(r => [r.division, Number(r.n) || 0]));
    const [there, aside] = divs.length
      ? [await stillThere(sql, co, divs, prefixes), await setAside(sql, co, divs, prefixes)]
      : [[], []];
    const byDiv = new Map(per.map(r => [r.division, r]));
    const divisions = mine.map(d => {
      const c = byDiv.get(d.division) || null;
      const listStored = Boolean(c && c.is_list);
      const own = there.filter(r => r.division === d.division);
      const kept = aside.filter(r => r.division === d.division);
      return {
        division:    d.division,
        label:       d.label,
        listStored,
        listCount:   listStored ? Number(c.list_count) || 0 : null,
        listSavedAt: c ? iso(c.list_saved_at) : null,
        stillThere: {
          count:     listStored ? Number(c.leftovers) || 0 : 0,
          truncated: own.length > CAP,
          tickets:   own.slice(0, CAP).map(r => Object.assign(ticketOut(r), { heldAt: iso(r.held_at) })),
        },
        setAside: {
          count:     keptN.get(d.division) || 0,
          truncated: kept.length > CAP,
          tickets:   kept.slice(0, CAP).map(r => Object.assign(ticketOut(r), {
            setAsideAt:  iso(r.cleared_at),
            reason:      str(r.reason),
            listSavedAt: iso(r.list_saved_at),
            backOnList:  r.back_on_list === true,
          })),
        },
      };
    });
    const otherDivisions = per
      .filter(r => r.division && !JOB_DIVISIONS.includes(r.division) && r.is_list && Number(r.leftovers) > 0
        && hasDivisionAccess(payload, r.division))
      .map(r => ({
        division:    r.division,
        label:       OTHER_LABELS[r.division] || r.division,
        count:       Number(r.leftovers) || 0,
        onEmptyList: Number(r.list_count) === 0,
      }));
    return res.json({ ok: true, checkedAt: new Date().toISOString(), cap: CAP, divisions, otherDivisions });
  } catch (err) {
    console.error('[ticket-leftovers]', err.message);
    return res.status(500).json({ ok: false, error: `The check could not be run: ${err.message}` });
  }
};

module.exports._test = { DIVISIONS, CAP, isCompanyAdmin };
