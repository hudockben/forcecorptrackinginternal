'use strict';
/**
 * A division's bonus figures on the Financials tab (PR 4 G5): its overhead,
 * target and share percentages, which the Excess Bonus column works from
 * (tracker.html _finBonusFor). One write, the page's own save of them, on
 * the version read (D21):
 *
 *   fin.bonus  PUT /api/data/fct_fin_settings  { value: { overhead, target, share }, baseVersion }
 *
 * (fct_paving_fin_settings, fct_kiewit_fin_settings, fct_mansio_fin_settings
 * likewise.) What is sent is the stored figures as the pages read them
 * (api/lib/mathis-data/jobs.js _finCleanBonus, the pages' own copy: every
 * figure from 0 to 100, a missing one its default) with the change, as the
 * page's save sends all three.
 *
 * Who (D9): level 3 and admin in the division, as the handler holds the key
 * (api/data/[key].js LEVEL3_ONLY); never the sales level, level 1 or 2. Only
 * where the figures have been saved: a division whose Financials tab never
 * saved them works to the defaults, which are set there first.
 *
 * Cards: level 3 and admin see the Division and each figure changed, before
 * and after; every other reader the hidden card (its state and division),
 * and no reader below level 3 sees it in the change log. The title, record
 * and summary name the division, never a figure (align R20). Undo puts the
 * figures back, for 24 hours while no one changes them. Open pages:
 * 'fin-settings', which the Financials tab reads again (_finLoadBonus).
 */

const policy = require('../policy');
const R = require('../resolve');
const tiers = require('../../job-field-tiers');
const W = require('./job-write');
const C = require('./common');
const J = require('./jobs');

const { txt } = C;
const DIVS = tiers.DIVISIONS;
const isObj = W.isObj;
const label = d => policy.divisionLabel(d);
const S = (max, description) => ({ type: 'string', maxLength: max, description });

// The figures, as the Financials tab's boxes name them.
const FIGURES = Object.freeze([['overhead', 'Overhead %'], ['target', 'Target %'], ['share', 'Share %']]);
const FIG_KEYS = FIGURES.map(f => f[0]);
const FIG_LABEL = Object.fromEntries(FIGURES);

/** The division's bonus key. */
const keyOf = d => `${W.PREFIX[d]}fin_settings`;
/** The figures as the pages read them (lazily: that module reads the job money). */
const clean = v => require('../../mathis-data/jobs')._finCleanBonus(v);
const pct = n => `${Number(n)}%`;

const TOOLS = [
  {
    name: 'propose_bonus_figures', kind: 'fin.bonus', family: 'bonus', verb: 'edit', danger: false, ledger: 'only:owner', homes: DIVS.slice(),
    description: 'Prepare a change to the bonus figures on a division\'s Financials tab (its overhead %, target % and share %, which the Excess Bonus column works from), for the user to confirm. Each a percentage from 0 to 100, the user\'s own figure. One division per card. Level 3 and admin.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: S(40, 'Only when the user named a division: Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio.'),
      overhead: { type: ['string', 'number'], description: 'Overhead %, as the user gave it (0 to 100).' },
      target: { type: ['string', 'number'], description: 'Target %, as the user gave it (0 to 100).' },
      share: { type: ['string', 'number'], description: 'Share % of the excess paid as bonus, as the user gave it (0 to 100).' },
    } }),
  },
];

/** fin.bonus: level 3 and admin in the division (D9; the handler's LEVEL3_ONLY). */
function bonusPolicy(authz, d) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!DIVS.includes(d)) return { ok: false, tier: 'none', reason: 'The bonus figures are on the Financials tab of Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio.' };
  const t = J.jobTier(authz, d);
  if (t === 'none') return { ok: false, tier: 'none', reason: `You do not have access to ${label(d)}.` };
  if (!tiers.L3_UP.includes(t)) return { ok: false, tier: t, reason: `The bonus figures on ${label(d)}'s Financials tab are set by level 3 and admin.` };
  return { ok: true, tier: t };
}

/** The figures as stored now, and whether they were ever saved. */
function bonusPrint(read) {
  const saved = Boolean(read && read.exists && isObj(read.value));
  return C.printOf({ saved, figures: saved ? clean(read.value) : null });
}

const numText = v => txt(v).trim().replace(/\s*(?:%|per\s*cent|pct)\.?$/i, '').replace(/[$,\s]/g, '');
const BONUS_AFTER = 'Every open Financials tab of the division reads them again; the Excess Bonus column works from them at once.';

/**
 * The card. `preset` (an Undo, a stale card made again): { division, figures }
 * set as given.
 */
async function buildBonus(b, input, preset) {
  const kind = 'fin.bonus';
  const P = C.preview();
  let d;
  if (preset) {
    d = preset.division;
    const pol = bonusPolicy(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
  } else {
    const pick = await J.pickDivision(b, input || {}, kind, bonusPolicy, DIVS, []);
    if (!pick.division) return pick.out;
    d = pick.division;
  }
  const key = keyOf(d);
  const read = await W.readKey(b.sql, b.co, key);
  if (!read.exists || !isObj(read.value)) {
    return { refused: `${label(d)}'s bonus figures have never been saved. Set them once on its Financials tab; then they can be changed from chat.`, kind, division: d };
  }
  const before = clean(read.value);
  const after = Object.assign({}, before);
  let named = 0;
  if (preset) {
    for (const k of FIG_KEYS) if (preset.figures && preset.figures[k] != null) { after[k] = Number(preset.figures[k]); named++; }
  } else {
    for (const k of FIG_KEYS) {
      const raw = input && input[k];
      if (raw === undefined || raw === null || txt(raw).trim() === '') continue;
      const n = Number(numText(raw));
      if (!Number.isFinite(n) || n < 0 || n > 100) return { error: `${FIG_LABEL[k]} is a percentage from 0 to 100.` };
      if (!R.anchoredNumber(n, b.typed)) return { error: `The ${FIG_LABEL[k]} must be the user's own figure: ${numText(raw)} is not in what they typed.` };
      after[k] = n;
      named++;
    }
  }
  const keys = FIG_KEYS.filter(k => after[k] !== before[k]);
  if (!keys.length) return { error: named ? `${label(d)}'s bonus figures already read so. Nothing was prepared.` : 'Name the figures to change (overhead, target or share), with their new percentages.' };
  const record = `${label(d)} bonus figures`;
  const card = P.baseCard(b, { kind, division: d, title: `Change the bonus figures \u00b7 ${label(d)}`, record, summary: label(d) });
  const rows = [P.row('division', 'Division', label(d))];
  for (const k of keys) rows.push(P.row(k, FIG_LABEL[k], pct(after[k]), { before: pct(before[k]) }));
  card.blocks.push({ heading: record, rows });
  P.section(card, 'afterwards', 'Afterwards', [BONUS_AFTER, 'Undo for 24 hours, while no one changes them.']);
  const set = {};
  for (const k of keys) set[k] = after[k];
  return {
    kind, verb: 'edit', division: d, record, card,
    items: [{ kind, division: d, recordId: key, basePrint: bonusPrint(read),
      before: { name: record, figures: Object.fromEntries(keys.map(k => [k, before[k]])) }, after: { figures: set },
      request: { key, call: { handler: 'data/[key]', method: 'PUT', query: { key, versions: '1' }, body: { value: after } } } }],
  };
}

const keyOfItem = item => txt(item.request && item.request.key);
const nameOf = item => txt(item.before && item.before.name) || 'The bonus figures';
/** Do the stored figures read as the item set them? */
function holds(item, read) {
  if (!read || !read.exists || !isObj(read.value)) return false;
  const now = clean(read.value);
  return Object.entries((item.after && item.after.figures) || {}).every(([k, v]) => now[k] === Number(v));
}

const KINDS = {
  'fin.bonus': {
    key: 'fin.bonus', family: 'bonus', records: 'fin-settings', verb: 'edit', danger: false, tool: 'propose_bonus_figures',
    policy: bonusPolicy, cardTier: J.askedTier(bonusPolicy),
    cardFields: C.cardFields({
      level3: { rows: ['division'].concat(FIG_KEYS), sections: ['afterwards'] },
      admin: { rows: ['division'].concat(FIG_KEYS), sections: ['afterwards'] },
      platform: { rows: ['division'].concat(FIG_KEYS), sections: ['afterwards'] },
    }),
    confirmText: null,
    async preflight(ctx, row, item) {
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, keyOfItem(item));
      if (bonusPrint(read) !== item.base_print) return { stale: true, why: `${nameOf(item)} changed since this card was made. Nothing was changed.` };
      return { ok: true, current: { value: read.value, version: read.version } };
    },
    async run(ctx, row, item, current) {
      const key = keyOfItem(item);
      const at = await W.baseFor(ctx, key, current);
      if (at.stale) return { outcome: 'stale', why: `${nameOf(item)} changed while this card was being confirmed. Nothing more was changed.` };
      const value = Object.assign(clean(at.value), (item.after && item.after.figures) || {});
      const a = await C.runCall(ctx, { handler: 'data/[key]', method: 'PUT', query: { key, versions: '1' }, body: { value, baseVersion: at.base } });
      if (a && a.status === 200 && a.body && a.body.ok) {
        W.noteWrite(ctx, key, current, at, a.body.version || null);
        const read = await W.readKey(ctx.sql, ctx.authz.companyCode, key);
        return { outcome: 'landed', answer: a, after: C.clone(item.after), afterPrint: bonusPrint(read), message: `${nameOf(item)} are changed.` };
      }
      if (W.conflictOf(a)) return { outcome: 'stale', answer: a, why: `${nameOf(item)} changed since this card was made. Nothing was changed.` };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const read = await W.readKey(sql, row.company_code, keyOfItem(item));
      if (!holds(item, read)) return { landed: false };
      return { landed: true, after: C.clone(item.after), afterPrint: bonusPrint(read), message: `${nameOf(item)} are changed.` };
    },
    goneMessage: (row, item) => `${nameOf(item)} are no longer saved. Nothing was changed.`,
    touched: row => ({ kind: 'fin-settings', divisions: [row.division], ids: [] }),
    inverse: () => 'fin.bonus',
    noUndoAtLevel: () => 'Undo is not available at your level. A level 3 or admin can set them on the Financials tab.',
    async undoCheck(ctx, row, item) {
      const read = await W.readKey(ctx.sql, ctx.authz.companyCode, keyOfItem(item));
      if (bonusPrint(read) !== item.after_print) return { reason: `${nameOf(item)} changed since, so Undo is no longer offered.` };
      return { ok: true, current: read };
    },
    buildUndo: (b, row, item) => buildBonus(b, null, { division: row.division, figures: (item.before && item.before.figures) || {} }),
    // Never a reader below level 3, the asker moved down since included (D9).
    readerSees: (row, authz) => tiers.L3_UP.includes(J.jobTier(authz, row.division)),
    label: item => nameOf(item),
  },
};

const BUILDERS = { propose_bonus_figures: (b, input) => buildBonus(b, input) };

module.exports = { TOOLS, KINDS, BUILDERS, bonusPolicy, _test: { keyOf, bonusPrint, FIGURES, BONUS_AFTER } };
