'use strict';
/* Mathis data — planning: the Construction Schedule, the Scheduler board and
 * the CRM.
 *
 * Each dataset reads what one page shows, the way that page reads it, and is
 * gated the way that page is gated:
 *
 *   schedule_tasks         each listed job's Construction Schedule (Turf,
 *                          Kiewit Pinetree, Kiewit Mansio — Paving keeps
 *                          none). Every level the division page has sees it:
 *                          level1 and level2 through the Job Summary Report on
 *                          the Project Dashboard, level2 and up and Turf's
 *                          sales login on the Construction Schedule tab.
 *   scheduler_assignments  the company Scheduler board: who and what is booked
 *                          on which job on which day, the scheduler's own
 *                          bookings and the trucking hauls the board reads
 *                          through from dispatch.
 *   scheduler_time_off     the days off the same board shows, from today on.
 *   crm_opportunities      the Turf and Paving CRMs — pipeline, contacts,
 *   crm_companies          companies and schools, and Turf's Fields list. The
 *   crm_people             CRM tab is shown to sales, level 3 and admin, and
 *   crm_fields             hidden from level 1 and level 2 (visibleTabs).
 *
 * Every read is ONE fixed, parameterised query whose keys are built here from
 * the company code and server-side lists — never from anything the model sent.
 * A read that fails throws (the engine answers "could not be read"); a blob
 * that is there but is not the shape the page saves is named in `unreadable`;
 * a blob that is simply not there is a page with nothing on it yet.
 */

const engine = require('./engine');
const ctx = require('../mathis-context');
const jobsData = require('./jobs');
const report = require('../../executive/report');
const schedBoard = require('../../scheduler/board');

const divisionLabel = jobsData.divisionLabel;

// Swapped out by scripts/test-mathis-data-planning.js, never at run time.
// Today is the office's day, as the Scheduler's own date is: at 8:30 pm
// Eastern it is still today there, though UTC has moved on.
const deps = {
  today: () => engine.officeToday(),
};

const str = v => (v == null ? '' : String(v)).trim();
const orNull = v => str(v) || null;

/** A stored JSON value; a JSON string is parsed, anything unparseable is undefined. */
function jsonOf(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return undefined; }
}

/** One query for a set of company-scoped keys: Map(bare key → stored value). */
async function readKeys(c, bareKeys) {
  const out = new Map();
  if (!bareKeys.length) return out;
  const prefix = `${c.companyCode}:`;
  const keys = bareKeys.map(k => prefix + k);
  const rows = await c.sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
  for (const r of rows || []) {
    if (r && typeof r.key === 'string' && r.key.startsWith(prefix)) out.set(r.key.slice(prefix.length), r.value);
  }
  return out;
}

const UNREADABLE_LIMIT = 'If `unreadable` is not empty, what it names was there but could not be read, and its rows are NOT in these figures. Say which, and never report it as having nothing.';

// ── schedule_tasks ────────────────────────────────────────────────────────

// Where each division keeps a job's Construction Schedule — the pages' _csKey,
// taken from the Executive report's list so the two cannot drift. Paving's is
// null: it keeps none.
const CS_PREFIX = new Map(report.TIER_DIVISIONS.filter(d => d.cs).map(d => [d.key, d.cs]));
const CS_DIVISIONS = [...CS_PREFIX.keys()];

const DAY_MS = 86400000;

/** The page's _csParseDate, as a calendar day: YYYY-MM-DD or M/D/YY(YY). */
function csDayMs(s) {
  const t = str(s);
  if (!t) return null;
  let y, m, d;
  let hit = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (hit) { y = +hit[1]; m = +hit[2]; d = +hit[3]; }
  else {
    hit = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(t);
    if (!hit) return null;
    y = +hit[3]; if (y < 100) y += 2000;
    m = +hit[1]; d = +hit[2];
  }
  // Rolled over the way the page's new Date(y, m - 1, d) rolls it.
  const ms = Date.UTC(y, m - 1, d);
  return Number.isFinite(ms) ? ms : null;
}
const isoOf = ms => (ms == null ? null : new Date(ms).toISOString().slice(0, 10));

/** _csCalcDuration: calendar days end − start, null when either is missing or end is first. */
function csCalcDuration(start, end) {
  const a = csDayMs(start), b = csDayMs(end);
  if (a == null || b == null) return null;
  const days = Math.round((b - a) / DAY_MS);
  return days >= 0 ? days : null;
}

/** _csRowDuration: from the dates when both are set, else the PM's estimate. */
function csRowDuration(r) {
  const d = csCalcDuration(r.start, r.end);
  if (d != null) return d;
  if (csDayMs(r.start) != null && csDayMs(r.end) != null) return null;   // end before start
  const est = parseFloat(r.duration);
  return Number.isFinite(est) && est >= 0 ? est : null;
}

const csPct = r => Math.min(100, Math.max(0, parseFloat(r.pct) || 0));

/** _csSchedLabel — how a task's time is applied to the schedule. */
function csTiming(r, rows) {
  const v = r && r.sched;
  if (v === 'ongoing') return 'Ongoing';
  if (v !== 'par') return 'In sequence';
  const ref = r.schedRef
    ? rows.find(x => x && x.kind === 'task' && x.id === r.schedRef && x.id !== r.id)
    : null;
  if (!ref) return 'Same time as the task above';
  return `Same time as ${str(ref.subcode) || str(ref.code) || str(ref.description) || 'Untitled task'}`;
}

/** One job's schedule as rows: tasks and milestones, dividers as their section. */
function scheduleRows(data, base) {
  const rows = data.rows.filter(r => r && typeof r === 'object');
  const nameOf = id => {
    const t = rows.find(x => x.id === id);
    return t ? (str(t.description) || 'task') : '';
  };
  const out = [];
  let section = null;
  for (const r of rows) {
    if (r.kind === 'divider') { section = str(r.description) || null; continue; }
    if (r.kind !== 'task' && r.kind !== 'milestone') continue;
    const task = r.kind === 'task';
    const depends = (Array.isArray(r.deps) ? r.deps : []).map(nameOf).filter(Boolean).join(', ');
    // _csComputeOverall's weight: the task's span in days, never under one.
    const d = csCalcDuration(r.start, r.end);
    const weight = task ? Math.max(1, d != null ? d : (parseFloat(r.duration) || 1)) : null;
    const pct = task ? csPct(r) : null;
    out.push({
      ...base,
      section,
      row_type: task ? 'task' : 'milestone',
      task: orNull(r.description) || (task ? null : 'Milestone'),
      cost_code: orNull(r.code),
      sub_code: orNull(r.subcode),
      deliverable: orNull(r.deliverable),
      status: orNull(r.status),
      priority: task ? orNull(r.priority) : null,
      // The pages' completion test (_csCompletionSet): Complete, or 100%.
      complete: r.status === 'Complete' || (task && (parseFloat(r.pct) || 0) >= 100),
      start_date: isoOf(csDayMs(r.start)),
      end_date: task ? isoOf(csDayMs(r.end)) : null,
      duration_days: task ? csRowDuration(r) : null,
      percent_complete: pct,
      timing: task ? csTiming(r, rows) : null,
      off_field: !!r.offField,
      depends_on: depends || null,
      weight_days: weight,
      weighted_pct: task ? weight * pct : null,
    });
  }
  return out;
}

const scheduleTasks = {
  key: 'schedule_tasks',
  label: 'Construction Schedule tasks',
  about: 'every task and milestone on each listed job\'s Construction Schedule, in the divisions that keep one: task, cost and sub code, deliverable, status, priority, start and end dates, duration, % complete, timing, off-field flag and what it depends on',
  divisions: CS_DIVISIONS,
  divisionLabel,
  minTier: 'sales',
  // The Construction Schedule tab (Turf's sales login; level 2 on Kiewit),
  // and the Job Summary Report on the Project Dashboard (level 1 and up).
  tabs: ['construction', 'info'],
  dateField: 'start_date',
  fields: {
    division:     { type: 'text', need: 'sales', label: 'Division' },
    job:          { type: 'text', need: 'sales', label: 'Job', jobName: true },
    job_number:   { type: 'text', need: 'sales', label: 'Job #' },
    job_status:   { type: 'text', need: 'sales', label: 'Job status' },
    section:      { type: 'text', need: 'sales', label: 'Section' },
    row_type:     { type: 'text', need: 'sales', label: 'Task or milestone' },
    task:         { type: 'text', need: 'sales', label: 'Task' },
    cost_code:    { type: 'text', need: 'sales', label: 'Code' },
    sub_code:     { type: 'text', need: 'sales', label: 'Sub code' },
    deliverable:  { type: 'text', need: 'sales', label: 'Deliverable' },
    status:       { type: 'text', need: 'sales', label: 'Status' },
    priority:     { type: 'text', need: 'sales', label: 'Priority' },
    complete:     { type: 'bool', need: 'sales', label: 'Complete' },
    start_date:   { type: 'date', need: 'sales', label: 'Start' },
    end_date:     { type: 'date', need: 'sales', label: 'End' },
    duration_days: { type: 'number', need: 'sales', label: 'Duration (days)' },
    percent_complete: { type: 'number', need: 'sales', label: '% done',
      noSum: 'percent_complete is one task\'s own % done, so the percents of different tasks do not add. A job\'s Overall % Done is metric ratio weighted_pct per weight_days (grouped by job); avg is only the plain average of the tasks\' percents, which is not the page\'s figure.' },
    timing:       { type: 'text', need: 'sales', label: 'Timing' },
    off_field:    { type: 'bool', need: 'sales', label: 'Off-field' },
    depends_on:   { type: 'text', need: 'sales', label: 'Depends on' },
    weight_days:  { type: 'number', need: 'sales', label: 'Weight (days)' },
    weighted_pct: { type: 'number', need: 'sales', label: '% done × days',
      additive: 'weighted_pct is a task\'s % done times its weight in days, made to be added up: its sum over a job, divided by the sum of weight_days, is the page\'s Overall % Done (metric ratio weighted_pct per weight_days).' },
  },
  defaultColumns: ['division', 'job', 'task', 'cost_code', 'sub_code', 'status', 'start_date', 'end_date', 'percent_complete', 'depends_on'],
  limits: [
    'This is each job\'s Construction Schedule as its PM typed it: the PLAN. Status, % done and the dates are entered by hand, not worked out from daily entries, so a task can read 0% on a code that has work booked against it. For work actually put in place, use daily_entries.',
    'A job with no rows here has no Construction Schedule saved — and some divisions keep none at all. That is a schedule never built, not one that could not be read; a schedule that could not be read is named in `unreadable`.',
    'The page\'s Overall % Done for a job is weighted by each task\'s length: group by job and use metric ratio of weighted_pct per weight_days. A plain average of percent_complete is NOT the page\'s figure. Milestones carry no weight and no %.',
    'complete is the pages\' own test — status Complete or 100% — and it is what settles a bid line at its actual cost in the projections. A sub code counts as complete for that only when EVERY task carrying it is complete.',
    'date_from/date_to select tasks by when they START. For what should FINISH in a period, filter end_date with between instead. A milestone has one date (start_date) and no end, duration or %; one with no date sits at the end of the work above it on the chart and has no date here.',
    'duration_days is calendar days from start to end when both are set, else the PM\'s estimate; null when the end is before the start. timing: "In sequence" work adds to the schedule\'s length, "Same time as …" runs beside another task, "Ongoing" (travel, supervision) spans the job and never adds days. off_field work (landscaping, sidewalks) may finish past the field deadline.',
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const { lists, unreadable } = await jobsData.readJobLists(c, scope.divisions);
    const want = [];   // { d, p, key }
    for (const d of scope.divisions) {
      const prefix = CS_PREFIX.get(d);
      if (!prefix) continue;
      for (const p of lists.get(d) || []) want.push({ d, p, key: `${prefix}${p.id}` });
    }
    // Every listed job, for the engine's job-name check.
    const jobNames = jobsData.listedNames(lists);
    if (!want.length) return { rows: [], unreadable, jobNames };

    // One read for every job's schedule. A failure throws: the engine says the
    // schedules could not be read, never that there are none.
    const saved = await readKeys(c, want.map(w => w.key));

    const rows = [];
    for (const { d, p, key } of want) {
      if (!saved.has(key)) continue;                     // never built
      const raw = saved.get(key);
      if (raw == null) continue;                         // saved empty
      const data = jsonOf(raw);
      if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.rows)) {
        rows.push(...scheduleRows(data, {
          division: d,
          job: report.projName(p),
          job_number: report.projJob(p) || null,
          job_status: report.projStatus(p) || null,
        }));
      } else {
        // There, and not what the page saves. Not "no schedule". The job's
        // name is whatever a colleague typed: made safe and capped here.
        unreadable.push(`${divisionLabel(d)} — ${ctx.safeText(report.projName(p))}`);
      }
    }
    return { rows, unreadable, jobNames };
  },
};

// ── The Scheduler board ───────────────────────────────────────────────────

// The board is the Scheduler division's: board.js serves it to anyone holding
// that division (hasDivisionAccess(payload, 'scheduler')), scheduler.html opens
// for the same and draws everything it has at every level.
const schedulerAccess = authz => engine.tierIn(authz, 'scheduler');

const ASSIGN_KEY = 'fct_scheduler_assignments';
// The trucking dispatch boards the Scheduler reads through (board.js
// TRUCKING_BOARDS), with the suffix it puts on a labor board's job name.
const TRUCKING_BOARDS = [
  { key: 'fct_trucking_schedule',       source: 'Trucking dispatch',       suffix: '' },
  { key: 'fct_trucking_labor_schedule', source: 'Trucking labor dispatch', suffix: ' (labor)' },
];
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
const assignmentsOf = v => (v && typeof v === 'object' && !Array.isArray(v)
  && v.assignments && typeof v.assignments === 'object' && !Array.isArray(v.assignments)) ? v.assignments : null;

const schedulerAssignments = {
  key: 'scheduler_assignments',
  label: 'Scheduler bookings',
  about: 'the company Scheduler board: every person and machine booked on a job on a day — the jobs of every division it schedules, other work, and the hauls the board reads through from dispatch — with the cost code, half-day flag, the operator on a machine, and whether that resource is double-booked that day',
  access: schedulerAccess,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:          { type: 'date', label: 'Date' },
    resource:      { type: 'text', label: 'Who / what' },
    resource_type: { type: 'text', label: 'Person or equipment' },
    operator:      { type: 'text', label: 'Operator' },
    division:      { type: 'text', label: 'Division of the work' },
    home_division: { type: 'text', label: 'Other work belongs to' },
    job:           { type: 'text', label: 'Job', jobName: true },
    cost_code:     { type: 'text', label: 'Cost code' },
    half_day:      { type: 'bool', label: 'Half day' },
    source:        { type: 'text', label: 'Booked on' },
    double_booked: { type: 'bool', label: 'Double-booked' },
  },
  defaultColumns: ['date', 'resource', 'resource_type', 'division', 'job', 'cost_code', 'half_day', 'double_booked', 'source'],
  limits: [
    'One row per booking: a person or a machine on a job on a day. A person on two cost codes of one job is still ONE booking, as the board draws it. To count people on a job, use count_distinct of resource; a count of rows also counts machines.',
    'double_booked is the board\'s own flag: the same resource on two different jobs the same day. It is decided per DAY, not per hour, so a morning on one job and an afternoon on another shows as double-booked — say what it means before calling it a problem. Every haul a driver runs that day counts as one commitment, so several loads are not a double-booking; a haul AND another job is.',
    'Hauls (a source that ends in "dispatch") are read through from the dispatch board that owns them, and only from today on, as the Scheduler shows them. Hauls before today are not here, and neither are their hours, trucks or loads.',
    'division is the division the work belongs to, as the board files it, or other — a site visit or shop day with no project behind it, named by what was typed; home_division says which division that other work was filed under, if any. Group by division to see the board\'s own split rather than assuming one.',
    'This is the plan as it stands, not what was worked: a booking is not hours, and nothing here says the person turned up. For hours, use the daily entries or payroll. Time off is the scheduler_time_off dataset.',
    'job is the name the job carried when it was booked.',
    UNREADABLE_LIMIT,
  ],
  async load(c) {
    const today = deps.today();
    const saved = await readKeys(c, [ASSIGN_KEY, ...TRUCKING_BOARDS.map(b => b.key)]);
    const unreadable = [];
    const byDate = new Map();   // date → rows, own and hauls, for the double-booking test
    const add = (date, row) => { if (!byDate.has(date)) byDate.set(date, []); byDate.get(date).push(row); };

    // The scheduler's own bookings, deduplicated the way the page does
    // (dedupeAssignmentMap) and without any haul it holds a copy of.
    if (saved.has(ASSIGN_KEY) && saved.get(ASSIGN_KEY) != null) {
      const map = assignmentsOf(jsonOf(saved.get(ASSIGN_KEY)));
      if (!map) unreadable.push('the Scheduler board');
      else {
        for (const date of Object.keys(map)) {
          if (!isDay(date) || !Array.isArray(map[date])) continue;
          const seen = new Set();
          for (const a of map[date]) {
            if (!a || typeof a !== 'object' || a.src || !str(a.resource)) continue;
            const k = [a.resource, a.kind, a.op, a.division, a.jobId, a.costCode].map(v => v || '').join('¦');
            if (seen.has(k)) continue;
            seen.add(k);
            add(date, {
              date,
              resource: str(a.resource),
              resource_type: a.kind === 'equip' ? 'equipment' : 'person',
              operator: orNull(a.op),
              division: orNull(a.division),
              home_division: a.division === 'other' ? orNull(a.home) : null,
              job: orNull(a.jobName) || (a.division === 'other' ? 'Other work' : null),
              cost_code: orNull(a.costCode),
              half_day: !!a.half,
              source: 'Scheduler',
              commit: `${a.division || ''}::${a.jobId || ''}`,
            });
          }
        }
      }
    }

    // The hauls, as board.js readTruckingBoards shows them: today on, a driver
    // named, the job the haul's project (else its customer).
    for (const b of TRUCKING_BOARDS) {
      if (!saved.has(b.key) || saved.get(b.key) == null) continue;
      const map = assignmentsOf(jsonOf(saved.get(b.key)));
      if (!map) { unreadable.push(`the ${b.source} board`); continue; }
      for (const date of Object.keys(map)) {
        if (!isDay(date) || date < today || !Array.isArray(map[date])) continue;
        for (const a of map[date]) {
          const driver = str(a && a.driver);
          if (!driver) continue;
          add(date, {
            date,
            resource: driver,
            resource_type: 'person',
            operator: null,
            division: 'trucking',
            home_division: null,
            job: (str(a.project || a.customer) || 'Trucking') + b.suffix,
            cost_code: null,
            half_day: false,
            source: b.source,
            commit: 'trucking¦haul',
          });
        }
      }
    }

    // scheduler.html conflictResourcesOn: one resource, two distinct
    // commitments, one day.
    const rows = [];
    for (const list of byDate.values()) {
      const commits = new Map();
      for (const r of list) {
        if (!commits.has(r.resource)) commits.set(r.resource, new Set());
        commits.get(r.resource).add(r.commit);
      }
      for (const r of list) {
        const { commit, ...row } = r;
        rows.push({ ...row, double_booked: commits.get(r.resource).size > 1 });
      }
    }
    return { rows, unreadable };
  },
};

// Days before today are not kept here at all — not a read that failed. The
// note goes back as `notCovered`, never `unreadable`, so a window that starts
// last week with nobody off from today on is an answer, not an error.
const BEFORE_TODAY = 'days before today (the Scheduler keeps time off from today on; earlier days are not kept here)';

const schedulerTimeOff = {
  key: 'scheduler_time_off',
  label: 'Scheduler time off',
  about: 'the days off the Scheduler board shows, today onward: one row per person per day, approved or still only requested, the kind of leave, its hours and whether it is only part of the day',
  access: schedulerAccess,
  minTier: 'basic',
  dateField: 'date',
  fields: {
    date:          { type: 'date', label: 'Date' },
    person:        { type: 'text', label: 'Person' },
    status:        { type: 'text', label: 'Status' },
    type:          { type: 'text', label: 'Kind of leave' },
    hours:         { type: 'number', label: 'Hours' },
    partial:       { type: 'bool', label: 'Part day' },
    away_all_day:  { type: 'bool', label: 'Away all day' },
  },
  defaultColumns: ['date', 'person', 'status', 'type', 'hours', 'partial', 'away_all_day'],
  limits: [
    'status is "approved" or "requested". A requested day is a form nobody has answered yet — never report it as time the person is taking.',
    'partial is true when the day off leaves part of the day standing (hours says how much): that person IS working that day and IS schedulable, so never describe a part day as being out. away_all_day is true only for an approved day that is not partial. Zero hours is an UNPAID day off — away all day, and a payroll fact, not another kind of absence. A request that gave no hours counts as a full day, as payroll counts it.',
    'Only today onward is here, as the Scheduler shows it. A window reaching back before today says so in `notCovered`: those days are not kept here (not a failed read), so never answer "no time off" for a past date from it — say the Scheduler only keeps time off from today on.',
    'person is the employee the request was filed for or, where it names none, the login that filed it — so one man can appear under both his name and his login. A draft nobody has sent is not here.',
  ],
  async load(c, scope) {
    const today = deps.today();
    const from = scope.from && scope.from > today ? scope.from : today;
    const to = scope.to || null;
    // Days before today were asked for and are not on the board. Named, so a
    // past window is never answered as nobody off.
    const before = (scope.from && scope.from < today) || (to && to < today)
      ? [BEFORE_TODAY] : [];
    // A window wholly before today asks for nothing this record keeps.
    if (to && to < today) {
      throw new engine.QueryError(`The Scheduler keeps time off from today (${today}) on; days before that are not kept here, so this data cannot say who was off from ${scope.from || 'the start'} to ${to}. Tell the user that — never that nobody was off, and never that it could not be read.`);
    }
    if (to && to < from) return { rows: [], unreadable: [], notCovered: before };
    // board.js readTimeOff, with the window as parameters and the date read
    // back as text. A failure throws rather than reading as nobody off.
    const raw = await c.sql`
      SELECT to_char(te.work_date, 'YYYY-MM-DD') AS work_date, te.status, te.time_off_type,
             te.time_off_hours::float8 AS time_off_hours,
             COALESCE(NULLIF(TRIM(e.name), ''), te.username) AS name
        FROM timesheet_entries te
        LEFT JOIN employees e ON e.id = te.employee_id
       WHERE te.company_code = ${c.companyCode}
         AND te.entry_type = 'time_off'
         AND te.status IN ('submitted', 'approved')
         AND te.work_date >= ${from}::date
         AND (${to}::date IS NULL OR te.work_date <= ${to}::date)
    `;
    // One row per person per day, as the board keys them; an approved entry
    // wins over a request for the same day.
    const byKey = new Map();
    for (const r of raw || []) {
      const person = str(r.name);
      const date = str(r.work_date).slice(0, 10);
      if (!person || !isDay(date)) continue;
      const shape = schedBoard.offShape(r);
      const status = r.status === 'approved' ? 'approved' : 'requested';
      const row = {
        date, person, status,
        type: str(r.time_off_type) || 'time off',
        hours: shape.hours,
        partial: shape.partial,
        away_all_day: status === 'approved' && !shape.partial,
      };
      const k = `${person}\u0000${date}`;
      const had = byKey.get(k);
      if (!had || (row.status === 'approved' && had.status !== 'approved')) byKey.set(k, row);
    }
    return { rows: [...byKey.values()], unreadable: [], notCovered: before };
  },
};

// ── The CRM ───────────────────────────────────────────────────────────────

// Turf's CRM is keyed fct_crm_* — no division prefix, so the blob endpoint
// guards it as turf's (divisionForKey → null → turf) — and Paving's is
// fct_paving_crm_*. Kiewit's pages carry the code but no CRM tab, so theirs is
// not read. Paving has no Fields list.
const CRM_KEYS = {
  turf:   { people: 'fct_crm_people', companies: 'fct_crm_companies', opportunities: 'fct_crm_opportunities', fields: 'fct_crm_fields' },
  paving: { people: 'fct_paving_crm_people', companies: 'fct_paving_crm_companies', opportunities: 'fct_paving_crm_opportunities' },
};
const CRM_DIVISIONS = Object.keys(CRM_KEYS);

/**
 * Who sees the CRM tab: the division's sales login, level 3 and admin.
 * tracker.html and paving.html give level1 and level2 a visibleTabs set
 * without 'crm' and give sales one with it; level 3 and admin see every tab
 * (mathis-context.js JOB_PAGE_TABS).
 */
function crmTierIn(authz, division) {
  const t = engine.tierIn(authz, division);
  return t && ctx.tabVisible(authz, division, 'crm') ? t : null;
}

const LIST_NAMES = { people: 'contacts', companies: 'companies', opportunities: 'opportunities', fields: 'Fields list' };

/** The lists one dataset needs, for each allowed division, in one read. */
async function readCrm(c, divisions, lists) {
  const want = [];
  for (const d of divisions) for (const l of lists) if (CRM_KEYS[d] && CRM_KEYS[d][l]) want.push({ d, l, key: CRM_KEYS[d][l] });
  const saved = await readKeys(c, want.map(w => w.key));
  const out = new Map(divisions.map(d => [d, {}]));
  const bad = [];
  for (const { d, l, key } of want) {
    if (!saved.has(key) || saved.get(key) == null) { out.get(d)[l] = []; continue; }
    const v = jsonOf(saved.get(key));
    if (Array.isArray(v)) out.get(d)[l] = v.filter(r => r && typeof r === 'object' && !Array.isArray(r));
    else { out.get(d)[l] = null; bad.push({ d, l }); }
  }
  return { byDivision: out, bad };
}

const crmNum = v => {
  if (v == null || v === '') return null;
  const n = parseFloat(String(v).replace(/[$,%\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const SCHOOL_RE = /school|college|universit|academy|\bhs\b/i;

const CRM_GATE_LIMIT = 'Each division\'s CRM is a separate list; division says which. They are what the reps typed or imported: a blank phone, email or value is "not recorded", not none.';

const crmBase = {
  divisions: CRM_DIVISIONS,
  divisionLabel,
  tierIn: crmTierIn,
  minTier: 'sales',
  tabs: ['crm'],
  // How a held division below crmTierIn is explained (engine heldBelow).
  needWords: 'the sales level, level 3 or admin (the CRM tab is hidden at level 1 and level 2)',
};

const crmOpportunities = {
  ...crmBase,
  key: 'crm_opportunities',
  label: 'CRM opportunities',
  about: 'the sales pipeline in each division CRM this user can read: each opportunity\'s name, company, stage, status, value, win %, weighted value, close date, priority, source, loss reason and (where the CRM keeps them) lead contact and created date',
  dateField: 'close_date',
  fields: {
    division:       { type: 'text', need: 'sales', label: 'CRM' },
    name:           { type: 'text', need: 'sales', label: 'Opportunity' },
    company:        { type: 'text', need: 'sales', label: 'Company' },
    lead_contact:   { type: 'text', need: 'sales', label: 'Lead contact' },
    stage:          { type: 'text', need: 'sales', label: 'Stage' },
    status:         { type: 'text', need: 'sales', label: 'Status' },
    open:           { type: 'bool', need: 'sales', label: 'Open' },
    value:          { type: 'money', need: 'sales', label: 'Value' },
    win_pct:        { type: 'number', need: 'sales', label: 'Win %',
      noSum: 'win_pct is one opportunity\'s chance of winning, and chances do not add. The pipeline\'s weighted value is sum of weighted_value; a value-weighted win % is metric ratio weighted_value per value (×100); avg is only the plain average of the reps\' guesses.' },
    weighted_value: { type: 'money', need: 'sales', label: 'Weighted value' },
    close_date:     { type: 'date', need: 'sales', label: 'Close date' },
    created_date:   { type: 'date', need: 'sales', label: 'Created' },
    priority:       { type: 'text', need: 'sales', label: 'Priority' },
    source:         { type: 'text', need: 'sales', label: 'Source' },
    loss_reason:    { type: 'text', need: 'sales', label: 'Loss reason' },
    tag:            { type: 'text', need: 'sales', label: 'Tag' },
    turf_product:   { type: 'text', need: 'sales', label: 'Turf product' },
    description:    { type: 'text', need: 'sales', label: 'Description' },
  },
  defaultColumns: ['division', 'name', 'company', 'stage', 'status', 'value', 'win_pct', 'close_date', 'lead_contact'],
  limits: [
    'STATUS, not stage, decides open, won and lost — as the CRM dashboard counts them. open is true when status is blank, Open or On Hold, whatever the stage says; won and lost are status Won and Lost. The dashboard\'s Pipeline Value is the sum of value over open opportunities, its Weighted Value the sum of weighted_value over the same, and its win rate Won ÷ (Won + Lost) by status. A stage of "Closed Won" on an opportunity whose status is still Open counts as open there — point it out rather than pick one.',
    'value is what the rep put on the deal, and weighted_value is value × win % (null when either is missing, which the dashboard counts as nothing). Neither is a contract: an opportunity is not a job, and its value must never be added to job contract or revenue figures.',
    'date_from/date_to window on close_date, the EXPECTED close the rep typed — not the day it was won. created_date is kept only by some CRMs, and there only on opportunities made since the page began stamping it; a blank one is unknown, not old. lead_contact (who here owns the relationship) is kept only by some CRMs; a blank is not recorded.',
    CRM_GATE_LIMIT,
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const { byDivision, bad } = await readCrm(c, scope.divisions, ['opportunities']);
    const rows = [];
    for (const d of scope.divisions) {
      for (const o of (byDivision.get(d) || {}).opportunities || []) {
        const status = str(o.status);
        const value = crmNum(o.value);
        const win = crmNum(o.win_pct);
        rows.push({
          division: d,
          name: orNull(o.name),
          company: orNull(o.company),
          lead_contact: orNull(o.lead_contact),
          stage: orNull(o.stage),
          status: status || null,
          // The CRM dashboard's openOpps.
          open: !status || status === 'Open' || status === 'On Hold',
          value,
          win_pct: win,
          weighted_value: value != null && win != null ? value * win / 100 : null,
          close_date: orNull(o.close_date),
          // A stamp (an instant): the office's day it was made, not UTC's.
          created_date: engine.officeDayOf(orNull(o.created_at)),
          priority: orNull(o.priority),
          source: orNull(o.source),
          loss_reason: orNull(o.loss_reason),
          tag: orNull(o.tag),
          turf_product: orNull(o.turf_product),
          description: orNull(o.description),
        });
      }
    }
    return { rows, unreadable: bad.map(b => `${divisionLabel(b.d)} CRM ${LIST_NAMES[b.l]}`) };
  },
};

/** The page's _crmFieldsFor index: a field joins a company by id, else by a company name no other company shares. */
function fieldsByCompany(companies, fields) {
  const norm = v => str(v).toLowerCase();
  const ids = new Set(companies.map(co => co.id));
  const names = new Map(), byId = new Map(), byName = new Map();
  const push = (m, k, f) => { if (!m.has(k)) m.set(k, []); m.get(k).push(f); };
  for (const co of companies) { const n = norm(co.company_name); if (n) names.set(n, (names.get(n) || 0) + 1); }
  for (const f of fields) {
    if (f.company_id && ids.has(f.company_id)) push(byId, f.company_id, f);
    else if (norm(f.company_name)) push(byName, norm(f.company_name), f);
  }
  return co => {
    const n = norm(co.company_name);
    const own = byId.get(co.id) || [];
    const named = n && names.get(n) === 1 ? (byName.get(n) || []) : [];
    return own.concat(named);
  };
}

/** _crmFieldAge's install year: a four-digit year the page would read, else null. */
function installYear(f) {
  const y = parseInt(str(f && f.installed_year).slice(0, 4), 10);
  return Number.isFinite(y) && y >= 1950 && y <= 2200 ? y : null;
}

const crmCompanies = {
  ...crmBase,
  key: 'crm_companies',
  label: 'CRM companies and schools',
  about: 'every company and school in each division CRM this user can read: name, type, whether it is a school, tag, lead contact, phone, email domain, website, town, county, state and ZIP, territory, enrollment, field type and size, turf product, and (where the CRM keeps a Fields list) how many fields it has on the Fields list and the oldest one\'s install year',
  fields: {
    division:        { type: 'text', need: 'sales', label: 'CRM' },
    company:         { type: 'text', need: 'sales', label: 'Company' },
    contact_type:    { type: 'text', need: 'sales', label: 'Type' },
    is_school:       { type: 'bool', need: 'sales', label: 'School' },
    tag:             { type: 'text', need: 'sales', label: 'Tag' },
    lead_contact:    { type: 'text', need: 'sales', label: 'Lead contact' },
    work_phone:      { type: 'text', need: 'sales', label: 'Phone' },
    email_domain:    { type: 'text', need: 'sales', label: 'Email domain' },
    work_website:    { type: 'text', need: 'sales', label: 'Website' },
    city:            { type: 'text', need: 'sales', label: 'City' },
    county:          { type: 'text', need: 'sales', label: 'County' },
    state:           { type: 'text', need: 'sales', label: 'State' },
    zip:             { type: 'text', need: 'sales', label: 'ZIP' },
    sector:          { type: 'text', need: 'sales', label: 'Public / private' },
    athletics_level: { type: 'text', need: 'sales', label: 'Athletics' },
    enrollment:      { type: 'number', need: 'sales', label: 'Enrollment' },
    territory:       { type: 'text', need: 'sales', label: 'Territory' },
    miles_to_line:   { type: 'number', need: 'sales', label: 'Miles to territory line' },
    field_type:      { type: 'text', need: 'sales', label: 'Field type' },
    field_size:      { type: 'text', need: 'sales', label: 'Field size' },
    turf_product:    { type: 'text', need: 'sales', label: 'Turf product' },
    personal_interest: { type: 'text', need: 'sales', label: 'Personal interest' },
    notes:           { type: 'text', need: 'sales', label: 'Notes' },
    field_count:     { type: 'number', need: 'sales', label: 'Fields on file' },
    oldest_field_year: { type: 'number', need: 'sales', label: 'Oldest field installed' },
  },
  defaultColumns: ['division', 'company', 'contact_type', 'city', 'state', 'work_phone', 'tag', 'lead_contact', 'field_count'],
  limits: [
    'is_school is how a CRM with a Schools tab splits its Companies and Schools tabs: a type that names a school, college, university or academy. A CRM with no Schools tab leaves it null — not recorded, not "not a school".',
    'field_count and oldest_field_year come from the CRM\'s Fields list where it keeps one, each field joined to its company by id or by a company name no other company shares, as the page joins them. A company with no fields on file is 0 and null: not recorded, not "has no field". A CRM that keeps no Fields list has both null.',
    'field_type and field_size on the company row are the older company-level note; the Fields list is where each field is kept now.',
    CRM_GATE_LIMIT,
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const { byDivision, bad } = await readCrm(c, scope.divisions, ['companies', 'fields']);
    const rows = [];
    for (const d of scope.divisions) {
      const got = byDivision.get(d) || {};
      const companies = got.companies || [];
      const hasFields = Boolean(CRM_KEYS[d] && CRM_KEYS[d].fields);
      const fieldsOf = hasFields && got.fields ? fieldsByCompany(companies, got.fields) : null;
      for (const co of companies) {
        const mine = fieldsOf ? fieldsOf(co) : null;
        const years = mine ? mine.map(installYear).filter(y => y != null) : [];
        rows.push({
          division: d,
          company: orNull(co.company_name),
          contact_type: orNull(co.contact_type),
          is_school: d === 'turf' ? SCHOOL_RE.test(str(co.contact_type)) : null,
          tag: orNull(co.tag),
          lead_contact: orNull(co.lead_contact),
          work_phone: orNull(co.work_phone),
          email_domain: orNull(co.email_domain),
          work_website: orNull(co.work_website),
          city: orNull(co.city),
          county: orNull(co.county),
          state: orNull(co.state),
          zip: orNull(co.zip),
          sector: orNull(co.sector),
          athletics_level: orNull(co.athletics_level),
          enrollment: crmNum(co.enrollment),
          territory: orNull(co.territory),
          miles_to_line: crmNum(co.miles_to_line),
          field_type: orNull(co.field_type),
          field_size: orNull(co.field_size),
          turf_product: orNull(co.turf_product),
          personal_interest: orNull(co.personal_interest),
          notes: orNull(co.notes),
          // Unknown when the Fields list could not be read, never 0.
          field_count: mine ? mine.length : null,
          oldest_field_year: years.length ? Math.min(...years) : null,
        });
      }
    }
    return { rows, unreadable: bad.map(b => `${divisionLabel(b.d)} CRM ${LIST_NAMES[b.l]}`) };
  },
};

const crmPeople = {
  ...crmBase,
  key: 'crm_people',
  label: 'CRM contacts',
  about: 'every contact in each division CRM this user can read: name, company, title, type, tag, lead contact, work email and phone, website, town, state and ZIP, turf product, personal interest and description',
  fields: {
    division:     { type: 'text', need: 'sales', label: 'CRM' },
    name:         { type: 'text', need: 'sales', label: 'Name' },
    company:      { type: 'text', need: 'sales', label: 'Company' },
    title:        { type: 'text', need: 'sales', label: 'Title' },
    contact_type: { type: 'text', need: 'sales', label: 'Type' },
    tag:          { type: 'text', need: 'sales', label: 'Tag' },
    lead_contact: { type: 'text', need: 'sales', label: 'Lead contact' },
    work_email:   { type: 'text', need: 'sales', label: 'Work email' },
    work_phone:   { type: 'text', need: 'sales', label: 'Work phone' },
    work_website: { type: 'text', need: 'sales', label: 'Website' },
    city:         { type: 'text', need: 'sales', label: 'City' },
    state:        { type: 'text', need: 'sales', label: 'State' },
    zip:          { type: 'text', need: 'sales', label: 'ZIP' },
    turf_product: { type: 'text', need: 'sales', label: 'Turf product' },
    personal_interest: { type: 'text', need: 'sales', label: 'Personal interest' },
    description:  { type: 'text', need: 'sales', label: 'Description' },
  },
  defaultColumns: ['division', 'name', 'company', 'title', 'work_email', 'work_phone', 'tag', 'lead_contact'],
  limits: [
    'company is the name typed on the contact, which may not match a crm_companies row word for word.',
    'lead_contact is who here owns the relationship; it is kept only by some CRMs, and a blank is not recorded.',
    CRM_GATE_LIMIT,
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const { byDivision, bad } = await readCrm(c, scope.divisions, ['people']);
    const rows = [];
    for (const d of scope.divisions) {
      for (const p of (byDivision.get(d) || {}).people || []) {
        rows.push({
          division: d,
          name: orNull(p.name),
          company: orNull(p.company),
          title: orNull(p.title),
          contact_type: orNull(p.contact_type),
          tag: orNull(p.tag),
          lead_contact: orNull(p.lead_contact),
          work_email: orNull(p.work_email),
          work_phone: orNull(p.work_phone),
          work_website: orNull(p.work_website),
          city: orNull(p.city),
          state: orNull(p.state),
          zip: orNull(p.zip),
          turf_product: orNull(p.turf_product),
          personal_interest: orNull(p.personal_interest),
          description: orNull(p.description),
        });
      }
    }
    return { rows, unreadable: bad.map(b => `${divisionLabel(b.d)} CRM ${LIST_NAMES[b.l]}`) };
  },
};

// The Fields tab's age buckets (_CRM_AGE_BUCKETS).
const AGE_BUCKETS = [
  { label: 'Maintenance', min: 0, max: 3 },
  { label: 'Maintenance / Replacement', min: 4, max: 7 },
  { label: 'Replacement', min: 8, max: Infinity },
];

const crmFields = {
  ...crmBase,
  divisions: ['turf'],
  key: 'crm_fields',
  label: 'CRM fields',
  about: 'Turf\'s CRM Fields list: each playing field we know of, the company or school it belongs to, its type and size, the year it was installed, its age and the page\'s age bucket (Maintenance, Maintenance / Replacement, Replacement), turf product and notes',
  fields: {
    division:       { type: 'text', need: 'sales', label: 'CRM' },
    company:        { type: 'text', need: 'sales', label: 'Company' },
    field_name:     { type: 'text', need: 'sales', label: 'Field' },
    field_type:     { type: 'text', need: 'sales', label: 'Field type' },
    field_size:     { type: 'text', need: 'sales', label: 'Field size' },
    installed_year: { type: 'number', need: 'sales', label: 'Installed' },
    age_years:      { type: 'number', need: 'sales', label: 'Age (years)' },
    age_bucket:     { type: 'text', need: 'sales', label: 'Age bucket' },
    turf_product:   { type: 'text', need: 'sales', label: 'Turf product' },
    notes:          { type: 'text', need: 'sales', label: 'Notes' },
  },
  defaultColumns: ['company', 'field_name', 'field_type', 'installed_year', 'age_years', 'age_bucket', 'turf_product'],
  limits: [
    'age_years is this calendar year minus installed_year, and age_bucket is the Fields tab\'s: Maintenance at 0–3 years, Maintenance / Replacement at 4–7, Replacement at 8 and over. A field with no usable install year has neither — unknown, not new.',
    'company is the CRM company the field is linked to, or the company name typed on the field when it is linked to none.',
    CRM_GATE_LIMIT,
    UNREADABLE_LIMIT,
  ],
  async load(c, scope) {
    const { byDivision, bad } = await readCrm(c, scope.divisions, ['fields', 'companies']);
    const thisYear = Number(deps.today().slice(0, 4));
    const rows = [];
    for (const d of scope.divisions) {
      const got = byDivision.get(d) || {};
      const nameById = new Map((got.companies || []).map(co => [co.id, str(co.company_name)]));
      for (const f of got.fields || []) {
        const y = installYear(f);
        const age = y == null ? null : thisYear - y;
        const bucket = age == null || age < 0 ? null : AGE_BUCKETS.find(b => age >= b.min && age <= b.max);
        rows.push({
          division: d,
          company: (f.company_id && nameById.get(f.company_id)) || orNull(f.company_name),
          field_name: orNull(f.field_name),
          field_type: orNull(f.field_type),
          field_size: orNull(f.field_size),
          installed_year: y,
          age_years: age,
          age_bucket: bucket ? bucket.label : null,
          turf_product: orNull(f.turf_product),
          notes: orNull(f.notes),
        });
      }
    }
    // The companies list only names a linked field's company; the field's own
    // typed name stands in when it cannot be read, so only the Fields list
    // itself is a read that failed.
    return { rows, unreadable: bad.filter(b => b.l === 'fields').map(b => `${divisionLabel(b.d)} CRM ${LIST_NAMES[b.l]}`) };
  },
};

module.exports = {
  datasets: [scheduleTasks, schedulerAssignments, schedulerTimeOff, crmOpportunities, crmCompanies, crmPeople, crmFields],
  CS_DIVISIONS,
  CRM_KEYS,
  crmTierIn,
  csRowDuration,
  _deps: deps,
};
