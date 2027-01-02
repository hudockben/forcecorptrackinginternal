'use strict';
/**
 * 7B-0 ("Mathis stops offering the wrong card for quarry words"): until the
 * quarry kinds land, a request naming a Quarry line (a crushing or Daily
 * Tracking row, a Sales Tracking line, a scale entry or scale ticket, the
 * scale house, the quarry or a pit, or a person's hours) opens fewer
 * families than it did: a crew booking, one's own fuel entries, Fuel Admin,
 * a driver's haul report, a purchase order, the Scale of Economy and the job
 * divisions' Manage Lists yield to those words.
 *
 * The intent guards of the earlier lanes hold every phrase the Mathis suites
 * type to their own base's reading. This is the one change they set aside:
 * the phrase names such a word, and its reading is the old one with
 * families, delete families or a purchase-order change taken away; nothing
 * added, nothing else changed.
 */

const QUARRY_WORDS = /\bcrush(?:er|ing)\b|\bquarry\b|\bpits?\b|\bscale[\s-]*house\b|\bsales?\s+tracking\b|\bdaily\s+tracking\b|\bscale\s*(?:entr(?:y|ies)|tickets?)\b|\bweigh\s+tickets?\b|\b\d+(?:\.\d+)?\s*(?:hours?|hrs?)\b/i;
const OWN = ['families', 'delFamilies', 'delKinds', 'poChange', 'change'];
const within = (a, b) => (a || []).every(x => (b || []).includes(x));
const rest = o => JSON.stringify(Object.keys(o).filter(k => !OWN.includes(k)).sort().map(k => [k, o[k]]));

function yieldsToQuarryWords(phrase, before, after) {
  if (!before || !after || !QUARRY_WORDS.test(String(phrase || ''))) return false;
  if (rest(before) !== rest(after)) return false;
  if (!within(after.families, before.families) || !within(after.delFamilies, before.delFamilies)) return false;
  const bk = before.delKinds || {}, ak = after.delKinds || {};
  if (!Object.keys(ak).every(f => f in bk && JSON.stringify(ak[f]) === JSON.stringify(bk[f]))) return false;
  if (after.poChange && !before.poChange) return false;
  if (Boolean(after.change) !== Boolean(after.poChange || (after.families || []).length)) return false;
  return (after.families || []).length < (before.families || []).length
    || (after.delFamilies || []).length < (before.delFamilies || []).length
    || Object.keys(ak).length < Object.keys(bk).length
    || Boolean(before.poChange && !after.poChange);
}

module.exports = { QUARRY_WORDS, yieldsToQuarryWords };
