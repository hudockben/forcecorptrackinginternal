'use strict';
/**
 * GET /api/job-overtime?division=turf|paving|kiewit|mansio
 *   → { division, jobs: { [jobId]: { otHours, weeks, lastWeek, lastWeekOt } } }
 *
 * Overtime hours per job, for the OT Hours column on Analytics ▸ Financials.
 * A running total: every week payroll has in hand, added up, so it grows week
 * over week as timesheets come in.
 *
 * OVERTIME IS NOT RE-MEASURED PER JOB, and this must never try to. The fortieth
 * hour is a fact about an EMPLOYEE'S WEEK across every job and every division
 * they touched — a worker with 38 hours on a turf job who picks up six on a
 * paving job put the PAVING job into overtime, and nothing about either job
 * read on its own says so. So each employee's weeks are measured whole by
 * payroll's own weeklyOvertime (api/lib/payroll-metrics.js), which decides
 * which entries the overtime fell on — the ones worked after the fortieth hour
 * — and each entry's overtime is then posted to jobs exactly as Payroll ▸
 * Reports ▸ Projects posts it (overtimeByJob below), so the two show the same
 * hours for the same job:
 *   - a day nobody split is all on the job it was filed against
 *     (projectKeyOf in payroll.html);
 *   - a day payroll split across jobs (the owner's yes, 2027-01-01) puts each
 *     part that went to another job on THAT job, with the part's hours at the
 *     day's share of overtime, and the day's own job keeps the rest. The parts
 *     are the ones the Payroll page is sent (split_parts, worked out by
 *     attachPrevailingWage in api/lib/split-prevailing.js off the cost rows
 *     the split posted), read here by the same function, for the days that
 *     carry overtime (readOvertimeEntries).
 * Only where the hours went moves; how many hours are overtime is the week's,
 * as before, so every job's overtime still adds up to the worker's.
 *
 * Which days count is payroll's rule too: submitted and approved daily entries,
 * work plus travel; time off never pushes a week past forty.
 *
 * Only per-job totals leave this endpoint — no names, no days — and only for
 * the division asked about. It is read by the Financials tab, so it opens to
 * the same people that tab does: access to the division, and a role that is
 * shown Financials (level1, level2 and sales are not).
 */
const { neon } = require('@neondatabase/serverless');
const { requireDivision, levelFor } = require('./lib/auth');
const { weeklyOvertime, prevailingWorkHours } = require('./lib/payroll-metrics');
const { attachPrevailingWage } = require('./lib/split-prevailing');

// The divisions whose jobs are projects with a Financials tab. A timesheet
// job_id in these is the project's id (api/timesheet-jobs.js).
const JOB_DIVISIONS = new Set(['turf', 'paving', 'kiewit', 'mansio']);
// Roles the division pages hide Financials from (perm.visibleTabs).
const NO_FINANCIALS = new Set(['level1', 'level2', 'sales']);

const round2 = v => Math.round(v * 100) / 100;

/**
 * Every counted day of `entries`, with the overtime weeklyOvertime found on
 * it: each employee's weeks measured whole, keyed by username as payroll keys
 * its employees. Yields { weekStart, row } (row: weeklyOvertime's, with the
 * entry, its hours and its otHours).
 */
function* overtimeRows(entries) {
  const byUser = new Map();
  for (const e of (Array.isArray(entries) ? entries : [])) {
    if (!e) continue;
    const u = e.username || '—';
    if (!byUser.has(u)) byUser.set(u, []);
    byUser.get(u).push(e);
  }
  for (const list of byUser.values()) {
    for (const w of weeklyOvertime(list).weeks) {
      for (const row of w.rows) yield { weekStart: w.weekStart, row };
    }
  }
}

/**
 * One day's overtime, job by job, exactly as Payroll ▸ Reports ▸ Projects
 * posts it (buildProjectsModel, with splitPartsOf, in payroll.html). Pure.
 *   e        the entry, with the split figures attachPrevailingWage puts on a
 *            split day (split_pw_hours, split_parts)
 *   hours    the day's hours as weeklyOvertime counted them (work + travel)
 *   otHours  the overtime weeklyOvertime found on it
 * Answers [{ division, job_id, job_label, hours, otHours }], the day's own
 * job first:
 *   - a day with no parts (nobody split it, or a page's list from before the
 *     server sent them) is all on its own job;
 *   - each part that went to another job takes its own hours at the day's
 *     share of overtime (otHours / hours), as Projects gives it, and the
 *     day's own job keeps the rest; a day that sent every hour away leaves
 *     nothing on its own job;
 *   - parts that cannot be the day's (more hours or prevailing hours than the
 *     day has, or leaving its own job more prevailing hours than hours) are
 *     not posted: the day stays whole on its own job, as Projects posts it.
 * The parts and the day's prevailing hours are the server's own
 * (split-prevailing.js, payroll-metrics.js), so this holds only how Projects
 * posts them: the two must agree, and scripts/test-split-day-overtime-sql.js
 * runs the page's own Projects report beside this to pin it.
 */
function overtimeByJob(e, hours, otHours) {
  const own = {
    division:  String((e && e.division) || ''),
    job_id:    String(e && e.job_id != null ? e.job_id : ''),
    job_label: String((e && e.job_label) || ''),
    hours, otHours,
  };
  const list = e && e.split_pw_hours != null && Number.isFinite(Number(e.split_pw_hours)) && Array.isArray(e.split_parts)
    ? e.split_parts.filter(x => x && typeof x === 'object') : [];
  if (!list.length) return [own];
  const pos = x => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : 0; };
  const work = Number(e.computed_hours || 0);
  const dayHours = Number(e.travel_hours || 0) + work;
  const dayPw = prevailingWorkHours(e, work);
  const parts = list.map(x => { const h = pos(x.hours); return { x, hours: h, pw: Math.min(pos(x.pw), h) }; });
  const sum = k => parts.reduce((t, p) => t + p[k], 0);
  // The server keeps each figure to the cent.
  const eps = 0.005 * (parts.length + 1);
  if (sum('hours') > dayHours + eps || sum('pw') > dayPw + eps) return [own];
  if (sum('pw') > dayPw) for (const p of parts) p.pw *= dayPw / sum('pw');
  const ownPw = Math.max(0, dayPw - sum('pw'));
  if (dayHours - sum('hours') < ownPw - eps) return [own];
  const share = hours > 0.000001 ? Math.min(Math.max(otHours / hours, 0), 1) : 0;
  const posts = parts.map(p => ({
    division:  String(p.x.division || ''),
    job_id:    String(p.x.job_id == null ? '' : p.x.job_id),
    job_label: String(p.x.job_label || ''),
    hours:     p.hours,
    otHours:   p.hours * share,
  }));
  const kept = Object.assign({}, own, {
    hours:   hours - posts.reduce((t, p) => t + p.hours, 0),
    otHours: otHours - posts.reduce((t, p) => t + p.otHours, 0),
  });
  return (kept.hours < 0.005 ? [] : [kept]).concat(posts);
}

/**
 * Credit each employee's overtime to the jobs in `division` it fell on.
 * Pure, so the arithmetic can be tested without a database.
 */
function jobOvertime(entries, division) {
  const jobs = new Map();
  for (const { weekStart, row } of overtimeRows(entries)) {
    if (!(row.otHours > 0)) continue;
    for (const post of overtimeByJob(row.entry, row.hours, row.otHours)) {
      if (post.division !== division || !(post.otHours > 0)) continue;
      // A day filed against no job cannot be put on any project's row.
      const id = post.job_id.trim();
      if (!id) continue;
      if (!jobs.has(id)) jobs.set(id, { otHours: 0, weeks: new Map() });
      const j = jobs.get(id);
      j.otHours += post.otHours;
      j.weeks.set(weekStart, (j.weeks.get(weekStart) || 0) + post.otHours);
    }
  }

  const out = {};
  for (const [id, j] of jobs) {
    const lastWeek = [...j.weeks.keys()].sort().pop();
    out[id] = {
      otHours:    round2(j.otHours),
      weeks:      j.weeks.size,
      lastWeek,
      lastWeekOt: round2(j.weeks.get(lastWeek)),
    };
  }
  return out;
}

/**
 * Every counted day of every employee who has booked one to `division` — in
 * ANY division, because the forty is counted across all of them — as
 * jobOvertime reads them, with the split figures on each approved day that
 * carries overtime. The one read of them: the Financials tab's column (the
 * handler below) and Mathis's OT hours (api/lib/mathis-data/jobs.js) both
 * come through here.
 *
 * "Booked one to `division`": filed a day on it, or had part of an approved
 * day sent to one of its jobs by payroll's split (a cost row of this division
 * with labour hours, linked to the day, or one that lost the link but still
 * carries the day's row id, "ts<id>-…", as attachPrevailingWage finds it).
 * That worker's overtime can fall on this division's job without a day ever
 * filed on it.
 *
 * Then the days with overtime on them, and only those: a day with none has
 * none to send anywhere, whoever it went to. An approved one may be a split
 * day, so attachPrevailingWage reads its parts as it does for the Payroll
 * page, with each job's record read for its flag and name only (flagsOnly):
 * these are the days of a company's whole history, and a whole record (bid
 * items, invoices, old rows) for every job they touched would be read for
 * one flag each. A read that fails throws, as the flag read always has: the
 * column says it could not read payroll, and Mathis that the figure is
 * unknown.
 *
 * The columns every payroll-metrics reader carries, for these reasons:
 */
async function readOvertimeEntries(sql, companyCode, division) {
  const entries = await sql`
    SELECT id, username, entry_type, status, division, job_id,
           -- ::text, or the driver hands DATE back as a JS Date, weekStartOf
           -- cannot read it, and every day is dropped as undated.
           work_date::text                AS work_date,
           -- The tiebreaks weeklyOvertime orders a shared date by, cast so
           -- both sort the same characters the Payroll page does.
           created_at::text               AS created_at,
           computed_hours::float          AS computed_hours,
           travel_hours::float            AS travel_hours,
           -- Not read by the overtime total, but by the prevailing/standard
           -- split of it: every payroll-metrics consumer carries them, so
           -- none can quietly disagree with the Payroll page. truck_unit is
           -- what attachPrevailingWage reads a split day's truck by.
           haul_type,
           haul_hours::float              AS haul_hours,
           haul_off_site_hours::float     AS haul_off_site_hours,
           truck_unit,
           time_off_hours::float          AS time_off_hours
    FROM timesheet_entries
    WHERE company_code = ${companyCode}
      AND entry_type   = 'daily'
      AND status IN ('submitted', 'approved')
      AND username IN (
        SELECT username FROM timesheet_entries
        WHERE company_code = ${companyCode}
          AND division     = ${division}
          AND entry_type   = 'daily'
          AND status IN ('submitted', 'approved')
        UNION
        SELECT te.username
          FROM daily_tracking dt
          JOIN timesheet_entries te
            ON te.company_code = ${companyCode}
           AND te.id = COALESCE(dt.timesheet_entry_id,
                                 CASE WHEN dt.row_id ~ '^ts[0-9]{1,18}-'
                                      THEN substring(dt.row_id from '^ts([0-9]{1,18})-')::bigint END)
         WHERE dt.company_code = ${companyCode}
           AND dt.division     = ${division}
           AND dt.labor_hours  > 0
           AND (dt.timesheet_entry_id IS NOT NULL OR dt.row_id LIKE 'ts%')
           AND te.entry_type   = 'daily'
           AND te.status       = 'approved'
      )
  `;
  const otDays = [];
  for (const { row } of overtimeRows(entries)) {
    if (row.otHours > 0 && row.entry.status === 'approved') otDays.push(row.entry);
  }
  if (otDays.length) await attachPrevailingWage(sql, companyCode, otDays, { flagsOnly: true });
  return entries;
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const guard = await requireDivision(req, res, { required: true });
  if (!guard) return;
  const { payload, division } = guard;
  if (!JOB_DIVISIONS.has(division)) {
    return res.status(400).json({ error: 'division must be turf, paving, kiewit or mansio' });
  }
  if (NO_FINANCIALS.has(levelFor(payload, division))) {
    return res.status(403).json({ error: 'Your role does not include Financials' });
  }

  try {
    const sql = neon(process.env.DATABASE_URL);
    const entries = await readOvertimeEntries(sql, payload.companyCode, division);
    return res.json({ division, jobs: jobOvertime(entries, division) });
  } catch (err) {
    console.error('[job-overtime]', err.message);
    return res.status(500).json({ error: 'Could not read overtime from payroll' });
  }
}

module.exports = handler;
module.exports.jobOvertime = jobOvertime;
module.exports.readOvertimeEntries = readOvertimeEntries;
module.exports.JOB_DIVISIONS = JOB_DIVISIONS;
