'use strict';
/**
 * GET /api/scheduler/board[?today=YYYY-MM-DD]
 *
 * Cross-division master-schedule aggregation for the Scheduler division.
 *
 * Reads the ACTIVE jobs from the construction-project divisions that carry
 * bid items / sub-codes / Projection Planner schedules (turf + paving) and
 * returns, per sub-code, everything a master scheduler needs to staff people
 * across jobs:
 *   - bid vs running quantity, % complete, current & recent pace
 *   - crew productivity (units / laborer-day) from logged labor hours
 *   - crew + equipment history
 *   (all four from the jobs' daily entries in the daily_tracking table, where
 *   the job pages keep them: readDailyAgg)
 *   - sub-code start_date / target_date and the project deadline
 *   - planned working days remaining (from each job's Projection Planner)
 *   - required pace, gap and status (on-track / at-risk / behind / …)
 *
 * Also returns the company-wide employee and equipment rosters, and the
 * crew/equipment assignments already planned inside each division's
 * Projection Planner (so the master scheduler can import them as a baseline).
 *
 * Access: platform admins, or any user whose divisionRoles.scheduler is not
 * 'no_access'. STRICTLY READ-ONLY against source-division data — the master
 * scheduler's own assignments persist separately under the fct_scheduler_*
 * blob key via /api/data (gated to the scheduler division).
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, mapOnlyHeld } = require('../lib/auth');
const { readPeopleRoster } = require('../lib/roster');
const { readEquipmentRoster } = require('../lib/equipment');
const { todayIn } = require('../lib/equipment-metrics');

// Same "live job" definition the Timesheet job picker uses; empty/missing
// status is included so older jobs without a status still surface.
const ACTIVE_PROJECT_STATUSES = ['Awarded', 'In Progress', 'Substantially Complete'];

// Per-project opt-out set on the division dashboard's project info card
// ("Scheduler" select in tracker.html / paving.html / kiewit-pinetree.html /
// kiewit-mansio.html).
// The twin of exclude-from-executive, which does the same job for the Executive
// rollup — a live project the master scheduler never staffs (owner-run work,
// a job another crew handles) is noise on the board, and this is how a PM
// takes it off without lying about the project's status.
//
// Opt-OUT, like the rollup toggle: a project with the flag unset is shown, so
// nothing already on the board disappears when this ships. Both key spellings
// are accepted because the dashboards write the hyphenated one and the
// normalized-table sync writes snake_case.
const projExcludedFromScheduler = p =>
  !!p && (p['exclude-from-scheduler'] === true || p.exclude_from_scheduler === true);

// Construction-project divisions that have schedulable sub-code work. Other
// divisions (trucking/dust/quarry) model "jobs" as customers/locations with
// no bid items, so they have nothing to pace at the sub-code level. Adding a
// division here later is all it takes to fold it into the master schedule.
const SOURCE_DIVISIONS = [
  { division: 'turf',   prefix: 'fct_project_',        index: 'fct_projects_index'        },
  { division: 'paving', prefix: 'fct_paving_project_', index: 'fct_paving_projects_index' },
  { division: 'kiewit', prefix: 'fct_kiewit_project_', index: 'fct_kiewit_projects_index' },
  { division: 'mansio', prefix: 'fct_mansio_project_', index: 'fct_mansio_projects_index' },
];

const HORIZON_DAYS = 120; // how far ahead to export Projection Planner assignments

// ── Date helpers (mirror tracker.html so the numbers match what PMs see) ────
function pad(n) { return String(n).padStart(2, '0'); }
function dateStrOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

function nthWeekday(year, month, weekday, n) {       // month 1-12, weekday 0=Sun
  const first = new Date(year, month - 1, 1).getDay();
  const offset = (weekday - first + 7) % 7;
  return new Date(year, month - 1, 1 + offset + (n - 1) * 7);
}
function lastWeekday(year, month, weekday) {
  const last = new Date(year, month, 0);
  const offset = (last.getDay() - weekday + 7) % 7;
  return new Date(year, month - 1, last.getDate() - offset);
}
function usHolidays(year) {
  const h = new Set();
  const ymd = (d) => dateStrOf(d);
  const fixedObs = (m, day) => {
    const dt = new Date(year, m - 1, day), dow = dt.getDay();
    if (dow === 0) dt.setDate(day + 1); else if (dow === 6) dt.setDate(day - 1);
    return ymd(dt);
  };
  h.add(fixedObs(1, 1));                       // New Year's Day
  h.add(ymd(nthWeekday(year, 1, 1, 3)));       // MLK Day
  h.add(ymd(nthWeekday(year, 2, 1, 3)));       // Presidents' Day
  h.add(ymd(lastWeekday(year, 5, 1)));         // Memorial Day
  h.add(fixedObs(6, 19));                      // Juneteenth
  h.add(fixedObs(7, 4));                       // Independence Day
  h.add(ymd(nthWeekday(year, 9, 1, 1)));       // Labor Day
  h.add(ymd(nthWeekday(year, 10, 1, 2)));      // Columbus Day
  h.add(fixedObs(11, 11));                     // Veterans Day
  h.add(ymd(nthWeekday(year, 11, 4, 4)));      // Thanksgiving
  h.add(fixedObs(12, 25));                     // Christmas
  return h;
}
const _holidayCache = {};
function isHoliday(ds) {
  const yr = ds.slice(0, 4);
  if (!_holidayCache[yr]) _holidayCache[yr] = usHolidays(parseInt(yr, 10));
  return _holidayCache[yr].has(ds);
}
/** Working days (Mon–Fri, excluding US federal holidays) from `fromStr` to
 *  `toStr` inclusive. Returns 0 when the window is empty or inverted. */
function workingDaysBetween(fromStr, toStr) {
  if (!fromStr || !toStr || fromStr > toStr) return 0;
  let count = 0;
  const cur = new Date(fromStr + 'T12:00:00');
  const end = new Date(toStr + 'T12:00:00');
  while (cur <= end) {
    const dow = cur.getDay();
    const ds = dateStrOf(cur);
    if (dow !== 0 && dow !== 6 && !isHoliday(ds)) count++;
    cur.setDate(cur.getDate() + 1);
  }
  return count;
}

// ── Pacing helpers (compact ports of tracker.html's schedule math) ──────────
// `a` is one sub code's summary (codeSummary / summaryOf below).
function ppProd(a) {
  const laborHours = a.labor_hours || 0, doneQty = a.running_qty || 0, daysWorked = a.days || 0;
  if (laborHours > 0 && doneQty > 0) return (doneQty / laborHours) * 8;
  const crewDaysTotal = a.crewDays || 0;
  const avgCrew = (daysWorked > 0 && crewDaysTotal > 0) ? crewDaysTotal / daysWorked : a.employees.length;
  if (doneQty > 0 && daysWorked > 0 && avgCrew > 0) return (doneQty / daysWorked) / avgCrew;
  return null;
}
function ppWorkingDaysRemaining(sched, deadlineStr, todayStr) {
  if (!sched) return null;
  const deadlineD = deadlineStr ? new Date(deadlineStr + 'T23:59:59') : null;
  let workDays = 0, hasFuture = false;
  for (const [ds, day] of Object.entries(sched)) {
    if (ds < todayStr) continue;
    if (deadlineD && new Date(ds + 'T12:00:00') > deadlineD) continue;
    hasFuture = true;
    if (day.noWork) continue;
    workDays += day.halfDay ? 0.5 : 1;
  }
  return hasFuture ? Math.max(workDays, 0) : null;
}
function schedStatus(pct, gap, daysLeft, bidQty) {
  if (bidQty <= 0) return 'no-data';
  if (pct >= 100) return 'complete';
  if (daysLeft === null) return 'no-data';
  if (daysLeft < 0) return 'behind';
  if (gap === null || gap <= 0) return 'on-track';
  return (gap / bidQty) > 0.05 ? 'behind' : 'at-risk';
}

// ── Blob readers (mirror api/executive/report.js & timesheet-jobs.js) ───────
// `onUnread` is called when the index holds something that is not a list of
// ids. The board still draws that division with no jobs, as it always has,
// but that is a record it could not read, not a division with nothing on —
// the Mathis digest's job counts must not take it for none (jobDigest reads
// the same case as unread).
async function readIndexIds(sql, companyCode, indexKey, onUnread) {
  const rows = await sql`SELECT value FROM app_data WHERE key = ${companyCode + ':' + indexKey}`;
  const v = rows.length ? rows[0].value : null;
  if (Array.isArray(v)) return v.filter(Boolean);
  if (v && Array.isArray(v.ids)) return v.ids.filter(Boolean);
  if (v != null && typeof onUnread === 'function') onUnread();
  return [];
}
async function readProjects(sql, companyCode, prefix, indexKey, onUnread) {
  // Each job once: an index that names a job twice drew it twice on the
  // board, and Mathis's scheduler summary counted its sub codes twice.
  const listed = new Set();
  const ids = (await readIndexIds(sql, companyCode, indexKey, onUnread))
    .filter(id => !listed.has(String(id)) && listed.add(String(id)));
  if (!ids.length) return [];
  const keys = ids.map(id => companyCode + ':' + prefix + id);
  const rows = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
  const byKey = new Map(rows.map(r => [r.key, r.value]));
  // Not an archived job (tracker.html's archive): it is off the job list,
  // even while an index written by a page that had not read the archive
  // still names it.
  return ids
    .map(id => byKey.get(companyCode + ':' + prefix + id))
    .filter(v => v && typeof v === 'object' && v.archived !== true);
}

// A job's daily rows added up by cost code + sub code, as the job pages'
// Schedule tab adds them (_schedPaceForProject in tracker.html, paving.html,
// kiewit-pinetree.html and kiewit-mansio.html): every row's quantity and
// labor hours, the days worked, who worked and with what.
function aggOf(agg, costCode, subCode) {
  const key = (costCode || '') + '||' + (subCode || '');
  if (!agg[key]) agg[key] = {
    running_qty: 0, labor_hours: 0, dates: new Set(),
    employees: new Set(), equipment: new Set(), crewDays: new Set(), dailyByDate: {},
  };
  return agg[key];
}
function aggregateDailyRows(rows, into) {
  const agg = into || {};
  (rows || []).forEach(row => {
    if (!row || typeof row !== 'object') return;
    const a = aggOf(agg, row.cost_code, row.sub_code);
    const qty = parseFloat(row.quantity) || 0;
    a.running_qty += qty;
    a.labor_hours += parseFloat(row.labor_hours) || 0;
    if (row.date) { a.dates.add(row.date); a.dailyByDate[row.date] = (a.dailyByDate[row.date] || 0) + qty; }
    const emp = String(row.employee || '').trim();
    if (emp) { a.employees.add(emp); a.crewDays.add(row.date + '||' + emp); }
    const eq = String(row.equipment || '').trim();
    if (eq) a.equipment.add(eq);
  });
  return agg;
}
// One day of one code's rows, as readDailyAgg reads them for a job whose
// record still carries rows: the same sums as the rows one at a time
// (aggregateDailyRows), names trimmed the same way.
function addDayGroup(agg, g) {
  const a = aggOf(agg, g.cost_code, g.sub_code);
  const qty = Number(g.qty) || 0;
  a.running_qty += qty;
  a.labor_hours += Number(g.hours) || 0;
  const day = g.day ? String(g.day) : '';
  if (day) { a.dates.add(day); a.dailyByDate[day] = (a.dailyByDate[day] || 0) + qty; }
  cleanNames(g.employees).forEach(emp => { a.employees.add(emp); a.crewDays.add(day + '||' + emp); });
  cleanNames(g.equipment).forEach(eq => a.equipment.add(eq));
}
// What the figures take from a sub code's rows (buildSubCode, ppProd): the
// quantity and labor hours, the days worked, the crew-days (each person once
// a day), who worked and with what, and the quantity of each of the last
// seven days worked, oldest first (the recent pace).
const cleanNames = list => [...new Set((Array.isArray(list) ? list : [])
  .map(n => String(n == null ? '' : n).trim()).filter(Boolean))].sort();
function summaryOf(a) {
  const byDay = Object.entries(a.dailyByDate).sort(([x], [y]) => x.localeCompare(y));
  return {
    running_qty: a.running_qty, labor_hours: a.labor_hours, days: a.dates.size, crewDays: a.crewDays.size,
    employees: [...a.employees], equipment: [...a.equipment], lastQty: byDay.slice(-7).map(([, q]) => q),
  };
}
// The same, from a code's group as the database adds it up (readDailyAgg).
function codeSummary(g) {
  return {
    running_qty: Number(g.qty) || 0, labor_hours: Number(g.hours) || 0,
    days: Number(g.days) || 0, crewDays: Number(g.crew_days) || 0,
    employees: cleanNames(g.employees), equipment: cleanNames(g.equipment),
    lastQty: (Array.isArray(g.last_qty) ? g.last_qty : []).map(q => Number(q) || 0),
  };
}
// Every character JavaScript's trim() takes off a name (the pages trim the
// employee and equipment names they add up), for the database's btrim, so a
// crew-day is counted there exactly as the page counts it.
const JS_TRIM_CHARS = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a'
  + '\u2028\u2029\u202f\u205f\u3000\ufeff';

// ── Daily entries, where the job pages keep them ───────────────────────────
// The job pages moved their daily rows out of each job's record into the
// daily_tracking table on 2026-03-16 (api/daily-rows.js); a record saved since
// carries none (_projBlob). The board went on adding up the record's rows, so
// every job entered since read 0 done, 0% and a pace of 0, and was called at
// risk or behind. They are read here as the pages read them: each job's own
// rows in its own division (company, division and job), every one of them (a
// deleted row is gone from the table, and there is no date window: a job's
// first day counts as long as the job is on the board), with the same sums. A
// day with hours and no quantity (rain, prep) is a day worked, as on the page.
//
// One statement for the whole board, added up per job and code in the
// database: the quantity and labor hours, the days worked, the crew-days,
// who worked and with what, and the last seven days' quantities. So the board
// is sent one row per sub code, not one per day or per row.
//
// A record that still carries rows (a job no page has opened since the move,
// or one whose move did not finish) has those counted as well, but never a
// row twice and never one the table no longer has: not one already moved (its
// id is in the table), not one deleted since (its tombstone stands), and not
// one payroll put on the job (payroll's own rows live in the table only; one
// missing from it was taken off by payroll). A carried row with no id cannot
// be matched against the table, so it counts only while the job has no rows
// of its own there. Such a job's table rows come day by day (one more
// statement, only while some record still carries rows), as a carried row's
// day may be one the table already has.
//
// More groups than the cap (DAILY_CODES_CAP sub codes, DAILY_GROUPS_CAP days
// for the jobs with carried rows; far beyond any season's active jobs) are not
// read whole: the jobs read in full keep their figures, the rest get none, and
// the board names 'part of the daily entries' as unread. A read that fails
// names 'daily entries'; the page still draws.
const DAILY_CODES_CAP = 20000;
const DAILY_GROUPS_CAP = 100000;
const isPayrollRow = r => (r.timesheet_entry_id != null && r.timesheet_entry_id !== '')
  || /^ts\d+-/.test(String(r.id == null ? '' : r.id));
const jobKey = (division, id) => division + '\u0001' + id;

// `cap`, when given (the test), stands for both caps.
async function readDailyAgg(sql, companyCode, wanted, unreadable, cap) {
  const codeCap = cap || DAILY_CODES_CAP, dayCap = cap || DAILY_GROUPS_CAP;
  const byJob = new Map();
  // Each job once: an index that names a job twice draws it twice, and the
  // same job asked for twice would add up its rows twice.
  const seen = new Set();
  const list = (Array.isArray(wanted) ? wanted : []).filter(w => {
    if (!w || !w.division || !w.id || seen.has(jobKey(w.division, w.id))) return false;
    seen.add(jobKey(w.division, w.id));
    return true;
  });
  if (!list.length) return byJob;
  const carried = [];
  const carrying = new Set();
  for (const w of list) {
    for (const r of Array.isArray(w.proj && w.proj.dailyRows) ? w.proj.dailyRows : []) {
      if (!r || typeof r !== 'object' || isPayrollRow(r)) continue;
      carried.push({ key: jobKey(w.division, w.id), division: w.division, row: r, rid: r.id == null ? '' : String(r.id) });
      carrying.add(jobKey(w.division, w.id));
    }
  }
  const plain = list.filter(w => !carrying.has(jobKey(w.division, w.id)));
  const withRows = list.filter(w => carrying.has(jobKey(w.division, w.id)));
  const carriedIds = [...new Set(carried.map(c => c.rid).filter(Boolean))];
  let codes, groups, held;
  try {
    [codes, groups, held] = await Promise.all([
      plain.length ? sql`
        WITH r AS (
          SELECT d.division, d.project_id,
                 COALESCE(d.cost_code, '') AS cost_code, COALESCE(d.sub_code, '') AS sub_code, d.date,
                 COALESCE(d.quantity, 0) AS quantity, COALESCE(d.labor_hours, 0) AS labor_hours,
                 NULLIF(btrim(COALESCE(d.employee, ''), ${JS_TRIM_CHARS}), '')  AS employee,
                 NULLIF(btrim(COALESCE(d.equipment, ''), ${JS_TRIM_CHARS}), '') AS equipment
          FROM daily_tracking d
          JOIN unnest(${plain.map(w => w.division)}::text[], ${plain.map(w => w.id)}::text[]) AS j(division, project_id)
            ON d.division = j.division AND d.project_id = j.project_id
          WHERE d.company_code = ${companyCode}
        ), day AS (
          SELECT division, project_id, cost_code, sub_code, date, SUM(quantity) AS qty,
                 row_number() OVER (PARTITION BY division, project_id, cost_code, sub_code ORDER BY date DESC) AS back
          FROM r GROUP BY division, project_id, cost_code, sub_code, date
        )
        SELECT c.division, c.project_id, c.cost_code, c.sub_code, c.qty, c.hours, c.days, c.crew_days,
               c.employees, c.equipment, l.last_qty
        FROM (
          SELECT division, project_id, cost_code, sub_code,
                 SUM(quantity)::float8 AS qty, SUM(labor_hours)::float8 AS hours,
                 COUNT(DISTINCT date)::int AS days,
                 COUNT(DISTINCT (date, employee)) FILTER (WHERE employee IS NOT NULL)::int AS crew_days,
                 array_agg(DISTINCT employee)  FILTER (WHERE employee IS NOT NULL)  AS employees,
                 array_agg(DISTINCT equipment) FILTER (WHERE equipment IS NOT NULL) AS equipment
          FROM r GROUP BY division, project_id, cost_code, sub_code
        ) c
        JOIN (
          SELECT division, project_id, cost_code, sub_code, array_agg(qty::float8 ORDER BY date) AS last_qty
          FROM day WHERE back <= 7 GROUP BY division, project_id, cost_code, sub_code
        ) l USING (division, project_id, cost_code, sub_code)
        ORDER BY c.division COLLATE "C", c.project_id COLLATE "C"
        LIMIT ${codeCap + 1}
      ` : [],
      withRows.length ? sql`
        SELECT d.division, d.project_id,
               COALESCE(d.cost_code, '') AS cost_code, COALESCE(d.sub_code, '') AS sub_code,
               to_char(d.date, 'YYYY-MM-DD') AS day,
               SUM(COALESCE(d.quantity, 0))::float8    AS qty,
               SUM(COALESCE(d.labor_hours, 0))::float8 AS hours,
               array_agg(DISTINCT d.employee)  FILTER (WHERE COALESCE(d.employee, '') <> '')  AS employees,
               array_agg(DISTINCT d.equipment) FILTER (WHERE COALESCE(d.equipment, '') <> '') AS equipment
        FROM daily_tracking d
        JOIN unnest(${withRows.map(w => w.division)}::text[], ${withRows.map(w => w.id)}::text[]) AS j(division, project_id)
          ON d.division = j.division AND d.project_id = j.project_id
        WHERE d.company_code = ${companyCode}
        GROUP BY d.division, d.project_id, 3, 4, 5
        ORDER BY d.division COLLATE "C", d.project_id COLLATE "C"
        LIMIT ${dayCap + 1}
      ` : [],
      carriedIds.length ? sql`
        SELECT row_id AS id, NULL::text AS division FROM daily_tracking
        WHERE company_code = ${companyCode} AND row_id = ANY(${carriedIds}::text[])
        UNION ALL
        SELECT record_id AS id, scope AS division FROM record_tombstones
        WHERE company_code = ${companyCode} AND kind = 'daily_row' AND record_id = ANY(${carriedIds}::text[])
      ` : [],
    ]);
    if (!Array.isArray(codes) || !Array.isArray(groups) || !Array.isArray(held)) throw new Error('daily entries read in a shape it cannot use');
  } catch (err) {
    console.warn('[scheduler/board] daily entries read failed:', err.message);
    noteUnreadable(unreadable, 'daily entries');
    return byJob;
  }
  // Over a cap: the groups come in job order (byte order, as JavaScript
  // compares these plain ids), so the last job read may be cut short. It and
  // every job after it (of the ones that read asked for) are left without
  // figures rather than given part of their codes or days.
  const cut = new Set();
  const upToCap = (rows, n, asked) => {
    if (rows.length <= n) return rows;
    const last = rows[n - 1] || {};
    const lastDiv = String(last.division), lastId = String(last.project_id);
    noteUnreadable(unreadable, 'part of the daily entries');
    for (const w of asked) {
      if (w.division > lastDiv || (w.division === lastDiv && w.id >= lastId)) cut.add(jobKey(w.division, w.id));
    }
    return rows.slice(0, n);
  };
  codes = upToCap(codes, codeCap, plain);
  groups = upToCap(groups, dayCap, withRows);

  // The jobs with no rows left in their records: one summary per sub code.
  const plainKeys = new Set(plain.map(w => jobKey(w.division, w.id)));
  for (const g of codes) {
    const key = g && jobKey(g.division, String(g.project_id));
    if (!g || !plainKeys.has(key) || cut.has(key)) continue;
    if (!byJob.has(key)) byJob.set(key, {});
    byJob.get(key)[(g.cost_code || '') + '||' + (g.sub_code || '')] = codeSummary(g);
  }

  // The jobs whose records still carry rows: the table's days, then the
  // carried rows the table does not have.
  const rowsKeys = new Set(withRows.map(w => jobKey(w.division, w.id)));
  const aggs = new Map();
  const inTable = new Set();
  groups
    .filter(g => g && rowsKeys.has(jobKey(g.division, String(g.project_id))))
    .sort((a, b) => String(a.day || '').localeCompare(String(b.day || '')))
    .forEach(g => {
      const key = jobKey(g.division, String(g.project_id));
      inTable.add(key);
      if (cut.has(key)) return;
      if (!aggs.has(key)) aggs.set(key, {});
      addDayGroup(aggs.get(key), g);
    });
  if (carried.length) {
    const live = new Set(), gone = new Set();
    for (const h of held) {
      if (!h || h.id == null) continue;
      if (h.division == null) live.add(String(h.id));
      else gone.add(jobKey(String(h.division), String(h.id)));
    }
    const counted = new Set();
    for (const c of carried) {
      if (cut.has(c.key)) continue;
      if (c.rid) {
        if (live.has(c.rid) || gone.has(jobKey(c.division, c.rid)) || counted.has(c.key + '\u0001' + c.rid)) continue;
        counted.add(c.key + '\u0001' + c.rid);
      } else if (inTable.has(c.key)) continue;
      if (!aggs.has(c.key)) aggs.set(c.key, {});
      aggregateDailyRows([c.row], aggs.get(c.key));
    }
  }
  for (const [key, agg] of aggs) {
    const out = {};
    for (const [k, a] of Object.entries(agg)) out[k] = summaryOf(a);
    byJob.set(key, out);
  }
  return byJob;
}

function buildSubCode(bi, a, ppSched, deadline, todayStr) {
  const key = (bi.cost_code || '') + '||' + (bi.sub_code || '');
  const baseBidQty = parseFloat(bi.quantity) || 0;
  const coDelta = (bi.change_orders || []).reduce((s, co) => s + (parseFloat(co.qty_delta) || 0), 0);
  const bidQty = baseBidQty + coDelta;
  const runningQty = a ? a.running_qty : 0;
  const daysWorked = a ? a.days : 0;
  const currentPace = daysWorked > 0 ? runningQty / daysWorked : 0;

  // The last seven days worked, oldest first (summaryOf / codeSummary).
  const last7 = a ? a.lastQty.slice(-7) : [];
  const recentPace = last7.length >= 3 ? last7.reduce((s, q) => s + q, 0) / last7.length : currentPace;

  const pct = bidQty > 0 ? (runningQty / bidQty) * 100 : 0;
  const unitsLeft = Math.max(bidQty - runningQty, 0);
  const biDeadline = bi.target_date || deadline || null;
  let calDaysLeft = null;
  if (biDeadline) {
    // Past deadlines read as negative (overdue) so status resolves to "behind".
    calDaysLeft = biDeadline >= todayStr
      ? workingDaysBetween(todayStr, biDeadline)
      : -workingDaysBetween(biDeadline, todayStr);
  }

  const ppDays = ppWorkingDaysRemaining(ppSched, biDeadline, todayStr);
  const effectiveDaysLeft = ppDays !== null ? ppDays : calDaysLeft;
  const usingPPDays = ppDays !== null;

  const isLumpSum = (bi.unit || '').toUpperCase() === 'LS';
  const forcedComplete = !!bi.is_complete;
  const notStartedYet = !!(bi.start_date && bi.start_date > todayStr && daysWorked === 0);

  let plannedPace = null;
  if (bi.start_date && biDeadline) {
    const tw = workingDaysBetween(bi.start_date, biDeadline);
    if (tw > 0) plannedPace = bidQty / tw;
  }

  const requiredPace = (forcedComplete || isLumpSum || notStartedYet)
    ? (notStartedYet ? plannedPace : null)
    : (effectiveDaysLeft !== null && effectiveDaysLeft > 0) ? unitsLeft / effectiveDaysLeft : null;
  const gap = (!forcedComplete && !notStartedYet && !isLumpSum && requiredPace !== null)
    ? requiredPace - recentPace : null;
  const status = forcedComplete ? 'complete'
    : notStartedYet ? 'not-started'
    : isLumpSum ? (pct >= 100 ? 'complete' : effectiveDaysLeft !== null && effectiveDaysLeft < 0 ? 'behind' : pct > 0 ? 'on-track' : 'no-data')
    : schedStatus(pct, gap, effectiveDaysLeft, bidQty);

  const prod = a ? ppProd(a) : null;
  // Additional laborers to close the gap at the historical per-laborer rate.
  const addlLaborers = (gap !== null && gap > 0 && prod && prod > 0) ? Math.ceil(gap / prod) : null;

  return {
    key, costCode: bi.cost_code || '', subCode: bi.sub_code || '',
    description: bi.description || '', unit: bi.unit || '',
    bidQty, runningQty, pctComplete: Math.round(pct * 10) / 10, unitsLeft,
    bidValue: Math.round(bidQty * (parseFloat(bi.unit_cost) || 0)),
    startDate: bi.start_date || null, targetDate: bi.target_date || null,
    daysWorked, currentPace: round2(currentPace), recentPace: round2(recentPace),
    prod: prod !== null ? round2(prod) : null,
    crew: a ? [...a.employees] : [], equipment: a ? [...a.equipment] : [],
    ppPlannedDaysRemaining: ppDays, calendarWorkingDaysLeft: calDaysLeft,
    effectiveDaysLeft, usingPPDays,
    requiredPace: requiredPace !== null ? round2(requiredPace) : null,
    gap: gap !== null ? round2(gap) : null,
    addlLaborersNeeded: addlLaborers,
    isLumpSum, isComplete: forcedComplete, notStartedYet, status,
  };
}
function round2(n) { return Math.round(n * 100) / 100; }

function plannedAssignmentsFromSchedule(ppSchedule, todayStr, job) {
  // Flatten a project's Projection Planner into per-date resource rows so the
  // master scheduler can import what each division already planned.
  const out = [];
  if (!ppSchedule || typeof ppSchedule !== 'object') return out;
  const horizon = new Date(todayStr + 'T12:00:00');
  horizon.setDate(horizon.getDate() + HORIZON_DAYS);
  const horizonStr = dateStrOf(horizon);
  for (const [biKey, days] of Object.entries(ppSchedule)) {
    const [costCode, subCode] = biKey.split('||');
    for (const [ds, day] of Object.entries(days || {})) {
      if (ds < todayStr || ds > horizonStr || !day || day.noWork) continue;
      (day.employees || []).forEach(emp => out.push({
        date: ds, resource: emp, kind: 'emp', division: job.division,
        jobId: job.id, jobName: job.name, costCode, subCode: subCode || '', half: !!day.halfDay,
      }));
      (day.equipment || []).forEach(eq => out.push({
        date: ds, resource: eq, kind: 'equip', division: job.division,
        jobId: job.id, jobName: job.name, costCode, subCode: subCode || '', half: !!day.halfDay,
      }));
    }
  }
  return out;
}

// The same roster the "Manage employees" list shows — the canonical table plus
// the paving, kiewit and quarry lists. One definition, in api/lib/roster.js.
//
// As PEOPLE, each once: a login's role row folds into the person it names (see
// foldLoginRows), so Aaron Todd is not also on the board as "toddaaron" —
// counted twice as crew and never caught double-booked across the two names.
// Which login went to whom rides along for the page, which moves bookings made
// under a login name across once the scheduler has seen the pairs, and lets an
// admin say who a login is where the name could not. A login an admin said is
// nobody on the crew is left off the crew list altogether.
//
// So is a person an admin kept off the Scheduler in Manage Users → Scheduler —
// the office, the crew away at college. They are not dropped without a word,
// though: they ride along apart, so a day already booked for one of them is
// drawn under their own name and said to be theirs, rather than passed off as
// somebody who is not on the roster at all.
// Each reader below falls back to an empty answer when its read fails, so the
// page still draws. An empty roster or no time off then looks exactly like a
// real one, so each also names what it could not read in the caller's
// `unreadable` list, which buildBoard returns beside the board.
const noteUnreadable = (list, what) => { if (Array.isArray(list) && !list.includes(what)) list.push(what); };

async function readEmployees(sql, companyCode, unreadable) {
  try {
    const { people, matched, unmatched, manual, offCrew, guesses, loginPeople, failed } = await readPeopleRoster(sql, companyCode);
    // A roster read only in part still draws — the page has always shown
    // what it could — but a count taken off it is not the crew: with the
    // off-scheduler list unread the office staff count as crew, and with a
    // division's list unread its people are missing.
    for (const what of Array.isArray(failed) ? failed : []) {
      noteUnreadable(unreadable, what === 'off-scheduler list' ? 'the off-scheduler list' : 'part of the crew roster');
    }
    const asCrew = r => ({
      name: (r.name || '').trim(),
      jobClass: r.job_class || '',
      // The explicit role flags. The board groups crew by the job they do, and
      // job_class alone cannot tell a role from a wage tier.
      isSupervisor: r.is_supervisor === true,
      isDriver: r.is_driver === true,
      // A login nobody could be matched to, left in the list as it was.
      ...(r.login ? { login: true } : {}),
    });
    const crew = people.filter(r => !r.offCrew);
    return {
      list: crew.filter(r => !r.offScheduler).map(asCrew).filter(r => r.name),
      offScheduler: crew.filter(r => r.offScheduler).map(asCrew).filter(r => r.name),
      loginNames: matched,
      unmatchedLogins: unmatched,
      manualLogins: manual,
      offCrewLogins: offCrew,
      loginGuesses: guesses,
      // Every login → its person, for moving what a login filed onto the
      // person here. Names logins the roster does not show: never sent.
      loginPeople: loginPeople || {},
    };
  } catch (err) {
    console.warn('[scheduler/board] employees read failed:', err.message);
    noteUnreadable(unreadable, 'crew roster');
    return { list: [], offScheduler: [], loginNames: {}, unmatchedLogins: [], manualLogins: [], offCrewLogins: [], loginGuesses: {}, loginPeople: {} };
  }
}
// ── Divisions whose work is a CUSTOMER, not a bid item ─────────────────────
// Turf, paving and kiewit are projects: they carry bid items, a quantity to
// chase and a pace to keep, and SOURCE_DIVISIONS reads them that way. Dust
// Control, EES and Trucking are not shaped like that and never will be. Their
// work is a customer and a pad, a wash, or a haul, and there is nothing
// underneath it to pace.
//
// They still belong on this board. A man sent to a dust pad on Tuesday is as
// unavailable as one on a turf job, and until all of them were here the board
// could answer "who is free" for only part of the company — which is the same
// as not answering it.
//
// So they arrive as jobs with NO sub-codes. The board already draws a job whose
// subCodes are empty without inventing a percentage for it (weightedPct returns
// null on an empty list) — the same shape the off-project rows use, and for the
// same reason: reporting 0% complete on work nobody measures that way would be
// worse than reporting nothing.
//
// WHERE THE NAMES COME FROM. Not from a reading of our own: from the very
// functions the Timesheet's job picker uses. The board and the picker have to
// give the SAME answer, because a man scheduled on a customer the picker has
// never heard of cannot book his hours against it — and a second reading of the
// same lists drifts the first time somebody adds one. (An earlier version of
// this read the Intercompany company list, which is a BILLING list: who gets
// invoiced under intercompany, a different and smaller set than who a division
// actually works for.)
const { dustJobs, truckingJobs, EES_JOBS } = require('../timesheet-jobs');

// EES is not a dust customer. Pre Loading and Washing are two standing
// activities — the recurring pre-load and wash work — and the Timesheet offers
// them beside the dust customers because that is where their hours are filed.
// On a schedule they read as their own line of work, so they are lifted out
// into a division of their own here, and they keep the timesheet's own job ids:
// a man scheduled on ees:washing and a man who books to ees:washing are on the
// same string, in both places.
const EES_IDS = new Set(EES_JOBS.map(j => j.id));
const asBoardJob = (division, id, name) => ({
  division, id, name, jobNumber: '',
  status: 'Active', deadline: null, subCodes: [], bidValue: 0,
});

/** The dust customers and the two EES activities, told apart. Neither keeps a
 *  schedule of its own, so both are ordinary scheduler rows — staffed here,
 *  saved here, and nowhere else. */
async function readDustAndEes(sql, companyCode, unreadable) {
  try {
    const dust = [], ees = [];
    (await dustJobs(sql, companyCode)).forEach(j => {
      const name = String((j && j.label) || '').trim();
      if (!name || !j.id) return;
      const isEes = EES_IDS.has(j.id);
      (isEes ? ees : dust).push(asBoardJob(isEes ? 'ees' : 'dust', String(j.id), name));
    });
    return { dust, ees };
  } catch (err) {
    console.warn('[scheduler/board] dust and EES jobs read failed:', err.message);
    noteUnreadable(unreadable, 'dust and EES jobs');
    return { dust: [], ees: [] };
  }
}

// ── Trucking, read through from the dispatch board ─────────────────────────
// Trucking already has a schedule, and it is the one dispatchers work in. This
// board does not copy it: it reads it, shows the hauls as bookings like any
// other, and writes changes straight back to the blob they came from. There is
// one schedule, and two windows onto it.
//
// Each board's blob is { version, assignments: { 'YYYY-MM-DD': [ {id,driver,
// project,project_id,customer,unit,start,end,material,notes} ] }, hidden: [],
// deleted: {} }. All of it matters: anything written back has to preserve the
// parts this board does not model, so every row travels with the original under
// `src.row` and a write-back rebuilds from that rather than from what fits here.
const TRUCKING_BOARDS = [
  { key: 'fct_trucking_schedule',       label: 'Trucking', suffix: '' },
  { key: 'fct_trucking_labor_schedule', label: 'Trucking labor', suffix: ' (labor)' },
];
/** Identity by NAME, lowercased and space-collapsed. A haul's project_id is the
 *  better key on paper, but rows filed before project ids existed carry only a
 *  customer, and a board that split "Acme" into two rows because half its hauls
 *  predate a schema change is worse than one that occasionally joins two jobs
 *  that share a name. The name is also what a scheduler reads. */
function normKey(s) { return String(s || '').trim().replace(/\s+/g, ' ').toLowerCase(); }
// What a haul is called here. project first, because that is what the trucking
// editor writes now; customer is the older spelling and is all a row filed
// before divisions existed has.
function haulJobName(a) { return String((a && (a.project || a.customer)) || '').trim() || 'Trucking'; }

/** The hauls already dispatched, as jobs and as bookings, plus a row for every
 *  trucking customer with nothing on yet — otherwise the only jobs you could
 *  staff here are the ones somebody had already staffed in Trucking. */
async function readTruckingBoards(sql, companyCode, todayStr, unreadable) {
  const jobs = new Map(), assignments = {};
  const jobKeyOf = (boardKey, name) => boardKey + '¦' + normKey(name);
  const addJob = (b, name, row) => {
    const id = jobKeyOf(b.key, name);
    if (!jobs.has(id)) jobs.set(id, {
      division: 'trucking', id, name: String(name).trim() + b.suffix, jobNumber: '',
      status: 'Active', deadline: null, subCodes: [], bidValue: 0,
      // What a new haul booked here has to say about itself to be a haul in
      // Trucking's own blob, taken from the hauls already on this job.
      src: {
        key: b.key, label: b.label,
        project:   String((row && row.project) || name).trim(),
        projectId: String((row && row.project_id) || ''),
        customer:  String((row && row.customer) || '').trim(),
      },
    });
    return id;
  };

  for (const b of TRUCKING_BOARDS) {
    try {
      const rows = await sql`SELECT value FROM app_data WHERE key = ${companyCode + ':' + b.key}`;
      const v = rows.length ? rows[0].value : null;
      const byDate = (v && typeof v === 'object' && v.assignments && typeof v.assignments === 'object' && !Array.isArray(v.assignments))
        ? v.assignments : {};
      for (const [ds, list] of Object.entries(byDate)) {
        if (!Array.isArray(list) || !/^\d{4}-\d{2}-\d{2}$/.test(ds)) continue;
        // Forward work only. A dispatcher's archive is not this board's
        // business, and a base that stops at today is also what keeps a
        // write-back from ever reaching back and deleting history.
        if (ds < todayStr) continue;
        list.forEach((a, i) => {
          const driver = String((a && a.driver) || '').trim();
          if (!driver) return;
          const name = haulJobName(a);
          const jobId = addJob(b, name, a);
          // Trucking keys its own rows by id, so a row without one is already
          // invisible to its merge. It still tells us the driver is busy, so it
          // is shown — with an empty src.id, which is how the scheduler knows
          // not to try writing it back.
          const rid = String((a && a.id) || '');
          (assignments[ds] = assignments[ds] || []).push({
            id: 'tk¦' + b.key + '¦' + (rid || ds + '#' + i),
            resource: driver, kind: 'emp', division: 'trucking',
            jobId, jobName: jobs.get(jobId).name, costCode: '', half: false,
            unit:  String((a && a.unit)  || ''),
            start: String((a && a.start) || ''),
            end:   String((a && a.end)   || ''),
            // Where it came from: which blob, which row there, the job it sat
            // on when we read it (so a write-back can tell a move from a row
            // that never left), and the row itself, whole.
            src: { key: b.key, id: rid, jobId, row: a },
          });
        });
      }
    } catch (err) {
      console.warn('[scheduler/board] ' + b.key + ' read failed:', err.message);
      noteUnreadable(unreadable, b.label + ' board');
    }
  }

  // Customers with no haul booked yet — otherwise the only jobs you could staff
  // here are the ones somebody had already staffed in Trucking. Off the same
  // roster the Timesheet's trucking picker reads, so a driver scheduled against
  // a customer here can book his hours against that same customer. Only on the
  // haul board: a labor call is raised against work, not against a name on a list.
  const haulBoard = TRUCKING_BOARDS[0];
  try {
    (await truckingJobs(sql, companyCode)).forEach(c => {
      const name = String((c && c.label) || '').trim();
      if (name) addJob(haulBoard, name, null);
    });
  } catch (err) {
    console.warn('[scheduler/board] trucking customers read failed:', err.message);
    noteUnreadable(unreadable, 'trucking customers');
  }

  return { jobs: [...jobs.values()].sort((a, b) => a.name.localeCompare(b.name)), assignments };
}

// Off the same union the Timesheet picker reads (api/lib/equipment.js), for
// the reason readEmployees reads the shared roster: the board staffs turf,
// paving and kiewit alike, and the equipment_list table holds only turf's
// machines. Reading the table alone meant a paving job could never be given
// the paver it runs on.
async function readEquipment(sql, companyCode, unreadable) {
  try {
    // The division lists unread still leave the table's machines to draw, but
    // not the whole roster.
    const failed = [];
    const rows = await readEquipmentRoster(sql, companyCode, failed);
    if (failed.length) noteUnreadable(unreadable, 'part of the equipment roster');
    return rows.map(r => (r.name || '').trim()).filter(Boolean);
  } catch (err) {
    console.warn('[scheduler/board] equipment read failed:', err.message);
    noteUnreadable(unreadable, 'equipment roster');
    return [];
  }
}
// A FULL day off, in hours. The board asks a different question from payroll —
// not "what is he owed" but "is he here" — and the answer turns on this number,
// so it is named rather than written 8 in three places below.
//
// Mirrors PAID_LEAVE_HOURS in api/lib/payroll-metrics.js, which is where the
// rule lives. The two must agree: the same entry decides what a man is paid and
// whether a scheduler can put him on a job, and a board that thought a full day
// was six hours would quietly hand out half days nobody asked for.
const FULL_DAY_HOURS = 8;

/**
 * How long a time-off row says it is, and whether that leaves any of the day.
 *
 * WHY THE BOARD CARES. Half days happen — a man takes the morning for an
 * appointment and works the afternoon — and until the hours reached here the
 * board could only say "off", so it blocked the whole day. A four-hour morning
 * took a man off the schedule for eight, and the crew was planned around an
 * absence that was half imaginary.
 *
 *   hours → what the entry says, or a FULL day when it does not. Null is
 *           "nobody said", which is every row filed before payroll could ask;
 *           reading it as 0 would turn every one of them into a man who is
 *           somehow off for no time at all. Mirrors leaveHoursOf in
 *           api/lib/payroll-metrics.js.
 *   partial → he is here for some of the day. Strictly between nothing and a
 *           full day, and BOTH ends are deliberate:
 *             a full day (or longer) is a whole-day absence, plainly;
 *             ZERO is an UNPAID day off — he is gone all day and simply not
 *             paid for it, which is a payroll fact and not a scheduling one.
 *           So zero blocks exactly as eight does. Only an answer that leaves
 *           part of the day standing makes the man schedulable.
 */
function offShape(row) {
  const raw = row && row.time_off_hours;
  const n = raw == null ? null : Number(raw);
  // An unreadable figure is not a zero — the same judgement payroll makes. Fall
  // through to the answer the column refines: the whole day.
  const hours = (n == null || !Number.isFinite(n) || n < 0) ? FULL_DAY_HOURS : n;
  return { hours, partial: hours > 0 && hours < FULL_DAY_HOURS };
}

// Approved/pending time-off from the Timesheet division →
// name → { dateStr → { status, type, hours, partial } }.
// Pending (submitted) and approved both surface so a scheduler sees the risk early.
async function readTimeOff(sql, companyCode, todayStr, unreadable) {
  try {
    const rows = await sql`
      SELECT te.work_date, te.status, te.time_off_type,
             -- How long the day off is. Without it every row reads as a whole
             -- day and a half-day morning takes the man off the board for the
             -- afternoon he is actually working.
             te.time_off_hours,
             COALESCE(NULLIF(TRIM(e.name), ''), te.username) AS name
      FROM   timesheet_entries te
      LEFT JOIN employees e ON e.id = te.employee_id
      WHERE  te.company_code = ${companyCode}
        AND  te.entry_type = 'time_off'
        AND  te.status IN ('submitted', 'approved')
        AND  te.work_date >= ${todayStr}::date`;
    const map = {};
    rows.forEach(r => {
      const name = (r.name || '').trim(); if (!name) return;
      const ds = String(r.work_date).slice(0, 10);
      (map[name] = map[name] || {})[ds] = Object.assign(
        { status: r.status, type: r.time_off_type || 'time off' }, offShape(r));
    });
    return map;
  } catch (err) {
    console.warn('[scheduler/board] time-off read failed:', err.message);
    noteUnreadable(unreadable, 'time off');
    return {};
  }
}

// A login's days off brought to the person it is, as buildBoard explains where
// it calls this: every login, an approved day winning over a request, the
// login's own entry kept. In place, on readTimeOff's map with readEmployees'
// roster, so the board and the booking rules (readBookingFacts) fold alike.
function foldLoginTimeOff(timeOff, roster) {
  const loginToPerson = new Map(Object.entries(roster.loginNames).map(([l, p]) => [l.toLowerCase(), p]));
  for (const [l, p] of Object.entries(roster.loginPeople || {})) loginToPerson.set(l, p);
  for (const login of Object.keys(timeOff)) {
    const person = loginToPerson.get(login.toLowerCase());
    if (!person || person === login) continue;
    const into = timeOff[person] || (timeOff[person] = {});
    for (const [ds, off] of Object.entries(timeOff[login])) {
      if (!into[ds] || (off.status === 'approved' && into[ds].status !== 'approved')) into[ds] = off;
    }
  }
  return timeOff;
}

/**
 * What the booking rules of a change made one at a time are weighed on
 * (api/lib/scheduler-entries.js): time off from `todayStr` on, folded onto
 * people as the board folds it; the people on the Scheduler and those kept
 * off it, as the board sends them; and what of it could not be read, in the board's own
 * words ('time off', 'crew roster', 'part of the crew roster', 'the
 * off-scheduler list'). The same readers as buildBoard, so a rule never
 * disagrees with what the page was shown.
 */
async function readBookingFacts(sql, companyCode, todayStr) {
  const unreadable = [];
  const [roster, timeOff] = await Promise.all([
    readEmployees(sql, companyCode, unreadable),
    readTimeOff(sql, companyCode, todayStr, unreadable),
  ]);
  foldLoginTimeOff(timeOff, roster);
  return { timeOff, people: roster.list, offScheduler: roster.offScheduler, unreadable };
}

/**
 * Build the whole board. Lifted out of the handler when api/ai/mathis.js became
 * a second caller: the assistant has to say what the Scheduler page says about
 * who is behind and who is double-booked, and the only way to guarantee that is
 * to run the same function rather than a second reading of the same blobs.
 */
async function buildBoard(sql, companyCode, todayStr, haulsFrom) {
  const unreadable = [];
  const [roster, equipment, timeOff, dustEes, trucking, ...divisionProjects] = await Promise.all([
    readEmployees(sql, companyCode, unreadable),
    readEquipment(sql, companyCode, unreadable),
    readTimeOff(sql, companyCode, todayStr, unreadable),
    readDustAndEes(sql, companyCode, unreadable),
    readTruckingBoards(sql, companyCode, haulsFrom && haulsFrom > todayStr ? haulsFrom : todayStr, unreadable),
    ...SOURCE_DIVISIONS.map(s => readProjects(sql, companyCode, s.prefix, s.index,
      () => noteUnreadable(unreadable, s.division + ' job list'))),
  ]);

  const jobs = [];
  const plannedAssignments = [];
  let excludedJobs = 0;

  // The jobs the board draws, first: their daily entries are read for them
  // alone, in one statement, one row per sub code (readDailyAgg; two more
  // while some record still carries rows).
  const onBoard = [];
  SOURCE_DIVISIONS.forEach((src, i) => {
    (divisionProjects[i] || []).forEach(proj => {
      const name = (proj['project-name'] || proj.name || '').trim();
      if (!name) return;
      const status = (proj.status || '').trim();
      if (status && !ACTIVE_PROJECT_STATUSES.includes(status)) return;
      // Hidden on purpose from its division dashboard. Counted, not silent, so
      // the board can say why a job a PM expects to see is not on it.
      if (projExcludedFromScheduler(proj)) { excludedJobs++; return; }
      onBoard.push({ src, proj, name, status, division: src.division, id: String(proj.id || '') });
    });
  });
  const dailyAgg = await readDailyAgg(sql, companyCode, onBoard, unreadable);

  onBoard.forEach(({ src, proj, name, status, id }) => {
    const deadline = proj['end-date'] || null;
    const ppSchedule = (proj.ppSchedule && typeof proj.ppSchedule === 'object') ? proj.ppSchedule : {};
    const agg = dailyAgg.get(jobKey(src.division, id)) || {};

    const subCodes = (proj.bidItems || []).map(bi => {
      const k = (bi.cost_code || '') + '||' + (bi.sub_code || '');
      return buildSubCode(bi, agg[k] || null, ppSchedule[k] || null, deadline, todayStr);
    });

    const jobMeta = { division: src.division, id, name };
    plannedAssignments.push(...plannedAssignmentsFromSchedule(ppSchedule, todayStr, jobMeta));

    // Names seen on this job's daily rows are NOT folded into the roster.
    // Doing that put people in the Scheduler that nobody could find in
    // Manage — a name off an old daily row, a typo, somebody long gone —
    // and there was no way to tell them from the real roster. The roster is
    // the roster; the board flags anyone booked who has fallen off it.

    jobs.push({
      division: src.division, id, name,
      jobNumber: String(proj['job-number'] || proj.job_number || '').trim(),
      status: status || 'Active', deadline, subCodes,
      bidValue: subCodes.reduce((s, c) => s + (c.bidValue || 0), 0),
    });
  });

  // Dust, EES and trucking rows join the project jobs. They carry no sub-codes,
  // so nothing downstream tries to pace them.
  jobs.push(...dustEes.dust, ...dustEes.ees, ...trucking.jobs);

  const equipOut = equipment.filter(Boolean).slice().sort((a, b) => a.localeCompare(b));
  const employees = roster.list;
  employees.sort((a, b) => a.name.localeCompare(b.name));
  jobs.sort((a, b) => a.name.localeCompare(b.name));

  // Time off is filed under a login as often as under a name — an entry with no
  // employee on it is keyed by whoever sent it — so a login brings its days off
  // to the person it is, or the board would offer Aaron Todd on the day
  // "toddaaron" asked for. EVERY login, not only the ones folded into the crew
  // list: most field logins have no row of their own (only a Supervisor or
  // Driver flag makes one), and reading only those left a laborer's approved
  // vacation invisible here while Payroll showed it. Where both have the day,
  // an approved one wins over a request. The login's own entry stays, for any
  // booking still made under that name.
  foldLoginTimeOff(timeOff, roster);

  return {
    today: todayStr,
    employees,
    // On the roster, and kept off the Scheduler by an admin: never offered, and
    // named where they are already booked. Same shape as `employees`.
    offScheduler: roster.offScheduler,
    // Each login folded into a person, login → that person's name; and the
    // logins left in `employees` as they were, because nobody or more than one
    // person answered to them. Which of the pairs an admin made, the logins an
    // admin said are nobody on the crew, and what each login's name alone would
    // give. See readEmployees.
    loginNames: roster.loginNames,
    unmatchedLogins: roster.unmatchedLogins,
    manualLogins: roster.manualLogins,
    offCrewLogins: roster.offCrewLogins,
    loginGuesses: roster.loginGuesses,
    equipment: equipOut,
    jobs,
    plannedAssignments,
    timeOff,
    excludedJobs,
    // What trucking.html has already dispatched. Held apart from the
    // scheduler's own assignments so the board can draw it without it being
    // mistaken for something this board owns.
    truckingAssignments: trucking.assignments,
    // Every division the board draws — what the division filter offers.
    sourceDivisions: SOURCE_DIVISIONS.map(s => s.division).concat(['dust', 'ees', 'trucking']),
    // … and which of them run PROJECTS: bid items, a quantity to chase, a pace
    // to keep. Dust, EES and trucking rows are places to send a man, not work
    // with a pace, and anything counting or pacing jobs has to be able to tell
    // the two apart. (api/lib/mathis-digests.js counts active jobs off this;
    // without it, adding the rest of the company turned a customer list into a
    // project count.)
    projectDivisions: SOURCE_DIVISIONS.map(s => s.division),
    // What could not be read this time: 'crew roster', 'part of the crew
    // roster', 'the off-scheduler list', 'equipment roster', 'part of the
    // equipment roster', 'time off', 'dust and EES jobs', 'Trucking board',
    // 'Trucking labor board', 'trucking customers', '<division> job list',
    // 'daily entries', 'part of the daily entries' (readDailyAgg).
    // Each of those parts is drawn empty (or as far as it was read) above so
    // the page still works; this says the emptiness is a failed read, not a
    // fact (api/lib/mathis-digests.js turns the counts it feeds to unknown).
    unreadable,
  };
}

// What the page is sent of a job's bid: no dollars, which no Scheduler page
// shows. The page uses a sub code's bidValue only to weigh it against the
// job's other sub codes for "% complete" (weightedPct, dispatchJobSummary),
// so each is sent as its share of the job's bid, and the job's as 1 (0 with
// no bid): every page build draws the same percentages. buildBoard keeps the
// dollars for the assistant's digest, which reads them itself.
function bidShares(jobs) {
  return (Array.isArray(jobs) ? jobs : []).map(j => {
    if (!j || !Array.isArray(j.subCodes)) return j;
    const total = j.subCodes.reduce((t, c) => t + (Number(c && c.bidValue) || 0), 0);
    return Object.assign({}, j, {
      bidValue: total > 0 ? 1 : 0,
      subCodes: j.subCodes.map(c => (c && typeof c === 'object' ? Object.assign({}, c, { bidValue: total > 0 ? (Number(c.bidValue) || 0) / total : 0 }) : c)),
    });
  });
}

// The bookings and crews deleted in the last 30 days and the site times and
// notes cleared one at a time in the last 48 hours (scheduler-entries.js
// readGone). A failed read leaves them out, as every read of the board fails
// soft, and says so: the page then replays as it always has, and the save's
// merge still sets aside what was deleted.
async function readGoneLists(sql, companyCode, unreadable) {
  try {
    return await require('../lib/scheduler-entries').readGone(sql, companyCode);
  } catch (err) {
    console.warn('[scheduler/board] deleted bookings read failed:', err.message);
    noteUnreadable(unreadable, 'deleted bookings');
    return {};
  }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const payload = await requireAuth(req, res);
  if (!payload) return;
  // As the page lets in (scheduler.html): a platform admin or a Scheduler
  // entry in the role map, never an older account's division list alone.
  if (!mapOnlyHeld(payload, 'scheduler')) {
    return res.status(403).json({ error: 'Scheduler access required' });
  }

  const todayStr = (typeof req.query.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.today))
    ? req.query.today : new Date().toISOString().slice(0, 10);
  // Trucking's hauls never from earlier than the day before the office's day
  // (a page one zone behind New York asks with its own today), whatever day
  // is asked: a page is never handed a past haul to send back.
  const haulsFrom = new Date(Date.parse(todayIn('America/New_York', new Date(Date.now())) + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  const sql = neon(process.env.DATABASE_URL);
  const companyCode = payload.companyCode;

  try {
    const board = await buildBoard(sql, companyCode, todayStr, haulsFrom);
    // What was deleted, for the page's replay of its unsaved cache. Read here,
    // not in buildBoard, which the assistant's digest also runs.
    const gone = await readGoneLists(sql, companyCode, board.unreadable);
    return res.json({ generatedAt: new Date().toISOString(), ...board, jobs: bidShares(board.jobs), ...gone });
  } catch (err) {
    console.error('[scheduler/board]', err.message);
    return res.status(500).json({ error: 'Failed to build schedule board', detail: err.message });
  }
};

module.exports.buildBoard = buildBoard;
// Exported for scripts/test-sched-board-daily-sql.js: the board's reading of
// the jobs' daily entries, run on its own with a small cap.
module.exports.readDailyAgg = readDailyAgg;
// Exported for scripts/test-sched-trucking.js, which runs both against a fake
// sql rather than grepping this file for the right-looking strings.
module.exports.readDustAndEes = readDustAndEes;
module.exports.readTruckingBoards = readTruckingBoards;
module.exports.schedStatus = schedStatus;
// Exported for scripts/test-sched-time-off.js, which checks this copy of the
// full-day rule against api/lib/payroll-metrics.js's.
module.exports.offShape = offShape;
module.exports.FULL_DAY_HOURS = FULL_DAY_HOURS;
// The booking rules' facts, for api/lib/scheduler-entries.js.
module.exports.readBookingFacts = readBookingFacts;
module.exports.bidShares = bidShares;
module.exports.foldLoginTimeOff = foldLoginTimeOff;
