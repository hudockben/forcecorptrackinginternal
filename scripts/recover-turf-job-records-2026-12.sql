-- =====================================================================
-- Turf job recovery, 2026-12-04. Neon SQL editor, Primary branch.
--
-- What was reported: Turf's Home figures changed between about 13:41 and
-- 14:06 UTC (8:41 and 9:06 am Eastern) on 2026-12-04, and bid figures the
-- team had entered read 0. Production data was not looked at when this
-- file was written. The cause reproduced in testing is a page saving an
-- older copy of a job over a newer one. (1a) to (1c) show what actually
-- happened, and when.
--
-- This file puts each job that was changed back as it was before, and
-- puts back on the job list any job that dropped off it. Only job records
-- and the job list are touched. Daily entries, purchase orders and
-- Procurement rows are kept in tables of their own and are not changed
-- here. (1e) counts the daily entries added since, and changes none.
--
-- "Before" is one of two moments of 2026-12-04:
--   * the nightly backup run, about 09:45 UTC (4:45 am Eastern). Its
--     copies are already here. What was entered after it that morning is
--     not in them.
--   * about 13:40 UTC (8:40 am Eastern), just before the figures changed,
--     if a Neon branch is made from that time and (0) is run. The
--     morning's work then comes back too.
--
-- Run the steps in order, one at a time:
--   (0)          optional: brings the jobs over from the Neon branch.
--   (1a) to (1e) only look.
--   (2)          restores.
--   (3)          checks.
-- (1a) and (1b) cover every company. Every other step has the company
-- code once, on the line with an arrow at its end, written as (1a) shows
-- it. (0) and (2) have more to type, on lines marked the same way.
-- Nothing else needs changing.
--
-- BEFORE RUNNING (2):
--   * The fix must be deployed first. The server then refuses a job saved
--     by an out-of-date page. Before that, the old copies can come
--     straight back.
--   * Pick a quiet moment. Nobody has to close or reload anything: an open
--     page reads the restored jobs by itself within about a minute (the
--     job list's stamp moves). A job someone saves from a page during that
--     minute can go back to what that page held. (3) shows any such job,
--     and (2) can be run again.
--
-- Cutoff: every job is read as it was at one moment, from its newest copy
-- at or before it. That moment is the stamp of the company's newest
-- copies made on 2026-12-04 from 09:45 UTC up to, not including, 14:06
-- UTC:
--   * without (0), the nightly run's. A run copies only the records that
--     changed and stamps them all with the second it started. A company
--     with no copy from that night is read at 09:45:00.
--   * after (0), the branch's time. A job that changed that morning is
--     then read from the branch's copy, and one that did not from its
--     nightly or older copy, which is still what it held.
-- (1b) shows the stamp as cutoff_at_utc, and which of the two it is as
-- copies_from. It must be the nightly run's (about 09:45) or the time of
-- your branch. Any other stamp means another copy was made that morning
-- and is read instead: do not run (2).
-- A copy stamped 14:06 UTC or later, when the damage was reported, is
-- never read. That covers any later run, and the copies (2) keeps of what
-- it replaces.
-- If (1a) shows the same kind of loss on an earlier night, the copies of
-- 2026-12-04 already hold that loss and (2) does not bring it back: those
-- jobs need an older copy, looked at one by one.
-- =====================================================================


-- (0) OPTIONAL, one company. Brings the Turf jobs over from a Neon branch
--     made from a past time, so that what was entered on the morning of
--     2026-12-04 comes back too. The nightly copies are from about 09:45
--     UTC, and the figures were still right at about 13:41 UTC: what was
--     entered in between is only in Neon's history.
--     First, in the Neon Console, make a branch from "Past data" at
--     2026-12-04 13:40 UTC (8:40 am Eastern). Then run this block here, on
--     the Primary branch. It reads the company's Turf job records and its
--     job list from the new branch, and keeps a copy of each one that
--     differs from its newest copy here, in app_data_snapshots, stamped
--     with the branch's time. (1b) to (3) then read those copies. It
--     changes no live record.
--     No time is typed: the branch's time is read from the branch, as the
--     time of its last save of any record. A branch from 14:06 UTC or
--     later (the damage was reported then, so it would hold the damage),
--     or from before 10:45 UTC (5:45 am Eastern: that early it adds next
--     to nothing to the nightly copies), is refused: nothing is copied,
--     and the last result says why.
--     GO OR NO GO. The last result compares the branch with the records as
--     they are now, and with the copies already here:
--       jobs_with_higher_bid_in_branch = the jobs whose bid total is higher
--         in the branch than it is now. These are the jobs this branch
--         brings bid figures back to. It should be about the number of
--         jobs that lost their bid (on Home their Bid Budget reads 0). If
--         it is 0, or far fewer than that, the branch is from after the
--         damage: do not commit. Make the branch from an earlier time and
--         run (0) against that one.
--       jobs_with_lower_bid_in_branch = the opposite: the jobs whose bid
--         total is lower in the branch than it is now (bid figures entered
--         since the branch's time). (1c) shows each of them before (2)
--         restores anything.
--       jobs_with_lower_bid_than_last_copy = the jobs whose bid total is
--         lower in the branch than in their newest copy here from before
--         the branch's time (the nightly run's or an older one). It
--         should be 0 or close to it. Many means the damage began before
--         this branch's time: do not commit. Make the branch from an
--         earlier time and run (0) against that one.
--     busiest_minute_utc and jobs_saved_in_it are for information only: the
--     minute of that morning in which the most jobs were last saved in the
--     branch. Many jobs within one minute can mean the damage began before
--     this branch's time. It can as well be ordinary work.
--     (1b) to (3) read the NEWEST copies of that morning. So once a branch
--     is committed here, a branch from an EARLIER time put through (0) as
--     well is not read until the first one is taken back (see NOTES).
--     If the block stops with an error (the branch could not be reached,
--     or the connection string is not right), nothing was copied and
--     nothing was changed. (0) is optional: (1a) to (3) work without it,
--     from the nightly copies.
--     Run the whole block as ONE execution. It ends in ROLLBACK: read the
--     last result, then change the last line to COMMIT and run it again.
--     Re-running after COMMIT adds nothing.
BEGIN;

CREATE EXTENSION IF NOT EXISTS dblink;

-- Where to read from. Two lines to type on, each with an arrow at its end:
--   company code      = the key prefix, as (1a) shows it.
--   connection string = the new branch's. Neon Console, Connect, choose
--                       the new branch, and copy the connection string
--                       with its password showing. Put it in place of the
--                       text between the quotes. It holds the database
--                       password: type it here in the SQL editor only.
--                       Never save it into this file, and never send it
--                       to anyone.
CREATE TEMP TABLE tb_cfg ON COMMIT DROP AS
SELECT c.company_code, c.branch,
       c.company_code || ':fct_project_'       AS prefix,
       c.company_code || ':fct_projects_index' AS list_key,
       strpos(c.branch, 'BRANCH-HOST') = 0     AS typed
  FROM (SELECT 'FORCECORP'::text AS company_code,              -- <== company code (the key prefix)
               'postgresql://USER:PASSWORD@BRANCH-HOST/DBNAME?sslmode=require'::text AS branch   -- <== the branch's connection string
       ) c;

-- One read of the branch: the time of its last save of any record, then
-- the company's Turf job records and its job list.
CREATE TEMP TABLE tb_read ON COMMIT DROP AS
SELECT r.key, r.value::jsonb AS value, r.updated_at
  FROM (SELECT c.* FROM tb_cfg c WHERE c.typed) t
 CROSS JOIN LATERAL dblink(t.branch, format(
        'SELECT NULL::text, NULL::text, max(m.updated_at) FROM app_data m
          UNION ALL
         SELECT a.key, a.value::text, a.updated_at FROM app_data a
          WHERE (left(a.key, length(%L)) = %L AND substr(a.key, length(%L) + 1) ~ %L)
             OR a.key = %L',
        t.prefix, t.prefix, t.prefix, '^[A-Za-z0-9_-]+$', t.list_key))
      AS r(key text, value text, updated_at timestamptz);

-- The branch's time, to the second, and whether a branch from that time
-- can be used: from 10:45:00 UTC up to, not including, 14:06:00 UTC. No
-- nightly run is stamped in those hours, so the copies added here can
-- always be told from a nightly run's.
CREATE TEMP TABLE tb_at ON COMMIT DROP AS
SELECT g.stamp, g.records_read,
       COALESCE(g.stamp <  TIMESTAMPTZ '2026-12-04 10:45:00+00', false) AS too_early,
       COALESCE(g.stamp >= TIMESTAMPTZ '2026-12-04 14:06:00+00', false) AS too_late
  FROM (SELECT date_trunc('second', max(r.updated_at) FILTER (WHERE r.key IS NULL)) AS stamp,
               count(*) FILTER (WHERE r.key IS NOT NULL) AS records_read
          FROM tb_read r) g;

-- The records read that differ from their newest copy here at or before
-- that time. Compared by the same hash the nightly run stores.
CREATE TEMP TABLE tb_new ON COMMIT DROP AS
SELECT r.key, g.stamp, t.company_code, r.value, md5(COALESCE(r.value::text, '')) AS value_hash, r.updated_at
  FROM tb_read r
 CROSS JOIN tb_at g
 CROSS JOIN tb_cfg t
 WHERE r.key IS NOT NULL
   AND g.stamp IS NOT NULL AND NOT g.too_early AND NOT g.too_late
   AND md5(COALESCE(r.value::text, '')) IS DISTINCT FROM (
         SELECT b.value_hash FROM app_data_snapshots b
          WHERE b.key = r.key AND b.taken_at <= g.stamp
          ORDER BY b.taken_at DESC LIMIT 1);

-- Keep a copy of each, stamped with the branch's time.
INSERT INTO app_data_snapshots (key, taken_at, company_code, value, value_hash, source_updated_at)
SELECT n.key, n.stamp, n.company_code, n.value, n.value_hash, n.updated_at
  FROM tb_new n
ON CONFLICT (key, taken_at) DO NOTHING
RETURNING key AS copy_added, taken_at AS stamped;

-- The branch beside the records as they are now, and beside each job's
-- newest copy here from before the branch's time (the nightly run's or an
-- older one, never a copy added above): the bid total of each job
-- (quantity x unit cost of every bid line, read as (1c) reads it), where
-- the record is a job on that side.
CREATE TEMP TABLE tb_bid ON COMMIT DROP AS
SELECT s.key, s.side, bid.total
  FROM (SELECT r.key, 'branch'::text AS side, r.value
          FROM tb_read r
        UNION ALL
        SELECT a.key, 'now', a.value
          FROM app_data a
          JOIN tb_read r ON r.key = a.key
        UNION ALL
        SELECT r.key, 'last copy',
               (SELECT b.value FROM app_data_snapshots b
                 WHERE b.key = r.key AND b.taken_at < g.stamp
                 ORDER BY b.taken_at DESC LIMIT 1)
          FROM tb_read r
         CROSS JOIN tb_at g) s
 CROSS JOIN tb_cfg c
 CROSS JOIN LATERAL (
   SELECT COALESCE(sum(COALESCE(substring(left(regexp_replace(b.v->>'quantity',  '[$,[:space:]]', '', 'g'), 30)
                                          from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)
                     * COALESCE(substring(left(regexp_replace(b.v->>'unit_cost', '[$,[:space:]]', '', 'g'), 30)
                                          from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.value->'bidItems') = 'array'
                                    THEN s.value->'bidItems' ELSE '[]'::jsonb END) b(v)
 ) bid
 WHERE s.key <> c.list_key
   AND jsonb_typeof(s.value) = 'object';

-- What this run did. Read it before changing ROLLBACK to COMMIT.
SELECT to_char(g.stamp AT TIME ZONE 'UTC',              'YYYY-MM-DD HH24:MI:SS') AS branch_time_utc,
       to_char(g.stamp AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') AS branch_time_eastern,
       g.records_read AS records_read_from_branch,
       a.jobs         AS job_copies_added,
       a.list         AS job_list_copies_added,
       d.higher       AS jobs_with_higher_bid_in_branch,
       d.lower        AS jobs_with_lower_bid_in_branch,
       d.lower_copy   AS jobs_with_lower_bid_than_last_copy,
       to_char(busy.minute AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS busiest_minute_utc,
       COALESCE(busy.n, 0) AS jobs_saved_in_it,
       CASE WHEN NOT t.typed
            THEN 'NOT COPIED. The connection string of the branch is not typed in yet.'
            WHEN g.stamp IS NULL
            THEN 'NOT COPIED. The branch has no records.'
            WHEN g.too_late
            THEN 'NOT COPIED. This branch is from 14:06 UTC or later and would hold the damage. Make it from 13:40 UTC (8:40 am Eastern).'
            WHEN g.too_early
            THEN 'NOT COPIED. This branch is from before 10:45 UTC, too early to be of use. Make it from 13:40 UTC (8:40 am Eastern).'
            WHEN g.records_read = 0
            THEN 'Nothing read. The branch has no Turf job under this company code: check the code.'
            WHEN a.jobs + a.list = 0
            THEN 'Nothing to add. Every record read is the same as its newest copy here.'
            WHEN d.higher = 0
            THEN 'Copies added, but no job has a higher bid total in the branch than now. If jobs lost their bid, it holds the damage: do not commit.'
            ELSE 'Copies added. Once committed, (1b) to (3) read each job as this branch has it.' END AS note
  FROM tb_at g
 CROSS JOIN tb_cfg t
 CROSS JOIN (SELECT count(*) FILTER (WHERE n.key <> c.list_key) AS jobs,
                    count(*) FILTER (WHERE n.key =  c.list_key) AS list
               FROM tb_new n
              CROSS JOIN tb_cfg c
               JOIN app_data_snapshots s ON s.key = n.key AND s.taken_at = n.stamp AND s.value_hash = n.value_hash) a
 CROSS JOIN (SELECT count(*) FILTER (WHERE n.side = 'now'       AND b.total > n.total) AS higher,
                    count(*) FILTER (WHERE n.side = 'now'       AND b.total < n.total) AS lower,
                    count(*) FILTER (WHERE n.side = 'last copy' AND b.total < n.total) AS lower_copy
               FROM tb_bid b
               JOIN tb_bid n ON n.key = b.key AND n.side <> 'branch'
              WHERE b.side = 'branch') d
  LEFT JOIN (SELECT date_trunc('minute', r.updated_at) AS minute, count(*) AS n
               FROM tb_read r
              CROSS JOIN tb_cfg c
              WHERE r.key <> c.list_key
                AND r.updated_at >= TIMESTAMPTZ '2026-12-04 09:45:00+00'
              GROUP BY date_trunc('minute', r.updated_at)
              ORDER BY count(*) DESC, date_trunc('minute', r.updated_at) DESC
              LIMIT 1) busy ON true;

ROLLBACK;   -- <== change to COMMIT; once the rows above are right


-- (1a) LOOK, read-only. One row per company and backup run since
--      2026-11-20 (the 14 days before). A run copies a job only when it
--      changed since the run before: jobs_copied counts those, and the
--      other columns count the ones that held LESS than their previous
--      copy. A night when many jobs lost something at once is a night this
--      happened. The damage of 2026-12-04 shows in the first run made
--      after it, the next night's. Until then only (1b) and (1c) show it.
--      The copies (0) and (2) add show here too, each as one more run: at
--      the branch's time, and at the time of the restore. For the
--      branch's, lost_something should be 0 or close to it.
WITH copies AS (
  SELECT s.company_code, s.key, s.taken_at, s.value
    FROM app_data_snapshots s
   WHERE s.key ~ '^[^:]+:fct_project_[A-Za-z0-9_-]+$'       -- Turf job records only
), m AS (
  -- What each copy holds. A missing field, text where a number belongs, or
  -- a list that is not a list counts as blank, 0 or empty.
  SELECT c.company_code, c.key, c.taken_at,
         COALESCE(jsonb_typeof(c.value) = 'object', false) AS is_job,
         -- The contract, as the pages read it: the first of these three
         -- fields that holds a number other than 0.
         COALESCE(NULLIF(substring(left(regexp_replace(c.value->>'revised-amount',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(c.value->>'contract-amount', '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(c.value->>'contract-value',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  0) AS contract,
         COALESCE(c.value->>'home-year', '') AS home_year,
         COALESCE(jsonb_typeof(c.value->'contract-years') = 'object', false) AS by_year,
         bid.n AS bid_lines, bid.total AS bid_total, inv.n AS invoices, inv.total AS invoiced
    FROM copies c
   CROSS JOIN LATERAL (
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(b.v->>'quantity',  '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)
                       * COALESCE(substring(left(regexp_replace(b.v->>'unit_cost', '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.value->'bidItems') = 'array'
                                      THEN c.value->'bidItems' ELSE '[]'::jsonb END) b(v)
   ) bid
   CROSS JOIN LATERAL (
     -- The invoices. A job keyed in before there were invoice lines has no
     -- list of them, only one figure (Invoiced to Date): read as one invoice.
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(i.amount, '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM (SELECT e.v->>'amount' AS amount
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.value->'invoices') = 'array'
                                              THEN c.value->'invoices' ELSE '[]'::jsonb END) e(v)
             UNION ALL
             SELECT c.value->>'invoiced'
              WHERE jsonb_typeof(c.value->'invoices') IS DISTINCT FROM 'array'
                AND COALESCE(substring(left(regexp_replace(c.value->>'invoiced', '[$,[:space:]]', '', 'g'), 30)
                                       from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0) <> 0) i
   ) inv
), d AS (
  -- Each copy beside the same job's copy before it.
  SELECT m.*,
         LAG(m.is_job)    OVER w AS p_is_job,
         LAG(m.bid_lines) OVER w AS p_bid_lines,
         LAG(m.bid_total) OVER w AS p_bid_total,
         LAG(m.invoices)  OVER w AS p_invoices,
         LAG(m.invoiced)  OVER w AS p_invoiced,
         LAG(m.contract)  OVER w AS p_contract,
         LAG(m.home_year) OVER w AS p_home_year,
         LAG(m.by_year)   OVER w AS p_by_year
    FROM m
  WINDOW w AS (PARTITION BY m.key ORDER BY m.taken_at)
), f AS (
  SELECT d.company_code, d.key, d.taken_at,
         (d.p_is_job AND NOT d.is_job)                                      AS deleted,
         (d.p_is_job AND d.is_job AND d.bid_lines < d.p_bid_lines)          AS fewer_bid_lines,
         (d.p_is_job AND d.is_job AND d.bid_total < d.p_bid_total)          AS lower_bid_total,
         (d.p_is_job AND d.is_job AND d.invoices  < d.p_invoices)           AS fewer_invoices,
         (d.p_is_job AND d.is_job AND d.invoiced  < d.p_invoiced)           AS lower_invoiced,
         (d.p_is_job AND d.is_job AND d.p_contract <> 0 AND d.contract = 0) AS contract_gone,
         (d.p_is_job AND d.is_job AND ((d.p_home_year <> '' AND d.home_year = '')
                                       OR (d.p_by_year AND NOT d.by_year))) AS year_gone
    FROM d
), runs AS (
  SELECT DISTINCT s.company_code, s.taken_at
    FROM app_data_snapshots s
   WHERE s.taken_at >= TIMESTAMPTZ '2026-11-20 00:00:00+00'
)
SELECT r.company_code,
       to_char(r.taken_at AT TIME ZONE 'UTC',              'YYYY-MM-DD HH24:MI:SS') AS backup_run_utc,
       to_char(r.taken_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') AS backup_run_eastern,
       count(f.key)                                  AS jobs_copied,
       count(*) FILTER (WHERE f.fewer_bid_lines OR f.lower_bid_total OR f.fewer_invoices
                           OR f.lower_invoiced OR f.contract_gone OR f.year_gone) AS lost_something,
       count(*) FILTER (WHERE f.fewer_bid_lines)     AS fewer_bid_lines,
       count(*) FILTER (WHERE f.lower_bid_total)     AS lower_bid_total,
       count(*) FILTER (WHERE f.fewer_invoices)      AS fewer_invoices,
       count(*) FILTER (WHERE f.lower_invoiced)      AS lower_invoiced_total,
       count(*) FILTER (WHERE f.contract_gone)       AS contract_gone,
       count(*) FILTER (WHERE f.year_gone)           AS year_filing_gone,
       count(*) FILTER (WHERE f.deleted)             AS jobs_deleted
  FROM runs r
  LEFT JOIN f ON f.company_code = r.company_code AND f.taken_at = r.taken_at
 GROUP BY r.company_code, r.taken_at
 ORDER BY r.company_code, r.taken_at;


-- (1b) LOOK, read-only. One row per company and minute: the Turf jobs
--      last saved after the cutoff, counted by the minute of that save.
--      Many jobs saved within a few minutes is the damage being done. A
--      job saved again later counts at its later minute only. A company
--      with no job saved since has one row, reading 0.
--      cutoff_at_utc and copies_from say what the next steps read each
--      job from (see the top of this file). After (0), cutoff_at_utc must
--      be the branch time (0) showed.
WITH co AS (
  SELECT d.company_code, d.cutoff_at,
         CASE WHEN d.cutoff_at < TIMESTAMPTZ '2026-12-04 10:45:00+00'
              THEN 'nightly backup run' ELSE 'Neon branch, step (0)' END AS copies_from
    FROM (SELECT k.company_code,
                 (SELECT COALESCE(max(r.taken_at), TIMESTAMPTZ '2026-12-04 09:45:00+00') FROM app_data_snapshots r
                   WHERE r.company_code = k.company_code
                     AND r.taken_at >= TIMESTAMPTZ '2026-12-04 09:45:00+00'
                     AND r.taken_at <  TIMESTAMPTZ '2026-12-04 14:06:00+00') AS cutoff_at
            FROM (SELECT DISTINCT split_part(a.key, ':', 1) AS company_code
                    FROM app_data a
                   WHERE a.key ~ '^[^:]+:fct_project_[A-Za-z0-9_-]+$') k) d
)
SELECT co.company_code,
       to_char(co.cutoff_at AT TIME ZONE 'UTC',              'YYYY-MM-DD HH24:MI:SS') AS cutoff_at_utc,
       to_char(co.cutoff_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') AS cutoff_at_eastern,
       co.copies_from,
       to_char(date_trunc('minute', a.updated_at) AT TIME ZONE 'UTC',              'YYYY-MM-DD HH24:MI') AS saved_minute_utc,
       to_char(date_trunc('minute', a.updated_at) AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI') AS saved_minute_eastern,
       count(a.key)                                         AS jobs_saved,
       count(a.key) FILTER (WHERE a.value = 'null'::jsonb)  AS of_them_deleted
  FROM co
  LEFT JOIN app_data a ON split_part(a.key, ':', 1) = co.company_code
                      AND a.key ~ '^[^:]+:fct_project_[A-Za-z0-9_-]+$'       -- Turf job records only
                      AND a.updated_at > co.cutoff_at
 GROUP BY co.company_code, co.cutoff_at, co.copies_from, date_trunc('minute', a.updated_at)
 ORDER BY co.company_code, date_trunc('minute', a.updated_at);


-- (1c) LOOK, read-only. Every Turf job of one company: its backup copy
--      beside what it holds now. Each figure reads "backup -> now".
--      The backup copy is the job's newest copy at or before the cutoff
--      (1b) shows: after (0) the branch's copy if the job changed that
--      morning, otherwise the nightly run's or an older one.
--      backup_copy_taken_utc is that copy's own stamp.
--      verdict:
--        differs: lost data   = holds less than the backup copy (see lost).
--        differs              = not the same, but nothing counted as lost.
--        new since backup     = no backup copy: made since. Left alone.
--        deleted since backup = deleted since. Stays deleted.
--        same                 = as the backup copy has it.
--      contract = the job's contract as the pages read it: its Revised
--      Contract Amount, with none its Original Contract Amount, with none
--      its Contract Value.
--      holds_more_now = the figures that are higher now than in the backup
--      copy: work entered since the cutoff. (2) takes it away again when
--      it restores the job. To keep it, see leave_out in (2).
--      Whether a job is archived or not is never compared and never
--      restored: it stays as it is now.
--      step_2_restores = yes: (2) puts this job back as its backup copy.
--      That is every "differs" job last saved after the cutoff. A job
--      last saved before it is left alone, whatever its verdict.
--      Lost first, then differs, each in the order they were saved.
WITH cfg AS (
  SELECT 'FORCECORP'::text AS company_code                    -- <== company code (the key prefix)
), cut AS (
  SELECT cfg.company_code,
         cfg.company_code || ':fct_project_' AS prefix,
         ARRAY['archived','archivedAt','archivedBy','restoredAt','restoredBy'] AS archive_fields,
         (SELECT COALESCE(max(r.taken_at), TIMESTAMPTZ '2026-12-04 09:45:00+00') FROM app_data_snapshots r
           WHERE r.company_code = cfg.company_code
             AND r.taken_at >= TIMESTAMPTZ '2026-12-04 09:45:00+00'
             AND r.taken_at <  TIMESTAMPTZ '2026-12-04 14:06:00+00') AS cutoff_at
    FROM cfg
), bk AS (
  -- Each job's backup copy: its newest copy at or before the cutoff.
  SELECT DISTINCT ON (s.key) s.key, s.taken_at AS stamp, s.value_hash, s.value
    FROM app_data_snapshots s
    JOIN cut ON s.company_code = cut.company_code
            AND left(s.key, length(cut.prefix)) = cut.prefix
            AND substr(s.key, length(cut.prefix) + 1) ~ '^[A-Za-z0-9_-]+$'
            AND s.taken_at <= cut.cutoff_at
   ORDER BY s.key, s.taken_at DESC
), cur AS (
  -- Each job as it is now.
  SELECT a.key, a.updated_at AS stamp, a.value
    FROM app_data a
    JOIN cut ON left(a.key, length(cut.prefix)) = cut.prefix
            AND substr(a.key, length(cut.prefix) + 1) ~ '^[A-Za-z0-9_-]+$'
), side AS (
  -- A copy that says the record was gone holds nothing: read as no copy.
  SELECT 'backup' AS side, bk.key, bk.stamp, bk.value FROM bk WHERE bk.value_hash <> 'deleted'
  UNION ALL
  SELECT 'now', cur.key, cur.stamp, cur.value FROM cur
), m AS (
  -- What each one holds. A missing field, text where a number belongs, or
  -- a list that is not a list counts as blank, 0 or empty.
  SELECT s.side, s.key, s.stamp, s.value,
         COALESCE(jsonb_typeof(s.value) = 'object', false) AS is_job,
         CASE WHEN jsonb_typeof(s.value) = 'object' THEN s.value - cut.archive_fields ELSE s.value END AS core,
         COALESCE((SELECT jsonb_object_agg(e.key, e.value)
                     FROM jsonb_each(CASE WHEN jsonb_typeof(s.value) = 'object' THEN s.value ELSE '{}'::jsonb END) e
                    WHERE e.key = ANY (cut.archive_fields)), '{}'::jsonb) AS archive,
         COALESCE(s.value->'archived' = 'true'::jsonb, false) AS archived,
         s.value->>'project-name'    AS name,
         s.value->>'status'          AS status,
         -- The contract, as the pages read it: the first of these three
         -- fields that holds a number other than 0.
         COALESCE(NULLIF(substring(left(regexp_replace(s.value->>'revised-amount',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(s.value->>'contract-amount', '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(s.value->>'contract-value',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  0) AS contract,
         COALESCE(s.value->>'home-year', '') AS home_year,
         COALESCE(jsonb_typeof(s.value->'contract-years') = 'object', false) AS by_year,
         bid.n AS bid_lines, bid.total AS bid_total, inv.n AS invoices, inv.total AS invoiced
    FROM side s
   CROSS JOIN cut
   CROSS JOIN LATERAL (
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(b.v->>'quantity',  '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)
                       * COALESCE(substring(left(regexp_replace(b.v->>'unit_cost', '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.value->'bidItems') = 'array'
                                      THEN s.value->'bidItems' ELSE '[]'::jsonb END) b(v)
   ) bid
   CROSS JOIN LATERAL (
     -- The invoices. A job keyed in before there were invoice lines has no
     -- list of them, only one figure (Invoiced to Date): read as one invoice.
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(i.amount, '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM (SELECT e.v->>'amount' AS amount
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.value->'invoices') = 'array'
                                              THEN s.value->'invoices' ELSE '[]'::jsonb END) e(v)
             UNION ALL
             SELECT s.value->>'invoiced'
              WHERE jsonb_typeof(s.value->'invoices') IS DISTINCT FROM 'array'
                AND COALESCE(substring(left(regexp_replace(s.value->>'invoiced', '[$,[:space:]]', '', 'g'), 30)
                                       from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0) <> 0) i
   ) inv
), cmp AS (
  SELECT COALESCE(n.key, b.key) AS key,
         substr(COALESCE(n.key, b.key), length(cut.prefix) + 1) AS id,
         COALESCE(n.name, b.name) AS name,
         b.stamp AS backup_copy_at, n.stamp AS saved_at,
         n.value AS now_value, b.core AS bk_core, n.archive AS now_archive,
         COALESCE(n.archived, false) AS now_archived,
         b.status    AS bk_status,    n.status    AS now_status,
         b.contract  AS bk_contract,  n.contract  AS now_contract,
         b.bid_lines AS bk_bid_lines, n.bid_lines AS now_bid_lines,
         b.bid_total AS bk_bid_total, n.bid_total AS now_bid_total,
         b.invoices  AS bk_invoices,  n.invoices  AS now_invoices,
         b.invoiced  AS bk_invoiced,  n.invoiced  AS now_invoiced,
         b.home_year AS bk_home_year, n.home_year AS now_home_year,
         b.by_year   AS bk_by_year,   n.by_year   AS now_by_year,
         x.lost, x.holds_more_now,
         CASE WHEN n.key IS NULL                 THEN 'deleted since backup'
              WHEN n.core = b.core               THEN 'same'
              WHEN n.value = 'null'::jsonb       THEN 'deleted since backup'
              WHEN b.is_job IS NOT TRUE          THEN 'new since backup'
              WHEN x.lost <> ''                  THEN 'differs: lost data'
              ELSE 'differs' END AS verdict,
         -- What (2) puts back: a job now, a job in its backup copy, the two
         -- not the same, and last saved after the cutoff.
         COALESCE(n.is_job AND b.is_job AND n.core <> b.core AND n.stamp > cut.cutoff_at, false) AS step_2_restores
    FROM (SELECT * FROM m WHERE m.side = 'backup') b
    FULL JOIN (SELECT * FROM m WHERE m.side = 'now') n ON n.key = b.key
   CROSS JOIN cut
   CROSS JOIN LATERAL (
     SELECT CASE WHEN n.is_job AND b.is_job THEN concat_ws(', ',
              CASE WHEN n.bid_lines < b.bid_lines                      THEN 'bid lines' END,
              CASE WHEN n.bid_total < b.bid_total                      THEN 'bid total' END,
              CASE WHEN n.invoices  < b.invoices                       THEN 'invoices' END,
              CASE WHEN n.invoiced  < b.invoiced                       THEN 'invoiced total' END,
              CASE WHEN b.contract <> 0 AND n.contract = 0             THEN 'contract' END,
              CASE WHEN b.home_year <> '' AND n.home_year = ''         THEN 'year' END,
              CASE WHEN b.by_year AND NOT n.by_year                    THEN 'contract by year' END)
            ELSE '' END AS lost,
            -- The same figures the other way round: higher now than in the
            -- backup copy, so restoring the job takes them away again.
            CASE WHEN n.is_job AND b.is_job THEN concat_ws(', ',
              CASE WHEN n.bid_lines > b.bid_lines                      THEN 'bid lines' END,
              CASE WHEN n.bid_total > b.bid_total                      THEN 'bid total' END,
              CASE WHEN n.invoices  > b.invoices                       THEN 'invoices' END,
              CASE WHEN n.invoiced  > b.invoiced                       THEN 'invoiced total' END,
              CASE WHEN b.contract = 0 AND n.contract <> 0             THEN 'contract' END,
              CASE WHEN b.home_year = '' AND n.home_year <> ''         THEN 'year' END,
              CASE WHEN n.by_year AND NOT b.by_year                    THEN 'contract by year' END)
            ELSE '' END AS holds_more_now
   ) x
)
SELECT c.id,
       c.name AS project_name,
       c.verdict,
       to_char(c.saved_at AT TIME ZONE 'UTC',              'YYYY-MM-DD HH24:MI:SS') AS saved_at_utc,
       to_char(c.saved_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') AS saved_at_eastern,
       concat(c.bk_status,    ' -> ', c.now_status)    AS status,
       concat(round(c.bk_contract, 2), ' -> ', round(c.now_contract, 2)) AS contract,
       concat(c.bk_bid_lines, ' -> ', c.now_bid_lines) AS bid_lines,
       concat(round(c.bk_bid_total, 2), ' -> ', round(c.now_bid_total, 2)) AS bid_total,
       concat(c.bk_invoices,  ' -> ', c.now_invoices)  AS invoices,
       concat(round(c.bk_invoiced, 2), ' -> ', round(c.now_invoiced, 2))   AS invoiced_total,
       concat(c.bk_home_year, ' -> ', c.now_home_year) AS home_year,
       concat(CASE c.bk_by_year  WHEN true THEN 'yes' WHEN false THEN 'no' END, ' -> ',
              CASE c.now_by_year WHEN true THEN 'yes' WHEN false THEN 'no' END) AS contract_by_year,
       CASE WHEN c.now_archived THEN 'yes' ELSE '' END AS archived_now,
       c.lost,
       c.holds_more_now,
       CASE WHEN c.step_2_restores THEN 'yes' ELSE '' END AS step_2_restores,
       to_char(c.backup_copy_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS backup_copy_taken_utc
  FROM cmp c
 ORDER BY CASE c.verdict WHEN 'differs: lost data' THEN 0 WHEN 'differs' THEN 1 WHEN 'new since backup' THEN 2
                         WHEN 'deleted since backup' THEN 3 ELSE 4 END,
          c.saved_at, c.id;


-- (1d) LOOK, read-only. The job list of one company: the jobs that were on
--      the backup's list (its jobs or its archived jobs) and are on neither
--      list now, though their record is still there and not deleted. (2)
--      puts each back, under the list its record belongs to. The first
--      columns are the same on every row. No dropped_id = nothing dropped.
--      The backup's list is the list's newest copy at or before the
--      cutoff, as for the jobs. A job made after that copy that dropped
--      off the list is not shown here: the Turf page puts it back by
--      itself when it next loads.
WITH cfg AS (
  SELECT 'FORCECORP'::text AS company_code                    -- <== company code (the key prefix)
), cut AS (
  SELECT cfg.company_code,
         cfg.company_code || ':fct_project_'       AS prefix,
         cfg.company_code || ':fct_projects_index' AS list_key,
         (SELECT COALESCE(max(r.taken_at), TIMESTAMPTZ '2026-12-04 09:45:00+00') FROM app_data_snapshots r
           WHERE r.company_code = cfg.company_code
             AND r.taken_at >= TIMESTAMPTZ '2026-12-04 09:45:00+00'
             AND r.taken_at <  TIMESTAMPTZ '2026-12-04 14:06:00+00') AS cutoff_at
    FROM cfg
), bk AS (
  -- The backup's list: the list's newest copy at or before the cutoff.
  SELECT s.taken_at, s.value
    FROM app_data_snapshots s
    JOIN cut ON s.key = cut.list_key AND s.taken_at <= cut.cutoff_at
   ORDER BY s.taken_at DESC
   LIMIT 1
), cur AS (
  -- The job list now.
  SELECT a.key, a.updated_at, a.value,
         CASE WHEN jsonb_typeof(a.value->'ids')      = 'array' THEN a.value->'ids'      ELSE '[]'::jsonb END AS ids,
         CASE WHEN jsonb_typeof(a.value->'archived') = 'array' THEN a.value->'archived' ELSE '[]'::jsonb END AS archived
    FROM app_data a
    JOIN cut ON a.key = cut.list_key
), was AS (
  -- Every id on the backup's list, once: its jobs, then its archived jobs.
  SELECT DISTINCT ON (l.id) l.id, l.under, l.pos
    FROM bk
   CROSS JOIN LATERAL (
     SELECT e.id, 'jobs' AS under, e.pos
       FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(bk.value->'ids') = 'array'
                                           THEN bk.value->'ids' ELSE '[]'::jsonb END) WITH ORDINALITY e(id, pos)
     UNION ALL
     SELECT e.id, 'archived', 1000000000 + e.pos
       FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(bk.value->'archived') = 'array'
                                           THEN bk.value->'archived' ELSE '[]'::jsonb END) WITH ORDINALITY e(id, pos)
   ) l
   WHERE l.id ~ '^[A-Za-z0-9_-]+$'
   ORDER BY l.id, l.pos
), dropped AS (
  -- Those on neither list now whose record is still a job (not deleted).
  -- None if the list now is not in its usual shape: (2) leaves that alone.
  SELECT w.id, w.under, w.pos,
         a.value->>'project-name' AS name,
         COALESCE(a.value->'archived' = 'true'::jsonb, false) AS archived
    FROM was w
   CROSS JOIN cut
    JOIN cur ON jsonb_typeof(cur.value->'ids') = 'array'
    JOIN app_data a ON a.key = cut.prefix || w.id AND jsonb_typeof(a.value) = 'object'
   WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(cur.ids || cur.archived) x(id) WHERE x.id = w.id)
)
SELECT (SELECT cur.value->>'_ts' FROM cur)                                                       AS list_stamp_now,
       (SELECT to_char(cur.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') FROM cur)     AS list_saved_at_utc,
       (SELECT jsonb_array_length(cur.ids) FROM cur)                                             AS jobs_listed_now,
       (SELECT jsonb_array_length(cur.archived) FROM cur)                                        AS archived_listed_now,
       (SELECT to_char(bk.taken_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') FROM bk)         AS backup_list_taken_utc,
       (SELECT count(*) FROM was WHERE was.under = 'jobs')                                       AS jobs_listed_in_backup,
       (SELECT count(*) FROM was WHERE was.under = 'archived')                                   AS archived_listed_in_backup,
       d.id   AS dropped_id,
       d.name AS project_name,
       d.under AS was_listed_under,
       CASE d.archived WHEN true THEN 'archived' WHEN false THEN 'jobs' END AS step_2_puts_it_back_under
  FROM (SELECT 1) one
  LEFT JOIN dropped d ON true
 ORDER BY d.pos;


-- (1e) LOOK, read-only. The Turf daily entries of one company that were
--      ADDED after the cutoff (1b) shows, counted by the month each entry
--      is dated in. No entry added since = one row reading 0.
--      Entries dated in the last weeks are ordinary work. Many entries
--      dated months back, all added on 2026-12-04, are entries that had
--      been deleted and were posted again by an out-of-date page (the
--      server keeps an entry that is posted again only if its id is
--      gone). They count in Actual Cost again. This file does not take
--      them out: keep the Neon branch, and have them listed against it.
WITH cfg AS (
  SELECT 'FORCECORP'::text AS company_code                    -- <== company code (the key prefix)
), cut AS (
  SELECT cfg.company_code,
         (SELECT COALESCE(max(r.taken_at), TIMESTAMPTZ '2026-12-04 09:45:00+00') FROM app_data_snapshots r
           WHERE r.company_code = cfg.company_code
             AND r.taken_at >= TIMESTAMPTZ '2026-12-04 09:45:00+00'
             AND r.taken_at <  TIMESTAMPTZ '2026-12-04 14:06:00+00') AS cutoff_at
    FROM cfg
), added AS (
  -- The entries added since, by the month they are dated in.
  SELECT to_char(e.date, 'YYYY-MM')    AS entry_month,
         count(*)                      AS entries_added,
         count(DISTINCT e.project_id)  AS jobs,
         min(e.created_at)             AS first_added,
         max(e.created_at)             AS last_added
    FROM daily_tracking e
    JOIN cut ON e.company_code = cut.company_code
            AND e.division = 'turf'
            AND e.created_at > cut.cutoff_at
   GROUP BY to_char(e.date, 'YYYY-MM')
)
SELECT a.entry_month,
       COALESCE(a.entries_added, 0) AS entries_added,
       COALESCE(a.jobs, 0)          AS jobs,
       to_char(a.first_added AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS first_added_utc,
       to_char(a.last_added  AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS last_added_utc
  FROM (SELECT 1) one
  LEFT JOIN added a ON true
 ORDER BY a.entry_month;


-- (2) RESTORE, one company. Run the whole block as ONE execution. It ends
--     in ROLLBACK: read the last result, then change the last line to
--     COMMIT and run it again. Re-running after COMMIT changes nothing.
--     For every job (1c) marks step_2_restores = yes, it puts the record
--     back as its backup copy. Whether the job is archived stays as it is
--     now. A deleted job stays deleted, and no job is created.
--     The copy each job held (the damaged one) is first kept in
--     app_data_snapshots under the time of this run, so the restore itself
--     can be undone. The last result shows that time.
--     Then it puts the jobs (1d) lists back on the job list, and moves the
--     list's stamp, so every open page reads the jobs again by itself.
--     The last result has one row per restored job, each figure reading
--     "before -> after", and one row for the job list if it changed. No
--     rows = nothing to restore.
--     restore_takes_away not blank = the job holds more now than its
--     backup copy did (work entered since the cutoff); to keep that work,
--     put the job's id in leave_out and enter the rest by hand. Those
--     rows come first.
BEGIN;

-- What to restore. Everything that can be typed in this block is on the
-- three lines with an arrow at their end:
--   company code   = the key prefix, as in (1c).
--   changed_before = optional. Restore only the jobs last saved before
--                    this time, and leave alone the ones worked on since
--                    the damage: a time just after the last busy minute
--                    (1b) shows does that. UTC, as saved_at_utc in (1c),
--                    for example TIMESTAMPTZ '2026-12-04 14:10:00+00'
--                    infinity = no limit.
--   leave_out      = optional. Ids of jobs to leave as they are, for
--                    example ARRAY['id1','id2']::text[]
CREATE TEMP TABLE tj_cfg ON COMMIT DROP AS
SELECT d.*,
       CASE WHEN d.cutoff_at < TIMESTAMPTZ '2026-12-04 10:45:00+00'
            THEN 'nightly backup run' ELSE 'Neon branch, step (0)' END AS copies_from
  FROM (SELECT c.company_code, c.changed_before, c.leave_out,
               c.company_code || ':fct_project_'       AS prefix,
               c.company_code || ':fct_projects_index' AS list_key,
               ARRAY['archived','archivedAt','archivedBy','restoredAt','restoredBy'] AS archive_fields,
               date_trunc('second', NOW()) AS kept_at,
               (SELECT COALESCE(max(r.taken_at), TIMESTAMPTZ '2026-12-04 09:45:00+00') FROM app_data_snapshots r
                 WHERE r.company_code = c.company_code
                   AND r.taken_at >= TIMESTAMPTZ '2026-12-04 09:45:00+00'
                   AND r.taken_at <  TIMESTAMPTZ '2026-12-04 14:06:00+00') AS cutoff_at
          FROM (SELECT 'FORCECORP'::text      AS company_code,        -- <== company code (the key prefix)
                       TIMESTAMPTZ 'infinity' AS changed_before,      -- <== optional time limit (see above)
                       ARRAY[]::text[]        AS leave_out            -- <== optional ids to leave out (see above)
               ) c) d;

-- Hold the company's Turf jobs and its job list until the last line, so no
-- save from the app can land between reading them and writing them back.
SELECT f.company_code,
       to_char(f.cutoff_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS cutoff_at_utc,
       f.copies_from, f.changed_before, f.leave_out, h.records_held
  FROM tj_cfg f
 CROSS JOIN (SELECT count(*) AS records_held
               FROM (SELECT a.key
                       FROM app_data a
                       JOIN tj_cfg t ON (left(a.key, length(t.prefix)) = t.prefix
                                         AND substr(a.key, length(t.prefix) + 1) ~ '^[A-Za-z0-9_-]+$')
                                     OR a.key = t.list_key
                      ORDER BY a.key
                        FOR UPDATE OF a) held) h;

-- The jobs to put back: the same comparison as (1c).
CREATE TEMP TABLE tj_fix ON COMMIT DROP AS
WITH cut AS (
  SELECT t.company_code, t.prefix, t.archive_fields, t.cutoff_at FROM tj_cfg t
), bk AS (
  -- Each job's backup copy: its newest copy at or before the cutoff.
  SELECT DISTINCT ON (s.key) s.key, s.taken_at AS stamp, s.value_hash, s.value
    FROM app_data_snapshots s
    JOIN cut ON s.company_code = cut.company_code
            AND left(s.key, length(cut.prefix)) = cut.prefix
            AND substr(s.key, length(cut.prefix) + 1) ~ '^[A-Za-z0-9_-]+$'
            AND s.taken_at <= cut.cutoff_at
   ORDER BY s.key, s.taken_at DESC
), cur AS (
  -- Each job as it is now.
  SELECT a.key, a.updated_at AS stamp, a.value
    FROM app_data a
    JOIN cut ON left(a.key, length(cut.prefix)) = cut.prefix
            AND substr(a.key, length(cut.prefix) + 1) ~ '^[A-Za-z0-9_-]+$'
), side AS (
  -- A copy that says the record was gone holds nothing: read as no copy.
  SELECT 'backup' AS side, bk.key, bk.stamp, bk.value FROM bk WHERE bk.value_hash <> 'deleted'
  UNION ALL
  SELECT 'now', cur.key, cur.stamp, cur.value FROM cur
), m AS (
  -- What each one holds. A missing field, text where a number belongs, or
  -- a list that is not a list counts as blank, 0 or empty.
  SELECT s.side, s.key, s.stamp, s.value,
         COALESCE(jsonb_typeof(s.value) = 'object', false) AS is_job,
         CASE WHEN jsonb_typeof(s.value) = 'object' THEN s.value - cut.archive_fields ELSE s.value END AS core,
         COALESCE((SELECT jsonb_object_agg(e.key, e.value)
                     FROM jsonb_each(CASE WHEN jsonb_typeof(s.value) = 'object' THEN s.value ELSE '{}'::jsonb END) e
                    WHERE e.key = ANY (cut.archive_fields)), '{}'::jsonb) AS archive,
         COALESCE(s.value->'archived' = 'true'::jsonb, false) AS archived,
         s.value->>'project-name'    AS name,
         s.value->>'status'          AS status,
         -- The contract, as the pages read it: the first of these three
         -- fields that holds a number other than 0.
         COALESCE(NULLIF(substring(left(regexp_replace(s.value->>'revised-amount',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(s.value->>'contract-amount', '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(s.value->>'contract-value',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  0) AS contract,
         COALESCE(s.value->>'home-year', '') AS home_year,
         COALESCE(jsonb_typeof(s.value->'contract-years') = 'object', false) AS by_year,
         bid.n AS bid_lines, bid.total AS bid_total, inv.n AS invoices, inv.total AS invoiced
    FROM side s
   CROSS JOIN cut
   CROSS JOIN LATERAL (
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(b.v->>'quantity',  '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)
                       * COALESCE(substring(left(regexp_replace(b.v->>'unit_cost', '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.value->'bidItems') = 'array'
                                      THEN s.value->'bidItems' ELSE '[]'::jsonb END) b(v)
   ) bid
   CROSS JOIN LATERAL (
     -- The invoices. A job keyed in before there were invoice lines has no
     -- list of them, only one figure (Invoiced to Date): read as one invoice.
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(i.amount, '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM (SELECT e.v->>'amount' AS amount
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.value->'invoices') = 'array'
                                              THEN s.value->'invoices' ELSE '[]'::jsonb END) e(v)
             UNION ALL
             SELECT s.value->>'invoiced'
              WHERE jsonb_typeof(s.value->'invoices') IS DISTINCT FROM 'array'
                AND COALESCE(substring(left(regexp_replace(s.value->>'invoiced', '[$,[:space:]]', '', 'g'), 30)
                                       from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0) <> 0) i
   ) inv
), cmp AS (
  SELECT COALESCE(n.key, b.key) AS key,
         substr(COALESCE(n.key, b.key), length(cut.prefix) + 1) AS id,
         COALESCE(n.name, b.name) AS name,
         b.stamp AS backup_copy_at, n.stamp AS saved_at,
         n.value AS now_value, b.core AS bk_core, n.archive AS now_archive,
         COALESCE(n.archived, false) AS now_archived,
         b.status    AS bk_status,    n.status    AS now_status,
         b.contract  AS bk_contract,  n.contract  AS now_contract,
         b.bid_lines AS bk_bid_lines, n.bid_lines AS now_bid_lines,
         b.bid_total AS bk_bid_total, n.bid_total AS now_bid_total,
         b.invoices  AS bk_invoices,  n.invoices  AS now_invoices,
         b.invoiced  AS bk_invoiced,  n.invoiced  AS now_invoiced,
         b.home_year AS bk_home_year, n.home_year AS now_home_year,
         b.by_year   AS bk_by_year,   n.by_year   AS now_by_year,
         x.lost, x.holds_more_now,
         CASE WHEN n.key IS NULL                 THEN 'deleted since backup'
              WHEN n.core = b.core               THEN 'same'
              WHEN n.value = 'null'::jsonb       THEN 'deleted since backup'
              WHEN b.is_job IS NOT TRUE          THEN 'new since backup'
              WHEN x.lost <> ''                  THEN 'differs: lost data'
              ELSE 'differs' END AS verdict,
         -- What (2) puts back: a job now, a job in its backup copy, the two
         -- not the same, and last saved after the cutoff.
         COALESCE(n.is_job AND b.is_job AND n.core <> b.core AND n.stamp > cut.cutoff_at, false) AS step_2_restores
    FROM (SELECT * FROM m WHERE m.side = 'backup') b
    FULL JOIN (SELECT * FROM m WHERE m.side = 'now') n ON n.key = b.key
   CROSS JOIN cut
   CROSS JOIN LATERAL (
     SELECT CASE WHEN n.is_job AND b.is_job THEN concat_ws(', ',
              CASE WHEN n.bid_lines < b.bid_lines                      THEN 'bid lines' END,
              CASE WHEN n.bid_total < b.bid_total                      THEN 'bid total' END,
              CASE WHEN n.invoices  < b.invoices                       THEN 'invoices' END,
              CASE WHEN n.invoiced  < b.invoiced                       THEN 'invoiced total' END,
              CASE WHEN b.contract <> 0 AND n.contract = 0             THEN 'contract' END,
              CASE WHEN b.home_year <> '' AND n.home_year = ''         THEN 'year' END,
              CASE WHEN b.by_year AND NOT n.by_year                    THEN 'contract by year' END)
            ELSE '' END AS lost,
            -- The same figures the other way round: higher now than in the
            -- backup copy, so restoring the job takes them away again.
            CASE WHEN n.is_job AND b.is_job THEN concat_ws(', ',
              CASE WHEN n.bid_lines > b.bid_lines                      THEN 'bid lines' END,
              CASE WHEN n.bid_total > b.bid_total                      THEN 'bid total' END,
              CASE WHEN n.invoices  > b.invoices                       THEN 'invoices' END,
              CASE WHEN n.invoiced  > b.invoiced                       THEN 'invoiced total' END,
              CASE WHEN b.contract = 0 AND n.contract <> 0             THEN 'contract' END,
              CASE WHEN b.home_year = '' AND n.home_year <> ''         THEN 'year' END,
              CASE WHEN n.by_year AND NOT b.by_year                    THEN 'contract by year' END)
            ELSE '' END AS holds_more_now
   ) x
)
SELECT c.key, c.id, c.name, c.saved_at, c.backup_copy_at, c.verdict, c.holds_more_now,
       -- The backup copy, with the archive fields exactly as the job has
       -- them now (kept where it has them, absent where it does not).
       c.bk_core || c.now_archive AS restored_value,
       c.bk_status,    c.now_status,
       c.bk_contract,  c.now_contract,
       c.bk_bid_lines, c.now_bid_lines,
       c.bk_bid_total, c.now_bid_total,
       c.bk_invoices,  c.now_invoices,
       c.bk_invoiced,  c.now_invoiced,
       c.bk_home_year, c.now_home_year
  FROM cmp c
 CROSS JOIN tj_cfg t
 WHERE c.step_2_restores
   AND c.saved_at < t.changed_before
   AND NOT (c.id = ANY (t.leave_out));

-- Keep the copy each of those jobs holds now, before it is replaced.
INSERT INTO app_data_snapshots (key, taken_at, company_code, value, value_hash, source_updated_at)
SELECT a.key, t.kept_at, t.company_code, a.value, md5(a.value::text), a.updated_at
  FROM tj_fix x
  JOIN app_data a ON a.key = x.key
 CROSS JOIN tj_cfg t
ON CONFLICT (key, taken_at) DO NOTHING
RETURNING key, taken_at AS replaced_copy_kept_at;

-- Put the jobs back. Never over a deleted job: its record is JSON null.
UPDATE app_data a
   SET value = x.restored_value, updated_at = NOW()
  FROM tj_fix x
 WHERE a.key = x.key
   AND jsonb_typeof(a.value) = 'object'
RETURNING a.key AS restored, a.updated_at;

-- The job list: the same search as (1d), and what the list becomes.
CREATE TEMP TABLE tj_list ON COMMIT DROP AS
WITH cut AS (
  SELECT t.company_code, t.prefix, t.list_key, t.cutoff_at FROM tj_cfg t
), bk AS (
  -- The backup's list: the list's newest copy at or before the cutoff.
  SELECT s.taken_at, s.value
    FROM app_data_snapshots s
    JOIN cut ON s.key = cut.list_key AND s.taken_at <= cut.cutoff_at
   ORDER BY s.taken_at DESC
   LIMIT 1
), cur AS (
  -- The job list now.
  SELECT a.key, a.updated_at, a.value,
         CASE WHEN jsonb_typeof(a.value->'ids')      = 'array' THEN a.value->'ids'      ELSE '[]'::jsonb END AS ids,
         CASE WHEN jsonb_typeof(a.value->'archived') = 'array' THEN a.value->'archived' ELSE '[]'::jsonb END AS archived
    FROM app_data a
    JOIN cut ON a.key = cut.list_key
), was AS (
  -- Every id on the backup's list, once: its jobs, then its archived jobs.
  SELECT DISTINCT ON (l.id) l.id, l.under, l.pos
    FROM bk
   CROSS JOIN LATERAL (
     SELECT e.id, 'jobs' AS under, e.pos
       FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(bk.value->'ids') = 'array'
                                           THEN bk.value->'ids' ELSE '[]'::jsonb END) WITH ORDINALITY e(id, pos)
     UNION ALL
     SELECT e.id, 'archived', 1000000000 + e.pos
       FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(bk.value->'archived') = 'array'
                                           THEN bk.value->'archived' ELSE '[]'::jsonb END) WITH ORDINALITY e(id, pos)
   ) l
   WHERE l.id ~ '^[A-Za-z0-9_-]+$'
   ORDER BY l.id, l.pos
), dropped AS (
  -- Those on neither list now whose record is still a job (not deleted).
  -- None if the list now is not in its usual shape: (2) leaves that alone.
  SELECT w.id, w.under, w.pos,
         a.value->>'project-name' AS name,
         COALESCE(a.value->'archived' = 'true'::jsonb, false) AS archived
    FROM was w
   CROSS JOIN cut
    JOIN cur ON jsonb_typeof(cur.value->'ids') = 'array'
    JOIN app_data a ON a.key = cut.prefix || w.id AND jsonb_typeof(a.value) = 'object'
   WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(cur.ids || cur.archived) x(id) WHERE x.id = w.id)
), back AS (
  -- A job goes back at the end of the jobs, an archived job at the end of
  -- the archived jobs, in the order the backup's list had them.
  SELECT COALESCE(jsonb_agg(d.id ORDER BY d.pos) FILTER (WHERE NOT d.archived), '[]'::jsonb) AS to_jobs,
         COALESCE(jsonb_agg(d.id ORDER BY d.pos) FILTER (WHERE d.archived),     '[]'::jsonb) AS to_archived,
         (SELECT count(*) FROM tj_fix) AS jobs_restored
    FROM dropped d
)
SELECT cur.key, cur.updated_at AS saved_at, cur.value AS value_before, back.to_jobs, back.to_archived,
       cur.value
       || jsonb_build_object('ids', cur.ids || back.to_jobs)
       || CASE WHEN jsonb_array_length(back.to_archived) > 0
               THEN jsonb_build_object('archived', cur.archived || back.to_archived) ELSE '{}'::jsonb END
       -- The stamp the open pages watch: moved, each reads the jobs again.
       || jsonb_build_object('_ts', floor(extract(epoch FROM NOW()) * 1000)::bigint) AS value_after
  FROM cur
 CROSS JOIN back
 -- Only a list in its usual shape, and only when this run changed something.
 WHERE jsonb_typeof(cur.value) = 'object'
   AND jsonb_typeof(cur.value->'ids') = 'array'
   AND (back.jobs_restored > 0 OR jsonb_array_length(back.to_jobs) > 0 OR jsonb_array_length(back.to_archived) > 0);

UPDATE app_data a
   SET value = l.value_after, updated_at = NOW()
  FROM tj_list l
 WHERE a.key = l.key
   AND jsonb_typeof(a.value) = 'object'
RETURNING a.key AS job_list, l.to_jobs AS put_back_under_jobs, l.to_archived AS put_back_under_archived,
          l.value_before->'_ts' AS stamp_before, a.value->'_ts' AS stamp_after;

-- What this run did. Read it before changing ROLLBACK to COMMIT. The jobs
-- that hold more now than their backup copy come first.
SELECT r.*
  FROM (SELECT 'job restored' AS what,
               x.id,
               x.name AS project_name,
               x.holds_more_now AS restore_takes_away,
               to_char(x.saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS was_last_saved_utc,
               concat(x.now_bid_lines, ' -> ', x.bk_bid_lines) AS bid_lines,
               concat(round(x.now_bid_total, 2), ' -> ', round(x.bk_bid_total, 2)) AS bid_total,
               concat(x.now_invoices, ' -> ', x.bk_invoices)   AS invoices,
               concat(round(x.now_invoiced, 2), ' -> ', round(x.bk_invoiced, 2))   AS invoiced_total,
               concat(round(x.now_contract, 2), ' -> ', round(x.bk_contract, 2))   AS contract,
               concat(x.now_status, ' -> ', x.bk_status)       AS status,
               concat(x.now_home_year, ' -> ', x.bk_home_year) AS home_year,
               CASE WHEN a.value IS NOT DISTINCT FROM x.restored_value
                    THEN concat('as the backup copy of ', to_char(x.backup_copy_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
                                ' UTC. Replaced copy kept at ', to_char(t.kept_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), ' UTC')
                    ELSE 'NOT RESTORED - do not commit' END    AS note
          FROM tj_fix x
          LEFT JOIN app_data a ON a.key = x.key
         CROSS JOIN tj_cfg t
        UNION ALL
        SELECT 'list of jobs', NULL, NULL, NULL,
               to_char(l.saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
               NULL, NULL, NULL, NULL, NULL, NULL, NULL,
               concat('put back under jobs: ', CASE WHEN jsonb_array_length(l.to_jobs) > 0 THEN l.to_jobs::text ELSE 'none' END,
                      '. Under archived jobs: ', CASE WHEN jsonb_array_length(l.to_archived) > 0 THEN l.to_archived::text ELSE 'none' END,
                      '. Stamp ', l.value_before->>'_ts', ' -> ', a.value->>'_ts')
          FROM tj_list l
          JOIN app_data a ON a.key = l.key) r
 ORDER BY r.what, r.restore_takes_away = '', r.was_last_saved_utc, r.id;

ROLLBACK;   -- <== change to COMMIT; once the rows above are right


-- (3) CHECK, read-only, after the COMMIT. The same comparison as (1c),
--     only the jobs that still differ from their backup copy. Expect one
--     row reading 0 and nothing else. A job still listed was left out in
--     (2) (changed_before, leave_out), was last saved before the cutoff,
--     or has been saved since the restore by a page that still held its
--     old copy. For that last kind, run (2) again.
WITH cfg AS (
  SELECT 'FORCECORP'::text AS company_code                    -- <== company code (the key prefix)
), cut AS (
  SELECT cfg.company_code,
         cfg.company_code || ':fct_project_' AS prefix,
         ARRAY['archived','archivedAt','archivedBy','restoredAt','restoredBy'] AS archive_fields,
         (SELECT COALESCE(max(r.taken_at), TIMESTAMPTZ '2026-12-04 09:45:00+00') FROM app_data_snapshots r
           WHERE r.company_code = cfg.company_code
             AND r.taken_at >= TIMESTAMPTZ '2026-12-04 09:45:00+00'
             AND r.taken_at <  TIMESTAMPTZ '2026-12-04 14:06:00+00') AS cutoff_at
    FROM cfg
), bk AS (
  -- Each job's backup copy: its newest copy at or before the cutoff.
  SELECT DISTINCT ON (s.key) s.key, s.taken_at AS stamp, s.value_hash, s.value
    FROM app_data_snapshots s
    JOIN cut ON s.company_code = cut.company_code
            AND left(s.key, length(cut.prefix)) = cut.prefix
            AND substr(s.key, length(cut.prefix) + 1) ~ '^[A-Za-z0-9_-]+$'
            AND s.taken_at <= cut.cutoff_at
   ORDER BY s.key, s.taken_at DESC
), cur AS (
  -- Each job as it is now.
  SELECT a.key, a.updated_at AS stamp, a.value
    FROM app_data a
    JOIN cut ON left(a.key, length(cut.prefix)) = cut.prefix
            AND substr(a.key, length(cut.prefix) + 1) ~ '^[A-Za-z0-9_-]+$'
), side AS (
  -- A copy that says the record was gone holds nothing: read as no copy.
  SELECT 'backup' AS side, bk.key, bk.stamp, bk.value FROM bk WHERE bk.value_hash <> 'deleted'
  UNION ALL
  SELECT 'now', cur.key, cur.stamp, cur.value FROM cur
), m AS (
  -- What each one holds. A missing field, text where a number belongs, or
  -- a list that is not a list counts as blank, 0 or empty.
  SELECT s.side, s.key, s.stamp, s.value,
         COALESCE(jsonb_typeof(s.value) = 'object', false) AS is_job,
         CASE WHEN jsonb_typeof(s.value) = 'object' THEN s.value - cut.archive_fields ELSE s.value END AS core,
         COALESCE((SELECT jsonb_object_agg(e.key, e.value)
                     FROM jsonb_each(CASE WHEN jsonb_typeof(s.value) = 'object' THEN s.value ELSE '{}'::jsonb END) e
                    WHERE e.key = ANY (cut.archive_fields)), '{}'::jsonb) AS archive,
         COALESCE(s.value->'archived' = 'true'::jsonb, false) AS archived,
         s.value->>'project-name'    AS name,
         s.value->>'status'          AS status,
         -- The contract, as the pages read it: the first of these three
         -- fields that holds a number other than 0.
         COALESCE(NULLIF(substring(left(regexp_replace(s.value->>'revised-amount',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(s.value->>'contract-amount', '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  NULLIF(substring(left(regexp_replace(s.value->>'contract-value',  '[$,[:space:]]', '', 'g'), 30)
                                   from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0),
                  0) AS contract,
         COALESCE(s.value->>'home-year', '') AS home_year,
         COALESCE(jsonb_typeof(s.value->'contract-years') = 'object', false) AS by_year,
         bid.n AS bid_lines, bid.total AS bid_total, inv.n AS invoices, inv.total AS invoiced
    FROM side s
   CROSS JOIN cut
   CROSS JOIN LATERAL (
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(b.v->>'quantity',  '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)
                       * COALESCE(substring(left(regexp_replace(b.v->>'unit_cost', '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.value->'bidItems') = 'array'
                                      THEN s.value->'bidItems' ELSE '[]'::jsonb END) b(v)
   ) bid
   CROSS JOIN LATERAL (
     -- The invoices. A job keyed in before there were invoice lines has no
     -- list of them, only one figure (Invoiced to Date): read as one invoice.
     SELECT count(*) AS n,
            COALESCE(sum(COALESCE(substring(left(regexp_replace(i.amount, '[$,[:space:]]', '', 'g'), 30)
                                            from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0)), 0) AS total
       FROM (SELECT e.v->>'amount' AS amount
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.value->'invoices') = 'array'
                                              THEN s.value->'invoices' ELSE '[]'::jsonb END) e(v)
             UNION ALL
             SELECT s.value->>'invoiced'
              WHERE jsonb_typeof(s.value->'invoices') IS DISTINCT FROM 'array'
                AND COALESCE(substring(left(regexp_replace(s.value->>'invoiced', '[$,[:space:]]', '', 'g'), 30)
                                       from '^[+-]?[0-9]*[.]?[0-9]+')::numeric, 0) <> 0) i
   ) inv
), cmp AS (
  SELECT COALESCE(n.key, b.key) AS key,
         substr(COALESCE(n.key, b.key), length(cut.prefix) + 1) AS id,
         COALESCE(n.name, b.name) AS name,
         b.stamp AS backup_copy_at, n.stamp AS saved_at,
         n.value AS now_value, b.core AS bk_core, n.archive AS now_archive,
         COALESCE(n.archived, false) AS now_archived,
         b.status    AS bk_status,    n.status    AS now_status,
         b.contract  AS bk_contract,  n.contract  AS now_contract,
         b.bid_lines AS bk_bid_lines, n.bid_lines AS now_bid_lines,
         b.bid_total AS bk_bid_total, n.bid_total AS now_bid_total,
         b.invoices  AS bk_invoices,  n.invoices  AS now_invoices,
         b.invoiced  AS bk_invoiced,  n.invoiced  AS now_invoiced,
         b.home_year AS bk_home_year, n.home_year AS now_home_year,
         b.by_year   AS bk_by_year,   n.by_year   AS now_by_year,
         x.lost, x.holds_more_now,
         CASE WHEN n.key IS NULL                 THEN 'deleted since backup'
              WHEN n.core = b.core               THEN 'same'
              WHEN n.value = 'null'::jsonb       THEN 'deleted since backup'
              WHEN b.is_job IS NOT TRUE          THEN 'new since backup'
              WHEN x.lost <> ''                  THEN 'differs: lost data'
              ELSE 'differs' END AS verdict,
         -- What (2) puts back: a job now, a job in its backup copy, the two
         -- not the same, and last saved after the cutoff.
         COALESCE(n.is_job AND b.is_job AND n.core <> b.core AND n.stamp > cut.cutoff_at, false) AS step_2_restores
    FROM (SELECT * FROM m WHERE m.side = 'backup') b
    FULL JOIN (SELECT * FROM m WHERE m.side = 'now') n ON n.key = b.key
   CROSS JOIN cut
   CROSS JOIN LATERAL (
     SELECT CASE WHEN n.is_job AND b.is_job THEN concat_ws(', ',
              CASE WHEN n.bid_lines < b.bid_lines                      THEN 'bid lines' END,
              CASE WHEN n.bid_total < b.bid_total                      THEN 'bid total' END,
              CASE WHEN n.invoices  < b.invoices                       THEN 'invoices' END,
              CASE WHEN n.invoiced  < b.invoiced                       THEN 'invoiced total' END,
              CASE WHEN b.contract <> 0 AND n.contract = 0             THEN 'contract' END,
              CASE WHEN b.home_year <> '' AND n.home_year = ''         THEN 'year' END,
              CASE WHEN b.by_year AND NOT n.by_year                    THEN 'contract by year' END)
            ELSE '' END AS lost,
            -- The same figures the other way round: higher now than in the
            -- backup copy, so restoring the job takes them away again.
            CASE WHEN n.is_job AND b.is_job THEN concat_ws(', ',
              CASE WHEN n.bid_lines > b.bid_lines                      THEN 'bid lines' END,
              CASE WHEN n.bid_total > b.bid_total                      THEN 'bid total' END,
              CASE WHEN n.invoices  > b.invoices                       THEN 'invoices' END,
              CASE WHEN n.invoiced  > b.invoiced                       THEN 'invoiced total' END,
              CASE WHEN b.contract = 0 AND n.contract <> 0             THEN 'contract' END,
              CASE WHEN b.home_year = '' AND n.home_year <> ''         THEN 'year' END,
              CASE WHEN n.by_year AND NOT b.by_year                    THEN 'contract by year' END)
            ELSE '' END AS holds_more_now
   ) x
), still AS (
  -- The jobs that still differ, with the columns of (1c).
  SELECT c.id,
         c.name AS project_name,
         c.verdict,
         c.saved_at,
         to_char(c.saved_at AT TIME ZONE 'UTC',              'YYYY-MM-DD HH24:MI:SS') AS saved_at_utc,
         to_char(c.saved_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') AS saved_at_eastern,
         concat(c.bk_status,    ' -> ', c.now_status)    AS status,
         concat(round(c.bk_contract, 2), ' -> ', round(c.now_contract, 2)) AS contract,
         concat(c.bk_bid_lines, ' -> ', c.now_bid_lines) AS bid_lines,
         concat(round(c.bk_bid_total, 2), ' -> ', round(c.now_bid_total, 2)) AS bid_total,
         concat(c.bk_invoices,  ' -> ', c.now_invoices)  AS invoices,
         concat(round(c.bk_invoiced, 2), ' -> ', round(c.now_invoiced, 2))   AS invoiced_total,
         concat(c.bk_home_year, ' -> ', c.now_home_year) AS home_year,
         concat(CASE c.bk_by_year  WHEN true THEN 'yes' WHEN false THEN 'no' END, ' -> ',
                CASE c.now_by_year WHEN true THEN 'yes' WHEN false THEN 'no' END) AS contract_by_year,
         CASE WHEN c.now_archived THEN 'yes' ELSE '' END AS archived_now,
         c.lost,
         c.holds_more_now,
         CASE WHEN c.step_2_restores THEN 'yes' ELSE '' END AS step_2_restores,
         to_char(c.backup_copy_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS backup_copy_taken_utc
    FROM cmp c
   WHERE c.verdict IN ('differs: lost data', 'differs')
)
SELECT (SELECT count(*) FROM still) AS jobs_still_differing,
       s.id, s.project_name, s.verdict, s.saved_at_utc, s.saved_at_eastern, s.status, s.contract, s.bid_lines, s.bid_total,
       s.invoices, s.invoiced_total, s.home_year, s.contract_by_year, s.archived_now, s.lost, s.holds_more_now,
       s.step_2_restores, s.backup_copy_taken_utc
  FROM (SELECT 1) one
  LEFT JOIN still s ON true
 ORDER BY CASE s.verdict WHEN 'differs: lost data' THEN 0 ELSE 1 END, s.saved_at, s.id;


-- NOTES
-- After the COMMIT of (2):
--   * Open the Admin page (admin.html) with the admin secret and, under
--     Database Sync, enter the company code and press Run Sync. That is
--     POST /api/admin/sync-db: it reads every job record again and brings
--     the copies of the jobs and their bid lines kept in the tables beside
--     them (projects, bid_items) into line with the restored records.
--   * Nobody has to reload. An open Turf page reads the restored jobs by
--     itself within about a minute.
--   * Anything typed into a restored job after the cutoff (1b) showed is
--     not in its backup copy and has to be entered again. Without (0)
--     that is everything since the nightly run (about 09:45 UTC, 4:45 am
--     Eastern, on 2026-12-04). After (0) it is everything since the
--     branch's time.
--   * To undo the restore of a job: the copy it replaced is in
--     app_data_snapshots under that job's key, with taken_at = the time
--     (2) showed as "replaced copy kept at". It is kept 30 days, like the
--     nightly copies.
--   * (0) switches on the dblink extension, and it stays on. It does
--     nothing by itself.
--
-- TAKING BACK WHAT (0) COPIED
-- Only needed when (0) was committed for a branch from the wrong time (a
-- branch from an earlier time is wanted instead), or to go back to reading
-- the nightly copies. The statement below removes the copies (0) added for
-- one company at one branch time, and nothing else: no live record, no
-- nightly copy, and none of the copies (2) kept. Running (0) again against
-- the same branch puts them back.
-- It has two dashes in front of every line, so it never runs with the rest
-- of this file. To use it: copy its lines into the SQL editor, take the two
-- dashes and the space after them off the front of each line, type on the
-- two lines with an arrow at their end, and run it.
--   company code = the one typed in (0).
--   the time     = branch_time_utc exactly as (0) showed it ((1b) shows
--                  it too, as cutoff_at_utc). Keep the +00 after it.
-- The result lists each copy removed. No rows = nothing was removed (the
-- time or the code does not match). Afterwards (1b) shows what is read
-- instead: the nightly run again, or another branch put through (0).
--
-- DELETE FROM app_data_snapshots
--  WHERE company_code = 'FORCECORP'                              -- <== company code (the key prefix)
--    AND taken_at = TIMESTAMPTZ '2026-12-04 13:40:00+00'        -- <== branch_time_utc as (0) showed it
--    AND taken_at >= TIMESTAMPTZ '2026-12-04 10:45:00+00'
--    AND taken_at <  TIMESTAMPTZ '2026-12-04 14:06:00+00'
--    AND (key = company_code || ':fct_projects_index'
--         OR (left(key, length(company_code || ':fct_project_')) = company_code || ':fct_project_'
--             AND substr(key, length(company_code || ':fct_project_') + 1) ~ '^[A-Za-z0-9_-]+$'))
-- RETURNING key AS copy_removed, to_char(taken_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS stamped_utc;
