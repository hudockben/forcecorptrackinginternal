'use strict';
/**
 * Daily Tracking rows: what is kept of a deleted row, and for how long.
 *
 * Every daily row a delete takes away leaves a tombstone (record_tombstones,
 * kind daily_row, scope its division: "Deleted stays deleted" in
 * api/daily-rows.js), and what an open tab sent for one afterwards is kept in
 * the reject log (record_tombstone_rejects, kind daily_row). Neither is kept
 * for ever. sweepDailyRows, run by the Mathis actions sweep every 15 minutes
 * (api/cron/mathis-actions-sweep.js), takes away:
 *
 *   - a daily_row tombstone 90 days old whose row named no purchase order. A
 *     job page re-sends its own queued writes for 7 days, so 90 covers them
 *     many times over. Kept while the row is still in its job's stored record
 *     (the record's dailyRows): a job whose rows have not all moved out of its
 *     record yet posts them again at every load, with no age limit, and the
 *     tombstone is what keeps a deleted one deleted. The ids are compared as
 *     text, since the pages give rows numeric ids that the record stores as
 *     JSON numbers. A tombstone of a row that named an order is kept, as the
 *     order's own are.
 *   - a daily_row reject 90 days old (the tombstone it was refused by goes at
 *     90 days too). The rejects of orders are not touched.
 */

const { PROJECT_KEY_PREFIX } = require('./procurement-docs');

const KEEP_DAYS = 90;

async function sweepDailyRows(sql) {
  const prefixes = JSON.stringify(PROJECT_KEY_PREFIX || {});
  // Each job record named by an old tombstone is read once, its rows' ids
  // set against the tombstones in one join: a record of thousands of rows
  // with thousands of tombstones kept (their rows still in it) is not walked
  // once per tombstone, at every run.
  const gone = await sql`
    WITH old AS (
      SELECT t.company_code, t.kind, t.scope, t.record_id,
             t.company_code || ':' || (${prefixes}::jsonb ->> t.scope) || (t.snapshot->>'project_id') AS rec_key
      FROM   record_tombstones t
      WHERE  t.kind = 'daily_row'
        AND  COALESCE(TRIM(t.po_number), '') = ''
        AND  t.deleted_at < NOW() - make_interval(days => ${KEEP_DAYS}::int)
    ), held AS (
      SELECT DISTINCT a.key, e->>'id' AS id
      FROM   app_data a,
             jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'object' AND jsonb_typeof(a.value->'dailyRows') = 'array'
                                       THEN a.value->'dailyRows' ELSE '[]'::jsonb END) e
      WHERE  a.key IN (SELECT rec_key FROM old WHERE rec_key IS NOT NULL)
    )
    DELETE FROM record_tombstones t
    USING  old o
    WHERE  t.company_code = o.company_code AND t.kind = o.kind AND t.scope = o.scope AND t.record_id = o.record_id
      AND  NOT EXISTS (SELECT 1 FROM held h WHERE h.key = o.rec_key AND h.id = o.record_id)
    RETURNING t.record_id
  `;
  const rejects = await sql`
    DELETE FROM record_tombstone_rejects
    WHERE  kind = 'daily_row' AND created_at < NOW() - make_interval(days => ${KEEP_DAYS}::int)
    RETURNING id
  `;
  return {
    dailyRowsSwept: Array.isArray(gone) ? gone.length : 0,
    dailyRejectsSwept: Array.isArray(rejects) ? rejects.length : 0,
  };
}

module.exports = { sweepDailyRows, KEEP_DAYS };
