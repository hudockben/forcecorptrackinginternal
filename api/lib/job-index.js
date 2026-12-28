'use strict';
/**
 * A division's job index (fct_projects_index and its siblings): { ids, _ts,
 * archived? }. Open job pages poll its `_ts` (tracker.html _pollProjects
 * compares ids and _ts) and read every job again when it moves.
 *
 * bumpJobIndex (PR 4 G2): after a Mathis change to a job record has landed,
 * the stamp moves, so every open page of the division reads it at its next
 * poll: `_ts` becomes the later of now and one past the stamp it held, in
 * one statement (two writes in the same millisecond still move it). Only an
 * index stored as an object: an old one stored as a bare list of ids has no
 * stamp, and its pages read it by its ids alone. Returns the new stamp, or
 * null when there was no such index.
 */

const INDEX_KEY = Object.freeze({
  turf: 'fct_projects_index',
  paving: 'fct_paving_projects_index',
  kiewit: 'fct_kiewit_projects_index',
  mansio: 'fct_mansio_projects_index',
});

const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);

async function bumpJobIndex(sql, co, division, opts) {
  const key = INDEX_KEY[division];
  if (!key || !co) return null;
  const now = Math.floor(Number(opts && opts.now) || Date.now());
  const r = await sql`
    UPDATE app_data
    SET value = jsonb_set(value, '{_ts}', to_jsonb(GREATEST(${now}::bigint,
          (CASE WHEN (value->>'_ts') ~ '^[0-9]{1,15}$' THEN (value->>'_ts')::bigint ELSE 0 END) + 1))),
        updated_at = NOW()
    WHERE key = ${`${co}:${key}`} AND jsonb_typeof(value) = 'object'
    RETURNING (value->>'_ts')::bigint AS ts
  `;
  const row = rowsOf(r)[0];
  return row && row.ts != null ? Number(row.ts) : null;
}

// ── PR 4 G5: a new job listed, an archived or restored job refiled ────────
// Each job's record key, by division (the index lists the id after it).
const RECORD_PREFIX = Object.freeze({
  turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_',
});

/** The division and id of a job record's key (company prefix off): { division, id } or null. */
function jobOfKey(key) {
  const k = String(key || '');
  for (const [division, prefix] of Object.entries(RECORD_PREFIX)) {
    if (k.startsWith(prefix) && /^[a-zA-Z0-9_-]+$/.test(k.slice(prefix.length))) return { division, id: k.slice(prefix.length) };
  }
  return null;
}

/**
 * A new job made from chat (PR 4 G5, the create knob in api/data/[key].js):
 * its record made where there is none, and its id listed in the division's
 * index with the stamp moved, in one statement. The record is written only
 * where its key holds nothing at all (INSERT ... ON CONFLICT (key) DO
 * NOTHING): a key holding a record, or a deleted job's null, makes nothing.
 * The index is touched only where the record was made: an index stored as
 * an object gets the id at the end of `ids` and `_ts` the later of now and
 * one past the stamp it held; an old one stored as a bare list of ids is
 * kept as that list with the id, as { ids, _ts }; where there is none, one
 * is made listing the new id. An id already listed is left as listed. Two
 * creates at once both land listed: the second's index write waits for the
 * first's and appends to it.
 * Returns { version, listed }: version null where nothing was made.
 */
async function createJobListed(sql, co, key, value, opts) {
  const job = jobOfKey(key);
  if (!job || !co) return { version: null, listed: 0 };
  const now = Math.floor(Number(opts && opts.now) || Date.now());
  const fresh = job.division === 'turf'
    ? { ids: [job.id], archived: [], _ts: now }
    : { ids: [job.id], _ts: now };
  const r = await sql`
    WITH rec AS (
      INSERT INTO app_data (key, value, updated_at)
      VALUES (${`${co}:${key}`}, ${JSON.stringify(value)}, clock_timestamp())
      ON CONFLICT (key) DO NOTHING
      RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), idx AS (
      INSERT INTO app_data (key, value, updated_at)
      SELECT ${`${co}:${INDEX_KEY[job.division]}`}, ${JSON.stringify(fresh)}::jsonb, clock_timestamp()
      WHERE EXISTS (SELECT 1 FROM rec)
      ON CONFLICT (key) DO UPDATE
      SET value = CASE
            WHEN jsonb_typeof(app_data.value) = 'object' THEN jsonb_set(
              jsonb_set(app_data.value, '{ids}',
                (CASE WHEN jsonb_typeof(app_data.value->'ids') = 'array' THEN app_data.value->'ids' ELSE '[]'::jsonb END)
                  || jsonb_build_array(${job.id}::text)),
              '{_ts}', to_jsonb(GREATEST(${now}::bigint,
                (CASE WHEN (app_data.value->>'_ts') ~ '^[0-9]{1,15}$' THEN (app_data.value->>'_ts')::bigint ELSE 0 END) + 1)))
            WHEN jsonb_typeof(app_data.value) = 'array' THEN jsonb_build_object(
              'ids', app_data.value || jsonb_build_array(${job.id}::text), '_ts', ${now}::bigint)
            ELSE EXCLUDED.value
          END,
          updated_at = clock_timestamp()
      WHERE NOT (CASE WHEN jsonb_typeof(app_data.value) = 'object' THEN COALESCE(app_data.value->'ids', '[]'::jsonb)
                      ELSE app_data.value END) @> jsonb_build_array(${job.id}::text)
      RETURNING 1
    )
    SELECT (SELECT version FROM rec) AS version, (SELECT count(*) FROM idx)::int AS listed
  `;
  const row = rowsOf(r)[0] || {};
  return { version: row.version || null, listed: Number(row.listed) || 0 };
}

/**
 * A Turf job archived or restored from chat (PR 4 G5): its id moved in the
 * index to where its record now files it (`archived` for an archived job,
 * the end of `ids` for one restored), and the stamp moved, in one
 * statement, as the page's own archive and restore save the index. An old
 * index stored as a bare list of ids is saved as the page saves one,
 * { ids, archived, _ts }, the list kept with the id refiled. Returns the new
 * stamp, or null where there is no index.
 */
async function refileJobIndex(sql, co, division, id, archived, opts) {
  const key = INDEX_KEY[division];
  if (!key || !co || !id) return null;
  const now = Math.floor(Number(opts && opts.now) || Date.now());
  const one = String(id);
  const r = await sql`
    UPDATE app_data
    SET value = CASE
          WHEN jsonb_typeof(value) = 'array' THEN jsonb_build_object(
            'ids', (value - ${one}::text)
                     || (CASE WHEN ${archived === true}::boolean THEN '[]'::jsonb ELSE jsonb_build_array(${one}::text) END),
            'archived', (CASE WHEN ${archived === true}::boolean THEN jsonb_build_array(${one}::text) ELSE '[]'::jsonb END),
            '_ts', ${now}::bigint)
          ELSE jsonb_set(jsonb_set(jsonb_set(value,
          '{ids}', ((CASE WHEN jsonb_typeof(value->'ids') = 'array' THEN value->'ids' ELSE '[]'::jsonb END) - ${one}::text)
                     || (CASE WHEN ${archived === true}::boolean THEN '[]'::jsonb ELSE jsonb_build_array(${one}::text) END)),
          '{archived}', ((CASE WHEN jsonb_typeof(value->'archived') = 'array' THEN value->'archived' ELSE '[]'::jsonb END) - ${one}::text)
                     || (CASE WHEN ${archived === true}::boolean THEN jsonb_build_array(${one}::text) ELSE '[]'::jsonb END)),
          '{_ts}', to_jsonb(GREATEST(${now}::bigint,
            (CASE WHEN (value->>'_ts') ~ '^[0-9]{1,15}$' THEN (value->>'_ts')::bigint ELSE 0 END) + 1)))
        END,
        updated_at = NOW()
    WHERE key = ${`${co}:${key}`} AND jsonb_typeof(value) IN ('object', 'array')
    RETURNING (value->>'_ts')::bigint AS ts
  `;
  const row = rowsOf(r)[0];
  return row && row.ts != null ? Number(row.ts) : null;
}

module.exports = { INDEX_KEY, bumpJobIndex, RECORD_PREFIX, jobOfKey, createJobListed, refileJobIndex };
