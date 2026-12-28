'use strict';
/**
 * Equipment utilization and cost recovery, machine by machine, for a year.
 *
 * Read by api/equipment-utilization.js for the whole company (the Executive
 * division's Equipment tab and the Usage tab of equipment-rename.html) and for
 * the cost-recovery panel on each division's Equipment Utilization tab
 * (equipment-cost.js draws them all).
 *
 * The rules are the equipment register's own (the "Equipment register 2027"
 * sheet the rename tool loads into equipment_units):
 *
 *   Available hours   every work day of the year × hours per work day. Work
 *                     days are Monday to Friday less the six holidays the
 *                     sheet's Settings tab counts; hours per day is a company
 *                     setting (8 unless an admin changes it).
 *   Ownership cost    payment or lease + depreciation + insurance +
 *                     registration + other, a year.
 *   Break-even hours  ownership cost ÷ internal rate: the hours the machine
 *                     has to charge to jobs to pay for owning it.
 *
 * For the year still running, everything is to date: the work days so far,
 * and that share of the year's ownership cost. A machine put in service
 * during the year counts from its in-service date. Recovery is hours ÷
 * break-even hours to date (the same as hours × rate ÷ ownership cost to
 * date), so 100% means the machine has paid for owning it so far this year.
 *
 * Hours are the jobs' cost of record: the daily rows (equip_hours, every job,
 * archived ones too, but not a deleted job's), the Trucking tab's entries that
 * have no daily row of their own, and the quarry's daily entries. What jobs
 * were charged for each machine is the rows' own equipment total (the override
 * when one is set, else hours × the row's unit cost), as Cost Tracking counts
 * it. A machine is matched to its register row by its name in the app, in any
 * division, or by the name a division's list had for it before the rename
 * (equipment_units.app_names), so a division not yet renamed still counts.
 *
 * The Trucking division's Truck Tracking rows count too (readTruckHours), by
 * the unit on the row rather than by name: Trucking's units are numbered with
 * the last four of the VIN ("2767" is Mack GU713 Tri-Axle - 2767), and its
 * names are left as they are because Intercompany billing and the dust hauls
 * read them. A row's hours go to the register machine its unit number names,
 * under the division 'trucking'.
 *
 * Dust's vehicles are not matched to the register: they are not renamed from
 * it yet (see api/lib/equipment-rename.js). The company view lists them on
 * their own (readVehicles), outside the totals above.
 */

const { DIVISIONS, normName, sqlNorm } = require('./equipment-rename');
const { rowHours } = require('./dust-metrics');

const TZ = 'America/New_York';
const DEFAULT_HOURS_PER_DAY = 8;
const SETTINGS_KEY = 'fct_equipment_settings';
// Where hours come from: the job divisions' daily rows and Trucking tabs, and
// the quarry's daily entries.
const HOUR_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry'];
const JOB_HOUR_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
// The divisions a report can be asked for: those above, and Trucking, whose
// hours come from Truck Tracking (readTruckHours).
const FOCUS_DIVISIONS = HOUR_DIVISIONS.concat('trucking');
const LABELS = { turf: 'Turf', paving: 'Paving', kiewit: 'Pinetree', mansio: 'Mansio', quarry: 'Quarry', dust: 'Dust', trucking: 'Trucking' };
// Register statuses that take a machine out of the fleet.
const GONE = /^(sold|retired)\b/i;

// ── The calendar ───────────────────────────────────────────────────────────

const iso = d => d.toISOString().slice(0, 10);
const utc = (y, m, d) => new Date(Date.UTC(y, m - 1, d));

/** Today's date where the company works, as YYYY-MM-DD. */
function todayIn(tz, now) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz || TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now || new Date());
  const get = t => (parts.find(p => p.type === t) || {}).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// A fixed-date holiday on the day it is observed: a Saturday one on the
// Friday before, a Sunday one on the Monday after. New Year's Day on a
// Saturday is observed the year before, so that year has none of its own.
function observed(y, m, d) {
  const dt = utc(y, m, d);
  const wd = dt.getUTCDay();
  if (wd === 6) dt.setUTCDate(d - 1);
  if (wd === 0) dt.setUTCDate(d + 1);
  return dt.getUTCFullYear() === y ? iso(dt) : null;
}
function nthWeekday(y, m, weekday, n) {
  const first = utc(y, m, 1);
  const day = 1 + ((weekday - first.getUTCDay() + 7) % 7) + (n - 1) * 7;
  return iso(utc(y, m, day));
}
function lastWeekday(y, m, weekday) {
  const last = utc(y, m + 1, 0);
  return iso(utc(y, m, last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7)));
}

/** The six holidays the register's Settings tab leaves out of the work days. */
function holidays(year) {
  return [
    observed(year, 1, 1),            // New Year's Day
    lastWeekday(year, 5, 1),         // Memorial Day
    observed(year, 7, 4),            // Independence Day
    nthWeekday(year, 9, 1, 1),       // Labor Day
    nthWeekday(year, 11, 4, 4),      // Thanksgiving
    observed(year, 12, 25),          // Christmas
  ].filter(Boolean);
}

/** Work days from `from` to `to`, both counted (YYYY-MM-DD). */
function workDays(from, to) {
  if (!from || !to || from > to) return 0;
  const off = new Set();
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) holidays(y).forEach(d => off.add(d));
  let n = 0;
  const end = utc(...to.split('-').map(Number));
  for (const d = utc(...from.split('-').map(Number)); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6 && !off.has(iso(d))) n++;
  }
  return n;
}

/**
 * The stretch of `year` measured: all of it once it is over, the days so far
 * while it runs, nothing before it starts.
 */
function periodFor(year, today) {
  const from = `${year}-01-01`, end = `${year}-12-31`;
  const yearWorkDays = workDays(from, end);
  if (today < from) return { year, from, to: null, end, started: false, complete: false, workDays: 0, yearWorkDays };
  const to = today < end ? today : end;
  return { year, from, to, end, started: true, complete: to === end, workDays: workDays(from, to), yearWorkDays };
}

// ── Reading ────────────────────────────────────────────────────────────────

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const numOrNull = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

async function readSettings(sql, co) {
  const rows = await sql`SELECT value FROM app_data WHERE key = ${`${co}:${SETTINGS_KEY}`}`;
  const v = rows[0] && rows[0].value && typeof rows[0].value === 'object' ? rows[0].value : {};
  const hpd = Number(v.hoursPerDay);
  return { hoursPerDay: Number.isFinite(hpd) && hpd > 0 && hpd <= 24 ? hpd : DEFAULT_HOURS_PER_DAY };
}

async function writeSettings(sql, co, settings) {
  await sql`
    INSERT INTO app_data (key, value, updated_at) VALUES (${`${co}:${SETTINGS_KEY}`}, ${JSON.stringify(settings)}::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`;
}

async function readRegister(sql, co) {
  return sql`
    SELECT unit_key, name, vin, make, model, type, model_year, home_division, moves_between_divisions,
           status, ownership, internal_rate::float8 AS internal_rate,
           annual_payment::float8 AS annual_payment, annual_depreciation::float8 AS annual_depreciation,
           annual_insurance::float8 AS annual_insurance, annual_registration::float8 AS annual_registration,
           annual_other::float8 AS annual_other, in_service_date, odometer_miles::float8 AS odometer_miles,
           updated_at, app_names
    FROM equipment_units WHERE company_code = ${co} ORDER BY name`;
}

/** The first year any machine has hours, for the year picker. */
async function firstYear(sql, co) {
  const r = await sql`
    SELECT EXTRACT(YEAR FROM MIN(date))::int AS y FROM daily_tracking
    WHERE company_code = ${co} AND COALESCE(equip_hours, 0) > 0 AND BTRIM(COALESCE(equipment, '')) <> ''`;
  return r[0] && r[0].y ? r[0].y : null;
}

// One machine's hours in one division, building up.
function slot() { return { hours: 0, charged: 0, chargedKnown: false, dates: new Set(), jobs: new Set(), last: null, months: {} }; }
function addTo(s, { hours, charged, date, dates, job, month, last }) {
  s.hours += hours;
  if (charged != null) { s.charged += charged; s.chargedKnown = true; }
  if (date) s.dates.add(date);
  (dates || []).forEach(d => s.dates.add(String(d)));
  if (job != null && job !== '') s.jobs.add(String(job));
  const l = last || date;
  if (l && (!s.last || l > s.last)) s.last = l;
  if (month) s.months[month] = (s.months[month] || 0) + hours;
}

// Several slots as one: days worked in two divisions on one date are one day.
function sumSlots(list) {
  const t = { hours: 0, charged: 0, chargedKnown: false, days: 0, jobs: 0, last: null, months: {} };
  const dates = new Set();
  for (const s of list) {
    t.hours += s.hours;
    if (s.chargedKnown) { t.charged += s.charged; t.chargedKnown = true; }
    s.dates.forEach(d => dates.add(d));
    t.jobs += s.jobs.size;
    if (s.last && (!t.last || s.last > t.last)) t.last = s.last;
    for (const [mo, h] of Object.entries(s.months)) t.months[mo] = (t.months[mo] || 0) + h;
  }
  t.days = dates.size;
  for (const mo of Object.keys(t.months)) t.months[mo] = round(t.months[mo], 2);
  return t;
}

/**
 * Each entry in the period that is kept in a list rather than a table: the job
 * pages' Trucking tabs, bar entries that made a daily row of their own, and
 * the quarry's daily entries. cb(division, machine, slot addition, where), where
 * being the job's id, or the quarry's location.
 */
async function eachBlobEntry(sql, co, per, cb) {
  const keys = JOB_HOUR_DIVISIONS.map(d => `${co}:${DIVISIONS[d].truckingKey}`).concat(`${co}:fct_quarry_daily`);
  const blobs = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
  const inPeriod = d => isDate(d) && d >= per.from && d <= per.to;
  for (const b of blobs) {
    const list = Array.isArray(b.value) ? b.value : [];
    if (b.key === `${co}:fct_quarry_daily`) {
      for (const e of list) {
        if (!e || !inPeriod(e.date) || !(num(e.hours) > 0)) continue;
        cb('quarry', e.equipmentName, { hours: num(e.hours), charged: null, date: e.date, month: e.date.slice(0, 7) }, String(e.locationName || '').trim());
      }
      continue;
    }
    const division = JOB_HOUR_DIVISIONS.find(d => b.key === `${co}:${DIVISIONS[d].truckingKey}`);
    for (const e of list) {
      if (!e || e.tr_row_id || !inPeriod(e.date) || !(num(e.hours) > 0)) continue;
      cb(division, e.truck_type, { hours: num(e.hours), charged: num(e.hours) * num(e.rate), date: e.date, job: e.project_id, month: e.date.slice(0, 7) },
        e.project_id == null ? '' : String(e.project_id));
    }
  }
}

// A daily row whose job still stands: a deleted job's record is stored as null.
const JOB_NOT_DELETED = `NOT EXISTS (
             SELECT 1 FROM app_data a
             WHERE a.key = $1 || ':' || (CASE dt.division WHEN 'turf' THEN '${DIVISIONS.turf.jobPrefix}'
                                                           WHEN 'paving' THEN '${DIVISIONS.paving.jobPrefix}'
                                                           WHEN 'mansio' THEN '${DIVISIONS.mansio.jobPrefix}'
                                                           ELSE '${DIVISIONS.kiewit.jobPrefix}' END) || dt.project_id
               AND (a.value IS NULL OR jsonb_typeof(a.value) = 'null'))`;

/**
 * Every machine's hours in the period, by division and by the machine's name
 * with case and spacing folded: Map "<division>|<name>" → { division, norm,
 * name, slot }.
 */
async function readHours(sql, co, per) {
  const out = new Map();
  const put = (division, rawName, add) => {
    const norm = normName(rawName);
    if (!norm) return;
    const k = `${division}|${norm}`;
    if (!out.has(k)) out.set(k, { division, norm, name: String(rawName).replace(/\s+/g, ' ').trim(), slot: slot() });
    addTo(out.get(k).slot, add);
  };
  if (!per.started) return out;

  // Daily rows. Each month's rows of a machine come back as one line, its
  // jobs as a list; a job whose record was deleted (stored as null) is left
  // out, as the job pages leave it out.
  const rows = await sql(`
    SELECT dt.division,
           ${sqlNorm('dt.equipment')} AS norm,
           MIN(BTRIM(dt.equipment)) AS name,
           TO_CHAR(dt.date, 'YYYY-MM') AS month,
           SUM(COALESCE(dt.equip_hours, 0))::float8 AS hours,
           SUM(COALESCE(NULLIF(dt.equip_total_override, 0), COALESCE(dt.equip_unit_cost, 0) * COALESCE(dt.equip_hours, 0)))::float8 AS charged,
           ARRAY_AGG(DISTINCT dt.date::text) AS dates,
           ARRAY_AGG(DISTINCT dt.project_id) FILTER (WHERE dt.project_id IS NOT NULL) AS jobs,
           MAX(dt.date)::text AS last
    FROM   daily_tracking dt
    WHERE  dt.company_code = $1 AND dt.division = ANY($2::text[])
      AND  dt.date BETWEEN $3::date AND $4::date
      AND  BTRIM(COALESCE(dt.equipment, '')) <> ''
      AND  (COALESCE(dt.equip_hours, 0) > 0 OR COALESCE(dt.equip_total_override, 0) > 0)
      AND  ${JOB_NOT_DELETED}
    GROUP  BY dt.division, ${sqlNorm('dt.equipment')}, TO_CHAR(dt.date, 'YYYY-MM')`,
    [co, JOB_HOUR_DIVISIONS, per.from, per.to]);
  for (const r of rows) {
    put(r.division, r.name, { hours: num(r.hours), charged: num(r.charged), dates: r.dates, month: r.month, last: r.last });
    const e = out.get(`${r.division}|${normName(r.name)}`);
    (r.jobs || []).forEach(j => e.slot.jobs.add(String(j)));
  }

  // The Trucking tab's entries, bar those that made a daily row of their own
  // (counted above), and the quarry's daily entries.
  await eachBlobEntry(sql, co, per, put);
  return out;
}

/**
 * One machine's work in the period, job by job, for the company view: `key` is
 * the machine's key in buildReport's list, and the hours add up to its row's.
 * [{ division, id, name, number, hours, charged, days, last }], most hours
 * first; null when no such machine is listed. `hours` is readAllHours'. The
 * quarry's work is by location, and Trucking's by customer.
 */
async function readMachineJobs(sql, co, per, { units, hours, key }) {
  const unitOf = matcher(units);
  const names = [];
  for (const [k, e] of hours) {
    const u = unitOf(k, e);
    if (u ? u.unit_key === key : k === key) names.push(e);
  }
  if (!names.length) return units.some(u => u.unit_key === key) ? [] : null;

  const jobs = new Map();
  const put = (division, id, add) => {
    const k = `${division}|${id}`;
    if (!jobs.has(k)) jobs.set(k, { division, id, slot: slot() });
    addTo(jobs.get(k).slot, add);
  };
  const rows = await sql(`
    SELECT dt.division, COALESCE(dt.project_id, '') AS job,
           SUM(COALESCE(dt.equip_hours, 0))::float8 AS hours,
           SUM(COALESCE(NULLIF(dt.equip_total_override, 0), COALESCE(dt.equip_unit_cost, 0) * COALESCE(dt.equip_hours, 0)))::float8 AS charged,
           ARRAY_AGG(DISTINCT dt.date::text) AS dates, MAX(dt.date)::text AS last
    FROM   daily_tracking dt
    JOIN   unnest($2::text[], $3::text[]) AS n(division, norm)
           ON n.division = dt.division AND n.norm = ${sqlNorm('dt.equipment')}
    WHERE  dt.company_code = $1 AND dt.division = ANY($6::text[])
      AND  dt.date BETWEEN $4::date AND $5::date
      AND  (COALESCE(dt.equip_hours, 0) > 0 OR COALESCE(dt.equip_total_override, 0) > 0)
      AND  ${JOB_NOT_DELETED}
    GROUP  BY dt.division, COALESCE(dt.project_id, '')`,
    [co, names.map(e => e.division), names.map(e => e.norm), per.from, per.to, JOB_HOUR_DIVISIONS]);
  for (const r of rows) put(r.division, r.job, { hours: num(r.hours), charged: num(r.charged), dates: r.dates, last: r.last });

  const wanted = new Set(names.map(e => `${e.division}|${e.norm}`));
  await eachBlobEntry(sql, co, per, (division, name, add, where) => {
    if (wanted.has(`${division}|${normName(name)}`)) put(division, where, add);
  });

  for (const e of names) {
    if (e.customers) for (const c of e.customers.values()) jobs.set(`${e.division}|${c.name}`, { division: e.division, id: c.name, slot: c.slot });
  }

  // The jobs' names and numbers.
  const list = [...jobs.values()];
  const keyOf = j => (DIVISIONS[j.division] && DIVISIONS[j.division].jobPrefix && j.id ? `${co}:${DIVISIONS[j.division].jobPrefix}${j.id}` : null);
  const keys = list.map(keyOf).filter(Boolean);
  const recs = keys.length ? await sql(`
    SELECT key, COALESCE(NULLIF(value ->> 'project-name', ''), value ->> 'name') AS name,
           COALESCE(value ->> 'job-number', value ->> 'job_number') AS number
    FROM   app_data WHERE key = ANY($1::text[])`, [keys]) : [];
  const byKey = new Map(recs.map(r => [r.key, r]));
  return list.map(j => {
    const rec = byKey.get(keyOf(j)) || {};
    return {
      division: j.division, id: j.id, name: rec.name || (j.division === 'quarry' || j.division === 'trucking' ? j.id : ''), number: rec.number || '',
      hours: round(j.slot.hours, 2), charged: j.slot.chargedKnown ? round(j.slot.charged, 2) : null,
      days: j.slot.dates.size, last: j.slot.last,
    };
  }).sort((a, b) => b.hours - a.hours || String(a.name).localeCompare(String(b.name)));
}

/**
 * Dust's vehicles in the period, by name with case and spacing folded:
 *   { list: [{ name, units, hours, days, lastUsed, months, availableHours,
 *              utilization, customers }], hours, noVehicle }
 * Their hours are those of the jobs each was on (Dust Control Tracking). Other
 * Billing's hauls are on Truck Tracking, counted there, and EES Other is yard
 * work on a truck, not use of it. `noVehicle` is the hours of jobs that name
 * no vehicle.
 */
async function readVehicles(sql, co, per, hoursPerDay) {
  const out = { list: [], hours: 0, noVehicle: 0 };
  if (!per.started) return out;
  const dust = await sql`
    SELECT date::text AS date, start_time, end_time, company, vehicle1, v1_unit, vehicle2, v2_unit
    FROM   dust_control_entries
    WHERE  company_code = ${co} AND date BETWEEN ${per.from}::date AND ${per.to}::date`;

  const byName = new Map();
  const put = (rawName, unit, customer, hours, date) => {
    const norm = normName(rawName);
    if (!norm) return;
    if (!byName.has(norm)) byName.set(norm, { name: String(rawName).replace(/\s+/g, ' ').trim(), units: new Set(), slot: slot(), customers: new Map() });
    const v = byName.get(norm);
    if (String(unit == null ? '' : unit).trim()) v.units.add(String(unit).trim());
    const add = { hours, date, month: date.slice(0, 7) };
    addTo(v.slot, add);
    const who = String(customer || '').replace(/\s+/g, ' ').trim();
    if (!v.customers.has(normName(who))) v.customers.set(normName(who), { name: who, slot: slot() });
    addTo(v.customers.get(normName(who)).slot, add);
  };
  for (const r of dust) {
    const h = rowHours(r);
    if (!(h > 0)) continue;
    if (!normName(r.vehicle1) && !normName(r.vehicle2)) { out.noVehicle += h; continue; }
    put(r.vehicle1, r.v1_unit, r.company, h, r.date);
    put(r.vehicle2, r.v2_unit, r.company, h, r.date);
  }

  const available = per.workDays * hoursPerDay;
  for (const v of byName.values()) {
    const t = sumSlots([v.slot]);
    // Several unit numbers under one name are several trucks: no one share.
    const one = v.units.size < 2;
    out.list.push({
      name: v.name, units: [...v.units].sort(), hours: round(t.hours, 2),
      days: t.days, lastUsed: t.last, months: t.months,
      availableHours: one ? round(available, 2) : null, utilization: one && available > 0 ? round(t.hours / available, 4) : null,
      customers: [...v.customers.values()].map(c => ({ name: c.name, hours: round(c.slot.hours, 2), days: c.slot.dates.size, last: c.slot.last }))
        .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name)),
    });
  }
  out.list.sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));
  out.hours = round(out.list.reduce((s, v) => s + v.hours, 0), 2);
  out.noVehicle = round(out.noVehicle, 2);
  return out;
}

// ── The Trucking division's Truck Tracking ─────────────────────────────────
//
// Truck Tracking is the Trucking division's record of every haul: one row per
// haul with its unit, date and hours (the fct_truck_division blob, which its
// page saves whole; truck_division_entries only mirrors it). Its units keep
// their own names: Intercompany billing and the dust hauls match on them. They
// are numbered with the last four of the VIN, so a row's unit names the
// register machine it was.

const TRUCK_KEY = 'fct_truck_division';
const TRUCK_LISTS_KEY = 'fct_truck_division_lists';
// What a Trucking unit can be: a truck, a tractor, a trailer, a pickup. A
// unit number that is also an excavator's VIN is not that excavator.
const VEHICLE_RE = /truck|tractor|tri[\s-]?axle|low[\s-]?boy|pick[\s-]?up|trailer|\bsuv\b|\bvan\b/i;
const VEHICLE_HOMES = ['trucking', 'lowboy', 'dust'];

/** The short numbers a machine goes by on a truck: its name's " - 1234" and its VIN's last four, in capitals. */
function unitTails(u) {
  const out = new Set();
  const m = String((u && u.name) || '').match(/\s-\s*([A-Za-z0-9]{3,8})\s*$/);
  if (m) out.add(m[1].toUpperCase());
  const vin = String((u && u.vin) || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (vin.length >= 4) out.add(vin.slice(-4));
  return out;
}

const isVehicle = u => VEHICLE_RE.test(`${u.name || ''} ${u.type || ''}`)
  || VEHICLE_HOMES.includes(String(u.home_division || '').toLowerCase());

/**
 * Which register machine a Truck Tracking unit is. matchUnit(text) →
 * { units: [the vehicles it names], others: [machines with that number that
 * are not vehicles] }. One unit in `units` is a match; several cannot be told
 * apart; none is a unit the register does not know.
 *
 *   - the machine's own register name, typed out, is that machine;
 *   - the whole unit as a number ("2767", "#2767", "0634" or a spreadsheet's
 *     634) is the machine whose number it is;
 *   - otherwise a word in it that is a machine's number exactly ("Truck 2767").
 */
function unitMatcher(units) {
  const byName = new Map();
  const byTail = new Map();
  for (const u of units) {
    byName.set(normName(u.name), u);
    for (const t of unitTails(u)) {
      if (!byTail.has(t)) byTail.set(t, new Set());
      byTail.get(t).add(u);
    }
  }
  const digits = s => /^\d+$/.test(s);
  const hits = (tok, loose) => {
    const out = new Set(byTail.get(tok) || []);
    if (loose && digits(tok) && tok.length >= 3) {
      for (const [t, us] of byTail) if (digits(t) && Number(t) === Number(tok)) us.forEach(u => out.add(u));
    }
    return [...out];
  };
  const split = list => ({ units: list.filter(isVehicle), others: list.filter(u => !isVehicle(u)) });
  return text => {
    const s = String(text == null ? '' : text).trim();
    if (!s) return { units: [], others: [] };
    const exact = byName.get(normName(s));
    if (exact) return { units: [exact], others: [] };
    const whole = s.replace(/^(#|no\.?|unit)\s*/i, '').toUpperCase();
    if (/^[A-Z0-9]+$/.test(whole)) {
      const h = hits(whole, true);
      if (h.length) return split(h);
    }
    const found = new Set();
    s.toUpperCase().split(/[^A-Z0-9]+/).filter(t => t.length >= 3).forEach(t => hits(t, false).forEach(u => found.add(u)));
    return split([...found]);
  };
}

// A Truck Tracking date as YYYY-MM-DD: the page's own, or a spreadsheet's M/D/YYYY.
function truckDate(v) {
  const s = String(v == null ? '' : v).trim();
  if (isDate(s.slice(0, 10))) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

/**
 * Truck Tracking's hours in the period, by register machine, for readHours'
 * map: Map "trucking|<machine name>" → { division: 'trucking', norm, name, slot,
 * customers }.
 * A unit no register machine answers to is kept under "Unit <its text>", as a
 * name on no register row is (buildReport lists it as not on the register).
 *
 * The same haul logged twice. The trucking office logs a haul on Truck
 * Tracking, and a job's foreman can log the same truck on the job by hand (a
 * daily row with no timesheet behind it, or the job's Trucking tab): the hours
 * would count twice. So on a day a machine has hours on Truck Tracking AND
 * hand-logged on a job, Truck Tracking adds only the hours beyond the job's
 * (the day counts the larger of the two). Rows payroll made from a timesheet
 * are never the same haul: a timesheet's day goes to one place, Truck Tracking
 * or the job, so those always add.
 *
 * `units` is readRegister's. Returns { hours, summary }: summary says how the
 * rows were matched, for the Trucking panel and the Executive tab.
 */
async function readTruckHours(sql, co, per, units) {
  const hours = new Map();
  const summary = { rows: 0, hours: 0, matchedRows: 0, matchedHours: 0, setAside: { days: 0, hours: 0 }, unmatched: [], several: [] };
  if (!per.started) return { hours, summary };

  const [blob, listsBlob] = await Promise.all([
    sql`SELECT value FROM app_data WHERE key = ${`${co}:${TRUCK_KEY}`}`,
    sql`SELECT value FROM app_data WHERE key = ${`${co}:${TRUCK_LISTS_KEY}`}`,
  ]);
  // Only the company's own record, never the unprefixed legacy one: that row
  // belongs to whichever company wrote it.
  const entries = blob[0] && Array.isArray(blob[0].value) ? blob[0].value : [];
  const lists = listsBlob[0] && listsBlob[0].value && typeof listsBlob[0].value === 'object' ? listsBlob[0].value : {};
  const roster = new Map();
  for (const r of Array.isArray(lists.units) ? lists.units : []) {
    const name = typeof r === 'string' ? r : r && r.name;
    if (normName(name)) roster.set(normName(name), typeof r === 'string' ? '' : String(r.number == null ? '' : r.number).trim());
  }

  const match = unitMatcher(units);
  const resolved = new Map();       // unit text (folded) → { text, units, others, rows, hours }
  const rows = [];
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const date = truckDate(e.actual_date);
    const h = num(e.total_hours);
    if (!date || date < per.from || date > per.to || !(h > 0)) continue;
    const text = String(e.unit == null ? '' : e.unit).replace(/\s+/g, ' ').trim();
    const key = normName(text);
    let r = resolved.get(key);
    if (!r) {
      let m = match(text);
      // The roster's number for the unit, where the unit's own text names none.
      if (!m.units.length && roster.get(key)) {
        const byNumber = match(roster.get(key));
        if (byNumber.units.length) m = byNumber;
        else if (!m.others.length) m = byNumber;
      }
      r = { text, units: m.units, others: m.others, rows: 0, hours: 0 };
      resolved.set(key, r);
    }
    r.rows++;
    r.hours += h;
    summary.rows++;
    summary.hours += h;
    rows.push({ r, date, hours: h, charged: h * num(e.haul_fee), customer: String(e.customer || '').replace(/\s+/g, ' ').trim() });
  }

  // The hours hand-logged on jobs, by machine and day, for the days a matched
  // unit hauled.
  const unitOf = new Map();
  for (const u of units) unitOf.set(normName(u.name), u);
  const oldOf = new Map();
  for (const u of units) {
    const names = u.app_names && typeof u.app_names === 'object' ? u.app_names : {};
    for (const [d, n] of Object.entries(names)) if (normName(n)) oldOf.set(`${d}|${normName(n)}`, u);
  }
  const machineOf = (division, name) => unitOf.get(normName(name)) || oldOf.get(`${division}|${normName(name)}`) || null;
  const onJobs = new Map();         // "<unit_key>|<date>" → hours
  const addJob = (u, date, h) => { if (u) onJobs.set(`${u.unit_key}|${date}`, (onJobs.get(`${u.unit_key}|${date}`) || 0) + h); };
  const dates = [...new Set(rows.filter(x => x.r.units.length === 1).map(x => x.date))];
  if (dates.length) {
    const daily = await sql(`
      SELECT dt.division, MIN(BTRIM(dt.equipment)) AS name, dt.date::text AS date,
             SUM(COALESCE(dt.equip_hours, 0))::float8 AS hours
      FROM   daily_tracking dt
      WHERE  dt.company_code = $1 AND dt.division = ANY($2::text[]) AND dt.date = ANY($3::date[])
        AND  BTRIM(COALESCE(dt.equipment, '')) <> '' AND COALESCE(dt.equip_hours, 0) > 0
        AND  dt.timesheet_entry_id IS NULL AND COALESCE(dt.row_id, '') !~ '^ts[0-9]+-'
        AND  ${JOB_NOT_DELETED}
      GROUP  BY dt.division, ${sqlNorm('dt.equipment')}, dt.date`,
      [co, JOB_HOUR_DIVISIONS, dates]);
    for (const d of daily) addJob(machineOf(d.division, d.name), String(d.date).slice(0, 10), num(d.hours));
    const want = new Set(dates);
    const keys = JOB_HOUR_DIVISIONS.map(d => `${co}:${DIVISIONS[d].truckingKey}`).concat(`${co}:fct_quarry_daily`);
    const blobs = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
    for (const b of blobs) {
      const list = Array.isArray(b.value) ? b.value : [];
      if (b.key === `${co}:fct_quarry_daily`) {
        // The quarry's entries typed in by hand; payroll's carry its tsq- id.
        for (const e of list) {
          if (!e || !want.has(e.date) || !(num(e.hours) > 0) || /^tsq-/.test(String(e.id || ''))) continue;
          addJob(machineOf('quarry', e.equipmentName), e.date, num(e.hours));
        }
        continue;
      }
      const division = JOB_HOUR_DIVISIONS.find(d => b.key === `${co}:${DIVISIONS[d].truckingKey}`);
      // A Trucking-tab entry with a daily row of its own was counted above.
      for (const e of list) {
        if (!e || e.tr_row_id || !want.has(e.date) || !(num(e.hours) > 0)) continue;
        addJob(machineOf(division, e.truck_type), e.date, num(e.hours));
      }
    }
  }

  // Truck Tracking's hours a machine-day: what it logged, less what the jobs
  // already hold for that machine that day.
  const tt = new Map();             // "<unit_key>|<date>" → hours on Truck Tracking
  for (const x of rows) {
    if (x.r.units.length !== 1) continue;
    const k = `${x.r.units[0].unit_key}|${x.date}`;
    tt.set(k, (tt.get(k) || 0) + x.hours);
  }
  const share = new Map();          // the part of each machine-day Truck Tracking keeps
  for (const [k, t] of tt) {
    const j = onJobs.get(k) || 0;
    const kept = Math.max(0, t - j);
    share.set(k, t > 0 ? kept / t : 0);
    if (kept < t) { summary.setAside.days++; summary.setAside.hours += t - kept; }
  }

  // Each machine's hours, and the same hours by customer for its detail
  // (readMachineJobs).
  const put = (name, customer, add) => {
    const norm = normName(name);
    const k = `trucking|${norm}`;
    if (!hours.has(k)) hours.set(k, { division: 'trucking', norm, name, slot: slot(), customers: new Map() });
    const e = hours.get(k);
    addTo(e.slot, add);
    const c = normName(customer);
    if (!e.customers.has(c)) e.customers.set(c, { name: customer, slot: slot() });
    addTo(e.customers.get(c).slot, add);
  };
  for (const x of rows) {
    const month = x.date.slice(0, 7);
    if (x.r.units.length === 1) {
      const u = x.r.units[0];
      const f = share.get(`${u.unit_key}|${x.date}`);
      summary.matchedRows++;
      if (!(f > 0)) continue;
      summary.matchedHours += x.hours * f;
      put(u.name, x.customer, { hours: x.hours * f, charged: x.charged * f, date: x.date, month });
    } else {
      put(`Unit ${x.r.text || '(none)'}`, x.customer, { hours: x.hours, charged: x.charged, date: x.date, month });
    }
  }

  for (const r of resolved.values()) {
    if (r.units.length === 1) continue;
    const item = { unit: r.text, rows: r.rows, hours: round(r.hours, 2) };
    if (r.units.length > 1) summary.several.push(Object.assign(item, { machines: r.units.map(u => u.name).sort() }));
    else summary.unmatched.push(Object.assign(item, { notTrucks: r.others.map(u => u.name).sort() }));
  }
  summary.unmatched.sort((a, b) => b.hours - a.hours || a.unit.localeCompare(b.unit));
  summary.several.sort((a, b) => b.hours - a.hours || a.unit.localeCompare(b.unit));
  summary.hours = round(summary.hours, 2);
  summary.matchedHours = round(summary.matchedHours, 2);
  summary.setAside.hours = round(summary.setAside.hours, 2);
  return { hours, summary };
}

/**
 * Every machine's hours (readHours) with Truck Tracking's (readTruckHours)
 * added under 'trucking': { hours, trucking } where trucking is the summary.
 */
async function readAllHours(sql, co, per, units) {
  const [hours, truck] = await Promise.all([readHours(sql, co, per), readTruckHours(sql, co, per, units)]);
  for (const [k, e] of truck.hours) hours.set(k, e);
  return { hours, trucking: truck.summary };
}

// ── Figures ────────────────────────────────────────────────────────────────

function annualCost(u) {
  const parts = [u.annual_payment, u.annual_depreciation, u.annual_insurance, u.annual_registration, u.annual_other].map(numOrNull);
  return parts.every(v => v == null) ? null : parts.reduce((s, v) => s + (v || 0), 0);
}

const round = (n, p) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** p) / 10 ** p);

/**
 * Which register row a name's hours belong to: the machine of that name, in
 * any division, or the one the division's list called that before the rename.
 * Returns (key of readHours' map, its entry) → the row, or undefined.
 */
function matcher(units) {
  const byName = new Map(), byOld = new Map();
  for (const u of units) {
    byName.set(normName(u.name), u);
    const names = u.app_names && typeof u.app_names === 'object' ? u.app_names : {};
    for (const [d, n] of Object.entries(names)) if (normName(n)) byOld.set(`${d}|${normName(n)}`, u);
  }
  return (k, e) => byName.get(e.norm) || byOld.get(k);
}

/**
 * The report: every machine in `focus` (a division's key, or 'all') with its
 * figures, and the totals. `costs` false leaves out everything the register's
 * costs would tell (ownership cost, rate, break-even, recovery).
 */
function buildReport({ units, hours, per, hoursPerDay, focus, costs }) {
  const all = focus === 'all';
  const unitOf = matcher(units);
  const unitHours = new Map(units.map(u => [u, {}]));
  const loose = [];
  for (const [k, e] of hours) {
    const u = unitOf(k, e);
    if (u) {
      const m = unitHours.get(u);
      if (!m[e.division]) m[e.division] = slot();
      const s = m[e.division];
      addTo(s, { hours: e.slot.hours, charged: e.slot.chargedKnown ? e.slot.charged : null, dates: [...e.slot.dates], last: e.slot.last });
      e.slot.jobs.forEach(j => s.jobs.add(`${e.division}:${j}`));
      for (const [mo, h] of Object.entries(e.slot.months)) s.months[mo] = (s.months[mo] || 0) + h;
    } else {
      loose.push(e);
    }
  }

  const fullAvail = per.workDays * hoursPerDay;
  const machines = [];
  for (const u of units) {
    const m = unitHours.get(u);
    const home = String(u.home_division || '').toLowerCase();
    const worked = Object.keys(m).filter(d => m[d].hours > 0);
    if (!all && home !== focus && !worked.includes(focus)) continue;
    const t = sumSlots(Object.values(m));
    const gone = GONE.test(String(u.status || ''));
    // A machine put in service during the year counts from that day.
    let from = per.from;
    if (isDate(u.in_service_date) && u.in_service_date > from) from = u.in_service_date;
    const days = per.started ? workDays(from, per.to) : 0;
    const notYet = per.started && isDate(u.in_service_date) && u.in_service_date > per.to;
    const available = days * hoursPerDay;
    const row = {
      key: u.unit_key, name: u.name, onRegister: true, vin: u.vin || '', make: u.make || '', model: u.model || '', type: u.type || '',
      homeDivision: home, moves: !!u.moves_between_divisions, status: u.status || '', ownership: u.ownership || '',
      inFleet: !gone, inService: u.in_service_date || '',
      odometer: numOrNull(u.odometer_miles), odometerAsOf: u.odometer_miles != null && u.updated_at ? new Date(u.updated_at).toISOString().slice(0, 10) : '',
      hours: round(t.hours, 2), byDivision: Object.fromEntries(Object.entries(m).map(([d, s]) => [d, round(s.hours, 2)])),
      charged: t.chargedKnown ? round(t.charged, 2) : null, days: t.days, jobs: t.jobs, lastUsed: t.last, months: t.months,
      availableHours: round(available, 2), utilization: available > 0 ? round(t.hours / available, 4) : null,
    };
    const cost = annualCost(u);
    const rate = numOrNull(u.internal_rate);
    const toDate = cost != null && per.yearWorkDays > 0 ? cost * days / per.yearWorkDays : null;
    const be = toDate != null && rate > 0 ? toDate / rate : null;
    row.state = gone ? 'gone' : notYet ? 'not-in-service' : !(t.hours > 0) ? 'idle'
      : be == null ? 'no-cost' : t.hours >= be ? 'covering' : 'short';
    if (costs) {
      Object.assign(row, {
        rate, annualCost: round(cost, 2), costToDate: round(toDate, 2),
        breakEvenYear: cost != null && rate > 0 ? round(cost / rate, 1) : null,
        breakEvenToDate: round(be, 1),
        earned: rate > 0 ? round(t.hours * rate, 2) : null,
        recovery: be > 0 ? round(t.hours / be, 4) : null,
        shortfall: be != null && !gone ? round(Math.max(0, toDate - t.hours * rate), 2) : null,
      });
    } else if (row.state === 'covering' || row.state === 'short' || row.state === 'no-cost') {
      row.state = 'used';
    }
    machines.push(row);
  }
  for (const e of loose) {
    if (!all && e.division !== focus) continue;
    const t = sumSlots([e.slot]);
    machines.push({
      key: `${e.division}|${e.norm}`, name: e.name, onRegister: false, vin: '', make: '', model: '', type: '',
      homeDivision: e.division, moves: false, status: '', ownership: '', inFleet: true, inService: '',
      hours: round(t.hours, 2), byDivision: { [e.division]: round(t.hours, 2) },
      charged: t.chargedKnown ? round(t.charged, 2) : null, days: t.days, jobs: t.jobs, lastUsed: t.last, months: t.months,
      availableHours: round(fullAvail, 2), utilization: fullAvail > 0 ? round(t.hours / fullAvail, 4) : null,
      state: 'unregistered',
    });
  }
  machines.sort((a, b) => (b.hours || 0) - (a.hours || 0) || a.name.localeCompare(b.name));

  // Totals over the register's machines in the fleet: a division's own (its
  // home division), or the company's.
  const total = list => {
    const reg = list.filter(m => m.onRegister && m.inFleet && m.state !== 'not-in-service');
    const t = {
      machines: reg.length, used: reg.filter(m => m.hours > 0).length, idle: reg.filter(m => m.state === 'idle').length,
      hours: round(reg.reduce((s, m) => s + (m.hours || 0), 0), 2),
      availableHours: round(reg.reduce((s, m) => s + (m.availableHours || 0), 0), 2),
    };
    t.utilization = t.availableHours > 0 ? round(t.hours / t.availableHours, 4) : null;
    if (costs) {
      const costed = reg.filter(m => m.breakEvenToDate != null);
      t.costed = costed.length;
      t.costToDate = round(costed.reduce((s, m) => s + m.costToDate, 0), 2);
      t.earned = round(costed.reduce((s, m) => s + (m.earned || 0), 0), 2);
      t.recovery = t.costToDate > 0 ? round(t.earned / t.costToDate, 4) : null;
      t.belowBreakEven = costed.filter(m => m.state === 'short' || m.state === 'idle').length;
      t.shortfall = round(costed.reduce((s, m) => s + (m.shortfall || 0), 0), 2);
      t.annualCost = round(costed.reduce((s, m) => s + (m.annualCost || 0), 0), 2);
    }
    const un = list.filter(m => !m.onRegister);
    t.unregistered = un.length;
    t.unregisteredHours = round(un.reduce((s, m) => s + (m.hours || 0), 0), 2);
    return t;
  };
  const homeOf = d => machines.filter(m => m.homeDivision === d);
  const fleet = all ? total(machines) : total(homeOf(focus));
  let byDivision = null;
  if (all) {
    const keys = [...new Set(HOUR_DIVISIONS.concat(
      machines.map(m => m.homeDivision).filter(Boolean),
      machines.flatMap(m => Object.keys(m.byDivision || {}))))];
    byDivision = keys.map(d => {
      const t = total(homeOf(d));
      t.key = d;
      t.label = LABELS[d] || d;
      // Every hour worked in the division, by any machine, on the register or not.
      t.hoursWorked = round(machines.reduce((s, m) => s + ((m.byDivision || {})[d] || 0), 0), 2);
      return t;
    }).filter(t => t.machines || t.hoursWorked || t.unregistered);
  }
  return { machines, fleet, byDivision };
}

module.exports = {
  TZ, DEFAULT_HOURS_PER_DAY, SETTINGS_KEY, HOUR_DIVISIONS, FOCUS_DIVISIONS, LABELS,
  todayIn, holidays, workDays, periodFor,
  readSettings, writeSettings, readRegister, firstYear, readHours, readMachineJobs, readVehicles,
  unitMatcher, readTruckHours, readAllHours,
  annualCost, buildReport,
};
