'use strict';
/**
 * Labor analytics for the whole company: the Executive division's Labor tab
 * (labor-analytics.js draws it, api/labor-analytics.js serves it).
 *
 * Every division that runs jobs has a Labor Analytics tab of its own
 * (tracker.html, paving.html, kiewit-pinetree.html: _buildLaborAgg and
 * renderLaborTable, word for word the same on the three pages). This works
 * out the same figures for every division at once, by its rules, so a
 * division's row here ties to its own tab:
 *
 *   An entry     a daily row that names an employee (with the spaces around
 *                the name taken off) and has labor hours above zero. Its
 *                cost is its hours × its rate.
 *   The jobs     the jobs on the division's job list, as the page loads it:
 *                its index (or the old single list where there is no
 *                index), less archived Turf jobs and deleted jobs. An entry
 *                on any other job is not counted, as the page never loads it.
 *   Avg Rate     the plain average of the entries' rates above zero (not
 *                weighted by hours); Rate Range their least and most.
 *   Days Worked  the dates with an entry; Last Worked the latest.
 *   Top Job      the job class (spaces taken off) with the most hours; the
 *   Class        cost codes are as typed.
 *
 * Where this goes further than the division tab: an employee is one person
 * across divisions when the names match with case and spacing folded (the
 * company's figures and "also worked in"); a job is told apart from another
 * of the same name by its id; a period is a year or any dates, not only all
 * time; and one employee's entries on one job can be read day by day
 * (readEntries).
 */

const report = require('../executive/report');
const { todayIn, TZ } = require('./equipment-metrics');

const ENTRY_LIMIT = 2000;

const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))
  && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round = (n, p) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** p) / 10 ** p);
/** One person across divisions: case and runs of spaces folded. */
const personKey = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();

// The name and the job class as the page reads them: String.prototype.trim,
// which takes off the no-break space and the byte-order mark as well.
const TRIM = `'^[[:space:]\\u00a0\\ufeff]+|[[:space:]\\u00a0\\ufeff]+$'`;
const trimmed = col => `regexp_replace(COALESCE(${col}, ''), ${TRIM}, '', 'g')`;

/**
 * A division's job list as the Executive report's readProjectBlobs reads it
 * (api/executive/report.js) — the index, or the old single list where there
 * is no index at all; a job whose record is not an object (deleted) or is
 * archived left out — but with only the fields shown here taken from each
 * job's record, not the whole record with its bid items. Pinned to that
 * reader by scripts/test-labor-analytics-sql.js.
 */
async function readJobList(sql, co, division) {
  const k = report.PROJECT_KEYS[division];
  const idxRow = await sql`SELECT value FROM app_data WHERE key = ${`${co}:${k.index}`}`;
  const idx = idxRow[0] ? idxRow[0].value : undefined;
  const hasIndex = Array.isArray(idx) || Boolean(idx && Array.isArray(idx.ids));
  const ids = Array.isArray(idx) ? idx : (idx && Array.isArray(idx.ids) ? idx.ids : []);
  if (ids.length) {
    const keys = ids.map(id => `${co}:${k.prefix}${id}`);
    const rows = await sql`
      SELECT key, value->>'id' AS id, value->>'project-name' AS name,
             value->>'job-number' AS job_number_dash, value->>'job_number' AS job_number,
             value->>'status' AS status, (value->'archived' = 'true'::jsonb) AS archived
      FROM app_data WHERE key = ANY(${keys}) AND jsonb_typeof(value) = 'object'`;
    const byKey = new Map(rows.map(r => [r.key, r]));
    return keys.map(key => byKey.get(key)).filter(r => r && r.archived !== true).map(r => ({
      id: r.id, 'project-name': r.name, 'job-number': r.job_number_dash, job_number: r.job_number, status: r.status,
    }));
  }
  if (!hasIndex) {
    const r = await sql`SELECT value FROM app_data WHERE key = ${`${co}:${k.legacy}`}`;
    const v = r[0] ? r[0].value : null;
    return Array.isArray(v) ? v.filter(p => p && typeof p === 'object') : [];
  }
  return [];
}

// The divisions with a Labor Analytics tab, in the Executive report's order
// and with its names; `read` gives a division's job list.
const LABOR_DIVISIONS = report.TIER_DIVISIONS.map(d => ({
  key: d.key, name: d.name, color: d.color, read: (sql, co) => readJobList(sql, co, d.key),
}));

/**
 * The jobs on each division's list (`only`: those divisions): Map division →
 * Map id → { id, name, number, status }. A division whose jobs could not be
 * read is in `failed`.
 */
async function readJobs(sql, co, only) {
  const jobs = new Map();
  const failed = [];
  await Promise.all(LABOR_DIVISIONS.filter(d => !only || only.includes(d.key)).map(async d => {
    try {
      const list = await d.read(sql, co);
      const m = new Map();
      for (const p of list) {
        const id = p && p.id != null ? String(p.id) : '';
        if (!id || m.has(id)) continue;
        m.set(id, { id, name: String(p['project-name'] || '').trim() || id, number: report.projJob(p), status: report.projStatus(p) });
      }
      jobs.set(d.key, m);
    } catch (err) {
      failed.push({ key: d.key, error: err.message });
      jobs.set(d.key, new Map());
    }
  }));
  return { jobs, failed };
}

/** The first year with any labor, for the period picker. */
async function firstYear(sql, co) {
  const r = await sql`
    SELECT EXTRACT(YEAR FROM MIN(date))::int AS y FROM daily_tracking
    WHERE company_code = ${co} AND labor_hours > 0 AND BTRIM(COALESCE(employee, '')) <> ''`;
  return r[0] && r[0].y ? r[0].y : null;
}

// What each grouping set is, by GROUPING(d, emp, job, cc, jc, mo).
const SETS = { 15: 'person', 7: 'job', 11: 'code', 13: 'class', 14: 'month', 31: 'division', 63: 'company' };
const SET = name => Number(Object.keys(SETS).find(k => SETS[k] === name));

// The entries every figure counts (an entry, above: labor hours above zero),
// on the jobs named at `keys` as division|id, in the period at $3 and $4:
// each read's FROM and WHERE, word for word, so no two reads can count
// different entries.
const ENTRIES = keys => `FROM   daily_tracking dt
      WHERE  dt.company_code = $1
        AND  dt.labor_hours > 0
        AND  (dt.division || '|' || dt.project_id) = ANY(${keys}::text[])
        AND  ($3::date IS NULL OR dt.date >= $3::date)
        AND  ($4::date IS NULL OR dt.date <= $4::date)`;
const keysOf = jobs => {
  const keys = [];
  for (const [d, m] of jobs) for (const id of m.keys()) keys.push(`${d}|${id}`);
  return keys;
};

/**
 * Every figure the tab shows, in one read: each division's, each employee's
 * in each division, and each employee's by job, cost code, job class and
 * month. `per`: { from, to } (either may be null: all time).
 */
async function readFigures(sql, co, jobs, per) {
  const keys = keysOf(jobs);
  if (!keys.length) return [];
  return sql(`
    WITH r AS (
      SELECT dt.division AS d,
             ${trimmed('dt.employee')} AS emp,
             dt.project_id AS job,
             COALESCE(dt.cost_code, '') AS cc,
             ${trimmed('dt.job_class')} AS jc,
             TO_CHAR(dt.date, 'YYYY-MM') AS mo,
             dt.date,
             dt.labor_hours::float8 AS h,
             dt.rate::float8 AS rate
      ${ENTRIES('$2')}
    )
    SELECT GROUPING(d, emp, job, cc, jc, mo) AS g, d, emp, job, cc, jc, mo,
           SUM(h) AS hours,
           SUM(h * rate) AS cost,
           COUNT(*) FILTER (WHERE rate > 0)::int AS rate_n,
           SUM(rate) FILTER (WHERE rate > 0) AS rate_sum,
           MIN(rate) FILTER (WHERE rate > 0) AS rate_min,
           MAX(rate) FILTER (WHERE rate > 0) AS rate_max,
           COUNT(DISTINCT date)::int AS days,
           TO_CHAR(MIN(date), 'YYYY-MM-DD') AS first,
           TO_CHAR(MAX(date), 'YYYY-MM-DD') AS last,
           COUNT(DISTINCT d || '|' || job)::int AS jobs,
           COUNT(DISTINCT emp)::int AS people,
           COUNT(DISTINCT LOWER(regexp_replace(emp, '\\s+', ' ', 'g')))::int AS persons
    FROM   r
    WHERE  emp <> ''
    GROUP  BY GROUPING SETS ((d, emp), (d, emp, job), (d, emp, cc), (d, emp, jc), (d, emp, mo), (d), ())`,
  [co, keys, per.from || null, per.to || null]);
}

/**
 * Mathis's labor read of only the jobs a question names
 * (mathis-data/company.js): readFigures' job rows (set 'job') for `jobs`, and
 * each employee's hours in each division over `every` (set 'person': the
 * hours buildReport ranks a division's people by, so they are ranked as the
 * whole read, readFigures over `every`, ranks them). ONE statement, so one
 * snapshot: an entry saved while it runs is in both parts or in neither, and
 * nobody has job rows without their hours. The person rows carry the hours
 * only; no other set is read. `jobs` is a part of `every`.
 */
async function readJobFigures(sql, co, jobs, every, per) {
  const keys = keysOf(jobs);
  if (!keys.length) return [];
  return sql(`
    WITH r AS (
      SELECT dt.division AS d,
             ${trimmed('dt.employee')} AS emp,
             dt.project_id AS job,
             dt.date,
             dt.labor_hours::float8 AS h,
             dt.rate::float8 AS rate
      ${ENTRIES('$2')}
    ),
    e AS (
      SELECT dt.division AS d,
             ${trimmed('dt.employee')} AS emp,
             dt.labor_hours::float8 AS h
      ${ENTRIES('$5')}
    )
    SELECT ${SET('job')} AS g, d, emp, job,
           SUM(h) AS hours,
           SUM(h * rate) AS cost,
           COUNT(*) FILTER (WHERE rate > 0)::int AS rate_n,
           SUM(rate) FILTER (WHERE rate > 0) AS rate_sum,
           MIN(rate) FILTER (WHERE rate > 0) AS rate_min,
           MAX(rate) FILTER (WHERE rate > 0) AS rate_max,
           COUNT(DISTINCT date)::int AS days,
           TO_CHAR(MIN(date), 'YYYY-MM-DD') AS first,
           TO_CHAR(MAX(date), 'YYYY-MM-DD') AS last
    FROM   r
    WHERE  emp <> ''
    GROUP  BY d, emp, job
    UNION ALL
    SELECT ${SET('person')}, d, emp, NULL, SUM(h), NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM   e
    WHERE  emp <> ''
    GROUP  BY d, emp`,
  [co, keys, per.from || null, per.to || null, keysOf(every)]);
}

// To a millionth: past the sums' floating-point noise, short of anything shown.
const P = 6;
const rateOf = r => ({
  avgRate: r.rate_n ? round(num(r.rate_sum) / r.rate_n, P) : null,
  minRate: r.rate_n ? round(num(r.rate_min), P) : null,
  maxRate: r.rate_n ? round(num(r.rate_max), P) : null,
});
// Most hours first; a tie by name, so the order never depends on the read.
const byHours = (a, b) => (b.hours - a.hours) || String(a.name).localeCompare(String(b.name));

/**
 * The report from readFigures' rows: { company, divisions }. Each division
 * has its totals and its employees; each employee their jobs, cost codes,
 * job classes and months, most hours first, and the other divisions they
 * worked in.
 */
function buildReport(rows, jobs, failed) {
  const divs = new Map(LABOR_DIVISIONS.map(d => [d.key, {
    key: d.key, name: d.name, color: d.color, failed: (failed || []).some(f => f.key === d.key),
    hours: 0, cost: 0, avgRate: null, minRate: null, maxRate: null, days: 0, first: null, last: null, jobs: 0, employees: 0,
    people: new Map(),
  }]));
  let company = { hours: 0, cost: 0, days: 0, first: null, last: null, jobs: 0, employees: 0 };
  const person = (d, emp) => {
    const div = divs.get(d);
    if (!div) return null;
    if (!div.people.has(emp)) div.people.set(emp, { name: emp, jobList: [], costCodes: [], jobClasses: [], months: [] });
    return div.people.get(emp);
  };
  for (const r of rows) {
    const set = SETS[r.g];
    const base = { hours: round(num(r.hours), P), cost: round(num(r.cost), P) };
    if (set === 'company') {
      company = Object.assign(base, { days: r.days, first: r.first, last: r.last, jobs: r.jobs, employees: r.persons }, rateOf(r));
    } else if (set === 'division') {
      const div = divs.get(r.d);
      if (div) Object.assign(div, base, { days: r.days, first: r.first, last: r.last, jobs: r.jobs, employees: r.people }, rateOf(r));
    } else if (set === 'person') {
      const p = person(r.d, r.emp);
      if (p) Object.assign(p, base, { days: r.days, first: r.first, last: r.last, jobs: r.jobs }, rateOf(r));
    } else if (set === 'job') {
      const p = person(r.d, r.emp);
      const j = (jobs.get(r.d) || new Map()).get(r.job) || { id: r.job, name: r.job, number: '', status: '' };
      if (p) p.jobList.push(Object.assign({ id: j.id, name: j.name, number: j.number, status: j.status }, base,
        { days: r.days, first: r.first, last: r.last }, rateOf(r)));
    } else if (set === 'code') {
      const p = person(r.d, r.emp);
      if (p && r.cc !== '') p.costCodes.push(Object.assign({ name: r.cc }, base));
    } else if (set === 'class') {
      const p = person(r.d, r.emp);
      if (p && r.jc !== '') p.jobClasses.push(Object.assign({ name: r.jc }, base));
    } else if (set === 'month') {
      const p = person(r.d, r.emp);
      if (p) p.months.push(Object.assign({ month: r.mo }, base));
    }
  }

  // Where each person worked, for "also worked in".
  const where = new Map();
  for (const div of divs.values()) {
    for (const p of div.people.values()) {
      const k = personKey(p.name);
      if (!where.has(k)) where.set(k, []);
      where.get(k).push(div.key);
    }
  }
  const divisions = [...divs.values()].map(div => {
    const people = [...div.people.values()].map(p => {
      p.jobList.sort(byHours);
      p.costCodes.sort(byHours);
      p.jobClasses.sort(byHours);
      p.months.sort((a, b) => b.month.localeCompare(a.month));
      p.topJobClass = p.jobClasses.length ? p.jobClasses[0].name : null;
      p.elsewhere = (where.get(personKey(p.name)) || []).filter(d => d !== div.key);
      return p;
    }).sort(byHours);
    const top = people[0] || null;
    const out = Object.assign({}, div, { people, topEmployee: top ? { name: top.name, hours: top.hours } : null });
    return out;
  });

  // The company's people: one person across divisions.
  const persons = new Map();
  for (const div of divisions) {
    for (const p of div.people) {
      const k = personKey(p.name);
      if (!persons.has(k)) persons.set(k, { name: p.name, hours: 0, cost: 0, divisions: [], jobs: 0, _most: -1 });
      const t = persons.get(k);
      t.hours += p.hours;
      t.cost += p.cost;
      t.jobs += p.jobs;
      t.divisions.push(div.key);
      if (p.hours > t._most) { t._most = p.hours; t.name = p.name; }
    }
  }
  const everyone = [...persons.values()].map(t => ({ name: t.name, hours: round(t.hours, P), cost: round(t.cost, P), jobs: t.jobs, divisions: t.divisions }));
  const pick = f => everyone.slice().sort((a, b) => (f(b) - f(a)) || a.name.localeCompare(b.name))[0] || null;
  company.mostHours = pick(t => t.hours);
  company.highestCost = pick(t => t.cost);
  company.mostJobs = pick(t => t.jobs);
  company.multiDivision = everyone.filter(t => t.divisions.length > 1).length;
  return { company, divisions };
}

/**
 * One employee's entries on one job, day by day, in the period: what the
 * division's Cost Tracking holds for them. `name` is matched as the figures
 * match it (spaces around it taken off).
 */
async function readEntries(sql, co, division, job, name, per) {
  return sql(`
    SELECT TO_CHAR(dt.date, 'YYYY-MM-DD') AS date,
           COALESCE(dt.cost_code, '') AS cost_code, COALESCE(dt.sub_code, '') AS sub_code,
           ${trimmed('dt.job_class')} AS job_class, COALESCE(dt.field_type, '') AS field_type,
           dt.labor_hours::float8 AS hours, dt.rate::float8 AS rate, (dt.labor_hours * dt.rate)::float8 AS cost,
           (dt.timesheet_entry_id IS NOT NULL) AS from_payroll
    FROM   daily_tracking dt
    WHERE  dt.company_code = $1 AND dt.division = $2 AND dt.project_id = $3
      AND  dt.labor_hours > 0
      AND  ${trimmed('dt.employee')} = $4
      AND  ($5::date IS NULL OR dt.date >= $5::date)
      AND  ($6::date IS NULL OR dt.date <= $6::date)
    ORDER  BY dt.date, dt.created_at, dt.id
    LIMIT  ${ENTRY_LIMIT + 1}`,
  [co, division, job, name, per.from || null, per.to || null]);
}

/**
 * The period asked for: `from` and `to` (YYYY-MM-DD, either may be left
 * out), or `year`, or all time. { from, to, label } or { error }.
 */
function periodFrom(q, today) {
  const year = String(q.year || '').trim();
  if (year && year !== 'all') {
    if (!/^\d{4}$/.test(year)) return { error: 'Pick a year.' };
    const y = Number(year);
    const thisYear = Number(today.slice(0, 4));
    if (y < 2000 || y > thisYear + 1) return { error: 'Pick a year from 2000 to next year.' };
    return { key: year, from: `${y}-01-01`, to: `${y}-12-31`, label: y === thisYear ? `${y} to date` : String(y) };
  }
  const from = String(q.from || '').trim(), to = String(q.to || '').trim();
  if ((from && !isDate(from)) || (to && !isDate(to))) return { error: 'Dates are written YYYY-MM-DD.' };
  if (from && to && from > to) return { error: 'The start date is after the end date.' };
  if (from || to) return { key: 'range', from: from || null, to: to || null, label: `${from || 'the first entry'} to ${to || 'today'}` };
  return { key: 'all', from: null, to: null, label: 'All time' };
}

module.exports = {
  TZ, todayIn, LABOR_DIVISIONS, ENTRY_LIMIT, SETS,
  personKey, periodFrom, isDate,
  readJobList, readJobs, firstYear, readFigures, readJobFigures, buildReport, readEntries,
};
