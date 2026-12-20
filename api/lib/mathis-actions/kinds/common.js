'use strict';
/**
 * What the row kinds (./procurement.js, ./supplier-contacts.js, and the
 * families later groups add) share: the fingerprint, the card tiers, the
 * strict string helpers and a handler answer's words.
 *
 * Nothing here requires ../preview or ../registry at load: the registry loads
 * the kinds, and the kinds reach the card helpers only when they build one.
 */

const crypto = require('crypto');

const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'platform'];

function txt(v) { return v == null ? '' : String(v); }
function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = stable(v[k]);
    return out;
  }
  return v === undefined ? null : v;
}

/** A short, stable hash of a value (the fingerprint a card's confirm and Undo compare). */
function printOf(v) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(v === undefined ? null : v))).digest('hex').slice(0, 40);
}

/**
 * A card allow-list: `seeing` maps each tier that sees the card to its
 * { rows, sections }; every other tier sees nothing (an empty card).
 */
function cardFields(seeing) {
  const out = {};
  for (const t of TIERS) {
    const s = seeing[t];
    out[t] = { rows: s ? s.rows.slice() : [], sections: s ? s.sections.slice() : [], tags: [] };
  }
  return out;
}

/** The preview helpers, loaded when a card is built (never at load: see above). */
function preview() { return require('../preview'); }

/** A handler's refusal in its own words. */
function answerWords(body, fallback) {
  const b = body || {};
  return txt(b.message || (typeof b.error === 'string' && !/^[a-z_]+$/.test(b.error) ? b.error : '') || fallback || 'The change was refused.');
}

/** "1 row" / "2 rows". */
function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

const sameText = (a, b) => txt(a).replace(/\s+/g, ' ').trim().toLowerCase() === txt(b).replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * A name as a keyboard types it: dashes as "-", curly quotes as straight
 * ones, an ellipsis as "...". A red card asks for this form to be typed
 * (a file name copied from Word, "Northfield Park – Field 1"), and the
 * confirm folds what is typed the same way (execute.js normTyped).
 */
function typeable(s) {
  return txt(s).replace(/[\u2010-\u2015\u2212\u2E3A\u2E3B\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035\u00B4\u0060\uFF07]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036\u00AB\u00BB\uFF02]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[\u00A0\u2007\u202F]/g, ' ');
}

/**
 * One record of `list` the user named (PR 3, G3): a record whose name (or one
 * of its other names) is the text, else the one record whose names hold every
 * typed word. The record must be in what the user typed, or be an earlier
 * question's choice sent back (its label). Returns { hit }, or { question,
 * choices } for a question card (the caller's P.needs).
 *   names(x)   the record's names: the first is its own
 *   label(x)   the choice text, unique among `list`
 */
function pickNamed(b, list, ref, { names, label, what, where }) {
  const R = require('../resolve');
  const text = txt(ref).replace(/\s+/g, ' ').trim();
  const at = where ? ` ${where}` : '';
  const namesOf = x => names(x).map(txt).filter(Boolean);
  const isLabel = x => R.norm(label(x)) === R.norm(text);
  if (!text) return { question: `Which ${what}?`, choices: list };
  // A choice sent back names its record whatever else reads alike.
  const chosen = list.filter(isLabel);
  if (chosen.length === 1 && b.typed.some(t => R.norm(t) === R.norm(label(chosen[0])))) return { hit: chosen[0] };
  const exact = list.filter(x => isLabel(x) || namesOf(x).some(n => R.norm(n) === R.norm(text)));
  const typedIt = x => b.inTyped(text) || namesOf(x).some(n => b.inTyped(n)) || b.typed.some(t => R.norm(t) === R.norm(label(x)));
  if (exact.length === 1) return typedIt(exact[0]) ? { hit: exact[0] } : { question: `Which ${what}?`, choices: exact };
  const words = R.tokens(text);
  const pool = exact.length ? exact : list.filter(x => {
    const have = new Set(namesOf(x).concat(label(x)).flatMap(n => R.tokens(n)));
    return words.length && words.every(w => have.has(w));
  });
  if (pool.length === 1 && b.inTyped(text)) return { hit: pool[0] };
  return {
    question: pool.length > 1 ? `More than one ${what}${at} fits "${text.slice(0, 60)}". Which one?`
      : `No ${what}${at} matches "${text.slice(0, 60)}". Which ${what}?`,
    choices: pool.length ? pool : list,
  };
}

/** Each record's choice text, unique among `list`: its label, and its number where two read alike. */
function uniqueLabels(list, base, idOf) {
  const R = require('../resolve');
  const n = new Map();
  for (const x of list) n.set(R.norm(base(x)), (n.get(R.norm(base(x))) || 0) + 1);
  return new Map(list.map(x => [idOf(x), n.get(R.norm(base(x))) === 1 ? base(x) : `${base(x)} #${idOf(x)}`]));
}

/** A handler's answer that is not a success: a server fault is retried, anything else refused in its words. */
function failure(a, fallback) {
  if (!a || a.status >= 500 || !a.status) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: answerWords(a.body, fallback) };
}

/**
 * Run the page's own handler for an item's call, as the confirming login.
 * `over` replaces parts of the call; its `mathis`, the knobs the kind builds
 * in `run` as it runs, goes to the handler as `req.mathis` (invoke.js). A
 * knob is never taken from the call itself, which is stored with the action.
 */
function runCall(ctx, call, over) {
  const { invoke } = require('../invoke');
  const o = over || {};
  const c = Object.assign({}, call, o);
  const mathis = Object.prototype.hasOwnProperty.call(o, 'mathis') ? o.mathis : undefined;
  return invoke(c.handler, { method: c.method, query: c.query, body: c.body, authorization: ctx.authorization, mathis });
}

module.exports = { TIERS, txt, clone, printOf, cardFields, preview, answerWords, plural, sameText, typeable,
  pickNamed, uniqueLabels, failure, runCall };
