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

/** Is the date (YYYY-MM-DD) written in one of the texts? */
function anchoredDate(iso, texts, today) {
  if (!iso) return false;
  const [y, m, d] = iso.split('-').map(Number);
  return (texts || []).some(t => datesIn(t, today).some(x => x.m === m && x.d === d && (x.y == null || x.y === y)));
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
  money, qtyText, shortDate, num,
  poNumberOf, poNumberNum, mintNumber,
  loadList, loadCatalog,
  jobLabel, matchJob, codeLabel, matchCodes, orderLabel, matchOrder, lineLabel, matchDelivery, matchName,
};
