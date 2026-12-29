'use strict';
/**
 * The job pages' working days, on the server.
 *
 * _usHolidays, _holidayCache and _isHoliday below are the Schedule tab's own,
 * copied word for word from tracker.html (the same text is on paving.html,
 * kiewit-pinetree.html and kiewit-mansio.html), so a day the Schedule tab
 * skips as a holiday is skipped here too. scripts/test-work-calendar.js lifts
 * the page's functions from all four pages, checks their text is this text,
 * and compares every date from 2024 to 2030. Change them on the pages first,
 * then here, word for word.
 *
 * As the pages have it, ten holidays: New Year's Day, Independence Day,
 * Veterans Day and Christmas Day (on a Saturday, the Friday before; on a
 * Sunday, the Monday after), and Martin Luther King Jr. Day, Presidents Day,
 * Memorial Day, Labor Day, Columbus Day and Thanksgiving. Juneteenth is not
 * one. A New Year's Day on a Saturday is listed as December 31 of that same
 * year (a weekend day), so the Friday before it, the last day of the year
 * before, stays a working day (Friday 2027-12-31 and Friday 2032-12-31, for
 * instance): the pages count it so, and so does this.
 *
 * Used by the morning list (api/lib/mathis-briefing.js) for "the previous
 * working day" whose daily entries it looks for.
 */

/** US federal holidays for a given year (observed dates, Mon–Fri only). */
function _usHolidays(year) {
  const h = new Set();
  const ymd = (y, m, d) => `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
  // Fixed-date holidays — shift to nearest weekday if on weekend
  const fixedObs = (m, d) => {
    const dt = new Date(year, m - 1, d);
    const dow = dt.getDay();
    if (dow === 0) dt.setDate(d + 1);       // Sunday → Monday
    else if (dow === 6) dt.setDate(d - 1);  // Saturday → Friday
    return ymd(year, dt.getMonth() + 1, dt.getDate());
  };
  h.add(fixedObs(1,  1));   // New Year's Day
  h.add(fixedObs(7,  4));   // Independence Day
  h.add(fixedObs(11, 11));  // Veterans Day
  h.add(fixedObs(12, 25));  // Christmas Day
  // Floating holidays
  const nthWeekday = (m, wd, n) => {
    const dt = new Date(year, m - 1, 1); let cnt = 0;
    while (true) { if (dt.getDay() === wd && ++cnt === n) break; dt.setDate(dt.getDate() + 1); }
    return ymd(year, m, dt.getDate());
  };
  const lastWeekday = (m, wd) => {
    const dt = new Date(year, m, 0);
    while (dt.getDay() !== wd) dt.setDate(dt.getDate() - 1);
    return ymd(year, m, dt.getDate());
  };
  h.add(nthWeekday(1,  1, 3));  // MLK Day: 3rd Mon Jan
  h.add(nthWeekday(2,  1, 3));  // Presidents Day: 3rd Mon Feb
  h.add(lastWeekday(5, 1));     // Memorial Day: last Mon May
  h.add(nthWeekday(9,  1, 1));  // Labor Day: 1st Mon Sep
  h.add(nthWeekday(10, 1, 2));  // Columbus Day: 2nd Mon Oct
  h.add(nthWeekday(11, 4, 4));  // Thanksgiving: 4th Thu Nov
  return h;
}
const _holidayCache = {};
function _isHoliday(dateStr) {
  const y = parseInt(dateStr);
  if (!_holidayCache[y]) _holidayCache[y] = _usHolidays(y);
  return _holidayCache[y].has(dateStr);
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;
const isoOf = t => new Date(t).toISOString().slice(0, 10);

/** Whether a YYYY-MM-DD day is a working day on the job pages: Monday to Friday, not a holiday above. */
function isWorkday(iso) {
  if (typeof iso !== 'string' || !ISO_DAY.test(iso)) return false;
  const t = Date.parse(iso + 'T00:00:00Z');
  if (Number.isNaN(t)) return false;
  const wd = new Date(t).getUTCDay();
  return wd !== 0 && wd !== 6 && !_isHoliday(iso);
}

/**
 * The working day before a YYYY-MM-DD day (the office's today, for the
 * morning list): weekends and the holidays above passed over, so Monday
 * reads the Friday before, and Monday 2026-12-28 reads Thursday 2026-12-24
 * (Christmas Day on the Friday). null for a day that is not one.
 */
function prevWorkday(iso) {
  if (typeof iso !== 'string' || !ISO_DAY.test(iso)) return null;
  let t = Date.parse(iso + 'T00:00:00Z');
  if (Number.isNaN(t)) return null;
  // No run of non-working days on this calendar is longer than four.
  for (let i = 0; i < 10; i++) {
    t -= DAY_MS;
    if (isWorkday(isoOf(t))) return isoOf(t);
  }
  return null;
}

module.exports = { _usHolidays, _isHoliday, isWorkday, prevWorkday };
