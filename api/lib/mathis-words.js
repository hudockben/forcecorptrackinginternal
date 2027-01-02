'use strict';
/**
 * The no-figures check: whether a few words a person or Mathis wants KEPT
 * (a chat's title now; part 3a's "About you" box next) hold anything that
 * reads as a figure. Saved text is never read fresh, so a number, a date, a
 * money word or a figure's name kept in it would go stale or cross a level
 * the next time it is shown. Mathis reads every figure fresh, at the login's
 * level, each time; nothing it keeps may stand in for that.
 *
 * Refused (each span is what a page underlines):
 *   - numbers: digits of any script, fractions (1/2, ¾), number words (zero
 *     to twenty, the tens, hundred, thousand, million, billion, dozen, half,
 *     quarter, twice), ordinals from third on ("first" and "second" are
 *     everyday words: "short answers first"), and a unit after or joined to
 *     one ("6-inch", "42k", "six inches", "10-hour");
 *   - money signs and words: $, €, £, ¢, %, dollar(s), cent(s), percent;
 *   - dates and days tied to work: today, tomorrow, yesterday, tonight, the
 *     weekdays and months, whole or short ("Tues", "Sept"; not "Wed", "Sat",
 *     "Sun", "Mar" or "May", words people type for other things), and this
 *     / next / last week, month or year;
 *   - money and pay words: pay, wage, salary, rate, cost, labour / labor,
 *     profit, margin, budget, over or under (the) bid, losing, invoice,
 *     billing, retention, price, markup, IC, OT, PTO, revenue, overtime,
 *     rental, quote, estimate, discount, fee, surcharge, tax, income,
 *     receivables, payables and the like;
 *   - figure names from the pages and the answers' recipes: Running Qty,
 *     % complete, Plan / Day, pace, MU / Labor Hr, SY/hr, unit cost,
 *     projected cost, cost to date, Past Avg, bid budget and the like.
 *
 * Division names are allowed ("Payroll" is a division, "pay" is a figure).
 * Names of records are not this file's: part 3a checks those against the
 * lists the resolver uses, at the login's level.
 *
 * One place for every caller, so a title and the About box can never be
 * held to different lists. check() never throws and never reads anything.
 */

const KIND_WORDS = {
  number: 'numbers',
  money: 'money words',
  date: 'dates or days',
  figure: 'figure names',
};

// Why, in the owner's plain words, per kind: a page shows the ones that apply.
const REASONS = {
  number: 'Mathis doesn\'t keep numbers here; it reads figures fresh each time.',
  money: 'Money and pay stay out of saved words; Mathis reads them at your level each time.',
  date: 'Dates and days go stale; Mathis checks the calendar each time.',
  figure: 'Figure names stay out of saved words; Mathis reads each figure fresh.',
};

const NUMBER_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
  'thirty', 'forty', 'fourty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
  'hundred', 'hundreds', 'thousand', 'thousands', 'million', 'millions', 'billion', 'billions',
  'dozen', 'dozens', 'half', 'halves', 'quarter', 'quarters', 'twice',
  // Ordinals from third on ("twenty-third" joins as a number does).
  'third', 'thirds', 'fourth', 'fourths', 'fifth', 'fifths', 'sixth', 'sixths', 'seventh', 'eighth', 'ninth', 'tenth',
  'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth',
  'twentieth', 'thirtieth', 'fortieth', 'fiftieth', 'sixtieth', 'seventieth', 'eightieth', 'ninetieth',
  'hundredth', 'thousandth', 'millionth',
];

// A unit counts only after or joined to a number ("long days" is fine).
const UNITS = [
  'tons?', 'tonnes?', 'yards?', 'yds?', 'sy', 'sf', 'lf', 'cy', 'cf', 'sq\\.?\\s?ft', 'sq\\.?\\s?yds?',
  'loads?', 'gallons?', 'gals?', 'hours?', 'hrs?', 'h', 'days?', 'weeks?', 'wks?', 'months?', 'mos?', 'years?', 'yrs?',
  'minutes?', 'mins?', 'in', 'inch(?:es)?', 'ft', 'foot', 'feet', 'mm', 'cm', 'm', 'meters?', 'metres?', 'km',
  'mi', 'miles?', 'lbs?', 'pounds?', 'kg', 'kgs', 'psi', 'k', 'mil', 'mm', 'bn', 'x', 'st', 'nd', 'rd', 'th',
  'am', 'pm', 'percent', 'pct', 'dollars?', 'bucks', 'cents?', 'grand',
];

const MONEY_WORDS = [
  'pay', 'pays', 'paid', 'paying', 'payment', 'payments', 'paycheck', 'paychecks',
  'wage', 'wages', 'salary', 'salaries', 'rate', 'rates', 'cost', 'costs', 'costing', 'costed',
  'labour', 'labor', 'profit', 'profits', 'profitable', 'margin', 'margins', 'budget', 'budgets', 'budgeted',
  'losing', 'loss', 'losses', 'invoice', 'invoices', 'invoiced', 'invoicing', 'billing', 'billed', 'bill rate',
  'retention', 'retainage', 'price', 'prices', 'priced', 'pricing', 'markup', 'markups', 'mark-up',
  'revenue', 'revenues', 'overtime', 'earnings', 'earned', 'earn', 'owed', 'owe', 'owes',
  'expense', 'expenses', 'spend', 'spent', 'spending', 'money', 'cash', 'dollar', 'dollars', 'cents', 'bucks',
  'contract value', 'job cost', 'per diem', 'per hour', 'hourly', 'overhead', 'underbid', 'overbid',
  'pto', 'rental', 'rentals', 'quote', 'quotes', 'quoted', 'quoting', 'estimate', 'estimates', 'estimated',
  'discount', 'discounts', 'discounted', 'fee', 'fees', 'surcharge', 'surcharges', 'tax', 'taxes', 'taxed',
  'income', 'receivable', 'receivables', 'payable', 'payables',
];

const FIGURE_NAMES = [
  'running qty', 'running quantity', '% complete', 'percent complete', 'pct complete',
  'plan / day', 'plan/day', 'plan per day', 'pace', 'mu / labor hr', 'mu/labor hr', 'mu per labor hour',
  'sy/hr', 'sy / hr', 'sy per hour', 'tons/hr', 'tons per hour', 'unit cost', 'unit costs', 'projected cost',
  'projected costs', 'cost to date', 'past avg', 'past average', 'bid budget', 'bid qty', 'bid quantity',
  'production rate', 'production rates', 'man-hour', 'man-hours', 'man hours', 'labor hour', 'labor hours',
  'qty remaining', 'quantity remaining', 'days left', 'behind by', 'ahead by',
];

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
// Short weekdays; "wed", "sat" and "sun" are left out (words people type
// for other things).
const SHORT_DAYS = ['mon', 'tue', 'tues', 'thu', 'thur', 'thurs', 'fri'];
// Months by their whole names and short ones; "may" and "mar" are left out
// (words people type for other things), and a date with a day in it is
// caught by its digits.
const MONTHS = ['january', 'february', 'march', 'april', 'june', 'july', 'august', 'september',
  'october', 'november', 'december', 'jan', 'feb', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec'];

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A phrase from a list: spaces match any run of spaces, and a slash any
// spacing around it ("Plan / Day" and "plan/day" alike).
const phrase = s => esc(String(s).replace(/\s*\/\s*/g, '/')).replace(/ /g, '\\s+').replace(/\//g, '\\s*/\\s*');
// Word edges that treat letters and digits of any script as word characters.
const W0 = '(?<![\\p{L}\\p{N}_])';
const W1 = '(?![\\p{L}\\p{N}_])';

const NUMBER_WORD = NUMBER_WORDS.join('|');
const UNIT = UNITS.join('|');
// A number: digits or fraction characters (any script), joined by . , / : -
// ("1,200", "1/2", "7:30"), or a number word; runs of them joined ("twenty-
// five"), and a unit after them, joined or after a space or hyphen.
const NUM_CORE = `(?:\\p{N}+(?:[.,/:]\\p{N}+)*|${W0}(?:${NUMBER_WORD})${W1})`;
const NUMBER_RE = new RegExp(`#?${NUM_CORE}(?:[-\\s]?${NUM_CORE})*(?:[-\\s]?(?:${UNIT})${W1}|\\s?["'\u2033\u2032%])?`, 'giu');
const SIGN_RE = /[$\u20ac\u00a3\u00a2\u00a5%]/gu;
const DATE_RE = new RegExp(`${W0}(?:(?:today|tomorrow|yesterday|tonight)(?:'s)?|(?:this|next|last|past|coming)\\s+(?:week|month|year|weekend|${WEEKDAYS.concat(SHORT_DAYS).join('|')})|(?:${WEEKDAYS.join('|')})s?|(?:${SHORT_DAYS.join('|')})|(?:${MONTHS.join('|')}))${W1}`, 'giu');
const MONEY_RE = new RegExp(`${W0}(?:(?:over|under)\\s+(?:the\\s+)?bid|${MONEY_WORDS.map(phrase).join('|')})${W1}`, 'giu');
// IC (intercompany) and OT (overtime) are money only in capitals.
const IC_RE = /(?<![\p{L}\p{N}_])(?:IC|OT)(?![\p{L}\p{N}_])/gu;
const FIGURE_RE = new RegExp(FIGURE_NAMES.map(n => (n.startsWith('%') ? `${phrase(n)}${W1}` : `${W0}${phrase(n)}${W1}`)).join('|'), 'giu');

function spansOf(re, text, kind) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0]) { re.lastIndex++; continue; }
    out.push({ start: m.index, end: m.index + m[0].length, kind });
  }
  return out;
}

/**
 * What in `text` may not be kept. → { ok, refused: [{ start, end, text,
 * kind }], kinds: [...], reasons: [...], message }. Spans are in the
 * order they appear, never overlap, and index the text exactly as given
 * (a page underlines text.slice(start, end)). Overlapping or touching finds
 * are joined ("$5" is one), keeping the first kind found.
 */
function check(raw) {
  const text = typeof raw === 'string' ? raw : String(raw == null ? '' : raw);
  const found = [].concat(
    spansOf(FIGURE_RE, text, 'figure'),
    spansOf(NUMBER_RE, text, 'number'),
    spansOf(SIGN_RE, text, 'money'),
    spansOf(DATE_RE, text, 'date'),
    spansOf(MONEY_RE, text, 'money'),
    spansOf(IC_RE, text, 'money'),
  ).sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const s of found) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) { last.end = Math.max(last.end, s.end); continue; }
    merged.push(Object.assign({}, s));
  }
  const refused = merged.map(s => ({ start: s.start, end: s.end, text: text.slice(s.start, s.end), kind: s.kind }));
  const kinds = [...new Set(refused.map(s => s.kind))];
  return {
    ok: refused.length === 0,
    refused,
    kinds,
    reasons: kinds.map(k => REASONS[k]),
    message: refused.length ? refusedLine(kinds) : '',
  };
}

/** The sentence a page shows beside the underlined words ("A title can't hold numbers. …"). */
function refusedLine(kinds, subject = 'Saved words') {
  const names = kinds.map(k => KIND_WORDS[k]).filter(Boolean);
  if (!names.length) return '';
  const list = names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return `${subject} can't hold ${list}. ${kinds.map(k => REASONS[k]).join(' ')}`;
}

/** Whether `text` passes. */
const passes = text => check(text).ok;

module.exports = { check, passes, refusedLine, REASONS, KIND_WORDS, NUMBER_WORDS, MONEY_WORDS, FIGURE_NAMES, UNITS };
