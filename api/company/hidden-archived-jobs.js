'use strict';
/**
 * GET /api/company/hidden-archived-jobs — the Paving, Kiewit Pinetree and
 * Kiewit Mansio jobs whose record is marked archived, which no page there can
 * show or restore (divisions.html → Manage System → Data Check). Read only:
 * every statement here is a SELECT (scripts/test-hidden-archived-jobs-sql.js
 * runs it on read-only sessions and records each statement).
 *
 * How they got there. Only Turf keeps a job archive. Until 26 December
 * (5e25e507, live with PR 670 on 28 December) the server let any login that
 * could save a job save it back marked `archived: true`, in every division.
 * No Paving or Kiewit page ever sent that, so only a hand-made request could.
 * Such a job is off its division's lists now, and nothing can bring it back
 * by a save: a restore is refused there for everyone (api/lib/job-version.js
 * archiveLevelBody), and so is an ordinary edit (409 Archived). Delete
 * Project on the job page still works — and also deletes the job's Daily
 * Tracking entries (paving.html deleteProject), which the answer counts.
 *
 * When and by whom. The server never recorded who archived a job, nor when.
 * `archivedAt`, `archivedBy` and `restoredAt` are what the sender wrote into
 * the record, if anything; the page says so. The nightly backup
 * (api/lib/data-backup.js, RETAIN_DAYS) narrows the when: the first copy
 * that has the job archived, and the last run before it at which the job was
 * still not archived. A run copies a record only when it changed, so that
 * run is not the job's last copy (which can be months older) but the
 * company's last run after that copy: its counts (list_counts, written by
 * every run that made its copy) or any of its records' copies. It is used
 * only after a copy that had the job not archived, from which on its copies
 * are whole (pruning keeps each record's newest copy from before the window).
 *
 * Company admins only — the Users tab's rule, as deleted-came-back.js — and
 * only the divisions among these three they can open. Only the caller's own
 * company: its code is compared whole (split_part), never as a LIKE pattern,
 * where a `_` in a code would match any character.
 *
 * GET → { ok, checkedAt, backupDays, divisions: [{
 *           division, label,
 *           jobs: [{ id, name, jobNumber, status,
 *                    archivedAt, archivedBy, restoredAt,      // as the saving page wrote them
 *                    lastSavedAt, backupNotArchivedAt, backupArchivedAt,
 *                    entries, firstEntry, lastEntry, onIndex }],
 *           indexOnly: [{ id, name, jobNumber, status, record, onIndex }] }] }
 *   backupNotArchivedAt: the last backup run at which the job was still not
 *   archived; backupArchivedAt: the first copy that has it archived.
 *   indexOnly: ids under an `archived` list in the division's job index, which
 *   only Turf's index keeps (api/data/[key].js); only a hand-made index save
 *   could put one in these three. Those already listed under `jobs` are left
 *   out, and so is anything that cannot be a job id (the pattern of
 *   PROJECT_BLOB_RE there): no job has it, and it is never shown. `record` is
 *   'object' (a job), 'null' (deleted), another JSON type, or null (none).
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('../lib/auth');

const DIVISIONS = [
  { division: 'paving', label: 'Paving' },
  { division: 'kiewit', label: 'Kiewit Pinetree' },
  { division: 'mansio', label: 'Kiewit Mansio' },
];

// How far back the nightly copies reach (api/lib/data-backup.js RETAIN_DAYS;
// the test holds the two equal).
const BACKUP_DAYS = 30;

/** The same rule as the Users tab: a company admin, or a platform admin. */
function isCompanyAdmin(payload) {
  return Boolean(payload && (payload.role === 'admin' || payload.isPlatformAdmin));
}

const iso = v => (v == null ? null : new Date(v).toISOString());
const text = v => (v == null ? null : String(v));

async function archivedJobs(sql, co, divs) {
  return sql`
    WITH j AS (
      SELECT a.key, a.value, a.updated_at,
             substring(a.key from ':fct_([a-z]+)_project_') AS division,
             substring(a.key from ':fct_[a-z]+_project_([A-Za-z0-9_-]+)$') AS id
      FROM app_data a
      WHERE split_part(a.key, ':', 1) = ${co}::text
        AND a.key ~ '^[^:]+:fct_(paving|kiewit|mansio)_project_[A-Za-z0-9_-]+$'
        AND jsonb_typeof(a.value) = 'object'
        AND a.value->'archived' = 'true'::jsonb
    )
    SELECT j.division, j.id,
           j.value->>'project-name' AS name,
           j.value->>'job-number'   AS job_number,
           j.value->>'status'       AS status,
           j.value->>'archivedAt'   AS archived_at,
           j.value->>'archivedBy'   AS archived_by,
           j.value->>'restoredAt'   AS restored_at,
           j.updated_at             AS last_saved_at,
           b.not_archived_at, b.archived_seen_at,
           d.entries, d.first_entry, d.last_entry,
           COALESCE(CASE WHEN jsonb_typeof(i.value) = 'array' THEN i.value ? j.id
                         WHEN jsonb_typeof(i.value->'ids') = 'array' THEN (i.value->'ids') ? j.id END, false) AS on_index
    FROM j
    LEFT JOIN LATERAL (
      -- n: the job's last copy not archived; y: its first archived copy after
      -- that. Every company run between them found the job not archived (it
      -- would have copied it otherwise), so the window starts at the last one.
      -- With no such copy (n.t null) every comparison is null: no start.
      SELECT y.t AS archived_seen_at,
             GREATEST(n.t,
               (SELECT max(c.taken_at) FROM list_counts c
                 WHERE c.company_code = ${co}::text AND c.taken_at > n.t AND (y.t IS NULL OR c.taken_at < y.t)),
               (SELECT max(s.taken_at) FROM app_data_snapshots s
                 WHERE s.company_code = ${co}::text AND s.taken_at > n.t AND (y.t IS NULL OR s.taken_at < y.t))) AS not_archived_at
      FROM (SELECT max(s.taken_at) AS t FROM app_data_snapshots s
             WHERE s.key = j.key AND s.value_hash <> 'deleted' AND jsonb_typeof(s.value) = 'object'
               AND s.value->'archived' IS DISTINCT FROM 'true'::jsonb) n
      CROSS JOIN LATERAL (
        SELECT min(s.taken_at) AS t FROM app_data_snapshots s
        WHERE s.key = j.key AND s.value->'archived' = 'true'::jsonb
          AND s.taken_at > COALESCE(n.t, '-infinity'::timestamptz)) y
    ) b ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS entries,
             to_char(min(t.date), 'YYYY-MM-DD') AS first_entry,
             to_char(max(t.date), 'YYYY-MM-DD') AS last_entry
      FROM daily_tracking t
      WHERE t.company_code = ${co}::text AND t.division = j.division AND t.project_id = j.id
    ) d ON true
    LEFT JOIN app_data i ON i.key = ${co}::text || ':fct_' || j.division || '_projects_index'
    WHERE j.division = ANY(${divs}::text[])
    ORDER BY j.division, j.updated_at DESC, j.id
  `;
}

async function indexOnly(sql, co, divs) {
  return sql`
    SELECT x.division, e.id,
           r.value->>'project-name' AS name,
           r.value->>'job-number'   AS job_number,
           r.value->>'status'       AS status,
           jsonb_typeof(r.value)    AS record,
           COALESCE(jsonb_typeof(i.value->'ids') = 'array' AND (i.value->'ids') ? e.id, false) AS on_index
    FROM unnest(${divs}::text[]) AS x(division)
    JOIN app_data i ON i.key = ${co}::text || ':fct_' || x.division || '_projects_index'
    CROSS JOIN LATERAL (
      SELECT DISTINCT v #>> '{}' AS id
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(i.value) = 'object' AND jsonb_typeof(i.value->'archived') = 'array'
                                     THEN i.value->'archived' ELSE '[]'::jsonb END) v
      WHERE jsonb_typeof(v) IN ('string', 'number') AND (v #>> '{}') ~ '^[A-Za-z0-9_-]+$'
    ) e
    LEFT JOIN app_data r ON r.key = ${co}::text || ':fct_' || x.division || '_project_' || e.id
    ORDER BY x.division, e.id
  `;
}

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
  const sql = neon(process.env.DATABASE_URL);
  try {
    const [jobs, listed] = divs.length
      ? [await archivedJobs(sql, co, divs), await indexOnly(sql, co, divs)]
      : [[], []];
    const divisions = mine.map(d => {
      const own = jobs.filter(r => r.division === d.division).map(r => ({
        id:                  r.id,
        name:                r.name || '',
        jobNumber:           r.job_number || '',
        status:              r.status || '',
        archivedAt:          text(r.archived_at),
        archivedBy:          text(r.archived_by),
        restoredAt:          text(r.restored_at),
        lastSavedAt:         iso(r.last_saved_at),
        backupNotArchivedAt: iso(r.not_archived_at),
        backupArchivedAt:    iso(r.archived_seen_at),
        entries:             Number(r.entries) || 0,
        firstEntry:          r.first_entry || null,
        lastEntry:           r.last_entry || null,
        onIndex:             r.on_index === true,
      }));
      const shown = new Set(own.map(j => j.id));
      const only = listed.filter(r => r.division === d.division && !shown.has(r.id)).map(r => ({
        id:        r.id,
        name:      r.name || '',
        jobNumber: r.job_number || '',
        status:    r.status || '',
        record:    r.record || null,
        onIndex:   r.on_index === true,
      }));
      return { division: d.division, label: d.label, jobs: own, indexOnly: only };
    });
    return res.json({ ok: true, checkedAt: new Date().toISOString(), backupDays: BACKUP_DAYS, divisions });
  } catch (err) {
    console.error('[hidden-archived-jobs]', err.message);
    return res.status(500).json({ ok: false, error: `The check could not be run: ${err.message}` });
  }
};

module.exports._test = { DIVISIONS, BACKUP_DAYS, isCompanyAdmin };
