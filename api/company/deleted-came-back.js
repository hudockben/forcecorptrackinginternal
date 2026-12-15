'use strict';
/**
 * GET /api/company/deleted-came-back — the jobs and Daily Tracking entries
 * that came back after they were deleted, so an admin can find them and delete
 * them again (divisions.html → Manage System → Data Check). Read only.
 *
 * How they came back. Turf kept every job in one list, fct_projects, from
 * 2026-03-09 until jobs were stored one record each on 2026-03-16; nothing has
 * written that list since, and nothing deleted it. The job pages mended their
 * list from it on every load, until scripts/test-deleted-job-stays-deleted.js:
 *   - from 2026-04-30, a job on it that was deleted came back within a minute:
 *     its March copy saved over the delete, its March entries posted to Daily
 *     Tracking again;
 *   - from 2026-03-31, when a load began reading only the last 90 days of
 *     entries, an entry on it deleted from a job with nothing in those 90 days
 *     came back on the next load (and from 03-16, one deleted from a job left
 *     with none, through the same pass or Daily Tracking's Reload).
 * Paving and Kiewit never saved an old list, so nothing came back there.
 * Their keys are read all the same, so the answer says so rather than
 * assuming it.
 *
 * How it tells. An entry goes into Daily Tracking stamped with the moment it
 * does (created_at, and nothing re-stamps it). Every entry on the old list was
 * in by the first load after 2026-03-31: the move on 03-16, its fixes that
 * evening, the pass that filled a job left with none, and the first of the
 * 90-day passes. So one that went in after SETTLED_AT had been deleted and was
 * put back — or, in one case this cannot rule out, it failed to move in March
 * on a job still being worked after New Year, and went in once that job had
 * gone quiet for 90 days. The page says so beside the entries.
 *   A job whose entries from the old list ALL went in after SETTLED_AT, with
 *   no newer entry of its own older than them, lost every entry at once and
 *   got only its March ones back: what deleting the job left when it came
 *   back. The backup (api/lib/data-backup.js) settles a job outright where a
 *   nightly copy caught it deleted — a job deleted after the day's last load
 *   stayed deleted overnight.
 *   A job on the old list with no entries at all cannot be told either way:
 *   one that came back carried nothing to show it. Listed apart.
 *
 * Company admins only — the Users tab's rule, as api/vacation.js — and only
 * the divisions they can open.
 *
 * GET → { ok, checkedAt, settledAt, divisions: [{
 *           division, label,
 *           oldList: { jobs, entries, savedAt } | null,   // null: never had one
 *           movedAt,                                       // its entries' first move
 *           jobs:    [{ id, name, jobNumber, status, backAt, entries, laborHours,
 *                       cost, allBack, deletedSeenAt }],
 *           entries: [{ id, name, jobNumber, status, count, laborHours, cost,
 *                       rows: [{ rowId, date, putBackAt, fieldType, employee,
 *                                equipment, material, supplier, costCode, subCode,
 *                                laborHours, equipHours, quantity, unitsPurchased,
 *                                cost, twin: { rowId, addedAt } | null }] }],
 *           unknown: [{ id, name, jobNumber, status }],
 *           truncated }] }
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('../lib/auth');
const { rowEquipCost, rowLaborCost } = require('../lib/daily-cost-metrics');

const DIVISIONS = [
  { division: 'turf',   label: 'Turf',     oldList: 'fct_projects',        record: 'fct_project_' },
  { division: 'paving', label: 'Paving',   oldList: 'fct_paving_projects', record: 'fct_paving_project_' },
  { division: 'kiewit', label: 'Pinetree', oldList: 'fct_kiewit_projects', record: 'fct_kiewit_project_' },
  // Not Kiewit Mansio: it was made in December 2026, long after the old
  // single lists stopped being read, so none of its entries can have come
  // back this way.
];

// Every entry on the old list was in Daily Tracking by now (see above).
const SETTLED_AT = '2026-04-02T00:00:00Z';

// Entries listed one by one, at most. The counts and totals are always whole.
const MAX_ENTRIES = 2000;

/** The same rule as the Users tab: a company admin, or a platform admin. */
function isCompanyAdmin(payload) {
  return Boolean(payload && (payload.role === 'admin' || payload.isPlatformAdmin));
}

const num   = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const iso   = v => (v == null ? null : new Date(v).toISOString());
const time  = v => (v == null ? null : new Date(v).getTime());
const cents = n => Math.round(num(n) * 100) / 100;
const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' });

/** What an entry cost, as the page's calcDaily works it out (less its what-if preview). */
function entryCost(r) {
  return rowLaborCost(r) + rowEquipCost(r) + num(r.material_cost);
}

function shapeRow(r) {
  return {
    rowId:          r.row_id,
    date:           r.date,
    putBackAt:      iso(r.created_at),
    fieldType:      r.field_type || '',
    employee:       r.employee || '',
    equipment:      r.equipment || '',
    material:       r.material || '',
    supplier:       r.supplier || '',
    costCode:       r.cost_code || '',
    subCode:        r.sub_code || '',
    laborHours:     num(r.labor_hours),
    equipHours:     num(r.equip_hours),
    quantity:       num(r.quantity),
    unitsPurchased: num(r.units_purchased),
    cost:           cents(entryCost(r)),
    twin:           r.twin_row_id ? { rowId: r.twin_row_id, addedAt: iso(r.twin_created_at) } : null,
  };
}

async function checkDivision(sql, co, d) {
  const out = {
    division: d.division, label: d.label, oldList: null, movedAt: null,
    jobs: [], entries: [], unknown: [], truncated: false,
  };
  const oldKey = `${co}:${d.oldList}`;
  const recordPrefix = `${co}:${d.record}`;

  // The old list's jobs, without their entries.
  const oldJobs = await sql`
    SELECT j->>'id' AS id,
           j->>'project-name' AS name,
           j->>'job-number' AS job_number,
           CASE WHEN jsonb_typeof(j->'dailyRows') = 'array' THEN jsonb_array_length(j->'dailyRows') ELSE 0 END AS old_entries,
           a.updated_at AS saved_at
    FROM app_data a
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) j
    WHERE a.key = ${oldKey} AND jsonb_typeof(j) = 'object' AND COALESCE(j->>'id', '') <> ''
  `;
  if (!oldJobs.length) return out;
  const oldOf = new Map();
  for (const j of oldJobs) if (!oldOf.has(j.id)) oldOf.set(j.id, j);
  out.oldList = {
    jobs: oldOf.size,
    entries: [...oldOf.values()].reduce((n, j) => n + Number(j.old_entries || 0), 0),
    savedAt: iso(oldJobs[0].saved_at),
  };

  // Their records now. A deleted job's is JSON null; only a job whose record
  // is a job again can have come back. An archived job (tracker.html) is off
  // the job list by choice, its entries kept so its production rates count in
  // Cost Tracking. Archiving one that came back whole is choosing to keep it,
  // so it is not listed as come back. But entries that came back on it are
  // still counted there, so those are listed, marked archived.
  const ids = [...oldOf.keys()];
  const recs = await sql`
    SELECT key, jsonb_typeof(value) AS type,
           COALESCE(value->'archived' = 'true'::jsonb, false) AS archived,
           value->>'project-name' AS name, value->>'job-number' AS job_number, value->>'status' AS status
    FROM app_data
    WHERE key = ANY(${ids.map(id => recordPrefix + id)})
  `;
  const recOf = new Map(recs.map(r => [r.key.slice(recordPrefix.length), r]));
  const live = ids.filter(id => recOf.has(id) && recOf.get(id).type === 'object');
  if (!live.length) return out;

  // Each such job's entries: how many are from the old list and when they
  // went in, and when the earliest of its own (added since the move) did.
  const sums = await sql`
    WITH old AS (
      SELECT DISTINCT j->>'id' AS job_id, r->>'id' AS row_id
      FROM app_data a
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) j
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j->'dailyRows') = 'array' THEN j->'dailyRows' ELSE '[]'::jsonb END) r
      WHERE a.key = ${oldKey} AND jsonb_typeof(j) = 'object' AND jsonb_typeof(r) = 'object'
        AND COALESCE(r->>'id', '') <> ''
    ),
    mine AS (
      SELECT d.project_id, d.created_at, COALESCE(d.labor_hours, 0) AS labor_hours,
             COALESCE(d.rate, 0) * COALESCE(d.labor_hours, 0)
               + COALESCE(NULLIF(d.equip_total_override, 0), COALESCE(d.equip_unit_cost, 0) * COALESCE(d.equip_hours, 0))
               + COALESCE(d.material_cost, 0) AS cost,
             (o.row_id IS NOT NULL) AS is_old,
             (o.row_id IS NOT NULL AND d.created_at >= ${SETTLED_AT}::timestamptz) AS is_back
      FROM daily_tracking d
      LEFT JOIN old o ON o.row_id = d.row_id AND o.job_id = d.project_id
      WHERE d.company_code = ${co} AND d.division = ${d.division} AND d.project_id = ANY(${live})
    )
    SELECT project_id,
           count(*)::int                                  AS entries,
           count(*) FILTER (WHERE is_old)::int            AS old_entries,
           count(*) FILTER (WHERE is_old AND NOT is_back)::int AS moved,
           count(*) FILTER (WHERE is_back)::int           AS back,
           min(created_at) FILTER (WHERE is_old)          AS first_old,
           min(created_at) FILTER (WHERE is_back)         AS first_back,
           COALESCE(sum(cost) FILTER (WHERE is_back), 0)        AS back_cost,
           COALESCE(sum(labor_hours) FILTER (WHERE is_back), 0) AS back_hours,
           min(created_at) FILTER (WHERE NOT is_old)      AS first_new
    FROM mine
    GROUP BY project_id
  `;
  const sumOf = new Map(sums.map(s => [s.project_id, s]));
  const firstOld = sums.map(s => time(s.first_old)).filter(t => t != null);
  if (firstOld.length) out.movedAt = new Date(Math.min(...firstOld)).toISOString();

  // A nightly copy that caught the job deleted.
  let seen = [];
  try {
    seen = await sql`
      SELECT key, max(taken_at) AS seen
      FROM app_data_snapshots
      WHERE key = ANY(${live.map(id => recordPrefix + id)}) AND value_hash = md5('null')
      GROUP BY key
    `;
  } catch (err) {
    // No backup table here: the entries alone still tell.
    console.warn('[deleted-came-back] backups not read:', err.message);
  }
  const seenOf = new Map(seen.map(r => [r.key.slice(recordPrefix.length), r.seen]));

  const entryJobs = [];
  for (const id of live) {
    const rec = recOf.get(id), old = oldOf.get(id), s = sumOf.get(id), deletedSeen = seenOf.get(id);
    const job = {
      id,
      name:      rec.name || old.name || '',
      jobNumber: rec.job_number || old.job_number || '',
      status:    rec.status || '',
      archived:  Boolean(rec.archived),
    };
    const back = s ? s.back : 0;
    const allBack = Boolean(s) && back > 0 && s.moved === 0
      && !(s.first_new && time(s.first_new) < time(s.first_back));
    if (job.archived) {
      // Kept by choice: only entries that came back on a job kept since.
      if (!(allBack || deletedSeen) && back > 0) {
        entryJobs.push({ ...job, count: back, laborHours: num(s.back_hours), cost: cents(s.back_cost) });
      }
    } else if (allBack || deletedSeen) {
      out.jobs.push({
        ...job,
        backAt:        back ? iso(s.first_back) : null,
        entries:       back,
        laborHours:    num(s && s.back_hours),
        cost:          cents(s && s.back_cost),
        allBack,
        deletedSeenAt: iso(deletedSeen),
      });
    } else if (back > 0) {
      entryJobs.push({ ...job, count: back, laborHours: num(s.back_hours), cost: cents(s.back_cost) });
    } else if (!s || s.entries === 0) {
      out.unknown.push(job);
    }
  }

  if (entryJobs.length) {
    // The entries themselves, each with any other entry that day for the same
    // work: the same person, machine or material at the same hours and
    // quantities — the one it was most likely deleted for, now counted twice.
    const rows = await sql`
      WITH old AS (
        SELECT DISTINCT j->>'id' AS job_id, r->>'id' AS row_id
        FROM app_data a
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) j
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j->'dailyRows') = 'array' THEN j->'dailyRows' ELSE '[]'::jsonb END) r
        WHERE a.key = ${oldKey} AND jsonb_typeof(j) = 'object' AND jsonb_typeof(r) = 'object'
          AND COALESCE(r->>'id', '') <> ''
      )
      SELECT d.row_id, d.project_id, to_char(d.date, 'YYYY-MM-DD') AS date, d.created_at,
             d.field_type, d.employee, d.cost_code, d.sub_code, d.rate, d.labor_hours,
             d.equipment, d.equip_unit_cost, d.equip_hours, d.equip_total_override,
             d.material, d.supplier, d.units_purchased, d.material_cost, d.quantity,
             tw.row_id AS twin_row_id, tw.created_at AS twin_created_at
      FROM daily_tracking d
      JOIN old o ON o.row_id = d.row_id AND o.job_id = d.project_id
      LEFT JOIN LATERAL (
        SELECT t.row_id, t.created_at
        FROM daily_tracking t
        WHERE t.company_code = d.company_code AND t.division = d.division
          AND t.project_id = d.project_id AND t.date = d.date AND t.row_id <> d.row_id
          AND COALESCE(t.employee, '')  = COALESCE(d.employee, '')
          AND COALESCE(t.equipment, '') = COALESCE(d.equipment, '')
          AND COALESCE(t.material, '')  = COALESCE(d.material, '')
          AND COALESCE(t.labor_hours, 0)     = COALESCE(d.labor_hours, 0)
          AND COALESCE(t.equip_hours, 0)     = COALESCE(d.equip_hours, 0)
          AND COALESCE(t.quantity, 0)        = COALESCE(d.quantity, 0)
          AND COALESCE(t.units_purchased, 0) = COALESCE(d.units_purchased, 0)
          AND COALESCE(t.material_cost, 0)   = COALESCE(d.material_cost, 0)
        ORDER BY t.created_at, t.row_id
        LIMIT 1
      ) tw ON TRUE
      WHERE d.company_code = ${co} AND d.division = ${d.division}
        AND d.project_id = ANY(${entryJobs.map(j => j.id)})
        AND d.created_at >= ${SETTLED_AT}::timestamptz
      ORDER BY d.project_id, d.date, d.created_at, d.row_id
      LIMIT ${MAX_ENTRIES + 1}
    `;
    if (rows.length > MAX_ENTRIES) { out.truncated = true; rows.length = MAX_ENTRIES; }
    const rowsOf = new Map();
    for (const r of rows) {
      if (!rowsOf.has(r.project_id)) rowsOf.set(r.project_id, []);
      rowsOf.get(r.project_id).push(shapeRow(r));
    }
    out.entries = entryJobs.map(j => ({ ...j, rows: rowsOf.get(j.id) || [] }));
  }

  // The latest to come back first; the rest by name.
  out.jobs.sort((a, b) => (time(b.backAt || b.deletedSeenAt) || 0) - (time(a.backAt || a.deletedSeenAt) || 0) || byName(a, b));
  out.entries.sort(byName);
  out.unknown.sort(byName);
  return out;
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method not allowed' });
  const payload = await requireAuth(req, res);
  if (!payload) return;
  if (!isCompanyAdmin(payload)) return res.status(403).json({ ok: false, error: 'Company admin access required' });
  const co = payload.companyCode;
  if (!co) return res.status(400).json({ ok: false, error: 'No company on this login' });

  const sql = neon(process.env.DATABASE_URL);
  try {
    const divisions = [];
    for (const d of DIVISIONS) {
      if (hasDivisionAccess(payload, d.division)) divisions.push(await checkDivision(sql, co, d));
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ ok: true, checkedAt: new Date().toISOString(), settledAt: SETTLED_AT, divisions });
  } catch (err) {
    console.error('[deleted-came-back]', err.message);
    return res.status(500).json({ ok: false, error: `The check could not be run: ${err.message}` });
  }
};

module.exports._test = { DIVISIONS, SETTLED_AT, MAX_ENTRIES, isCompanyAdmin, entryCost };
