#!/usr/bin/env node
'use strict';
/**
 * The server's working days are the Schedule tab's (ontology plan Q10, answer
 * A): api/lib/work-calendar.js carries the job pages' holiday list word for
 * word, and the morning list's "previous working day" passes over it.
 *
 * Run: node scripts/test-work-calendar.js
 *
 *   1. _usHolidays and _isHoliday (and the _holidayCache they share) lifted
 *      with scripts/lib/fn-source.js from tracker.html, paving.html,
 *      kiewit-pinetree.html and kiewit-mansio.html: the same text on every
 *      page, and the module's is that text.
 *   2. Every date from 2024-01-01 to 2030-12-31: each page's _isHoliday and
 *      the module's agree, and the module's isWorkday is "Monday to Friday
 *      and not a page holiday"; prevWorkday is the latest such day before.
 *   3. The list as the pages have it, written out for 2026 to 2028 (ten
 *      holidays, no Juneteenth, a weekend's fixed holiday on the Friday
 *      before or the Monday after, and New Year's Day 2028, a Saturday,
 *      listed as 2028-12-31, leaving Friday 2027-12-31 a working day).
 *   4. The cases: Monday 2026-12-28 → Thursday 2026-12-24 (Christmas on the
 *      Friday); a Tuesday after a Monday holiday → the Friday before it
 *      (2027-01-19 → 2027-01-15, 2026-09-08 → 2026-09-04); Monday after
 *      Thanksgiving week → its Friday (2026-11-30 → 2026-11-27); an ordinary
 *      Monday → its Friday; Saturday and Sunday → that Friday.
 *
 * No database, no network.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { requireFn } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
const PAGES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
const cal = require(path.join(ROOT, 'api/lib/work-calendar.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); }
}
const section = t => console.log(`\n[${t}]`);

const modSrc = fs.readFileSync(path.join(ROOT, 'api/lib/work-calendar.js'), 'utf8');
const CACHE_LINE = 'const _holidayCache = {};';

// ── 1. the text ──────────────────────────────────────────────────────────────
section('1. the page\'s holiday functions, word for word');
const pages = {};
for (const file of PAGES) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  let hol, is;
  try { hol = requireFn(src, '_usHolidays', file); is = requireFn(src, '_isHoliday', file); }
  catch (e) { assert(`${file}: _usHolidays and _isHoliday lift`, false, e.message); continue; }
  // The cache line sits between them on every page.
  const between = src.slice(src.indexOf(hol) + hol.length, src.indexOf(is));
  assert(`${file}: _usHolidays, then "${CACHE_LINE}", then _isHoliday`, between.trim() === CACHE_LINE, between.slice(0, 120));
  assert(`${file}: the module's _usHolidays is the page's, word for word`, requireFn(modSrc, '_usHolidays', 'work-calendar.js') === hol);
  assert(`${file}: the module's _isHoliday is the page's, word for word`, requireFn(modSrc, '_isHoliday', 'work-calendar.js') === is);
  assert(`${file}: and the module carries the same cache line between them`,
    modSrc.includes(hol + '\n' + CACHE_LINE + '\n' + is));
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`${hol}\n${CACHE_LINE.replace('const', 'var')}\n${is}`, ctx, { filename: file });
  pages[file] = ctx;
}

// ── 2. every date, 2024–2030 ─────────────────────────────────────────────────
section('2. every date from 2024 to 2030');
{
  const days = [];
  for (let t = Date.UTC(2024, 0, 1); t <= Date.UTC(2030, 11, 31); t += 86400000) days.push(new Date(t).toISOString().slice(0, 10));
  const wdOf = iso => new Date(iso + 'T00:00:00Z').getUTCDay();
  for (const file of Object.keys(pages)) {
    const ctx = pages[file];
    const off = days.filter(d => ctx._isHoliday(d) !== cal._isHoliday(d));
    assert(`${file}: _isHoliday agrees with the module on all ${days.length} days`, off.length === 0, off.slice(0, 10));
    const work = days.filter(d => cal.isWorkday(d) !== (wdOf(d) !== 0 && wdOf(d) !== 6 && !ctx._isHoliday(d)));
    assert(`${file}: isWorkday is Monday to Friday and not a page holiday, every day`, work.length === 0, work.slice(0, 10));
    const prevOff = [];
    days.forEach(d => {
      let t = Date.parse(d + 'T00:00:00Z'), want = null;
      for (let i = 0; i < 10 && !want; i++) {
        t -= 86400000;
        const s = new Date(t).toISOString().slice(0, 10);
        if (wdOf(s) !== 0 && wdOf(s) !== 6 && !ctx._isHoliday(s)) want = s;
      }
      if (cal.prevWorkday(d) !== want) prevOff.push([d, cal.prevWorkday(d), want]);
    });
    assert(`${file}: prevWorkday is the latest such day before, every day`, prevOff.length === 0, prevOff.slice(0, 5));
  }
  const counts = {};
  for (let y = 2024; y <= 2030; y++) counts[y] = [...cal._usHolidays(y)].length;
  assert('ten holidays every year', Object.values(counts).every(n => n === 10), counts);
}

// ── 3. the list ──────────────────────────────────────────────────────────────
section('3. the list, as the pages have it');
{
  const list = y => [...cal._usHolidays(y)].sort();
  for (const y of [2026, 2027, 2028]) console.log(`  (list) ${y}: ${list(y).join(' ')}`);
  assert('2026: Fri Jan 1, Jan 19, Feb 16, May 25, Fri Jul 3 (the 4th a Saturday), Sep 7, Oct 12, Wed Nov 11, Nov 26, Fri Dec 25',
    JSON.stringify(list(2026)) === JSON.stringify(['2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-07-03', '2026-09-07', '2026-10-12', '2026-11-11', '2026-11-26', '2026-12-25']), list(2026));
  assert('no Juneteenth (2026-06-19, a Friday, is a working day)', !cal._isHoliday('2026-06-19') && cal.isWorkday('2026-06-19'));
  assert('2027: Christmas on a Saturday → Friday 2027-12-24; July 4 on a Sunday → Monday 2027-07-05',
    cal._isHoliday('2027-12-24') && !cal._isHoliday('2027-12-25') && cal._isHoliday('2027-07-05') && !cal._isHoliday('2027-07-04'));
  assert('2028: New Year\'s Day on a Saturday is listed as 2028-12-31 (as the pages have it), so Friday 2027-12-31 works',
    cal._isHoliday('2028-12-31') && !cal._isHoliday('2027-12-31') && cal.isWorkday('2027-12-31'), list(2028));
  assert('the day after Thanksgiving is a working day (2026-11-27)', cal.isWorkday('2026-11-27'));
}

// ── 4. the morning list's cases ──────────────────────────────────────────────
section('4. the previous working day');
for (const [today, want, what] of [
  ['2026-12-28', '2026-12-24', 'Monday 2026-12-28 → Thursday 2026-12-24 (Christmas on the Friday)'],
  ['2027-01-19', '2027-01-15', 'Tuesday after Martin Luther King Jr. Day → the Friday before'],
  ['2026-09-08', '2026-09-04', 'Tuesday after Labor Day → the Friday before'],
  ['2026-11-30', '2026-11-27', 'Monday after Thanksgiving → its Friday'],
  ['2026-11-27', '2026-11-25', 'the Friday after Thanksgiving → the Wednesday'],
  ['2026-12-14', '2026-12-11', 'an ordinary Monday → its Friday'],
  ['2026-12-16', '2026-12-15', 'an ordinary Wednesday → the Tuesday'],
  ['2026-12-19', '2026-12-18', 'Saturday → that Friday'],
  ['2026-12-20', '2026-12-18', 'Sunday → that Friday'],
  ['2028-01-03', '2027-12-31', 'Monday 2028-01-03 → Friday 2027-12-31 (as the pages count it)'],
]) assert(what, cal.prevWorkday(today) === want, cal.prevWorkday(today));
assert('a day that is not one: null', cal.prevWorkday('') === null && cal.prevWorkday('2026-13-45') === null && cal.prevWorkday(null) === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
