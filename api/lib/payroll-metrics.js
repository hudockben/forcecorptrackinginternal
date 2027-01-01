'use strict';

// Payroll roll-up arithmetic, ported from payroll.html's buildReportModel so the
// server (Mathis's payroll digest) reads the hours payroll is looking at.
//
// A pure function over timesheet entries already fetched from
// timesheet_entries, with `prevailing_wage` resolved onto each one (it lives on
// the project blob, not the timesheet row — see attachPrevailingWage in
// api/timesheet-entries.js for the rule).
//
// The rules that matter, all of them payroll.html's:
//
//   • Hours are work + travel. That is what the worker is owed for the day.
//   • Only submitted and approved entries carry hours. A draft is not payroll's
//     business yet.
//   • Travel is never paid at the prevailing rate. On a prevailing-wage job the
//     work hours are prevailing and the travel falls to standard, so prevailing
//     + standard still add up to the total.
//   • An OFF-SITE HAUL is standard for the same reason travel is, and it is the
//     same kind of fact: the man never worked the site. A driver running dirt
//     to and from a prevailing-wage job is owed his hours, but not the
//     prevailing premium, because the premium is for work ON the covered site.
//     A haul ON the site is ordinary covered work and stays prevailing — which
//     is why haul_type has two values and not one. See the column comment in
//     neon-schema.sql for where the answer comes from.
//   • ONLY THE HOURS HE ACTUALLY HAULED. A driver who runs to the site and then
//     gets out and works it did both in one day, and haul_type on its own
//     cannot say how much of each — it answered for the whole block. Payroll's
//     split says so instead, in TWO figures, because one column cannot answer
//     two questions: haul_hours is every work hour the truck bought, and
//     haul_off_site_hours is the share of them hauled TO OR FROM the site. The
//     second is what moves a man's hours out of prevailing; the first is what
//     the reports call his truck hours. They differ only on a day holding both
//     kinds of haul, which is a day payroll describes one row at a time. An
//     entry with both null was never split, and reads as the whole day, which
//     is exactly how it behaved before either column existed.
//   • Only an explicit true is prevailing. false and null — the divisions with
//     no prevailing-wage concept — are standard.
//   • travel_to_site + travel_to_shop are the two legs behind travel_hours as
//     entered. An entry saved with only the sum contributes nothing to the legs,
//     so they can add to less than travel_hours; travel_hours stays the
//     authoritative figure.
//   • AN APPROVED DAY OFF IS PAID FOR THE HOURS THE ENTRY SAYS, and they are not
//     hours worked. A half day is four; an entry that does not say is a full day
//     of eight. They stay out of the forty, out of prevailing and out of
//     standard, and are added back only in totalPaidHours — see the paid-leave
//     section below.

const num = v => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const COUNTED_STATUSES = new Set(['submitted', 'approved']);

/**
 * How many of a day's WORK hours the truck bought, and so fall to the standard
 * rate on a prevailing-wage job.
 *
 * Only an off-site haul moves anything: a haul on the site is ordinary covered
 * work, and a day that was not a haul at all has nothing to move.
 *
 * Read off haul_off_site_hours, which counts exactly those legs. haul_hours is
 * the WIDER figure — every hour in the truck, on site or off — and the two
 * differ on a day holding both kinds of haul, which is a day payroll can now
 * describe one row at a time. Reading the wide one here would have paid the man
 * the standard rate for hours he spent hauling on the covered site.
 *
 *   haul_off_site_hours n    → payroll separated the legs. n of the hours in
 *                              the truck were to or from the site; every other
 *                              hour of the day stays prevailing.
 *   haul_off_site_hours null → the column predates this entry's approval. Fall
 *                              back to haul_hours, which on such a day is the
 *                              same number: the entry carried one haul_type, so
 *                              every hour in the truck was an off-site one.
 *   haul_hours null too      → never split at all, so the answer is still the
 *                              one haul_type gave on its own: all of it. This is
 *                              what keeps every fortnight approved before either
 *                              column existed reporting the hours it always did.
 *
 * Clamped to the day, because prevailing + standard must still add up to the
 * hours the man is owed — reclassifying hours may never create or destroy any.
 *
 * Mirrored in payroll.html (offSiteHaulWork). The two must agree: Mathis's
 * payroll digest reads the fortnight from here and the Payroll page is where it
 * is checked.
 */
function offSiteHaulWork(e, work) {
  if (!e || e.haul_type !== 'off_site') return 0;
  // A figure we cannot read is not a zero. num() would make it one, and that
  // would pay a whole hauled day at the prevailing rate on the strength of a
  // value nobody can parse. Each unreadable value falls through to the next
  // answer below it, ending at what haul_type said on its own — all of it —
  // which is the answer these columns refine, never reverse.
  const off = e.haul_off_site_hours == null ? null : Number(e.haul_off_site_hours);
  if (off != null && Number.isFinite(off)) return Math.min(Math.max(off, 0), work);
  if (e.haul_hours == null) return work;
  const h = Number(e.haul_hours);
  if (!Number.isFinite(h)) return work;
  return Math.min(Math.max(h, 0), work);
}

/**
 * How many of a day's WORK hours pay the prevailing rate.
 *
 * A day payroll split across jobs is read by the job each part went to (the
 * owner's rule, 2026-12-29): the server works that out from the cost rows the
 * split posted and puts it on the entry as split_pw_hours (see
 * api/lib/split-prevailing.js), so four hours of a standard day sent to a
 * prevailing-wage job are prevailing, and four hours of a prevailing day sent
 * to a standard job are not — the same hours the job cost tab prices at those
 * rates.
 *
 * Every other day is read by its own job, as always: all its work hours when
 * the job is prevailing wage, less the off-site haul (offSiteHaulWork), and
 * none otherwise. Travel is never prevailing either way.
 *
 * Clamped to the day, so prevailing + standard is still the whole day.
 *
 * Mirrored in payroll.html (prevailingWorkHours). The two must agree.
 */
function prevailingWorkHours(e, work) {
  const s = e && e.split_pw_hours != null ? Number(e.split_pw_hours) : NaN;
  if (Number.isFinite(s)) return Math.min(Math.max(s, 0), work);
  return e && e.prevailing_wage === true ? work - offSiteHaulWork(e, work) : 0;
}

/**
 * The off-site haul hours the prevailing rule took OUT of prevailing on this
 * day (payrollMetrics' haulHours): on a split day, those on the prevailing-wage
 * jobs its parts went to (split_pw_haul_hours); otherwise the day's off-site
 * haul when its own job is prevailing wage, and none when it is not, because a
 * haul on a standard job was standard either way.
 */
function prevailingHaulHours(e, work) {
  const s = e && e.split_pw_hours != null ? Number(e.split_pw_hours) : NaN;
  if (Number.isFinite(s)) {
    const h = Number(e.split_pw_haul_hours);
    return Number.isFinite(h) ? Math.min(Math.max(h, 0), Math.max(0, work - Math.min(Math.max(s, 0), work))) : 0;
  }
  return e && e.prevailing_wage === true ? offSiteHaulWork(e, work) : 0;
}

/**
 * How many of a day's WORK hours the man spent IN THE TRUCK — either haul, on
 * site or off.
 *
 * A different question from offSiteHaulWork above, and deliberately not the
 * same function. That one asks which hours lose the prevailing premium, and an
 * on-site haul loses nothing: the man is on the covered site, so those hours
 * stay prevailing. This one asks what he was DOING, and hauling inside the
 * fence is still driving, not labour on the job.
 *
 * It feeds truckHours, which moves no money at all — it splits the hours
 * already counted in workHours into the ones that produced work on the ground
 * and the ones that moved a truck. Do not confuse it with haulHours, which is
 * the narrower figure: off-site hours reclassified OUT of prevailing.
 *
 * Mirrored in payroll.html (haulWorkHours). The two must agree, for the same
 * reason offSiteHaulWork's copies must.
 */
function haulWorkHours(e, work) {
  const t = e && e.haul_type;
  if (t !== 'on_site' && t !== 'off_site') return 0;
  if (e.haul_hours == null) return work;
  const h = Number(e.haul_hours);
  if (!Number.isFinite(h)) return work;
  return Math.min(Math.max(h, 0), work);
}

// ── Paid leave ───────────────────────────────────────────────────────────────
//
// AN APPROVED DAY OFF IS PAID, AND THE ENTRY SAYS FOR HOW LONG. Vacation,
// holiday, sick, jury duty, bereavement — the reason changes nothing about the
// pay. What does change it is the length: HALF DAYS HAPPEN. A man takes the
// morning for an appointment and works the afternoon, and the four hours he is
// owed are four, not eight.
//
// So the figure is read off time_off_hours, and PAID_LEAVE_HOURS is what a day
// off means when nobody narrowed it — a full one. The column is nullable with
// no DDL default precisely so those two stay distinguishable; see its comment
// in neon-schema.sql.
//
//   n     → n paid hours. A half day is 4, and 0 is a real answer — an UNPAID
//           day off, which is not the same fact as nobody answering.
//   null  → nobody said, or an entry approved before the column existed. Reads
//           as a FULL day, which is exactly what it has always paid. No
//           fortnight changes its numbers on deploy.
//
// Until any of this existed the payroll report said nothing at all: a fortnight
// with two approved vacation days read 25.00 hours across every column, and the
// sixteen hours the man was owed lived in whoever remembered them.
//
// ONLY AN APPROVED DAY. A submitted request is a day the supervisor has still
// to answer and is owed nothing yet, whatever hours it asks for; a draft was
// never even asked for. The pending days are carried separately, as
// pendingOffHours — at the hours they ask for, so payroll can see what the
// approval queue is actually worth before it runs the cycle — but the paid
// figure counts approved days only, the same way approvedHours does.
//
// NEVER TOWARD THE FORTY. Paid leave is hours PAID, not hours WORKED, and hours
// not worked cannot push a week into overtime — see the overtime section below,
// which only ever looks at 'daily' entries. A man with 36 worked hours and a
// paid holiday is paid 44 hours and no overtime, and that is not an oversight.
//
// NEVER PREVAILING, AND NOT STANDARD EITHER. The prevailing premium is for work
// on a covered site and a man on vacation worked no site at all. But leave does
// not fall into stdHours either: that pair splits the hours WORKED by the rate
// they are paid at, and leave is not among them. It is counted on its own —
// offHours — and added back at the end, in totalPaidHours. So pwHours + stdHours
// still equals the hours worked, exactly as it did, and nothing that reads
// those two columns had its answer changed by this.
const PAID_LEAVE_HOURS = 8;

/** The longest a single day off can pay, so one bad row cannot invent a week. */
const MAX_LEAVE_HOURS = 24;

/**
 * What a time-off entry pays.
 *
 * The entry's own hours once approved, a full day when it does not say, nothing
 * before approval, and nothing at all for a 'daily' row — which is why callers
 * can hand it any entry.
 *
 * A figure we cannot read is NOT a zero, and this is the same judgement
 * offSiteHaulWork makes above: num() would turn an unreadable value into 0 and
 * pay a man nothing for a day the office signed off. Each unreadable value
 * falls through to the answer the column refines — a full day — which is what
 * this entry paid before anyone could narrow it.
 */
function timeOffPayHours(e) {
  if (!e || e.entry_type !== 'time_off') return 0;
  if (e.status !== 'approved') return 0;
  return leaveHoursOf(e);
}

/**
 * How long a time-off entry SAYS it is, approved or not.
 *
 * Split out from timeOffPayHours because the pending queue is measured in the
 * same hours it will eventually be paid in — a pending half day is four hours
 * of exposure, not eight — and that figure is wanted before anybody approves
 * anything. Whether it is OWED is the caller's question, not this one's.
 */
function leaveHoursOf(e) {
  if (!e || e.entry_type !== 'time_off') return 0;
  if (e.time_off_hours == null) return PAID_LEAVE_HOURS;
  const h = Number(e.time_off_hours);
  // Negative is as unreadable as NaN: there is no such day.
  if (!Number.isFinite(h) || h < 0) return PAID_LEAVE_HOURS;
  return Math.min(h, MAX_LEAVE_HOURS);
}

// ── Overtime ─────────────────────────────────────────────────────────────────
//
// Overtime is a WEEKLY fact, and everything else on this page is a fortnight.
// The two must not be confused: 79.75 hours over a two-week period is not
// 39.75 hours of overtime, it is two weeks measured one at a time, and it may
// be no overtime at all. Anything past the fortieth hour OF A WEEK is overtime;
// nothing else is.
//
// The week runs MONDAY THROUGH SUNDAY. That is not a preference — the pay
// period is built out of exactly two of them (biweeklyPayPeriod in
// api/executive/report.js ends on a Sunday and starts thirteen days earlier,
// and payPeriodWindow in timesheet.html spans Monday of last week to Sunday of
// this one), so a Monday-start week nests inside the period with nothing
// straddling its edges.
//
// WHAT COUNTS TOWARD THE FORTY. Work plus travel, on submitted and approved
// daily entries — the same hours the man is owed for the day, because travel
// time on the clock is time worked. TIME OFF DOES NOT COUNT. Holiday and
// vacation are paid leave, not hours worked, and hours not worked never push a
// week into overtime.
const OT_WEEKLY_THRESHOLD = 40;

/**
 * The Monday of the week a YYYY-MM-DD work date falls in, as YYYY-MM-DD.
 *
 * Parsed as UTC on purpose. `new Date('2026-08-31')` is midnight UTC, but
 * `new Date(2026, 7, 31)` is midnight local, and west of Greenwich the first
 * one read back through local getters is the previous day — which would file a
 * Monday's hours in the week before and move the overtime line by a whole day.
 * Every step here stays in UTC so the calendar date is the only thing that
 * matters.
 *
 * Returns null for anything that is not a date, so an unreadable row is left
 * out of the overtime arithmetic rather than dropped into an invented week.
 */
function weekStartOf(workDate) {
  const d = String(workDate == null ? '' : workDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(t.getTime())) return null;
  // getUTCDay is 0=Sun..6=Sat; Monday is the start, so Sunday counts back six.
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}

/** The Sunday closing the week a Monday opens. */
function weekEndOf(weekStart) {
  const t = new Date(`${weekStart}T00:00:00Z`);
  if (Number.isNaN(t.getTime())) return weekStart;
  t.setUTCDate(t.getUTCDate() + 6);
  return t.toISOString().slice(0, 10);
}

/**
 * Oldest first, and DETERMINISTIC when two entries share a date.
 *
 * This order decides which hours are the overtime ones — the walk stops
 * counting regular at the fortieth hour, so on a day that straddles it the
 * entry sorted first keeps the regular hours and the other takes the overtime.
 * A split day is two rows on one date, which is exactly the case where the
 * question is live.
 *
 * `id` is the last resort because it is the only field every caller has: a
 * caller that forgets to SELECT created_at would otherwise leave two rows
 * comparing equal, and the answer would fall to whatever order the database
 * happened to return them in — different from the Payroll page's, for the same
 * fortnight, with nothing to show why.
 */
/**
 * A timestamp the comparator can actually order.
 *
 * The Neon driver hands TIMESTAMPTZ back as a JS Date, and String(Date) is
 * "Fri Aug 28 2026 09:00:00 GMT+0000" — which sorts BY THE NAME OF THE WEEKDAY.
 * Two blocks on one work_date, split apart on different days, then order by
 * whether their creation days were a "Fri" or a "Mon". The browser gets the same
 * column as an ISO string over JSON and orders it correctly, so the two
 * disagreed about which block was the overtime one on the same fortnight —
 * exactly what the ORDER BY was added to prevent.
 */
function stampKey(v) {
  if (v == null) return '';
  // Duck-typed rather than instanceof: a Date from another realm is still a date.
  if (typeof v === 'object' && typeof v.getTime === 'function') {
    const t = v.getTime();
    return Number.isNaN(t) ? '' : v.toISOString();
  }
  return String(v);
}

/**
 * Compare two ids the way the DATABASE orders them.
 *
 * id is a bigserial, so it counts up with time and is the tiebreak of last
 * resort. As text "10" sorts before "9", which is the reverse of both the
 * SQL ORDER BY and the order the rows were actually created — the later block
 * would take the regular hours and the earlier one the overtime. Digits are
 * compared by length first, which is exact for a bigint of any size and needs
 * no Number conversion to lose precision on.
 */
function compareIds(a, b) {
  const sa = a == null ? '' : String(a);
  const sb = b == null ? '' : String(b);
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    return sa.length - sb.length || (sa < sb ? -1 : sa > sb ? 1 : 0);
  }
  return sa.localeCompare(sb);
}

function byDateThenCreated(a, b) {
  return String(a.work_date || '').localeCompare(String(b.work_date || ''))
      || stampKey(a.created_at).localeCompare(stampKey(b.created_at))
      || compareIds(a.id, b.id);
}

/**
 * One employee's hours, split week by week into regular and overtime, with the
 * overtime split again by the rate it is paid at.
 *
 * THE SECOND SPLIT IS THE POINT. A prevailing-wage overtime hour and a standard
 * overtime hour are not the same money: the prevailing premium is one and a
 * half times the BASE rate plus the FULL fringe, the fringe never multiplied,
 * so payroll cannot compute the week from a single overtime figure. It needs to
 * know how many of those hours were covered work.
 *
 * WHICH HOURS ARE THE OVERTIME ONES. The ones worked last. Entries are walked
 * oldest first and the hours past the fortieth are the overtime; each keeps the
 * classification it already had, which is the "rate in effect" method. For the
 * single entry that STRADDLES the fortieth hour, its overtime is split across
 * its own prevailing/standard mix pro rata — nothing on a timesheet says which
 * hour of a day came last, and inventing an order to answer that would be
 * guessing at money.
 *
 * Either way prevailing OT + standard OT = OT, and regular + OT = the hours he
 * is owed. Classifying hours may never create or destroy any.
 *
 * `range` is the window the entries were fetched for ({ from, to }, either
 * side optional). A week reaching outside it is flagged `clipped`: its missing
 * days were never loaded, so its overtime is a floor and not a total.
 */
function weeklyOvertime(entries, range) {
  const from = range && range.from ? String(range.from).slice(0, 10) : '';
  const to   = range && range.to   ? String(range.to).slice(0, 10)   : '';

  const byWeek = new Map();
  for (const e of (Array.isArray(entries) ? entries : [])) {
    if (!e || e.entry_type !== 'daily' || !COUNTED_STATUSES.has(e.status)) continue;
    const wk = weekStartOf(e.work_date);
    if (!wk) continue;
    if (!byWeek.has(wk)) byWeek.set(wk, []);
    byWeek.get(wk).push(e);
  }

  const weeks = [];
  for (const wk of [...byWeek.keys()].sort()) {
    const list = byWeek.get(wk).slice().sort(byDateThenCreated);
    let cum = 0, totalHours = 0, otHours = 0, otPwHours = 0, otStdHours = 0;
    const rows = [];
    for (const e of list) {
      const work   = num(e.computed_hours);
      const travel = num(e.travel_hours);
      const total  = work + travel;
      // The same prevailing/standard split the rest of this module makes, so
      // the overtime columns can never disagree with the columns beside them.
      const pw  = prevailingWorkHours(e, work);
      const std = total - pw;

      const before = cum;
      cum += total;
      const ot = Math.max(0,
        Math.max(0, cum - OT_WEEKLY_THRESHOLD) - Math.max(0, before - OT_WEEKLY_THRESHOLD));
      // 1 once the whole entry is past the line, 0 while it is under it, and a
      // fraction only for the one entry that crosses it.
      const share = total > 0.000001 ? Math.min(1, Math.max(0, ot / total)) : 0;
      const otPw  = pw  * share;
      const otStd = std * share;

      rows.push({ entry: e, hours: total, pwHours: pw, stdHours: std,
                  otHours: ot, otPwHours: otPw, otStdHours: otStd });
      totalHours += total; otHours += ot; otPwHours += otPw; otStdHours += otStd;
    }
    const weekEnd = weekEndOf(wk);
    weeks.push({
      weekStart:  wk,
      weekEnd,
      totalHours,
      regHours:   totalHours - otHours,
      otHours, otPwHours, otStdHours,
      // The filter cut this week in half. Days outside the range were never
      // fetched, so the forty may already have been passed on hours nobody here
      // can see — the figure below it is a floor, not an answer.
      clipped: Boolean((from && wk < from) || (to && weekEnd > to)),
      rows,
    });
  }

  const sum = k => weeks.reduce((s, w) => s + w[k], 0);
  return {
    weeks,
    totalHours: sum('totalHours'),
    regHours:   sum('regHours'),
    otHours:    sum('otHours'),
    otPwHours:  sum('otPwHours'),
    otStdHours: sum('otStdHours'),
    clipped:    weeks.some(w => w.clipped),
  };
}

function emptyEmployee(username) {
  return {
    username,
    workHours: 0, travelToSite: 0, travelToShop: 0, travelHours: 0,
    pwHours: 0, stdHours: 0, haulHours: 0,
    // The part of workHours spent driving rather than labouring — both hauls,
    // and a note on the split rather than a bucket of its own: it is already
    // inside workHours. haulHours above is the OTHER haul figure (off-site
    // hours taken out of prevailing); the two are not interchangeable.
    truckHours: 0,
    // Filled in per employee by weeklyOvertime once every entry is in hand —
    // overtime cannot be accumulated a row at a time, because whether an hour
    // is overtime depends on the whole week around it.
    regHours: 0, otHours: 0, otPwHours: 0, otStdHours: 0,
    weeks: [], otClipped: false,
    pendingHours: 0, approvedHours: 0,
    // Days of time off, and what they pay. The counts are the requests; the
    // hours are what each entry says it is worth — a half day is 4, an unpaid
    // day 0, and PAID_LEAVE_HOURS only when the entry does not say — approved
    // days only. See the paid-leave section above for the fallback, and for why
    // the pending ones are held apart.
    pendingOff: 0, approvedOff: 0,
    offHours: 0, pendingOffHours: 0,
    daysWorked: 0,
    divisions: new Set(),
    _dates: new Set(),
    _entries: [],
  };
}

const TOTAL_KEYS = [
  'workHours', 'travelToSite', 'travelToShop', 'travelHours',
  'pwHours', 'stdHours', 'haulHours', 'truckHours',
  'regHours', 'otHours', 'otPwHours', 'otStdHours',
  'pendingHours', 'approvedHours',
  'pendingOff', 'approvedOff', 'offHours', 'pendingOffHours', 'daysWorked',
];

function payrollMetrics({ entries, periodStart, periodEnd }) {
  const byUser = new Map();

  for (const e of (Array.isArray(entries) ? entries : [])) {
    if (!e) continue;
    const u = e.username || '—';
    if (!byUser.has(u)) byUser.set(u, emptyEmployee(u));
    const acc = byUser.get(u);
    if (e.division) acc.divisions.add(String(e.division));
    acc._entries.push(e);

    if (e.entry_type === 'daily') {
      const work   = num(e.computed_hours);
      const travel = num(e.travel_hours);
      const h      = work + travel;

      if (COUNTED_STATUSES.has(e.status)) {
        acc.workHours    += work;
        acc.travelHours  += travel;
        acc.travelToSite += num(e.travel_to_site_hours);
        acc.travelToShop += num(e.travel_to_shop_hours);
        // The hours the truck bought join the travel in the standard bucket;
        // whatever is left of the work he did on the covered site, and is owed
        // the premium for. Every other case is unchanged: 'on_site' and null
        // both come back 0 here and fall through to the old rule.
        // A day split across jobs reads each part by its own job
        // (prevailingWorkHours); prevailing + standard is still the day.
        const pw = prevailingWorkHours(e, work);
        acc.pwHours  += pw;
        acc.stdHours += h - pw;
        // Only hours this rule actually MOVED. A driver's off-site haul on a
        // job that was never prevailing wage is standard either way, and
        // counting it here had the executive strip report "40.00 h off-site
        // haul excluded" beside a prevailing total of 0.00 — describing a
        // reclassification that never happened.
        acc.haulHours += prevailingHaulHours(e, work);
        // Separately from the rate, and on every job: how much of the day was
        // spent in the truck rather than working the ground. This moves no
        // hours between buckets — it splits the ones already in workHours, so
        // a production rate can be measured against the labour that produced
        // it. An on-site haul counts here and not above, because it is driving
        // that keeps its premium.
        acc.truckHours += haulWorkHours(e, work);
        // Distinct dates worked, so two entries on one day are one day.
        const d = String(e.work_date || '').slice(0, 10);
        if (d) acc._dates.add(d);
      }
      if (e.status === 'submitted') acc.pendingHours  += h;
      if (e.status === 'approved')  acc.approvedHours += h;
    } else if (e.entry_type === 'time_off') {
      // A day off pays nothing until somebody approves it, so the hours follow
      // the same submitted/approved line the daily hours do. offHours is what
      // payroll owes; pendingOffHours is what the queue is worth if it is signed
      // off — at the hours each request actually asks for — and is never added
      // into a paid total.
      if (e.status === 'submitted') { acc.pendingOff++;  acc.pendingOffHours += leaveHoursOf(e); }
      if (e.status === 'approved')  { acc.approvedOff++; acc.offHours        += timeOffPayHours(e); }
    }
  }

  const employees = [...byUser.values()]
    .map(r => {
      r.daysWorked = r._dates.size;
      delete r._dates;
      // Overtime, week by week, from the same entries the totals above were
      // built from. Done here rather than in the loop because the fortieth hour
      // of a week is only knowable once the whole week has arrived.
      const ot = weeklyOvertime(r._entries, { from: periodStart, to: periodEnd });
      delete r._entries;
      r.weeks      = ot.weeks;
      r.regHours   = ot.regHours;
      r.otHours    = ot.otHours;
      r.otPwHours  = ot.otPwHours;
      r.otStdHours = ot.otStdHours;
      r.otClipped  = ot.clipped;
      // Total is pending + approved, the way the page's Total column reads it.
      r.totalHours = r.pendingHours + r.approvedHours;
      // And what the man is actually paid for: the hours he worked plus the
      // days he was signed off for. Kept as a separate figure rather than
      // folded into totalHours, because totalHours is the hours WORKED and has
      // to keep equalling regHours + otHours — the overtime split is measured
      // against it, and paid leave was never in it.
      r.totalPaidHours = r.totalHours + r.offHours;
      r.divisions  = [...r.divisions].sort();
      r.hasPending = r.pendingHours > 0.001;
      return r;
    })
    .sort((a, b) => a.username.localeCompare(b.username));

  const totals = { employees: employees.length };
  for (const k of TOTAL_KEYS) {
    totals[k] = employees.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  }
  totals.totalHours = totals.pendingHours + totals.approvedHours;
  totals.totalPaidHours = totals.totalHours + totals.offHours;
  // Overtime is per person per week, so a crew total is the sum of the people
  // and never a re-measurement of the crew — four men at 30 hours is 120 hours
  // and no overtime at all.
  totals.otClipped = employees.some(e => e.otClipped);

  return { periodStart, periodEnd, employees, totals };
}

module.exports = {
  payrollMetrics, COUNTED_STATUSES, offSiteHaulWork, haulWorkHours, prevailingWorkHours, prevailingHaulHours,
  weeklyOvertime, weekStartOf, weekEndOf, OT_WEEKLY_THRESHOLD,
  PAID_LEAVE_HOURS, MAX_LEAVE_HOURS, timeOffPayHours, leaveHoursOf,
  stampKey, compareIds,
};
