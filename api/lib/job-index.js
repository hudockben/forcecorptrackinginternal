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

module.exports = { INDEX_KEY, bumpJobIndex };
