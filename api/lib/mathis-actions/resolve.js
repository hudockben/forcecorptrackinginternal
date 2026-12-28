'use strict';
/**
 * Resolving what the user named, without guessing (PLAN 1.4), and checking
 * where every value came from (PLAN 1.10).
 *
 * Reads go through the page's own handlers, in-process, as the user: the
 * purchase-order list through GET /api/purchase-orders, the jobs, codes,
 * vendors and employees through GET /api/po-catalog. So a name resolves only
 * against records that login's page would show.
 *
 * Rules for a match: exactly one exact match is used. Anything else is a
 * question (needs) with at most five choices from records the user may see,
 * and no fuzzy hit is ever used without the user picking it.
 *
 * Anchoring: a value the model puts on a card must be in what the user typed
 * (this message, and the earlier answers of an open question), or — for a
 * delivery's date, quantity, unit cost, tax %, invoice number and the order's
 * description and supplier only — in the text of a library document attached
 * to this turn. A division, job, code, status, split, move, employee or note
 * never comes from a document.
 */

const { invoke } = require('./invoke');
const fuzzy = require('../mathis-data/fuzzy');
const { numeric } = require('../numeric');

const MAX_CHOICES = 5;

// ── Text ────────────────────────────────────────────────────────────────────

function norm(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/(^|\s)\.+|\.+(\s|$)/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function tokens(s) {
  return norm(s).split(' ').filter(Boolean);
}

/** Every token of `value` is among the tokens of one of `texts`. */
function anchoredWords(value, texts) {
  const want = tokens(value);
  if (!want.length) return true;
  return (texts || []).some(t => {
    const have = new Set(tokens(t));
    return want.every(w => have.has(w) || have.has(w.replace(/^0+(?=\d)/, '')));
  });
}

/**
 * Is a cost or sub code typed AS A CODE in one of `texts`? A code picks which
 * of a job's rows is charged, so a number the user typed for something else —
 * "20 yards", "$3", "12/3" — must not pick it: anchoredWords alone would take
 * sub code "20" from "20 yards", and "03-400" from "400 yards at $3".
 *   - A code that is a word (a description: "Curb", "Stone Base"): every word
 *     typed, as anchoredWords.
 *   - A code of several parts ("03-300"): typed in that form, its parts joined
 *     by - . or / (leading zeros as typed or not).
 *   - A code of one short part ("20", "A"): only beside a code word ("sub 20",
 *     "sub code 20", "code 20") or after one of `costCodes` ("03-300 / 20").
 */
const CODE_WORD = '(?:sub\\s*-?\\s*codes?|cost\\s*-?\\s*codes?|codes?|subs?|cc|sc)';
const CODE_SEP = '\\s*[-./]\\s*';
function codeParts(value) {
  return String(value == null ? '' : value).toLowerCase().match(/[a-z0-9]+/g) || [];
}
function codePartRe(p) {
  return /^\d+$/.test(p) ? `0*${p.replace(/^0+(?=\d)/, '')}` : p.replace(/[^a-z0-9]/g, '');
}
function codeTyped(value, texts, costCodes) {
  const parts = codeParts(value);
  if (!parts.length) return true;
  if (parts.some(p => /[a-z]{3,}/.test(p))) return anchoredWords(value, texts);
  const body = parts.map(codePartRe).join(CODE_SEP);
  const lead = '(?<![a-z0-9$.,/-])';
  const tail = '(?![a-z0-9]|[.,]\\d)';
  const pats = [];
  if (parts.length > 1) pats.push(new RegExp(`${lead}${body}${tail}`, 'i'));
  pats.push(new RegExp(`\\b${CODE_WORD}\\s*[:#]?\\s*${body}${tail}`, 'i'));
  for (const cc of (costCodes || [])) {
    const cp = codeParts(cc);
    if (!cp.length || cp.some(p => /[a-z]{3,}/.test(p))) continue;
    pats.push(new RegExp(`${lead}${cp.map(codePartRe).join(CODE_SEP)}\\s*[-./]?\\s*${body}${tail}`, 'i'));
  }
  return (texts || []).some(t => pats.some(re => re.test(String(t == null ? '' : t))));
}

/** Numbers written in a text: "1,250.5", "$20", "100". */
function numbersIn(text) {
  const out = [];
  const re = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d*\.\d+|\d+/g;
  let m;
  const s = String(text == null ? '' : text);
  while ((m = re.exec(s))) {
    const n = Number(m[0].replace(/,/g, ''));
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function anchoredNumber(n, texts) {
  const v = Number(n);
  if (!Number.isFinite(v)) return false;
  return (texts || []).some(t => numbersIn(t).some(x => Math.abs(x - v) < 1e-9));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function pad2(n) { return String(n).padStart(2, '0'); }

function isoOf(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

function shiftIso(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** The year that puts month/day nearest `today`. */
function nearestYear(m, d, today) {
  const ty = Number(String(today).slice(0, 4));
  let best = null, bestGap = Infinity;
  for (const y of [ty - 1, ty, ty + 1]) {
    const iso = isoOf(y, m, d);
    if (!iso) continue;
    const gap = Math.abs(Date.parse(iso) - Date.parse(today));
    if (gap < bestGap) { best = iso; bestGap = gap; }
  }
  return best;
}

/** The dates written in a text, as { m, d, y|null } (plus today/yesterday/tomorrow). */
function datesIn(text, today) {
  const s = String(text == null ? '' : text).toLowerCase();
  const out = [];
  let m;
  const re1 = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g;
  while ((m = re1.exec(s))) out.push({ y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) });
  const re2 = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;
  while ((m = re2.exec(s))) {
    let y = m[3] ? Number(m[3]) : null;
    if (y != null && y < 100) y += 2000;
    out.push({ y, m: Number(m[1]), d: Number(m[2]) });
  }
  const re3 = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/g;
  while ((m = re3.exec(s))) out.push({ y: m[3] ? Number(m[3]) : null, m: MONTHS.indexOf(m[1].slice(0, 3)) + 1, d: Number(m[2]) });
  const re4 = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:,?\s+(\d{4}))?\b/g;
  while ((m = re4.exec(s))) out.push({ y: m[3] ? Number(m[3]) : null, m: MONTHS.indexOf(m[2].slice(0, 3)) + 1, d: Number(m[1]) });
  if (today && /^\d{4}-\d{2}-\d{2}$/.test(today)) {
    const add = iso => { const [y, mm, dd] = iso.split('-').map(Number); out.push({ y, m: mm, d: dd }); };
    if (/\btoday\b/.test(s)) add(today);
    if (/\byesterday\b/.test(s)) add(shiftIso(today, -1));
    if (/\btomorrow\b/.test(s)) add(shiftIso(today, 1));
  }
  return out.filter(x => x.m >= 1 && x.m <= 12 && x.d >= 1 && x.d <= 31);
}

/** A date the model gave, as YYYY-MM-DD, or null. */
function dateValue(v, today) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return null;
  if (today && s === 'today') return today;
  if (today && s === 'yesterday') return shiftIso(today, -1);
  if (today && s === 'tomorrow') return shiftIso(today, 1);
  const found = datesIn(s, today);
  if (found.length !== 1) return null;
  const x = found[0];
  if (x.y) return isoOf(x.y, x.m, x.d);
  return today ? nearestYear(x.m, x.d, today) : null;
}

/**
 * Is the date (YYYY-MM-DD) written in one of the texts? With
 * opts.weekdays (the crew Scheduler's cards only), a weekday the user typed
 * counts too, as weekdaysIn reads it ("Monday": the next Monday after
 * today); with opts.after as well (the last day of a run), a weekday also
 * reads as the first such day on or after `after`. Without opts nothing
 * changes: every other card reads dates as before.
 */
function anchoredDate(iso, texts, today, opts) {
  if (!iso) return false;
  const [y, m, d] = iso.split('-').map(Number);
  if ((texts || []).some(t => datesIn(t, today).some(x => x.m === m && x.d === d && (x.y == null || x.y === y)))) return true;
  if (!(opts && opts.weekdays) || !isIsoDay(today)) return false;
  const after = opts.after && isIsoDay(opts.after) ? opts.after : null;
  return (texts || []).some(t => weekdaysIn(t, today).some(w => w.kind === 'day'
    && (w.iso === iso || (after && onOrAfter(after, w.wd) === iso))));
}

// ── Weekday names (opt-in: the crew Scheduler's cards) ──────────────────────
//
// Read from the user's own typed words, relative to `today` (the card's day,
// the office's), never from the model alone:
//   "Monday", "Mon", "on Monday", "this Monday", "coming Monday"
//                          the next Monday after today (on a Monday, a week
//                          from today, "this Monday" too)
//   "next Monday", "Monday next week"
//                          read two ways by people: asked, the coming Monday
//                          or the one a week later
//   "Monday 12/28", "Mon Dec 28"
//                          the date, the weekday its label (one that is not
//                          that date's weekday is asked about)
//   "every Monday", "Mondays"
//                          not one day: asked which days
//   "last Monday", "Monday after next", "Monday this week", "a week from
//   Monday", "Monday week", "the first Monday in January", "the Monday after
//   New Year's"
//                          not read
// "c'mon" is not Monday.
// "Sat" and "Sun" are read only with a capital S (a lower-case "sat" or
// "sun" is a word).

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WD_SHORT = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, weds: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
const WD_RE = /\b(?:(sunday|monday|tuesday|wednesday|thursday|friday|saturday)(s)?|(sun|mon|tues?|weds?|thu|thurs?|fri|sat))\b\.?/gi;
const MONTH_RE = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
// A date written right beside a weekday (its label): "Monday 12/28", "Mon, Dec 28", "Monday (2026-12-28)", "12/28 (Mon)".
const DATE_SRC = `(\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?|${MONTH_RE}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}(?:,?\\s+\\d{4})?)`;
const LABEL_RE = new RegExp(`^[\\s,:(]*(?:the\\s+)?${DATE_SRC}(?![\\d/])`, 'i');
// Words after a weekday that move it off the coming one (weekdaysIn).
const MONTH_WORD = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const SHIFT_TAIL_RE = new RegExp('^\\s+(?:weeks?\\b|fortnight\\b'
  + '|(?:after|before)\\s+(?!(?:lunch|noon|midday|break|breakfast|dinner|work|school|\\d))'
  + '|in\\s+(?:a|one|two|three|four|\\d+)\\s+weeks?\\b'
  + `|(?:in|of)\\s+${MONTH_WORD}\\b)`);
const LABEL_BEFORE_RE = new RegExp(`(?<![\\d/\\-\u2013]\\s*)${DATE_SRC}[\\s,(]*$`, 'i');

function isIsoDay(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function weekdayOf(iso) { return new Date(`${iso}T12:00:00Z`).getUTCDay(); }
/** The first day with weekday `wd` after `iso` (1 to 7 days on). */
function nextWeekday(iso, wd) { return shiftIso(iso, ((wd - weekdayOf(iso) + 6) % 7) + 1); }
/** The first day with weekday `wd` on or after `iso`. */
function onOrAfter(iso, wd) { return shiftIso(iso, (wd - weekdayOf(iso) + 7) % 7); }

/**
 * The weekdays named in a text: [{ wd, words, kind, iso?, isos?, ok? }]
 *   kind 'day'     one day: iso
 *   kind 'ask'     two readings, to be asked: isos [the coming one, a week later]
 *   kind 'label'   the weekday of a date written beside it: iso (the date), ok (they agree)
 *   kind 'every'   a weekday every week: not one day
 *   kind 'unread'  last week's, the one after next, this week's: not read
 */
function weekdaysIn(text, today) {
  const raw = String(text == null ? '' : text);
  if (!isIsoDay(today) || !raw) return [];
  const low = raw.toLowerCase();
  const out = [];
  WD_RE.lastIndex = 0;
  let m;
  while ((m = WD_RE.exec(raw))) {
    const short = m[3] ? m[3].toLowerCase() : null;
    // "sat" and "sun" are words: the day only as "Sat" or "Sun".
    if (short && (short === 'sat' || short === 'sun') && raw[m.index] !== 'S') continue;
    // "c'mon" is not Monday: a short weekday right after a letter and an apostrophe is part of a word.
    if (short && /[a-z]['\u2019]$/i.test(raw.slice(Math.max(0, m.index - 2), m.index))) continue;
    const wd = short ? WD_SHORT[short] : WEEKDAY_NAMES.findIndex(n => n.toLowerCase() === m[1].toLowerCase());
    const pre = low.slice(Math.max(0, m.index - 40), m.index);
    const post = low.slice(m.index + m[0].length, m.index + m[0].length + 40);
    const coming = nextWeekday(today, wd);
    const said = raw.slice(m.index, m.index + m[0].length).replace(/\.$/, '');
    const hit = (kind, extra, before, after) => out.push(Object.assign({ wd, kind, words: `${before || ''}${said}${after || ''}`.replace(/\s+/g, ' ').trim() }, extra));
    const lead = (re) => { const x = re.exec(pre); return x ? raw.slice(m.index - x[0].length, m.index) : null; };
    // A date beside it: the weekday is that date's label.
    const lab = LABEL_RE.exec(post) || LABEL_BEFORE_RE.exec(pre);
    if (lab) {
      const found = datesIn(lab[1], today);
      const x = found.length === 1 ? found[0] : null;
      const iso = x ? (x.y ? isoOf(x.y, x.m, x.d) : nearestYear(x.m, x.d, today)) : null;
      if (iso) { hit('label', { iso, ok: weekdayOf(iso) === wd }); continue; }
    }
    const everyLead = lead(/\b(?:every|each|all)\s+(?:other\s+)?$/);
    if (m[2] || everyLead !== null) { hit('every', {}, everyLead || ''); continue; }
    const pastLead = lead(/\b(?:last|past|previous|prior)\s+$/) || lead(/\bthis\s+week(?:'s)?\s+(?:on\s+)?$/) || lead(/\bweek\s+after\s+next\s+(?:on\s+)?$/);
    if (pastLead !== null || /^\s+(?:of\s+)?(?:this|last)\s+week\b/.test(post) || /^\s+after\s+next\b/.test(post)) { hit('unread', {}, pastLead || ''); continue; }
    // A weekday the words around it move ("a week from Monday", "Monday week",
    // "two weeks from Friday", "Monday in two weeks", "the first Monday in
    // January", "the Monday after New Year's", "the day before Friday"): not
    // the coming one, so not read, and the model is told to ask. A time beside
    // it ("Monday after lunch", "Monday before 7") leaves it the coming one.
    const shiftLead = lead(/\b(?:(?:a|one|two|three|four|\d+)\s+)?(?:weeks?|days?|fortnight)\s+(?:from|after|before)\s+(?:this\s+|next\s+)?(?:coming\s+)?(?:on\s+)?$/)
      || lead(/\b(?:first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\s+$/);
    if (shiftLead !== null || SHIFT_TAIL_RE.test(post)) { hit('unread', {}, shiftLead || ''); continue; }
    const nextLead = lead(/\bnext\s+(?:week(?:'s)?\s+)?(?:on\s+)?$/);
    const nextTail = /^\s+(?:of\s+)?next\s+week\b/.exec(post);
    if (nextLead !== null || nextTail) {
      hit('ask', { isos: [coming, shiftIso(coming, 7)] }, nextLead || '', nextTail ? raw.slice(m.index + m[0].length, m.index + m[0].length + nextTail[0].length) : '');
      continue;
    }
    // "Monday the 28th": the day only where the next Monday is the 28th.
    const nth = /^[\s,]*the\s+(\d{1,2})(?:st|nd|rd|th)\b/.exec(post);
    if (nth && Number(coming.slice(8)) !== Number(nth[1])) { hit('unread', {}); continue; }
    // "this Monday" is the next Monday after today, as "Monday" is (the
    // owner's rule): on a Monday, a week from today.
    const thisLead = lead(/\bthis\s+$/);
    hit('day', { iso: coming }, thisLead || '');
  }
  return out;
}

/**
 * A day the model gave, for the crew Scheduler's cards (opt-in weekdays):
 *   { iso }             one day
 *   { ask, words }      two readings ("next Monday"): ask [the coming one, a week later]
 *   { every, words }    a weekday every week ("Mondays"): not one day
 *   { unread, words }   a weekday not read ("last Monday")
 *   null                not a day
 * A date, today, tomorrow and yesterday read as dateValue reads them; a
 * weekday beside a date is that date's label. With opts.after (the last day
 * of a run), a weekday is the first such day on or after `after`.
 */
function dayValue(v, today, opts) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const plain = dateValue(s, today);
  const ws = weekdaysIn(s, today);
  if (!ws.length) return plain ? { iso: plain } : null;
  // A date and weekdays: every weekday is the date's label.
  if (datesIn(s, today).length) return plain && ws.every(w => w.kind === 'label') ? { iso: plain } : null;
  if (ws.length !== 1) return null;
  const w = ws[0];
  const after = opts && opts.after && isIsoDay(opts.after) ? opts.after : null;
  if (w.kind === 'day') return { iso: after ? onOrAfter(after, w.wd) : w.iso };
  if (w.kind === 'ask') return { ask: w.isos, words: w.words, wd: w.wd };
  if (w.kind === 'every') return { every: true, words: w.words, wd: w.wd };
  return { unread: true, words: w.words, wd: w.wd };
}

/**
 * The answer to a two-way weekday ("next Monday"): the one of `isos` the user
 * gave as a date in another of their texts (a button's "Mon Dec 28"), or
 * null when none or both.
 */
function weekdayAnswer(isos, texts, today) {
  const others = (texts || []).filter(t => !weekdaysIn(t, today).some(w => w.kind === 'ask'));
  const hits = (isos || []).filter(iso => anchoredDate(iso, others, today, { weekdays: true }));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Why a day the model gave is not the user's, where their weekday leaves it
 * open: { ask, words } (a two-way weekday of theirs reads it, unanswered) |
 * { every, words } (they named that weekday every week) | null.
 */
function weekdayOpen(iso, texts, today) {
  if (!iso) return null;
  for (const t of texts || []) {
    for (const w of weekdaysIn(t, today)) {
      if (w.kind === 'ask' && w.isos.includes(iso) && !weekdayAnswer(w.isos, texts, today)) return { ask: w.isos, words: w.words, wd: w.wd };
    }
  }
  for (const t of texts || []) {
    for (const w of weekdaysIn(t, today)) if (w.kind === 'every' && w.wd === weekdayOf(iso)) return { every: true, words: w.words, wd: w.wd };
  }
  return null;
}

/**
 * A date the user wrote with another weekday beside it ("Tuesday 12/28", 12/28
 * a Monday), and nowhere else as that day: { words, iso, wd, other } (other:
 * that weekday nearest the date), or null.
 */
function weekdayConflict(iso, texts, today) {
  if (!iso) return null;
  const [y, m, d] = iso.split('-').map(Number);
  let bad = null, clean = false;
  for (const t of texts || []) {
    const ws = weekdaysIn(t, today);
    const mis = ws.find(w => w.kind === 'label' && !w.ok && w.iso === iso);
    if (mis) { bad = bad || mis; continue; }
    if (ws.some(w => w.iso === iso && (w.kind === 'day' || (w.kind === 'label' && w.ok)))
      || datesIn(t, today).some(x => x.m === m && x.d === d && (x.y == null || x.y === y))) clean = true;
  }
  if (!bad || clean) return null;
  const gap = ((bad.wd - weekdayOf(iso) + 10) % 7) - 3;
  return { words: bad.words, iso, wd: bad.wd, other: shiftIso(iso, gap) };
}

// ── Formatting ──────────────────────────────────────────────────────────────

function money(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const s = Math.abs(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (v < 0 ? '-$' : '$') + s;
}

function qtyText(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  return String(Math.round(v * 10000) / 10000).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function shortDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${Number(m[2])}/${Number(m[3])}` : String(iso || '');
}

function num(v) {
  if (v === '' || v == null) return null;
  const n = numeric(v);
  return Number.isFinite(n) ? n : null;
}

// ── PO numbers ──────────────────────────────────────────────────────────────

/** The number in "PO-0043", "po 43", "#43", "43", or null. */
function poNumberOf(text) {
  const m = /^\s*(?:p\.?\s?o\.?)?\s*[#-]?\s*0*(\d{1,7})\s*$/i.exec(String(text == null ? '' : text));
  return m ? Number(m[1]) : null;
}

function poNumberNum(po) {
  const m = /^PO-(\d+)$/i.exec(String(po == null ? '' : po).trim());
  return m ? Number(m[1]) : null;
}

/**
 * The next PO-#### (the page's format): the lowest number above the highest
 * in the list that is not retired (a deleted or moved-out order's, or one a
 * job row still carries) nor in `extra`. A retired number is never handed
 * out, and one mistyped number on a job row ("PO-00430") is skipped rather
 * than moving all later numbering past it.
 */
function mintNumber(list, retired, extra) {
  let max = 0;
  (list || []).forEach(p => { const n = poNumberNum(p && p.po_number); if (n != null && n > max) max = n; });
  // Every number up to `through` is taken (the GET's retiredThrough, which
  // loadList keeps on the retired list): a run longer than one read.
  const through = retired && Number(retired.through);
  if (through > max) max = through;
  const skip = new Set();
  (retired || []).concat(extra || []).forEach(r => { const n = poNumberNum(r); if (n != null && n > max) skip.add(n); });
  let next = max + 1;
  while (skip.has(next)) next += 1;
  return 'PO-' + String(next).padStart(4, '0');
}

// ── Reads through the page's handlers ───────────────────────────────────────

async function loadList(authorization, division) {
  const r = await invoke('purchase-orders', { method: 'GET', query: { division, retired: '1' }, authorization });
  if (r.status !== 200 || !r.body) return { error: (r.body && r.body.error) || 'The purchase orders could not be read.', status: r.status };
  // The retired numbers, carrying where a run of them longer than one read
  // ends (`through`, read by mintNumber).
  const retired = Array.isArray(r.body.retiredNumbers) ? r.body.retiredNumbers.slice() : [];
  if (Number(r.body.retiredThrough) > 0) retired.through = Number(r.body.retiredThrough);
  return {
    list: Array.isArray(r.body.purchaseOrders) ? r.body.purchaseOrders : [],
    retired,
    updatedAt: r.body.updatedAt || null,
  };
}

async function loadCatalog(authorization) {
  const r = await invoke('po-catalog', { method: 'GET', query: {}, authorization });
  if (r.status !== 200 || !r.body) return { error: (r.body && r.body.error) || 'The jobs could not be read.', status: r.status };
  const divisions = {};
  for (const d of (Array.isArray(r.body.divisions) ? r.body.divisions : [])) {
    divisions[d.division] = { label: d.label, projects: Array.isArray(d.projects) ? d.projects : [] };
  }
  return {
    divisions,
    vendors: (Array.isArray(r.body.vendors) ? r.body.vendors : []).map(v => ({ name: v.name, divisions: v.divisions || [] })),
    employees: (Array.isArray(r.body.employees) ? r.body.employees : []).map(e => ({ name: e.name, divisions: e.divisions || [] })),
  };
}

// ── Matching ────────────────────────────────────────────────────────────────

function jobLabel(p) {
  if (!p) return '';
  return p.jobNumber ? `${p.name} (${p.jobNumber})` : p.name;
}

/**
 * A job by its number (exact) or its whole name (normalized). Otherwise the
 * candidates whose name contains every word typed, or the closest names.
 */
function matchJob(projects, text) {
  const want = norm(text);
  if (!want) return { none: true, choices: [] };
  const list = projects || [];
  const byNum = list.filter(p => p.jobNumber && norm(p.jobNumber) === want);
  if (byNum.length === 1) return { job: byNum[0] };
  const byName = list.filter(p => norm(p.name) === want || norm(jobLabel(p)) === want);
  if (byName.length === 1) return { job: byName[0] };
  const pool = byNum.length > 1 ? byNum : byName.length > 1 ? byName : null;
  if (pool) return { choices: pool.slice(0, MAX_CHOICES) };
  const words = tokens(text);
  const partial = list.filter(p => {
    const have = new Set(tokens(jobLabel(p)));
    return words.length && words.every(w => have.has(w));
  });
  if (partial.length) return { choices: partial.slice(0, MAX_CHOICES) };
  const close = fuzzy.closestNames(text, list.map(p => p.name), MAX_CHOICES);
  return { none: true, choices: close.map(n => list.find(p => p.name === n)).filter(Boolean) };
}

function codeLabel(c) {
  if (!c) return '';
  const code = [c.cost_code, c.sub_code].filter(Boolean).join(' / ');
  return c.description ? `${code} ${c.description}`.trim() : code;
}

/**
 * A cost/sub code pair of the job: the cost code (or its description) and the
 * sub code where it narrows. Exactly one pair is used; otherwise the choices.
 */
function matchCodes(job, cost, sub) {
  const codes = (job && Array.isArray(job.codes)) ? job.codes : [];
  const c = norm(cost), s = norm(sub);
  if (!c && !s) return { none: true, choices: codes.slice(0, MAX_CHOICES) };
  let hits = codes.filter(x => !c || norm(x.cost_code) === c || norm(x.description) === c
    || norm(codeLabel(x)) === c);
  if (s) hits = hits.filter(x => norm(x.sub_code) === s || norm(x.description) === s);
  if (hits.length === 1) return { code: hits[0] };
  if (hits.length > 1) return { choices: hits.slice(0, MAX_CHOICES) };
  const words = tokens([cost, sub].filter(Boolean).join(' '));
  const partial = codes.filter(x => {
    const have = new Set(tokens(codeLabel(x)));
    return words.length && words.every(w => have.has(w));
  });
  return { none: true, choices: (partial.length ? partial : codes).slice(0, MAX_CHOICES) };
}

function orderLabel(o) {
  if (!o) return '';
  return [o.po_number, o.title].filter(Boolean).join(' · ');
}

/** An order by its PO number, or by its whole title. */
function matchOrder(list, ref) {
  const all = (list || []).filter(o => o && o.id);
  const n = poNumberOf(ref);
  if (n != null) {
    const hits = all.filter(o => poNumberNum(o.po_number) === n
      || norm(o.po_number) === norm(ref));
    if (hits.length === 1) return { order: hits[0] };
    if (hits.length > 1) return { choices: hits.slice(0, MAX_CHOICES) };
    return { none: true, choices: [] };
  }
  const want = norm(ref);
  if (!want) return { none: true, choices: [] };
  const exact = all.filter(o => norm(o.po_number) === want || norm(o.title) === want);
  if (exact.length === 1) return { order: exact[0] };
  if (exact.length > 1) return { choices: exact.slice(0, MAX_CHOICES) };
  const words = tokens(ref);
  const partial = all.filter(o => {
    const have = new Set(tokens(orderLabel(o)));
    return words.length && words.every(w => have.has(w));
  });
  return { none: !partial.length, choices: partial.slice(0, MAX_CHOICES) };
}

function lineLabel(l) {
  if (!l) return '';
  const qty = num(l.qty), uc = num(l.unit_cost);
  const bits = [shortDate(l.date)];
  if (qty != null || uc != null) bits.push(`${qtyText(qty || 0)} × ${money(uc || 0)}`);
  if (l.invoice_num) bits.push(`inv ${l.invoice_num}`);
  return bits.filter(Boolean).join(' · ');
}

/** A delivery by its invoice number, or its date (and quantity). */
function matchDelivery(lines, ref, today) {
  const all = (lines || []).filter(l => l && l.id != null);
  const s = String(ref == null ? '' : ref);
  const want = norm(s);
  if (!want) return { none: true, choices: all.slice(0, MAX_CHOICES) };
  const byInv = all.filter(l => l.invoice_num && (norm(l.invoice_num) === want
    || tokens(s).includes(norm(l.invoice_num))));
  if (byInv.length === 1) return { line: byInv[0] };
  const dates = datesIn(s, today);
  let pool = all;
  if (dates.length) {
    pool = all.filter(l => {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(l.date || ''));
      return m && dates.some(d => d.m === Number(m[2]) && d.d === Number(m[3]) && (d.y == null || d.y === Number(m[1])));
    });
    if (pool.length > 1) {
      const nums = numbersIn(s.replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ')
        .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' '));
      if (nums.length) {
        const byQty = pool.filter(l => nums.some(n => Math.abs((num(l.qty) || 0) - n) < 1e-9));
        if (byQty.length) pool = byQty;
      }
    }
    if (pool.length === 1) return { line: pool[0] };
  } else if (byInv.length > 1) {
    pool = byInv;
  } else {
    return { none: true, choices: all.slice(0, MAX_CHOICES) };
  }
  if (!pool.length) return { none: true, choices: all.slice(0, MAX_CHOICES) };
  return { choices: pool.slice(0, MAX_CHOICES) };
}

/** A name from a list by exact (case-insensitive) match, else the close ones. */
function matchName(names, text) {
  const want = norm(text);
  const exact = (names || []).filter(n => norm(n) === want);
  if (exact.length === 1) return { name: exact[0] };
  if (exact.length > 1) return { name: exact[0] };
  return { none: true, choices: fuzzy.closestNames(text, names || [], MAX_CHOICES) };
}

module.exports = {
  MAX_CHOICES,
  norm, tokens, anchoredWords, codeTyped, numbersIn, anchoredNumber, datesIn, dateValue, anchoredDate, shiftIso,
  WEEKDAY_NAMES, weekdayOf, weekdaysIn, dayValue, weekdayAnswer, weekdayOpen, weekdayConflict,
  money, qtyText, shortDate, num,
  poNumberOf, poNumberNum, mintNumber,
  loadList, loadCatalog,
  jobLabel, matchJob, codeLabel, matchCodes, orderLabel, matchOrder, lineLabel, matchDelivery, matchName,
};
