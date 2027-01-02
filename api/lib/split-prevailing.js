'use strict';
/**
 * Which of a day's hours were prevailing wage, read off the jobs the day's
 * hours went to (the owner's rule, 2026-12-29).
 *
 * The flag lives on the job, not on the timesheet. A day nobody split is all
 * on the job it was filed against, so that job's flag answers for all of it,
 * as it always has. But payroll's split can send part of a day to another job
 * (the "Send to" column), and the job cost tab prices each of those parts by
 * the job it went to: four hours of a standard day sent to a prevailing-wage
 * job post at the prevailing rate there. Payroll read the day's own job for
 * the whole day, so the same four hours paid the worker the standard rate, and
 * a prevailing day with hours sent to a standard job paid the premium on hours
 * the job cost tab priced at standard. The two now read the same rows.
 *
 * A SPLIT DAY is an approved day with labour hours on a cost row of another
 * job (another number, or the same number in another division) or sent to a
 * tab kept outside the cost rows (Truck Tracking, Dust, Quarry, which have no
 * prevailing wage). A row with no labour hours (a machine's or a material's
 * alone) moves none of the worker's hours, so it neither makes a split day
 * nor is a part of one. Its cost rows are the daily_tracking rows linked to it by
 * timesheet_entry_id, and any that lost the link but still carry its row id
 * ("ts<id>-…", as removeSplitRows in api/timesheet-entries.js finds them).
 * Its prevailing hours are the hours of those rows that are:
 *   - on a job whose flag is set (blob.prevailing_wage === true, as for the day)
 *   - not travel: stamped "Travel", up to the travel filed on the timesheet
 *   - not an off-site haul (stamped "Haul — To/From Site"); a haul on the site
 *     stays prevailing
 * which is how the approval priced each row (insertSplitRows), so payroll pays
 * the hours the job cost tab charges at the prevailing rate. Hours sent to a
 * tab with no cost row here are standard.
 *
 * The one place payroll and the cost rows part: rows stamped Travel (and hours
 * sent to a tab as travel) that come to more than the travel filed on the
 * timesheet. The drive is the day's answer (the owner's rule, 2026-12-30), so
 * those rows are the drive only up to it, each at the same share, and the rest
 * of each is work on the job it is on, prevailing where that job is. A day
 * nobody split reads its work hours whole by its own job, whatever its rows
 * were coded, so a split day between two prevailing-wage jobs gives the same
 * prevailing hours as the same day unsplit.
 *
 * Travel is read off the stamp alone, never the cost or sub code. The approval
 * stamps every travel row "Travel" (ticked, or a travel code at approval), and
 * a job page cannot change a linked payroll row's stamp, hours, job or
 * division, nor delete it. It can re-code the cost and sub code
 * (api/daily-rows.js, PAYROLL_FIELDS), and any login with a role in the row's
 * division may; only a Payroll approver may change pay hours, so a code typed
 * on a job page must not move them. (A row that lost its link is a manual row
 * to the job pages, as it always was: neon-schema.sql, timesheet_entry_id. A
 * change to its hours, or its removal, leaves the day's rows short of the day,
 * and the day reads by its own job, below.)
 *
 * Every other day carries no split figures, and payroll reads it by the day's
 * own job exactly as before. So does a split day whose rows no longer add up
 * to the day: the approval's split always balances the day's hours (work and
 * travel) to the cent, across the cost rows and the hours sent to a tab, so a
 * day whose rows and sent hours come to anything else is part way through a
 * change (an un-approve whose sweep of a tab failed after its cost rows went,
 * a resplit whose rows could not all be written) or was changed by hand. Read
 * by the rows that are left it would pay what is left of it at the standard
 * rate; read by its own job it pays as it always did until payroll finishes
 * the change.
 *
 * On a split day the entry gets, together never more than its work hours:
 *   split_pw_hours       the prevailing work hours (where the rows on
 *                        prevailing-wage jobs come to more than the day's work
 *                        hours less its off-site haul, as when the approval
 *                        booked the day's drive as work on a prevailing-wage
 *                        job, those hours, and each part's share scaled down
 *                        with it)
 *   split_pw_haul_hours  the off-site haul hours on prevailing-wage jobs: the
 *                        hours that rule took OUT of prevailing (payroll's
 *                        haulHours note). Taken out of the day's work hours
 *                        first, as for a day nobody split (work less the
 *                        off-site haul): the haul is standard wherever it
 *                        sits, so it is the prevailing hours that give way to
 *                        it, never the haul to them.
 * read by prevailingWorkHours / prevailingHaulHours in api/lib/payroll-metrics.js
 * and payroll.html's prevailingWorkHours; and
 *   split_parts          the parts that went to ANOTHER job, one per job:
 *                        { division, job_id, job_label, hours, travel, truck, pw }
 *                        (all hours: the part's total, its travel, its time
 *                        in the truck, its prevailing work), for the Payroll
 *                        page's Projects report, which posts each part to the
 *                        job it went to. The day's own job keeps the rest.
 *                        Time in the truck is the approval's answer for each
 *                        row: the haul stamp on a cost row, and on a row sent
 *                        to a tab its own test (isHaulWorkRow in
 *                        api/timesheet-entries.js), as is travel there.
 *
 * A read that fails throws, as the flag read always has: the payroll list
 * fails as before, and Mathis's payroll digest marks the split as could not be
 * read (api/lib/mathis-digests.js).
 */

const PW_PROJECT_PREFIX = Object.freeze({
  turf:   'fct_project_',
  paving: 'fct_paving_project_',
  kiewit: 'fct_kiewit_project_',
  mansio: 'fct_mansio_project_',
});

// The approval's stamps (HAUL_FIELD_TYPE in api/timesheet-entries.js), and job
// cost's test for the off-site one (custom-reports-engine.js OFFSITE_HAUL_RE).
const OFFSITE_HAUL_RE = /^haul\s*[—–-]\s*to\s*\/\s*from\b/i;
const ANY_HAUL_RE = /^haul\s*[—–-]\s/i;

const str = v => (v == null ? '' : String(v));
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = v => Math.round(v * 100) / 100;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/** The app_data key of a job's record, or null: no job, or a division with no prevailing wage. */
function jobKey(companyCode, division, jobId) {
  const prefix = PW_PROJECT_PREFIX[str(division)];
  return prefix && str(jobId) ? `${companyCode}:${prefix}${jobId}` : null;
}
const entryKey = (companyCode, e) => jobKey(companyCode, e && e.division, e && e.job_id);

/** A job's name as the timesheet's job picker shows it (api/timesheet-jobs.js): "Name · 26045", or "Name". */
function jobLabelOf(blob) {
  if (!blob || typeof blob !== 'object') return '';
  const name = str(blob['project-name'] || blob.name).trim();
  const number = str(blob['job-number'] || blob.job_number).trim();
  return name && number ? `${name} · ${number}` : name;
}

const isTravelRow = r => str(r.field_type) === 'Travel';
const isOffSiteHaulRow = r => OFFSITE_HAUL_RE.test(str(r.field_type).trim());
const isHaulRow = r => ANY_HAUL_RE.test(str(r.field_type).trim());
const rowDivision = r => str(r.division) || 'turf';

// A row sent to a tab outside the cost rows carries no stamp, so its travel and
// its truck are the approval's own tests on the row as it was split, which
// stamp a cost row (api/timesheet-entries.js): travel is ticked or a travel
// code (isTravelSplitRow, TRAVEL_CODE_RE); the truck, on a day the haul
// question was answered, is a row the approver said was a haul, or, where they
// said nothing, one with a machine priced on it that is the truck the driver
// named, if he named one (isHaulWorkRow, truckOnRow). A blob tab keeps no
// codes a job page can change, so these are still the approval's answers.
const TRAVEL_CODE_RE = /\btravel\b/i;
const isTravelSent = b => b.is_travel === true || TRAVEL_CODE_RE.test(str(b.sub_code)) || TRAVEL_CODE_RE.test(str(b.cost_code));
function isTruckSent(b, entry) {
  const t = entry && entry.haul_type;
  if (t !== 'on_site' && t !== 'off_site') return false;
  if (b.is_haul === true) return true;
  if (b.is_haul === false) return false;
  const unit = str(b.equipment).trim();
  if (!unit || !(num(b.equip_hours) > 0)) return false;
  const said = str(entry && entry.truck_unit).trim();
  return !said || unit.toLowerCase() === said.toLowerCase();
}

/**
 * A day's split figures, or null where it was not split. Pure.
 *   entry      the timesheet entry (division, job_id, computed_hours,
 *              travel_hours, and for the truck on a row sent to a tab,
 *              haul_type and truck_unit)
 *   rows       its cost rows: { division, project_id, labor_hours, field_type }
 *   sent       the rows its split sent to a tab outside the cost rows (the
 *              stored split_destinations: { labor_hours, is_travel, is_haul,
 *              cost_code, sub_code, equipment, equip_hours,
 *              dest: { division, job_id, job_label } }), or true / false
 *              for whether there were any
 *   flagOf     (division, jobId) → true when that job is prevailing wage
 *   labelOf    (division, jobId) → the job's name, for its part
 * Answers { pw, haul, parts }: see the head of this file.
 */
// How far the rows and the day may differ and still be the same hours: each
// is kept to the cent, and the approval balances them to the cent.
const DAY_EPS = 0.02;

function splitPrevailing(entry, rows, sent, flagOf, labelOf) {
  const list = Array.isArray(rows) ? rows : [];
  const blobRows = Array.isArray(sent) ? sent.filter(b => b && typeof b === 'object') : [];
  const home = [str(entry && entry.division), str(entry && entry.job_id)];
  const atHome = (division, jobId) => division === home[0] && jobId === home[1];
  const hoursOf = r => Math.max(0, num(r.labor_hours));
  const split = (Array.isArray(sent) ? blobRows.some(b => hoursOf(b) > 0) : Boolean(sent))
    || list.some(r => hoursOf(r) > 0 && !atHome(rowDivision(r), str(r.project_id)));
  if (!split) return null;
  const work = Math.max(0, num(entry && entry.computed_hours));
  // The rows and the hours sent must still be the day (see the head of this
  // file); `sent` given only as true says nothing of its hours, and is taken.
  if (sent !== true) {
    const day = work + Math.max(0, num(entry && entry.travel_hours));
    const posted = list.reduce((t, r) => t + Math.max(0, num(r.labor_hours)), 0)
      + blobRows.reduce((t, b) => t + Math.max(0, num(b.labor_hours)), 0);
    if (Math.abs(posted - day) > DAY_EPS) return null;
  }
  const nameOf = typeof labelOf === 'function' ? labelOf : () => '';

  const parts = new Map();
  const partOf = (division, jobId, label) => {
    const k = `${division}\u0000${jobId}`;
    if (!parts.has(k)) parts.set(k, { division, job_id: jobId, job_label: str(label), hours: 0, travel: 0, truck: 0, pw: 0 });
    return parts.get(k);
  };

  // The drive is the day's answer, not the rows' (the owner's rule,
  // 2026-12-30): the rows stamped Travel, and the hours sent to a tab as
  // travel, are the drive only up to the travel filed on the timesheet. Where
  // they come to more (an hour of the day's work coded Travel on a day filed
  // with less drive, or none), each is that much work, on the job it is on, at
  // the same share, so the day splits its work as it would unsplit: a
  // prevailing-wage day split between two prevailing-wage jobs keeps every
  // work hour prevailing.
  const filedTravel = Math.max(0, num(entry && entry.travel_hours));
  const stampedTravel = list.reduce((t, r) => t + (isTravelRow(r) ? hoursOf(r) : 0), 0)
    + blobRows.reduce((t, b) => t + (isTravelSent(b) ? hoursOf(b) : 0), 0);
  const asTravel = stampedTravel > filedTravel ? filedTravel / stampedTravel : 1;

  let pw = 0, haul = 0;
  for (const r of list) {
    const division = rowDivision(r), jobId = str(r.project_id);
    const h = hoursOf(r);
    if (!(h > 0)) continue;
    const part = atHome(division, jobId) ? null : partOf(division, jobId, nameOf(division, jobId));
    if (part) part.hours += h;
    if (isTravelRow(r)) {
      const drive = h * asTravel, w = h - drive;
      if (part) part.travel += drive;
      if (w > 0 && flagOf(division, jobId) === true) { pw += w; if (part) part.pw += w; }
      continue;
    }
    if (part && isHaulRow(r)) part.truck += h;
    if (flagOf(division, jobId) !== true) continue;
    if (isOffSiteHaulRow(r)) haul += h;
    else { pw += h; if (part) part.pw += h; }
  }
  // Hours sent to Truck Tracking, Dust or Quarry: never prevailing, but still
  // hours that went to another job.
  for (const b of blobRows) {
    const h = hoursOf(b);
    if (!(h > 0)) continue;
    const d = b.dest && typeof b.dest === 'object' ? b.dest : {};
    const part = partOf(str(d.division), str(d.job_id), d.job_label);
    part.hours += h;
    if (isTravelSent(b)) part.travel += h * asTravel;
    else if (isTruckSent(b, entry)) part.truck += h;
  }

  // The off-site haul first: it is standard wherever it sits, so it comes off
  // the day's work hours before the prevailing hours do, as on a day nobody
  // split. Then more prevailing hours on the rows than the work left (the
  // day's drive booked as work on a prevailing-wage job): that, and each
  // part's prevailing hours by the same factor, so no part carries more than
  // the day paid.
  haul = clamp(haul, 0, work);
  const rowsPw = pw;
  pw = clamp(pw, 0, work - haul);
  if (rowsPw > pw) for (const p of parts.values()) p.pw *= pw / rowsPw;
  return {
    pw: r2(pw),
    haul: r2(haul),
    parts: [...parts.values()].map(p => ({ ...p, hours: r2(p.hours), travel: r2(p.travel), truck: r2(p.truck), pw: r2(p.pw) })),
  };
}

// Only an approved day has cost rows; a submitted one has a proposed split and
// nothing posted yet, and reads by its own job.
const mayBeSplit = e => Boolean(e) && e.entry_type === 'daily' && e.status === 'approved'
  && /^\d{1,18}$/.test(str(e.id));

/**
 * Sets `prevailing_wage` on every entry (mutates in place), and the split
 * figures on every split day:
 *   true / false → read from the job's record (false when the record is gone,
 *                  as the rate fill treats a gone job)
 *   null         → a division with no prevailing wage, or no job attached
 * Entries that are not split days are left without split figures.
 *
 * opts.flagsOnly: read each job's record for its flag, name and number only,
 * never the whole record. Same answers; it is for a reader that runs over a
 * company's whole history (the OT Hours column and Mathis's job overtime,
 * api/job-overtime.js), where whole records would bring back every job's bid
 * items, invoices and old rows for one flag each.
 */
async function attachPrevailingWage(sql, companyCode, entries, opts) {
  const flagsOnly = Boolean(opts && opts.flagsOnly);
  const list = Array.isArray(entries) ? entries : [];
  const ids = [...new Set(list.filter(mayBeSplit).map(e => str(e.id)))];
  const idSet = new Set(ids);

  // The split days' cost rows, and the rows they sent to a blob tab. `kind`
  // marks each line; a line without one is not of this read. The second part
  // finds a row that lost its link by its row id: a range on the row id
  // ("ts<id>-" up to "ts<id>."), which idx_dt_row_id_prefix serves, with the
  // LIKE removeSplitRows uses to be sure of it.
  const rowsBy = new Map();
  const sentBy = new Map();
  if (ids.length) {
    const got = await sql`
      SELECT 'row' AS kind, dt.timesheet_entry_id::text AS entry_id, dt.division, dt.project_id,
             dt.labor_hours::float AS labor_hours, dt.field_type, NULL::jsonb AS sent
        FROM daily_tracking dt
       WHERE dt.company_code = ${companyCode}
         AND dt.timesheet_entry_id = ANY(${ids}::bigint[])
      UNION ALL
      SELECT 'row' AS kind, k.id::text AS entry_id, dt.division, dt.project_id,
             dt.labor_hours::float AS labor_hours, dt.field_type, NULL::jsonb AS sent
        FROM unnest(${ids}::bigint[]) AS k(id)
        JOIN daily_tracking dt
          ON dt.row_id ~>=~ ('ts' || k.id::text || '-') AND dt.row_id ~<~ ('ts' || k.id::text || '.')
       WHERE dt.company_code = ${companyCode}
         AND dt.timesheet_entry_id IS NULL
         AND dt.row_id LIKE ('ts' || k.id::text || '-%')
      UNION ALL
      SELECT 'sent' AS kind, te.id::text AS entry_id, NULL, NULL, NULL, NULL, te.split_destinations AS sent
        FROM timesheet_entries te
       WHERE te.company_code = ${companyCode}
         AND te.id = ANY(${ids}::bigint[])
         AND jsonb_typeof(te.split_destinations) = 'array'
         AND te.split_destinations <> '[]'::jsonb
    `;
    for (const r of Array.isArray(got) ? got : []) {
      if (!r || !idSet.has(str(r.entry_id))) continue;
      const id = str(r.entry_id);
      if (r.kind === 'sent') sentBy.set(id, Array.isArray(r.sent) && r.sent.length ? r.sent : true);
      else if (r.kind === 'row') {
        if (!rowsBy.has(id)) rowsBy.set(id, []);
        rowsBy.get(id).push(r);
      }
    }
  }

  // Every job's flag in one read: the days' own jobs and the jobs their rows went to.
  const keys = new Set(list.map(e => entryKey(companyCode, e)).filter(Boolean));
  for (const rows of rowsBy.values()) {
    for (const r of rows) { const k = jobKey(companyCode, rowDivision(r), r.project_id); if (k) keys.add(k); }
  }
  const pwByKey = new Map();
  const labelByKey = new Map();
  if (keys.size) {
    // Only what is read below: the flag, and the name and number jobLabelOf reads.
    const rows = flagsOnly
      ? await sql`
          SELECT key, jsonb_build_object(
                   'prevailing_wage', value->'prevailing_wage',
                   'project-name',    value->'project-name',
                   'name',            value->'name',
                   'job-number',      value->'job-number',
                   'job_number',      value->'job_number') AS value
            FROM app_data WHERE key = ANY(${[...keys]})`
      : await sql`SELECT key, value FROM app_data WHERE key = ANY(${[...keys]})`;
    for (const r of Array.isArray(rows) ? rows : []) {
      const blob = r && r.value;
      pwByKey.set(r.key, Boolean(blob && typeof blob === 'object' && blob.prevailing_wage === true));
      labelByKey.set(r.key, jobLabelOf(blob));
    }
  }
  const flagOf = (division, jobId) => {
    const k = jobKey(companyCode, division, jobId);
    return k == null ? null : (pwByKey.get(k) === true);
  };
  const labelOf = (division, jobId) => labelByKey.get(jobKey(companyCode, division, jobId)) || '';

  for (const e of list) {
    if (!e) continue;
    const key = entryKey(companyCode, e);
    e.prevailing_wage = key == null ? null : (pwByKey.get(key) === true);
    if (!mayBeSplit(e)) continue;
    const s = splitPrevailing(e, rowsBy.get(str(e.id)) || [], sentBy.get(str(e.id)) || false, flagOf, labelOf);
    if (s) { e.split_pw_hours = s.pw; e.split_pw_haul_hours = s.haul; e.split_parts = s.parts; }
  }
  return entries;
}

module.exports = { attachPrevailingWage, splitPrevailing, PW_PROJECT_PREFIX, jobKey, jobLabelOf };
