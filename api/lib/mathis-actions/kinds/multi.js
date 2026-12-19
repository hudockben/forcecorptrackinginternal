'use strict';
/**
 * Several records on one card (G6, PLAN 1.12 rule 2): the card side.
 *
 * A kind that may change several records on one card says so in its spec:
 *   multi: { max, noun, one }   at most `max` records; `noun` names them
 *                               ("rows"), `one` names one ("row")
 *          list, single         the tool's list field ("rows") and its
 *                               one-record field ("row"): an older console
 *                               (no 'multi') is offered the tool without the
 *                               list, the one-record field required again
 *                               (registry.js oneAtATime)
 *          itemProblem(item)    optional: why this record cannot be one of
 *                               several on a card (a string), or null
 *          plural(text)         optional: a note or Afterwards line every
 *                               record's card carries, in the plural
 *          identity             optional: the keys of the rows that say which
 *                               record it is; a card of several then shows,
 *                               under each record's name, only those and the
 *                               rows that change (a row with a before)
 *   label(item)                 one record as the card's lines name it
 * Only edits with an Undo are ever multi: a delete is one card per record,
 * each with its own typed text, and a kind with no inverse (a submit, the
 * rate refresh, a coding send) has nothing to put back a landed record with.
 * The one red multi card is the Undo of a copy of vacation hours
 * (multi.red): the copy was one card, and its Undo takes back that one copy.
 *
 * buildMany runs a kind's own one-record builder once per record named and
 * merges the cards: one block per record under its name, the sections and
 * notes once each, and the all-or-nothing rule first under Afterwards. The
 * items keep their order: the confirm runs them in it (execute.js).
 *
 * Nothing here requires ../preview at load (see ./common.js).
 */

const C = require('./common');

const { txt } = C;
const MAX = 25;

// What the model tells the user when a list must be one card per record: a
// bare "next" or "done" opens no change tool (intent.js reads only the typed
// words), and nor does a record named without its kind ("the Wire Mesh row":
// a row of what?), so the next card needs the next record asked for by name
// and kind, in words that open its tools.
const nextByName = verb => `Prepare the card for the first record now, and tell the user to ask for the next one by name, with the kind of record it is, once they have confirmed it (for example: "now ${verb} the Wire Mesh procurement row").`;
const NEXT_BY_NAME = nextByName('change');

/** The rule every multi card states, in its own words. */
function allOrNothing(noun) {
  return `All or nothing: the ${noun} are changed one at a time, in this order. If one cannot be changed, those already changed are put back, and the card says which`;
}

/**
 * Why `items` cannot be one card of `kind` for this reader now (null: they
 * can): the kind must allow several records, be no delete (unless it is a
 * red Undo, multi.red), name no record twice, stay within its maximum, and
 * the reader's level must allow every item's inverse now (rule 2: Undo
 * rights up front). Used at propose, at confirm and at Retry undo.
 *   kinds   the row kinds (./index.js KINDS)
 */
function multiProblem(kinds, kind, items, authz, division) {
  const K = kinds[kind];
  const list = Array.isArray(items) ? items : [];
  if (list.length < 2) return null;
  if (K && K.danger && !(K.multi && K.multi.red)) return `A delete is one card per record, each with its own typed name. ${nextByName('delete')}`;
  if (!K || !K.multi) return `This change is made one record per card. ${NEXT_BY_NAME}`;
  const max = K.multi.max || MAX;
  if (list.length > max) return `A card can change at most ${max} ${K.multi.noun || 'records'}.`;
  const seen = new Set();
  for (const it of list) {
    const id = String(it.recordId != null ? it.recordId : it.record_id);
    if (seen.has(id)) return `The same ${K.multi.one || 'record'} is named twice. Name each one once.`;
    seen.add(id);
    const own = typeof K.multi.itemProblem === 'function' ? K.multi.itemProblem(it) : null;
    if (own) return `${own} ${NEXT_BY_NAME}`;
    const inv = K.inverse(it);
    const IK = inv ? kinds[inv] : null;
    if (!IK) return `This change has no Undo, so it is made one record per card. ${NEXT_BY_NAME}`;
    if (!IK.policy(authz, division).ok) {
      return `Your level could not put every one of these back if one of them failed, so each is its own card. ${NEXT_BY_NAME}`;
    }
  }
  return null;
}

/**
 * One card for several records. `refs` are the records as the model named
 * them; `one(ref)` is the kind's own builder for one of them. The first
 * question, refusal or error stops it (an error names the record it was
 * about). One record: that card as it is.
 *   o: { noun, one, title(n, outs), which(ref) }
 */
async function buildMany(b, refs, one, o) {
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) return { error: `Name the ${o.noun}.` };
  if (list.length > MAX) return { error: `A card can change at most ${MAX} ${o.noun}.` };
  const outs = [];
  for (const ref of list) {
    const out = await one(ref);
    if (!out) return { error: 'The card could not be prepared just now. Try again.' };
    if (out.refused || out.needs) return out;
    if (out.error) {
      const which = list.length > 1 && o.which ? txt(o.which(ref)).trim() : '';
      return { error: which && !out.error.includes(which) ? `${which}: ${out.error}` : out.error };
    }
    if (!out.card || !Array.isArray(out.items) || out.items.length !== 1) return { error: 'The card could not be prepared just now. Try again.' };
    outs.push(out);
  }
  if (outs.length === 1) return outs[0];
  return merge(b, outs, o);
}

const same = (a, x) => JSON.stringify(a) === JSON.stringify(x);

/** Merge one-record cards (each from the kind's own builder) into one card. */
function merge(b, outs, o) {
  const P = C.preview();
  const first = outs[0];
  if (outs.some(x => x.kind !== first.kind || x.division !== first.division)) return { error: 'One card changes records of one kind, in one place.' };
  const ids = new Set();
  for (const x of outs) {
    const id = String(x.items[0].recordId);
    if (ids.has(id)) return { error: `${txt(x.record) || `The same ${o.one || 'record'}`} is named twice. Name each one once.` };
    ids.add(id);
  }
  const names = outs.map(x => txt(x.record || (x.card && x.card.record))).filter(Boolean);
  const card = P.baseCard(b, { kind: first.kind, division: first.division, title: o.title(outs.length, outs),
    record: C.plural(outs.length, o.one || 'record', o.noun || 'records'), summary: names.join(' \u00b7 ').slice(0, 400) });
  // What each record's own card says, under its name: its block, and every
  // line of its sections but Afterwards (what changes with it: "The file
  // attached to this row ..." said twice for two rows, never once). A note,
  // a warning or an Afterwards line every record's card carries is said once
  // (in the plural where the kind gives one, multi.plural); one only some
  // carry is said under each of their names.
  const K = require('./index').spec(first.kind);
  const plural = K && K.multi && typeof K.multi.plural === 'function' ? K.multi.plural : (t => t);
  const nameOf = x => txt(x.record || (x.card && x.card.record)) || txt(o.one) || 'record';
  const under = (x, line) => (typeof line === 'string' ? `${nameOf(x)}: ${line}` : line);
  const shared = (list, line) => outs.every(y => (list(y) || []).some(z => same(z, line)));
  const put = (into, line) => { if (!into.some(y => same(y, line))) into.push(line); };
  // Under each record's name only what says which it is and what changes
  // (a card of five fuel entries is not five whole entries).
  const identity = K && K.multi && Array.isArray(K.multi.identity) ? new Set(K.multi.identity) : null;
  const shown = rows => (identity ? (rows || []).filter(r => r && (r.before !== undefined || identity.has(r.key))) : rows);
  for (const x of outs) {
    (x.card.blocks || []).forEach((bl, i) => card.blocks.push(Object.assign({}, bl, { heading: i === 0 ? txt(x.record) || txt(bl.heading) : txt(bl.heading),
      rows: shown(bl.rows) })));
    for (const s of (x.card.sections || [])) {
      let t = card.sections.find(y => y.key === s.key);
      if (!t) { t = { key: s.key, heading: s.heading, items: [] }; card.sections.push(t); }
      const sectionOf = y => ((y.card.sections || []).find(z => z.key === s.key) || {}).items;
      for (const it of (s.items || [])) {
        put(t.items, s.key === 'afterwards' && shared(sectionOf, it) ? (typeof it === 'string' ? plural(it) : it) : under(x, it));
      }
    }
    for (const k of ['notes', 'warnings']) {
      for (const n of (x.card[k] || [])) put(card[k], shared(y => y.card[k], n) ? (typeof n === 'string' ? plural(n) : n) : under(x, n));
    }
  }
  let after = card.sections.find(s => s.key === 'afterwards');
  if (!after) { after = { key: 'afterwards', heading: 'Afterwards', items: [] }; card.sections.push(after); }
  after.items.unshift(allOrNothing(o.noun || 'records'));
  return {
    kind: first.kind, verb: first.verb, division: first.division, record: card.record, card,
    items: outs.map(x => x.items[0]),
  };
}

module.exports = { MAX, NEXT_BY_NAME, allOrNothing, multiProblem, buildMany, merge };
