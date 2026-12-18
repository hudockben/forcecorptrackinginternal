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

module.exports = { TIERS, txt, clone, printOf, cardFields, preview, answerWords, plural, sameText };
