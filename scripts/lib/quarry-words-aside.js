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
const OWN = ['families', 'delFamilies', 'delKinds', 'poChange', 'change', 'del', 'cancelOnly'];
const within = (a, b) => (a || []).every(x => (b || []).includes(x));
// A purchase-order change's delete and cancel go with it: kept as they were,
// or gone with the change.
const poParts = (before, after) => (after.poChange
  ? Boolean(after.del) === Boolean(before.del) && Boolean(after.cancelOnly) === Boolean(before.cancelOnly)
  : !after.del && !after.cancelOnly);
const rest = o => JSON.stringify(Object.keys(o).filter(k => !OWN.includes(k)).sort().map(k => [k, o[k]]));

/*
 * 7B-3 ("Mathis kinds for Sales Tracking lines"): those words, and a sale
 * named by its day or its customer ("Tuesday's sale", "Sample Customer A's
 * sale"), now open the Sales Tracking cards, which share one's own sale
 * drafts' family (quarry-sales). The second change set aside: the reading is
 * the old one, less what 7B-0 took away, with quarry-sales added to the
 * families or the delete families; nothing else added, nothing else changed.
 */
const SALES_LINE_WORDS = /\bsales?\s+tracking\b|\b(?:scale|weigh)[\s-]*tickets?\b|\bscale[\s-]*house\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day(?:'s|s')\s+(?:[\w#'\/-]+\s+){0,2}?sales?\b|\b[A-Za-z0-9][\w.&-]*(?:'s|s')\s+sales?\b/i;
const SALES = 'quarry-sales';
const SALES_KINDS = ['qsales.delete', 'quarry.sale.delete'];
const kindsAsBefore = (before, after) => {
  const bk = before.delKinds || {}, ak = after.delKinds || {};
  return Object.keys(ak).every(f => f in bk && JSON.stringify(ak[f]) === JSON.stringify(bk[f]));
};
function opensSalesLines(phrase, before, after) {
  const p = String(phrase || '');
  if (!before || !after || !(QUARRY_WORDS.test(p) || SALES_LINE_WORDS.test(p))) return false;
  if (rest(before) !== rest(after) || !poParts(before, after)) return false;
  const plus = l => (l || []).concat([SALES]);
  if (!within(after.families, plus(before.families)) || !within(after.delFamilies, plus(before.delFamilies))) return false;
  if (!kindsAsBefore(before, after)) return false;
  if (after.poChange && !before.poChange) return false;
  if (Boolean(after.change) !== Boolean(after.poChange || (after.families || []).length)) return false;
  return ((after.families || []).includes(SALES) && !(before.families || []).includes(SALES))
    || ((after.delFamilies || []).includes(SALES) && !(before.delFamilies || []).includes(SALES));
}

/*
 * The third, alone or with either of the others: a delete of the family's
 * that names a sale draft now offers the drafts' delete alone, the one delete
 * the family had before (any words); one that names a Sales Tracking line the
 * lines' delete alone (Quarry or Sales Tracking words). The reading is the
 * old one, less what the others allow, with that delete kind added.
 */
function withoutSalesKind(phrase, before, after) {
  const bk = before.delKinds || {}, ak = after.delKinds || {};
  if (SALES in bk || !Array.isArray(ak[SALES]) || ak[SALES].length !== 1 || !(after.delFamilies || []).includes(SALES)) return null;
  const p = String(phrase || '');
  const drafts = ak[SALES][0] === 'qsales.delete' && (before.delFamilies || []).includes(SALES);
  if (!SALES_KINDS.includes(ak[SALES][0]) || !(drafts || QUARRY_WORDS.test(p) || SALES_LINE_WORDS.test(p))) return null;
  const kinds = Object.assign({}, ak);
  delete kinds[SALES];
  return Object.assign({}, after, { delKinds: kinds });
}
const flat = o => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]));
function namesSalesDelete(phrase, before, after) {
  if (!before || !after) return false;
  const bare = withoutSalesKind(phrase, before, after);
  return Boolean(bare) && (flat(bare) === flat(before) || fewerForQuarryWords(phrase, before, bare) || opensSalesLines(phrase, before, bare));
}

function yieldsToQuarryWords(phrase, before, after) {
  return fewerForQuarryWords(phrase, before, after) || opensSalesLines(phrase, before, after) || namesSalesDelete(phrase, before, after);
}
function fewerForQuarryWords(phrase, before, after) {
  if (!before || !after || !QUARRY_WORDS.test(String(phrase || ''))) return false;
  if (rest(before) !== rest(after) || !poParts(before, after)) return false;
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

module.exports = { QUARRY_WORDS, SALES_LINE_WORDS, yieldsToQuarryWords, fewerForQuarryWords, opensSalesLines, namesSalesDelete };
