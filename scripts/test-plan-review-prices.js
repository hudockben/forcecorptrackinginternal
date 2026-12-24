#!/usr/bin/env node
'use strict';
/**
 * Plan review text keeps no prices, without a database: the written review,
 * the comparison of revisions and the comparison with the bid
 * (api/lib/plan-review.js clean / reviewWords, api/lib/plan-diff.js,
 * api/lib/plan-match.js) go through the sheet view's price rules, today's
 * money rule and a rule for prices written as a list or in a sentence, and
 * the text the review's model is handed does too. What was worked out before
 * (item keys, the calls' groups and their signatures, which sheets pair up,
 * the comparison's figures) is worked out exactly as it was, so nothing
 * written before turns stale or is paid for again. Text the code puts
 * together from pieces already cleaned (the comparison Mathis reads, a
 * sheet's text for the review's model, a revision's changes, the review's
 * body, what was stored) gets the price rules only, so a line like
 * "SAMPLE BIORETENTION CELL: 1,200 SF" is never taken for a contact line and
 * every row keeps its own difference. An item under a trade named for
 * prices ("Topsoil 4.50" under "Unit prices") and a quantity as written
 * after an item that names its price ("SAMPLE KIOSK LUMP SUM": "4,500 LS")
 * lose that figure wherever they are saved, written, served or handed to
 * Mathis, and such a row says check. What was stored before is served with
 * a sheet's title in refs cleaned, and with a change that now reads the same
 * on both sides left out. A contract's own number ("CONTRACT No. C12345")
 * is not taken for a licence, while a licence with its expiry still goes
 * (api/lib/mathis-plan-sheet.js scrubContacts). The owner's rule: no dollar
 * amounts for plan reading anywhere in the AI console.
 *
 * Run: node scripts/test-plan-review-prices.js
 *      node scripts/test-plan-review-prices.js --golden   (prints what the
 *      golden checks pin, as this checkout works them out)
 *
 * Every figure, sheet and word below is invented ("Sample"); the owner's
 * plan sets are never used. Nothing here reaches a model or the network.
 */

const path = require('path');
const crypto = require('crypto');
const md5 = t => crypto.createHash('md5').update(t).digest('hex');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-plan-review-prices';

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
async function part(name, fn) {
  console.log(`\n${name}`);
  try { await fn(); } catch (err) { failed++; console.error(`  ✗ ${name} threw: ${err && err.stack ? err.stack.split('\n').slice(0, 5).join(' | ') : err}`); }
}

const R = require(root('api/lib/plan-review.js'));
const M = require(root('api/lib/plan-match.js'));
const D = require(root('api/lib/plan-diff.js'));
const PS = require(root('api/lib/mathis-plan-sheet.js'));
const P = '[price left out]', CONTACT = '[contact removed]';
// On a checkout before this change there is no reviewWords or cleanToday: clean() stands in for both.
const words = t => (R.reviewWords || R.clean)(t);
const cleanToday = (t, max) => (R.cleanToday || R.clean)(t, max);

// A figure as a whole token ("450" is not in "450.00", "1,350" is not in "21,350").
const has = (t, fig) => new RegExp(`(?<![\\d.,])${fig.replace(/[.$]/g, '\\$&')}(?![\\d]|[.,]\\d)`).test(String(t));

// ── The strings every pass must keep no price of ───────────────────────────
// [text, the prices in it, what must stay]
const ACCEPT = [
  ['Bid items show unit prices of 450.00, 900.00 and 950.00.', ['450.00', '900.00', '950.00'], []],
  ['Lump sums of 4,500 and 5,000 are shown for mobilization.', ['4,500', '5,000'], []],
  ['Unit price 450.00 / 900.00 / 950.00', ['450.00', '900.00', '950.00'], []],
  ['UNIT PRICE: 450.00; 900.00; 950.00', ['450.00', '900.00', '950.00'], []],
  ['Unit prices (450.00, 900.00, 950.00) are written on sheet C-101.', ['450.00', '900.00', '950.00'], ['C-101']],
  ['The unit price for item 3 is 45.00 and for item 4 it is 52.00.', ['45.00', '52.00'], ['item 3', 'item 4']],
  ['unit price 450 900 950', ['450', '900', '950'], []],
  ['Unit price 45.00 for topsoil and 52.00 for seed', ['45.00', '52.00'], []],
  ['Unit prices are listed as 4.50, 5.25 and 6.00 per square yard.', ['4.50', '5.25', '6.00'], []],
  ['UNIT PRICE 450.00 900.00 950.00 1000.00', ['450.00', '900.00', '950.00', '1000.00'], []],
  ['TOPSOIL | 1,350 | SY | 450.00 | 900.00 | 950.00', ['450.00', '900.00', '950.00'], ['1,350 | SY']],
  ['ITEM 4 | 1,350 | SY | 450.00 | 900.00 | 950.00', ['450.00', '900.00', '950.00'], ['ITEM 4', '1,350 | SY']],
  ['UNIT PRICE 45.00 EACH', ['45.00'], []],
  // A price already left out names a price; alternates, contingencies, not-to-exceed sums, liquidated damages, fees.
  ['Item 3 is bid at 45.00 and item 4 at 52.00.', ['45.00', '52.00'], ['Item 3', 'item 4']],
  ['ALTERNATE BID ITEMS: ITEM 3 BID AT 45.00, ITEM 4 AT 52.00', ['45.00', '52.00'], ['ITEM 3', 'ITEM 4']],
  ['ITEM 3 BID AT 45.00 EACH AND ITEM 4 AT 52.00 EACH', ['45.00', '52.00'], ['ITEM 3', 'ITEM 4']],
  ['ADD ALTERNATE NO. 1: 12,500', ['12,500'], ['NO. 1']],
  ['CONTINGENCY 10,000', ['10,000'], []],
  ['NOT TO EXCEED 10,000', ['10,000'], []],
  ['LIQUIDATED DAMAGES: 500 PER CALENDAR DAY', ['500'], []],
  ['Fee 45.00 and 52.00', ['45.00', '52.00'], []],
  ['Sum of 45,000 and 52,000', ['45,000', '52,000'], []],
  // An abbreviation's dot before the price does not end the sentence.
  ['The unit price is approx. 45.00 and 52.00.', ['45.00', '52.00'], []],
  ['Unit price per Sec. 3 is 45.00.', ['45.00'], ['Sec. 3']],
  ['The price in Fig. 2 is 450.00.', ['450.00'], ['Fig. 2']],
  ['Unit cost: ea. 45.00', ['45.00'], []],
  ['Unit price approx. 450.00 for topsoil.', ['450.00'], []],
  ['Unit price for bid item No. 3 is 450.00 per the bid.', ['450.00'], ['No. 3']],
  // A figure before "unit price", EA/EACH lists, "+", quotes, "from … to …", a figure with a unit after a price word.
  ['The bid shows a 45.00 unit price for topsoil.', ['45.00'], []],
  ['Topsoil carries a 4.50 unit cost.', ['4.50'], []],
  ['Seed: 450.00 unit price, sod: 900.00 unit price.', ['450.00', '900.00'], []],
  ['Unit prices 45 EA, 52 EA and 60 EA.', ['45', '52', '60'], []],
  ['UNIT PRICE 45 EACH, 52 EACH, 60 EACH', ['45', '52', '60'], []],
  ['UNIT PRICE 45 EACH', ['45'], []],
  ['price 450.00 + 900.00', ['450.00', '900.00'], []],
  ['price 450.00 + tax', ['450.00'], []],
  ['Unit price 45.00 + 52.00', ['45.00', '52.00'], []],
  ['Unit price "45.00" and "52.00"', ['45.00', '52.00'], []],
  ['Unit price changed from 45 to 52.', ['45', '52'], []],
  ['UNIT PRICE 45.00 SY', ['45.00'], []],
  ['Unit prices 4.50 SF, 5.25 SF and 6.00 SF.', ['4.50', '5.25', '6.00'], []],
  // Whole figures joined by a slash, "to", or on the line after the price word.
  ['unit price 450 / 900 / 950', ['450', '900', '950'], []],
  ['unit price 450 to 950', ['450', '950'], []],
  ['UNIT PRICE\n450 900 950', ['450', '900', '950'], []],
  ['UNIT PRICE\n450\n900\n950', ['450', '900', '950'], []],
  ['UNIT PRICES\n45 EACH\n52 EACH', ['45', '52'], []],
  ['UNIT PRICE 45 EA, 52 | EA', ['45', '52'], []],
  ['UNIT PRICES | 45 EA | 52 EA', ['45', '52'], []],
  ['UNIT PRICE OF\n450 AND\n900', ['450', '900'], []],
  ['UNIT PRICE 450\n900 950', ['450', '900', '950'], []],
  ['UNIT PRICE\n450 FOR TOPSOIL', ['450'], ['FOR TOPSOIL']],
  ['UNIT PRICE 450\n900 FOR SOD', ['450', '900'], ['FOR SOD']],
  ['Unit prices:\n- Topsoil 45.00\n- Seed 2.25', ['45.00', '2.25'], ['- Topsoil', '- Seed']],
];
const RUN = Array.from({ length: 32 }, (x, i) => `${100 + i}.00`);
const RUN_WHOLE = Array.from({ length: 32 }, (x, i) => String(300 + i));
for (const [form, join] of [['in line', ' '], ['between rules', ' | '], ['one a line after its word', '\n']]) {
  ACCEPT.push([`UNIT PRICE${join === '\n' ? ':\n' : ' '}${RUN.join(join)}`, RUN, [], `a run of 32 prices ${form}`]);
}
ACCEPT.push([`unit price ${RUN_WHOLE.join(' ')}`, RUN_WHOLE, [], 'a run of 32 whole prices in line']);

// Kept by every pass, alone and inside a sentence that names a price.
const KEEP = ['1,350 SY', '12 GA', '4" @ 12" O.C.', 'EL 952.25', 'STA 12+50', 'ITEM 3', 'SHEET C-101', '2% MAX', 'BID 2'];
const KEEP_IN_PRICE = [
  ['The unit price for item 3 is 45.00', 'item 3'],
  ['Unit prices apply to items 3, 4 and 5', 'items 3, 4 and 5'],
  ['Unit price includes grading to EL 952.25', 'EL 952.25'],
  ['2,400 SF of sod at unit price', '2,400 SF'],
  ['Unit price covers 4" @ 12" O.C. as shown', '4" @ 12" O.C.'],
  ['Lump sum covers STA 12+50 to STA 14+00', 'STA 12+50 to STA 14+00'],
  ['Unit price per SHEET C-101 and BID 2, 2% MAX', 'SHEET C-101 and BID 2, 2% MAX'],
  // Quantities with a lowercase unit, and every item number in a list.
  ['No unit prices are shown; 1,350 ft of fence is called for.', '1,350 ft'],
  ['Prices are left out; 12.50 in of topsoil is called for.', '12.50 in'],
  ['The bid lists 1,350 ft of fence at a unit price.', '1,350 ft'],
  ['Unit prices apply to items 2.01, 2.02 and 2.03.', 'items 2.01, 2.02 and 2.03'],
  ['Bid items 2.01 and 2.02 carry unit prices.', 'items 2.01 and 2.02'],
  ['The unit price for item 2.01 is 45.00.', 'item 2.01'],
  ['Unit prices apply to SECS. 3.10, 3.20 and TABLES 2.01, 2.02.', 'SECS. 3.10, 3.20 and TABLES 2.01, 2.02'],
  // A sentence that names no price, beside one that does.
  ['The area is 12,500. Unit prices are left out.', 'The area is 12,500.'],
  ['Unit prices:\n- Topsoil 1,350 SY\n- Seed 2,400 SF', '2,400 SF'],
];

// What the cleaning as it was (3ba9bef8's clean()) makes of these is pinned
// in GOLDEN.today: what keys, groups and signatures are worked out from must
// never move.
const TODAY_INPUTS = [
  'UNIT PRICE 450.00 900.00 950.00 1000.00', 'TOPSOIL | 1,350 | SY | 450.00 | 900.00 | 950.00', 'Bid items show unit prices of 450.00, 900.00 and 950.00.',
  'Fence posts at 10 FT, line posts @ 10', '#5 @ 12', 'CONTRACT No. C12345', 'GRADE @ 952.25', 'ADD 1,350 TO THE TOPSOIL QUANTITY', '1,350 SY', 'EL 952.25',
  'UNIT PRICE $5,000 FOR TOPSOIL. CONTACT ROBIN SAMPLE, P.E. AT [contact removed].', 'SAMPLE   FIELD\nNORTH  END', 'UNIT PRICE 45.00 EACH',
  'NORTH FIELD UNIT PRICE 45.00 52.00 7', 'Unit price 450.00 / 900.00 / 950.00 for SAMPLE STONE', `SAMPLE ITEM A-1 UNIT PRICE 450.00 900.00 950.00 ${'SAMPLE '.repeat(60)}`,
  'CALL ROBIN SAMPLE AT 412-555-0100 OR sample@example.com', 'PE No. C12345 SAMPLE SEAL',
];

// ── An invented set, read twice (an older revision and a newer one) ───────
// Leaky figures in sheet titles, item places and as-written values, and
// sizes set (PADS, found once against 3ba9bef8) so a review group, a match
// group and a comparison group each end within 20 characters of their
// limit: worked out on the longer text the price pass makes, each would
// split differently.
const PADS = { review: 316, reviewNotes: 9, item: 5, itemOne: 29, diffNotes: 20, diffLast: 382 };
const filler = (n, seed) => {
  const w = ['SAMPLE', 'PROVIDE', 'TOPSOIL', 'SEED', 'COMPACT', 'SUBGRADE', 'NORTH', 'FIELD', 'STONE', 'BASE', 'TURF', 'EDGE'];
  let t = '', i = seed;
  while (t.length < n) { t += `${w[i % w.length]} `; i += 7; }
  return t.slice(0, n).trim();
};
const tb = (n, t) => ({ sheet_number: { value: n }, sheet_title: { value: t } });
const AS = ['Fence posts at 10 FT, line posts @ 10', '1,350 SY', 'TOPSOIL | 1,350 | SY | 450.00 | 900.00 | 950.00'];
function setOf(which, pads = PADS) {
  const newer = which === 'newer';
  const last = newer ? '975.00' : '950.00', word = newer ? 'NEW' : 'OLD';
  const qty = k => Array.from({ length: 90 }, (x, i) => ({
    item: `SAMPLE ITEM ${k}-${i} UNIT PRICE 450.00 900.00 950.00 ${filler(170 + (k === 'A' ? pads.item + (i < 2 ? pads.itemOne : 0) : 0), i)}`,
    as_written: AS[i % 3],
    where: { place: `NORTH FIELD UNIT PRICE 45.00 52.00 ${i}` },
  }));
  const priced = (n, seed, fill, lastFill) => Array.from({ length: n }, (x, i) => ({
    label: `NOTE ${i + 1}`, text: `${filler(i === n - 1 && lastFill != null ? lastFill : fill, seed + i)} UNIT PRICE 450.00 900.00 1000.00 1100.00 1200.00 ${last} ${word} ${i}` }));
  const recs = [
    { seq: 1, number: 'C-101', title: 'SAMPLE SITE PLAN UNIT PRICE 450.00 900.00 950.00', sha: 'a1',
      record: { sheet_kind: 'plan', title_block: tb('C-101', 'SAMPLE SITE PLAN'),
        notes: [{ label: 'NOTE 1', text: 'Bid items show unit prices of 450.00, 900.00 and 950.00.' }],
        stated_quantities: qty('A'), specs: [{ kind: 'material', text: 'Unit price 450.00 / 900.00 / 950.00 for SAMPLE STONE', where: { place: 'UNIT PRICE 45.00 52.00 60.00' } }] } },
    { seq: 2, number: 'C-102', title: `SAMPLE GRADING PLAN UNIT PRICE 450.00 900.00 ${last}`, sha: newer ? 'b2' : 'a2',
      record: { sheet_kind: 'plan', title_block: tb('C-102', 'SAMPLE GRADING PLAN'),
        notes: [{ label: 'REBAR', text: `REBAR #5 @ ${newer ? 18 : 12} EACH WAY` }].concat(priced(16, 30, 1000)), stated_quantities: qty('B') } },
    { seq: 3, number: newer ? 'C-104' : 'C-103', title: `SAMPLE DETAILS UNIT PRICE 450.00 900.00 ${last}`, sha: newer ? 'b3' : 'a3',
      record: { sheet_kind: 'plan', title_block: tb('C-103', 'SAMPLE DETAILS'), notes: [{ label: 'NOTE 1', text: 'SAMPLE DETAIL NOTE' }],
        callouts: [{ text: `UNIT PRICE 450.00 900.00 950.00 1000.00 ${word}` }] } },
    { seq: 4, number: 'C-105', title: 'SAMPLE PAVING PLAN', sha: newer ? 'b4' : 'a4',
      record: { sheet_kind: 'plan', title_block: tb('C-105', 'SAMPLE PAVING PLAN'), notes: priced(pads.diffNotes, 60, 1000, pads.diffLast) } },
    { seq: 5, number: 'C-106', title: 'SAMPLE TURF PLAN', sha: 'a5',
      record: { sheet_kind: 'plan', title_block: tb('C-106', 'SAMPLE TURF PLAN'),
        notes: Array.from({ length: pads.reviewNotes }, (x, i) => ({ label: `NOTE ${i + 1}`, text: `${filler(i === pads.reviewNotes - 1 ? 1000 + pads.review : 1000, 90 + i)} UNIT PRICE 450.00 900.00 950.00 ${i}` })) } },
  ];
  const sheets = recs.map((r, i) => R.sheetOf({ seq: r.seq, sheet_number: r.number, sheet_title: r.title, status: 'read', record: r.record,
    sig: `${r.seq}|read|2026-12-01|${r.sha}|1` }, i + 1));
  for (const [i, sh] of sheets.entries()) sh.sha = recs[i].sha;
  return { sheets, hash: R.hashOf(sheets.map(sh => sh.sig)) };
}
const LINES = [
  { id: 'b1', cost_code: '02-100', sub_code: '10', description: 'SAMPLE TOPSOIL', unit: 'SY' },
  { id: 'b2', cost_code: '02-200', sub_code: '20', description: 'SAMPLE FENCE', unit: 'LF' },
];
// The sheets added and removed, as the comparison's job writes them (as
// sent, and as the cleaning was for the first group's signature).
const EXTRA = set => {
  const cmp = D.compareSets(set.older, set.newer);
  if (D.extrasOf) return { cmp, ...D.extrasOf(cmp) };
  const added = cmp.sheets.filter(x => x.state === 'added').map(x => x.number || `seq ${x.seq}`);
  const removed = cmp.sheets.filter(x => x.state === 'removed').map(x => x.number || '(no number)');
  const text = [added.length ? `Sheets added in the newer set: ${added.join(', ')}.` : '', removed.length ? `Sheets no longer in the newer set: ${removed.join(', ')}.` : '']
    .filter(Boolean).join('\n');
  const extra = R.dropMoney(R.clean(text, 4000));
  return { cmp, extra, extraToday: extra };
};

// Two revisions whose sheets' numbers hold prices: C-9's numbers differ only
// in a figure the new pass leaves out (the cleaning as it was keeps it), and
// C-8 is added. Pairing and the sheets-added line come from the numbers as
// the cleaning was.
function numberSet() {
  const sh = (seq, number, sha, note) => Object.assign(R.sheetOf({ seq, sheet_number: number, sheet_title: 'SAMPLE PLAN', status: 'read',
    record: { sheet_kind: 'plan', title_block: tb(number, 'SAMPLE PLAN'), notes: [{ label: 'NOTE 1', text: note }] }, sig: `${seq}|${sha}` }, seq), { sha });
  const older = { sheets: [sh(1, 'C-9 UNIT PRICE 45.00 52.00 60.00', 'n1', 'SAMPLE NOTE'), sh(2, 'C-7', 'n2', 'PROVIDE 4 INCH TOPSOIL.')] };
  const newer = { sheets: [sh(1, 'C-9 UNIT PRICE 45.00 52.00 61.00', 'm1', 'SAMPLE NOTE'), sh(2, 'C-7', 'm2', 'PROVIDE 6 INCH TOPSOIL.'), sh(3, 'C-8 UNIT PRICE 45.00 60.00 70.00', 'm3', 'SAMPLE')] };
  const { cmp, extra, extraToday } = EXTRA({ older, newer });
  return { pairs: cmp.sheets.map(x => `${x.state}:${x.seq}`), was: cmp.sheets.map(x => x.was).filter(Boolean), extra,
    groups: D.diffGroups(cmp, extra, extraToday).map(g => ({ seqs: g.seqs, sig: g.sig })) };
}

function golden() {
  const older = setOf('older'), newer = setOf('newer');
  const items = M.itemsOf(newer.sheets);
  const rg = R.planGroups(newer.sheets);
  const mg = M.matchGroups(items, LINES, M.bidSig(LINES));
  const { cmp, extra, extraToday } = EXTRA({ older, newer });
  const dg = D.diffGroups(cmp, extra, extraToday);
  const link = { division: 'turf', id: 't-100' };
  return {
    keys: { n: items.length, md5: md5(items.map(it => `${it.seq}:${it.key}`).join('\n')), first: items[0].key, last: items[items.length - 1].key },
    reviewGroups: rg.map(g => ({ seqs: g.seqs, sig: g.sig })),
    matchGroups: mg.map(g => ({ n: g.items.length, first: g.items[0].key, last: g.items[g.items.length - 1].key, sig: g.sig })),
    pairs: cmp.sheets.map(x => `${x.state}:${x.seq}:${x.was}`),
    diffGroups: dg.map(g => ({ seqs: g.seqs, sig: g.sig })),
    coveredHash: newer.hash,
    matchHash: M.matchHash(link, newer.hash, M.bidSig(LINES)),
    diffHash: D.diffHash(older.hash, newer.hash),
    today: TODAY_INPUTS.map(t => cleanToday(t)),
    amounts: AMOUNTS.map(t => [M.amountOf(t), M.unitWritten(t)]),
    sheetPassage: R.sheetWords(SHEET_PASSAGE),
    numberPairs: numberSet().pairs,
    numberGroups: numberSet().groups,
  };
}
const AMOUNTS = ['1,350 SY', '± 350 LF', '12 EA', 'Fence posts at 10 FT, line posts @ 10', 'UNIT PRICE 450.00 900.00 950.00', 'TOPSOIL | 1,350 | SY | 450.00 | 900.00 | 950.00',
  '$12.50 PER SF', '4"', '1,200 SQ YD OF TOPSOIL', '2 @ 12" O.C.', 'UNIT PRICE 45.00 EACH', '85,000 SF'];
const SHEET_PASSAGE = 'Plan set "Sample", sheet C-101 — read.\nNotes:\n- Bid items show unit prices of 450.00, 900.00 and 950.00.\n- REBAR #5 @ 12 EACH WAY\n- UNIT PRICE 450.00 900.00 950.00 1000.00 EACH';

// Each first group's size as a call measures it to split: the review's
// sheets (+2 each), the match's item lines (+1 each), the comparison's
// sheet blocks (+2 each). `measure` says how: 'base' is how 3ba9bef8
// measured (and so how the members are still chosen), 'sent' is the text
// sent now.
function firstGroupSizes(measure) {
  const older = setOf('older'), newer = setOf('newer');
  const rg = R.planGroups(newer.sheets);
  const bySeq = new Map(newer.sheets.map(sh => [sh.seq, sh]));
  const reviewLen = sh => (measure === 'base' && R.sheetTextToday ? R.sheetTextToday(sh) : R.sheetText(sh)).length;
  const review = rg[0].seqs.reduce((k, q) => k + reviewLen(bySeq.get(q)) + 2, 0);
  const mg = M.matchGroups(M.itemsOf(newer.sheets), LINES, M.bidSig(LINES));
  // Each item line as the split measures it, with the reference "[I000]" (the text sent has "[I1]", "[I2]"…).
  const lines = mg[0].text.slice('Plan items:\n'.length, mg[0].text.indexOf('\n\nBid lines:')).split('\n');
  const match = lines.reduce((k, l, i) => k + l.length + 1 + 3 - String(i + 1).length, 0);
  const { cmp } = EXTRA({ older, newer });
  const dg = D.diffGroups(cmp, '', '');
  const block = x => `[S${x.seq}] sheet ${x.number || `seq ${x.seq}`}${x.title ? ` — ${x.title}` : ''}\n${x.changes.map(c => `- ${c}`).join('\n')}`;
  const sent = x => (R.pricesOut ? R.pricesOut(block(x)) : R.reviewWords ? R.reviewWords(block(x)) : R.dropMoney(block(x))).length;
  const diff = dg[0].seqs.reduce((k, q) => k + sent(cmp.sheets.find(x => x.seq === q)) + 2, 0);
  return { review, match, diff, next: { review: rg[1] && reviewLen(bySeq.get(rg[1].seqs[0])), diff: dg[1] && sent(cmp.sheets.find(x => x.seq === dg[1].seqs[0])) } };
}

// Pinned at 3ba9bef8 (node scripts/test-plan-review-prices.js --golden there).
const GOLDEN = {
  keys: {"n":181,"md5":"dc4989d8c79325c7678f2f0f9279abe0","first":"d3bcc37aa4da52ccadb891fb","last":"8727e506ff998c1bf40ebdd4"},
  reviewGroups: [{"seqs":[1,2,3,4,5],"sig":"1a2adbf7acf7cb8d89bb583f05fc7db1"}],
  matchGroups: [
    {"n":103,"first":"d3bcc37aa4da52ccadb891fb","last":"47d8e175cffbc62726cd132b","sig":"45ba0d764524eb05565c51c577e18a8e"},
    {"n":78,"first":"5aff7a0badb8a1d58ade414b","last":"8727e506ff998c1bf40ebdd4","sig":"dcd07bba11f2be11ac0393607075885b"},
  ],
  pairs: ["unchanged:1:C-101","changed:2:C-102","changed:4:C-105","unchanged:5:C-106","added:3:null","removed:null:C-103"],
  diffGroups: [{"seqs":[2,4],"sig":"76a83aa7e37d94caad194f3c95d58bb3"}],
  coveredHash: "28bc73cdf94b91157760033afc6b98b1",
  matchHash: "44e4864564783fe1b0d03cb89fe678dd",
  diffHash: "71b36b43cd1c8d880eee64f4375b6da1",
  today: [
    "UNIT PRICE [price left out] [price left out] 950.00 1000.00",
    "TOPSOIL | 1,350 | SY | [price left out] | [price left out] | 950.00",
    "Bid items show unit prices of [price left out], 900.00 and 950.00.",
    "Fence posts at 10 FT, line posts @ 10",
    "#5 @ 12",
    "[name removed] [contact removed]",
    "GRADE @ [price left out]",
    "ADD [price left out] TO THE TOPSOIL QUANTITY",
    "1,350 SY",
    "EL 952.25",
    "UNIT PRICE [price left out] FOR TOPSOIL. CONTACT [name removed], P.E. AT [contact removed].",
    "SAMPLE FIELD NORTH END",
    "UNIT PRICE 45.00 EACH",
    "NORTH FIELD UNIT PRICE [price left out] [price left out] 7",
    "Unit price [price left out] / 900.00 / 950.00 for SAMPLE STONE",
    "SAMPLE ITEM A-1 UNIT PRICE [price left out] [price left out] 950.00 SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE SAMPLE",
    "CALL [name removed] AT [contact removed] OR [contact removed]",
    "[contact removed] SAMPLE SEAL",
  ],
  amounts: [
    [{"n":1350,"unit":"SY"},"SY"],
    [{"n":350,"unit":"LF"},"LF"],
    [{"n":12,"unit":"EA"},"EA"],
    [null,"LF"],
    [null,null],
    [null,null],
    [null,null],
    [null,null],
    [{"n":1200,"unit":"SY"},"SY"],
    [null,null],
    [{"n":45,"unit":"EA"},"EA"],
    [{"n":85000,"unit":"SF"},"SF"],
  ],
  sheetPassage: "Plan set \"Sample\", sheet C-101 — read.\nNotes:\n- Bid items show unit prices of [price left out], 900.00 and 950.00.\n- REBAR #5 @ [price left out] EACH WAY\n- UNIT PRICE [price left out] [price left out] [price left out] 1000.00 EACH",
  sizes: {"review":79990,"match":29991,"diff":79992},
  numberPairs: ["changed:2","added:1","added:3","removed:null"],
  numberGroups: [{"seqs":[2],"sig":"c9dbb31b87c53db3b0a9d3af9b74c608"}],
};

if (process.argv.includes('--golden')) {
  console.log(JSON.stringify({ ...golden(), sizes: firstGroupSizes('base') }));
  process.exit(0);
}

(async () => {
  await part('Review text keeps no price: clean() and reviewWords() over the strings a reader and a sheet write', async () => {
    for (const [t, prices, keep, label] of ACCEPT) {
      for (const [name, fn] of [['clean()', x => R.clean(x, 100000)], ['reviewWords()', words]]) {
        const out = fn(t);
        const left = prices.filter(f => has(out, f));
        const lost = keep.filter(k => !out.includes(k));
        ok(`${name}: ${label || JSON.stringify(t)} — no price left${keep.length ? `, ${keep.join(' and ')} kept` : ''}`, !left.length && !lost.length,
          `left ${JSON.stringify(left)} lost ${JSON.stringify(lost)}: ${out.slice(0, 300)}`);
      }
    }
  });

  await part('What survives: quantities, gauges, spacings with a unit, grades, stations, item, sheet and bid numbers, percentages', async () => {
    for (const k of KEEP) ok(`clean(${JSON.stringify(k)}) keeps it`, R.clean(k) === k && words(k) === k, `${R.clean(k)} | ${words(k)}`);
    for (const [t, k] of KEEP_IN_PRICE) {
      ok(`inside a sentence that names a price: ${JSON.stringify(t)} keeps ${JSON.stringify(k)}`, R.clean(t).includes(k) && words(t).includes(k), `${R.clean(t)} | ${words(t)}`);
    }
    ok('test-plan-sheet-words\' pin: clean() of a price and a name as before', R.clean('UNIT PRICE $5,000 FOR TOPSOIL. CONTACT ROBIN SAMPLE, P.E. AT [contact removed].')
      === `UNIT PRICE ${P} FOR TOPSOIL. CONTACT [name removed], P.E. AT [contact removed].`);
    ok('dropMoney itself: one pass, as before', R.dropMoney('ITEM 4 | 1,350 | SY | 450.00 | 900.00 | 950.00') === `ITEM 4 | 1,350 | SY | ${P} | ${P} | 950.00`);
    ok('clean() still collapses spaces and cuts to its length with "…"', R.clean('SAMPLE   FIELD\n NORTH') === 'SAMPLE FIELD NORTH'
      && R.clean('SAMPLE FIELD NORTH END', 10) === 'SAMPLE FI…', R.clean('SAMPLE FIELD NORTH END', 10));
    ok('reviewWords() keeps the line breaks', words('A 1,350 SY\nB UNIT PRICE 45.00') === `A 1,350 SY\nB UNIT PRICE ${P}`, words('A 1,350 SY\nB UNIT PRICE 45.00'));
  });

  await part('The text the review\'s model is handed: no price from notes, a callout, a bid line, a price table or a sheet title', async () => {
    const record = {
      sheet_kind: 'plan', title_block: tb('C-201', 'SAMPLE BID FORM UNIT PRICE 450.00 900.00 950.00'),
      notes: ACCEPT.slice(0, 10).map(([t], i) => ({ label: `NOTE ${i + 1}`, text: t })),
      callouts: [{ text: 'UNIT PRICE 450.00 900.00 950.00 1000.00', where: { place: 'bid table' } }],
      stated_quantities: [{ item: 'TOPSOIL', as_written: 'TOPSOIL | 1,350 | SY | 450.00 | 900.00 | 950.00' }, { item: 'SEED', as_written: '1,350 SY' }],
      tables: [{ name: 'SAMPLE BID FORM', columns: ['ITEM', 'DESCRIPTION', 'QTY', 'BID PRICE'], rows: [['3', 'SAMPLE BENCH', '12', '450'], ['4', 'SAMPLE TABLE', '8', '1,375']] }],
    };
    const sh = R.sheetOf({ seq: 7, sheet_number: 'C-201', sheet_title: 'SAMPLE BID FORM UNIT PRICE 450.00 900.00 950.00', status: 'read', record, sig: 's7' }, 1);
    const g = R.planGroups([sh])[0];
    const sent = R.groupParams(g, { title: 'Sample Field Plans UNIT PRICE 45.00 52.00' }).params.messages[0].content[0].text;
    const prices = ['450.00', '900.00', '950.00', '1000.00', '4,500', '5,000', '45.00', '52.00', '4.50', '5.25', '6.00', '450', '900', '950', '1,375'];
    const left = prices.filter(f => has(sent, f));
    ok('the call carries none of the prices', !left.length, `${JSON.stringify(left)}: ${sent.slice(0, 1500)}`);
    ok('…and the quantities, item numbers and sheet number stay', /SEED: 1,350 SY/.test(sent) && /TOPSOIL \| 1,350 \| SY \|/.test(sent) && /\b4 \| SAMPLE TABLE \| 8 \|/.test(sent)
      && /SAMPLE BENCH \| 12 \|/.test(sent) && /\[S7\] sheet C-201/.test(sent) && /for item 3 is/.test(sent), sent.slice(0, 1500));
    ok('what a call holds is worked out on the text it sends', g.chars === g.text.length && g.hold >= R.holdCents(g.text.length), JSON.stringify({ chars: g.chars, len: g.text.length }));
  });

  await part('A contract\'s own number is not taken for a licence; licences still go', async () => {
    const docWords = ['CONTRACT', 'PROJECT', 'BID', 'JOB', 'SHEET', 'DRAWING', 'PERMIT', 'ITEM', 'ADDENDUM', 'DWG'];
    for (const w of docWords) {
      const forms = [`${w} No. C12345`, `${w.toLowerCase()} no. C12345`, `${w[0]}${w.slice(1).toLowerCase()}. No. C-123456`];
      const bad = forms.filter(f => PS.scrubContacts(f).text !== f);
      ok(`${w} No. C12345 (any case, with or without its dot): the number kept`, !bad.length, bad.map(f => `${f} -> ${PS.scrubContacts(f).text}`).join(' | '));
    }
    ok('clean() keeps "CONTRACT No. C12345" (not "[name removed] [contact removed]")', R.clean('CONTRACT No. C12345') === 'CONTRACT No. C12345', R.clean('CONTRACT No. C12345'));
    ok('…and the sheet view does too', R.sheetWords('CONTRACT No. C12345 FOR SAMPLE FIELD') === 'CONTRACT No. C12345 FOR SAMPLE FIELD', R.sheetWords('CONTRACT No. C12345 FOR SAMPLE FIELD'));
    const gone = ['LIC No. C12345', 'LICENSE No. C12345', 'PE No. C12345', 'REG No. C12345', 'SEAL No. C12345', 'PLS No. C12345', 'RA No. C12345', 'No. C54321',
      'C 54321 EXP. 12-31-27', 'CONTRACT C 54321 EXP. 12-31-27', 'CONTRACT 24GE04567800'];
    for (const g of gone) ok(`still removed: ${g}`, !/\d{5}/.test(PS.scrubContacts(g).text) && PS.scrubContacts(g).text.includes(CONTACT), PS.scrubContacts(g).text);
    for (const w of ['CONTRACTOR', 'SUBCONTRACT', 'PROJECTS', 'ENGINEER']) {
      ok(`still removed after ${w} (not a document's own number word)`, PS.scrubContacts(`${w} No. C12345`).text === `${w} ${CONTACT}`, PS.scrubContacts(`${w} No. C12345`).text);
    }
    ok('names beside a contact still go', R.clean('CALL ROBIN SAMPLE AT 412-555-0100') === 'CALL [name removed] AT [contact removed]', R.clean('CALL ROBIN SAMPLE AT 412-555-0100'));
    ok('the frozen reading for keys and signatures: the number read as a licence, as before', PS.scrubContacts('CONTRACT No. C12345', { docNumbers: false }).text === `CONTRACT ${CONTACT}`);
  });

  await part('Revisions: a change only in a figure left out is not listed as the same words twice', async () => {
    const mk = (spacing, extra) => R.sheetOf({ seq: 1, sheet_number: 'S-101', sheet_title: 'SAMPLE STRUCTURAL PLAN', status: 'read', sig: 'x',
      record: { sheet_kind: 'plan', notes: [{ label: 'NOTE 1', text: `REBAR #5 @ ${spacing} EACH WAY` }].concat(extra || []) } }, 1);
    const a = mk(12), b = mk(18);
    const changes = D.sheetChanges(a, b);
    ok('the sheet says the difference is in a figure left out here', JSON.stringify(changes) === JSON.stringify(['Changed; the difference is in a figure that is left out here.']),
      JSON.stringify(changes));
    ok('…never "from #5 @ [price left out] to #5 @ [price left out]"', !changes.some(c => /@ \[price left out\][^"]*" to "[^"]*@ \[price left out\]/.test(c)));
    const c2 = D.sheetChanges(mk(12, [{ label: 'NOTE 2', text: 'PROVIDE 4 INCH TOPSOIL.' }]), mk(18, [{ label: 'NOTE 2', text: 'PROVIDE 6 INCH TOPSOIL.' }]));
    ok('a sheet with another change lists only that one', c2.length === 1 && /4 INCH TOPSOIL.*6 INCH TOPSOIL/.test(c2[0]), JSON.stringify(c2));
    const cmp = D.compareSets({ sheets: [a] }, { sheets: [Object.assign(b, { sha: 'other' })] });
    ok('…and the comparison counts it as changed', cmp.sheets[0].state === 'changed' && cmp.counts.changed === 1, JSON.stringify(cmp.sheets));
    const leak = D.sheetChanges(mk(12, [{ label: 'NOTE 2', text: 'UNIT PRICE 450.00 900.00 950.00' }]), mk(12, [{ label: 'NOTE 2', text: 'UNIT PRICE 450.00 900.00 975.00' }]));
    ok('a note whose only change is a price: not listed with a price either', JSON.stringify(leak) === JSON.stringify(['Changed; the difference is in a figure that is left out here.']),
      JSON.stringify(leak));
  });

  await part('The comparison as Mathis reads it (compareText): no price from the sheets; its own difference kept', async () => {
    const cmp = {
      link: { name: 'Sample North Field', number: 'T-100', divisionName: 'Turf' }, note: null, bid: true, unmatchedLines: 0, orphans: [{ sheet: 'C-101', item: 'UNIT PRICE 450.00 900.00 950.00' }],
      notInBid: [{ sheet: 'C-101', item: 'Sample bench', asWritten: 'Unit prices (450.00, 900.00, 950.00)' }],
      match: { state: 'ready' },
      rows: [{ costCode: '02-100', subCode: '10', description: 'SAMPLE TOPSOIL unit price', unit: 'SY', bidQuantity: 1000, difference: 12.25, percent: 1.2, check: false,
        statements: [{ sheet: 'C-101', place: 'north field', item: 'Topsoil unit price', asWritten: 'UNIT PRICE 450.00 900.00 950.00 1000.00' }], specs: [] }],
    };
    const t = M.compareText('Sample Field Plans', cmp);
    const left = ['450.00', '900.00', '950.00', '1000.00'].filter(f => has(t, f));
    ok('no price from the plan\'s statements, the items not in the bid or the corrections', !left.length, `${JSON.stringify(left)} ${t}`);
    ok('…the worked-out difference stays as it is, beside a price word on the same row', /difference \+12\.25 \(\+1\.2%\)/.test(t) && /bid 1000 SY/.test(t), t);
  });

  await part('Stored review passages read by search and Mathis: the review\'s stricter pass; a sheet\'s passage exactly as before', async () => {
    const head = 'Plan set "Sample Field Plans" — review written 2026-12-01.';
    const body = `${head}\nC. Specifications that matter\n- Bid items show unit prices of 450.00, 900.00 and 950.00. (sheet C-101)\n- Topsoil 1,350 SY (sheet C-102)`;
    const out = R.sheetWords(body);
    ok('a review passage: no price, the quantity kept', !['450.00', '900.00', '950.00'].some(f => has(out, f)) && /1,350 SY/.test(out) && out.startsWith(head), out);
    const cont = R.sheetWords('Plan set "Sample Field Plans" — review written 2026-12-01, continued.\n- Unit price 450.00 / 900.00 / 950.00 (sheet C-101)');
    ok('…its continued passages too', !['450.00', '900.00', '950.00'].some(f => has(cont, f)), cont);
    ok('a sheet\'s passage: exactly the sheet view as before (pinned at 3ba9bef8)', R.sheetWords(SHEET_PASSAGE) === GOLDEN.sheetPassage, R.sheetWords(SHEET_PASSAGE));
  });

  await part('Golden: what was worked out before is worked out exactly the same (pinned at 3ba9bef8)', async () => {
    const g = golden();
    ok('the cleaning as it was (cleanToday) is 3ba9bef8\'s clean(), string for string', JSON.stringify(g.today) === JSON.stringify(GOLDEN.today),
      JSON.stringify(g.today.map((x, i) => (x === GOLDEN.today[i] ? null : [x, GOLDEN.today[i]])).filter(Boolean)));
    ok(`plan-match item keys (${g.keys.n})`, JSON.stringify(g.keys) === JSON.stringify(GOLDEN.keys), JSON.stringify(g.keys));
    ok('the review\'s groups: members and signatures', JSON.stringify(g.reviewGroups) === JSON.stringify(GOLDEN.reviewGroups), JSON.stringify(g.reviewGroups));
    const sent = firstGroupSizes('sent');
    const near = (k, limit) => GOLDEN.sizes[k] > limit - 20 && GOLDEN.sizes[k] <= limit;
    ok('the fixture: each first group ends within 20 characters of its limit as 3ba9bef8 measured it (review 80,000, match 30,000, comparison 80,000)',
      near('review', R.GROUP_CHARS) && near('match', 30000) && near('diff', R.GROUP_CHARS), JSON.stringify(GOLDEN.sizes));
    ok('…and measured on the text sent now, each would be past it (so the members above are chosen as before, not from the longer text)',
      sent.review > R.GROUP_CHARS && sent.match > 30000 && sent.diff > R.GROUP_CHARS, JSON.stringify(sent));
    ok('the match\'s groups: members and signatures', JSON.stringify(g.matchGroups) === JSON.stringify(GOLDEN.matchGroups), JSON.stringify(g.matchGroups));
    ok('the comparison of revisions: which sheets pair up', JSON.stringify(g.pairs) === JSON.stringify(GOLDEN.pairs), JSON.stringify(g.pairs));
    ok('…its groups: members and signatures', JSON.stringify(g.diffGroups) === JSON.stringify(GOLDEN.diffGroups), JSON.stringify(g.diffGroups));
    ok('covered_hash, the match\'s hash and the comparison\'s hash', g.coveredHash === GOLDEN.coveredHash && g.matchHash === GOLDEN.matchHash && g.diffHash === GOLDEN.diffHash,
      JSON.stringify([g.coveredHash, g.matchHash, g.diffHash]));
    ok('amountOf and unitWritten: the same figures and units as before', JSON.stringify(g.amounts) === JSON.stringify(GOLDEN.amounts), JSON.stringify(g.amounts));
  });

  await part('Every call holds at least what its text could cost', async () => {
    const older = setOf('older'), newer = setOf('newer');
    const rg = R.planGroups(newer.sheets);
    const mg = M.matchGroups(M.itemsOf(newer.sheets), LINES, M.bidSig(LINES));
    const { cmp, extra, extraToday } = EXTRA({ older, newer });
    const dg = D.diffGroups(cmp, extra, extraToday);
    const all = rg.concat(mg, dg);
    ok(`${all.length} groups: chars is the text sent, hold at least holdCents of it`, all.every(g => g.chars === g.text.length && g.hold >= R.holdCents(g.text.length)),
      JSON.stringify(all.map(g => [g.chars, g.text.length, g.hold, R.holdCents(g.text.length)])));
    const sent = all.map(g => g.text).join('\n');
    const left = ['450.00', '900.00', '950.00', '975.00', '1000.00', '45.00', '52.00', '60.00'].filter(f => has(sent, f));
    ok('no group\'s text carries a price', !left.length, JSON.stringify(left));
    ok('…the quantities stay', /1,350 SY/.test(sent) && /1,350 \| SY/.test(sent), '');
    const items = M.itemsOf(newer.sheets);
    ok('the items as shown carry no price either (text, as written, place); their keys are as before', items.every(it => !['450.00', '900.00', '950.00', '45.00', '52.00', '60.00']
      .some(f => has(`${it.text} ${it.asWritten} ${it.place}`, f))), JSON.stringify(items[0]));
    ok('…and nothing on an item is the text as it was', items.every(it => !JSON.stringify(it).includes('950.00')), JSON.stringify(items[0]));
  });

  await part('Lines the code writes itself ("<name>: <value>") never go through the contact rules: no row lost, every difference on its own row', async () => {
    const st = (item, asWritten) => ({ sheet: 'C-101', place: null, item, asWritten });
    const row = (code, description, bid, unit, statement, difference, percent) => ({ costCode: code, subCode: null, description, unit, bidQuantity: bid,
      difference, percent, check: false, statements: [statement], specs: [] });
    const cmp = { link: null, note: null, bid: true, unmatchedLines: 0, orphans: [], notInBid: [], match: { state: 'ready' }, rows: [
      row('01', 'SAMPLE BIORETENTION CELL', 1000, 'SF', st('Bioretention area', '1,100 SF'), 100, 10),
      row('02', 'SAMPLE EMERGENCY PHONE', 4, 'EA', st('Emergency phone', '6 EA'), 2, 50),
      row('03', 'SAMPLE TOPSOIL', 1350, 'SY', st('Topsoil', '1,300 SY'), -50, -3.7),
      row('04', 'SAMPLE SEED', 2000, 'SF', st('Seed', '2,000 SF'), 0, 0),
    ] };
    const t = M.compareText('Sample Plans', cmp);
    const lines = t.split('\n').filter(l => l.startsWith('- '));
    const want = [['01 SAMPLE BIORETENTION CELL: bid 1000 SF', 'difference +100 (+10%)'], ['02 SAMPLE EMERGENCY PHONE: bid 4 EA', 'difference +2 (+50%)'],
      ['03 SAMPLE TOPSOIL: bid 1350 SY', 'difference -50 (-3.7%)'], ['04 SAMPLE SEED: bid 2000 SF', 'difference 0 (0%)']];
    ok('compareText: a row whose description ends in CELL or PHONE is kept, and each row has its own difference',
      lines.length === 4 && want.every(([h, d], i) => lines[i].startsWith(`- ${h};`) && lines[i].endsWith(`; ${d}`)) && !t.includes(CONTACT), t);
    const bench = { ...cmp, rows: [row('200', 'SAMPLE BENCH', 12, 'EA', st(R.clean('SAMPLE BENCH UNIT PRICE 450.00'), '12 EA'), 0, 0),
      row('300', 'SAMPLE MOBILIZATION', 1, 'LS', st(R.clean('MOBILIZATION LUMP SUM 4,500'), '1 LS'), 0, 0)],
    notInBid: [st(R.clean('SAMPLE LIGHT POLE, UNIT COST 900.00'), '6 EA')] };
    const tb2 = M.compareText('Sample Plans', bench);
    ok('compareText: the plan\'s own quantity after an item whose price was left out stays (— 12 EA, — 1 LS, — 6 EA)',
      /UNIT PRICE \[price left out\] — 12 EA; difference 0/.test(tb2) && /LUMP SUM \[price left out\] — 1 LS;/.test(tb2) && /UNIT COST \[price left out\] — 6 EA$/m.test(tb2)
      && !['450.00', '4,500', '900.00'].some(f => has(tb2, f)), tb2);

    const rec = qty => ({ sheet_kind: 'plan', title_block: tb('C-300', 'SAMPLE STORM PLAN'), scales: [{ applies_to: 'Sample cell', value: '1" = 20\'' }],
      stated_quantities: qty, notes: [{ label: 'NOTE 1', text: 'CALL ROBIN SAMPLE AT 412-555-0100 FOR ACCESS.' }] });
    const q1 = [{ item: 'SAMPLE TOPSOIL', as_written: '1,350 SY', where: { place: 'NORTH' } }];
    const q2 = q1.concat([{ item: 'SAMPLE BIORETENTION CELL', as_written: '1,200 SF', where: null }]);
    const a = R.sheetOf({ seq: 1, sheet_number: 'C-300', sheet_title: 'SAMPLE STORM PLAN', status: 'read', record: rec(q1), sig: 'a' }, 1);
    const b = R.sheetOf({ seq: 1, sheet_number: 'C-300', sheet_title: 'SAMPLE STORM PLAN', status: 'read', record: rec(q2), sig: 'b' }, 1);
    const text = R.sheetText(b);
    ok('the review model\'s input keeps "- SAMPLE BIORETENTION CELL: 1,200 SF" and a scale "Sample cell: …" under its heading',
      text.includes('- SAMPLE BIORETENTION CELL: 1,200 SF') && /\nScales:\n- Sample cell: 1" = 20'/.test(text) && !text.includes('[name removed]:'), text);
    ok('…while a phone number and the name beside it in a note still go', !/555-0100/.test(text) && !/ROBIN/.test(text) && text.includes(CONTACT), text);
    const changes = D.sheetChanges(a, b);
    ok('a revision lists "Quantity added: SAMPLE BIORETENTION CELL: 1,200 SF."', JSON.stringify(changes) === JSON.stringify(['Quantity added: SAMPLE BIORETENTION CELL: 1,200 SF.']),
      JSON.stringify(changes));
    const cmp2 = D.compareSets({ sheets: [a] }, { sheets: [Object.assign(b, { sha: 'other' })] });
    const dg = D.diffGroups(cmp2, '', '');
    ok('…and the comparison\'s model reads the sheet\'s title and that line (no "[name removed]")', dg.length === 1
      && dg[0].text.includes('[S1] sheet C-300 — SAMPLE STORM PLAN\n- Quantity added: SAMPLE BIORETENTION CELL: 1,200 SF.') && !dg[0].text.includes('[name removed]'), dg[0] && dg[0].text);
    const sections = { sheetCount: 1, parts: [{ key: 'g', title: 'Trades', items: [{ text: 'Conduit to the press box', refs: [{ seq: 1, page: 1, sheet: 'C-300' }], group: 'Data / Phone' },
      { text: 'Topsoil 1,350 SY', refs: [], group: 'Earthwork' }] }] };
    const body = R.bodyOf('Sample Set', sections, '2026-12-01');
    ok('the review body keeps its part heading and a trade group "Data / Phone:"', /\nG\. Trades\nData \/ Phone:\n- Conduit to the press box \(sheet C-300\)/.test(body)
      && !body.includes(CONTACT) && !body.includes('[name removed]'), body);
    const stored = R.servedSections({ sheets: [{ seq: 1, changes: ['Quantity added: SAMPLE BIORETENTION CELL: 1,200 SF.', 'Quantity removed: SAMPLE CONDUIT FOR PHONE: 300 LF.'] }] });
    ok('a comparison stored before is served with those lines as they were', JSON.stringify(stored.sheets[0].changes)
      === JSON.stringify(['Quantity added: SAMPLE BIORETENTION CELL: 1,200 SF.', 'Quantity removed: SAMPLE CONDUIT FOR PHONE: 300 LF.']), JSON.stringify(stored));
    ok('the bid lines the match\'s model reads keep a description ending in CELL', M.matchGroups(M.itemsOf([b]), [{ id: 'b1', cost_code: '02-100', sub_code: null,
      description: 'SAMPLE BIORETENTION CELL', unit: 'SF' }], 'x')[0].text.includes('SAMPLE BIORETENTION CELL — unit SF'), '');
    const form = R.sheetOf({ seq: 2, sheet_number: 'C-400', sheet_title: 'SAMPLE BID FORM', status: 'read', sig: 'f', record: { sheet_kind: 'plan',
      tables: [{ name: 'SAMPLE BID FORM', columns: ['ITEM', 'DESCRIPTION', 'UNIT PRICE', 'QTY', 'UNIT'], rows: [['4', 'SAMPLE BENCH', '450.00', '12', 'EA'],
        ['5', 'SAMPLE TOPSOIL', '4.50', '1,350', 'SY'], ['6', 'SAMPLE SOD', '5.25', '2,400', 'SF'], ['7', 'SAMPLE FENCE', '22.00', '600', 'LF']] }] } }, 1);
    const ft = R.sheetText(form);
    ok('a bid form with the price before the quantity: every quantity reaches the review model, no price', ['4 | SAMPLE BENCH | [price left out] | 12 | EA',
      '5 | SAMPLE TOPSOIL | [price left out] | 1,350 | SY', '6 | SAMPLE SOD | [price left out] | 2,400 | SF', '7 | SAMPLE FENCE | [price left out] | 600 | LF'].every(r => ft.includes(r))
      && !['450.00', '4.50', '5.25', '22.00'].some(f => has(ft, f)), ft);
    ok('…and a row "SY | 1,350 | 450.00 | 900.00" keeps its quantity', words('SY | 1,350 | 450.00 | 900.00') === `SY | 1,350 | ${P} | ${P}`, words('SY | 1,350 | 450.00 | 900.00'));
    ok('a model\'s own answer still loses a contact line', !/555-0100/.test(R.cleanAnswer({ text: 'Phone: 412-555-0100' }).text), JSON.stringify(R.cleanAnswer({ text: 'Phone: 412-555-0100' })));
  });

  await part('Stored before: sheet titles in refs and changes that now read the same', async () => {
    const v = R.servedSections({ parts: [{ key: 'a', items: [{ text: 'C-101 UNIT PRICE 45.00 EACH',
      refs: [{ seq: 1, page: 2, sheet: 'C-101', title: 'SAMPLE BENCH UNIT PRICES [price left out], 900.00 AND 950.00' }] }] }] });
    const ref = v.parts[0].items[0].refs[0];
    ok('a ref\'s sheet title is cleaned when served; its seq, page and sheet are kept', !['900.00', '950.00'].some(f => has(ref.title, f))
      && ref.seq === 1 && ref.page === 2 && ref.sheet === 'C-101' && /^SAMPLE BENCH UNIT PRICES/.test(ref.title), JSON.stringify(ref));
    if (!D.servedDiff) { ok('plan-diff serves a stored comparison through servedDiff', false); return; }
    const same = (h, a) => `${h} changed from "${a}" to "${a.replace('12', '18')}".`;
    const sv = D.servedDiff({ sheets: [
      { seq: 1, number: 'S-101', state: 'changed', changes: [same('Note', 'REBAR #5 @ 12 EACH WAY'), 'Note changed from "PROVIDE 4 INCH TOPSOIL." to "PROVIDE 6 INCH TOPSOIL."',
        'Revision block: "rev 2, UNIT PRICES 450.00 / 900.00 REVISED" now reads "rev 2, UNIT PRICES 450.00 / 975.00 REVISED".',
        'Quantity changed: TOPSOIL (NORTH FIELD UNIT PRICE 45.00 52.00) from 1,100 SY to 1,350 SY.'] },
      { seq: 2, number: 'S-102', state: 'changed', changes: ['Callout changed from "SOD @ 4.50 PER SY" to "SOD @ 5.25 PER SY".', 'Quantity changed: BENCH from UNIT PRICE 45.00 EA to UNIT PRICE 52.00 EA.'] },
      { seq: 3, number: 'S-103', state: 'added', changes: [] },
    ], summary: [{ text: 'Sample summary', refs: [{ seq: 1, page: 1, sheet: 'S-101' }] }] });
    ok('a change whose two sides now read the same is left out; the others stay', JSON.stringify(sv.sheets[0].changes) === JSON.stringify([
      'Note changed from "PROVIDE 4 INCH TOPSOIL." to "PROVIDE 6 INCH TOPSOIL."',
      'Quantity changed: TOPSOIL (NORTH FIELD UNIT PRICE [price left out] [price left out]) from 1,100 SY to 1,350 SY.']), JSON.stringify(sv.sheets[0].changes));
    ok('a changed sheet left with none says the difference is in a figure left out, and is still changed', JSON.stringify(sv.sheets[1].changes)
      === JSON.stringify(['Changed; the difference is in a figure that is left out here.']) && sv.sheets[1].state === 'changed', JSON.stringify(sv.sheets[1]));
    ok('…an added sheet and the summary as they were', JSON.stringify(sv.sheets[2].changes) === '[]' && sv.summary[0].text === 'Sample summary', JSON.stringify(sv));
  });

  await part('A licence with its expiry after a document word still goes; the look back starts at a whole word', async () => {
    for (const t of ['SHEET No. C54321 EXP. 12-31-27', 'DRAWING No. C54321 Exp 12/31/27', 'PROJECT No. C54321 EXP. 12-31-27']) {
      ok(`${t}: the licence number goes`, !/54321/.test(PS.scrubContacts(t).text) && !/54321/.test(R.clean(t)) && !/54321/.test(R.sheetWords(t)), `${PS.scrubContacts(t).text} | ${R.clean(t)}`);
    }
    ok('"CONTRACT No. C12345 EXPANSION JOINT" keeps the contract\'s number', PS.scrubContacts('CONTRACT No. C12345 EXPANSION JOINT').text === 'CONTRACT No. C12345 EXPANSION JOINT');
    const sub = `SUBCONTRACT${' '.repeat(32)}No. C12345`, whole = `CONTRACT${' '.repeat(32)}No. C12345`;
    ok('SUBCONTRACT and 32 spaces before "No. C12345": removed (the 40 characters looked back over start inside a word)', PS.scrubContacts(sub).text.endsWith(CONTACT), PS.scrubContacts(sub).text);
    ok('…CONTRACT and 32 spaces: kept', PS.scrubContacts(whole).text === whole, PS.scrubContacts(whole).text);
    for (const t of ['JOB No. C12345, EXP 2027', 'SHEET No. C54321 EXPIRES 12/31/27', 'DRAWING No. C54321 (EXP 12/31/27)']) {
      ok(`${t}: the licence number goes (an expiry after a comma, in brackets, or written out)`, !/C?\d{5}/.test(PS.scrubContacts(t).text.replace(/12\/31\/27|2027/, ''))
        && !/12345|54321/.test(R.clean(t)), `${PS.scrubContacts(t).text} | ${R.clean(t)}`);
    }
  });

  await part('The review\'s own lines keep a piece ending in CELL or TELEPHONE; a name beside a contact still goes', async () => {
    const q = [{ item: 'SAMPLE BIORETENTION CELL', as_written: '1,200 SF' }, { item: 'ROBIN SAMPLE CELL', as_written: '412-555-0100' },
      { item: 'PAT ROE MOBILE', as_written: 'PHONE 412-555-0100' }, { item: 'SAMPLE FENCE', as_written: '600 LF UNIT PRICE 22.00' }];
    const rec = { sheet_kind: 'plan', title_block: tb('C-310', 'SAMPLE SITE TELEPHONE'), stated_quantities: q };
    const sh = R.sheetOf({ seq: 1, page: 1, sheet_number: 'C-310', sheet_title: 'SAMPLE SITE TELEPHONE', status: 'failed',
      error: 'the reader stopped; call Pat Roe at 412-555-0100', record: rec, sig: 'a' }, 1);
    const s = R.codeSections([sh]);
    const a = s.a.map(i => i.text), d = s.d.map(i => i.text), f = s.f.map(i => i.text);
    ok('section A: a sheet titled "SAMPLE SITE TELEPHONE" keeps its line', a[0] === 'C-310 \u2014 SAMPLE SITE TELEPHONE: read from its pictures', JSON.stringify(a));
    ok('section D: "SAMPLE BIORETENTION CELL: 1,200 SF" keeps its line, and a price there still goes', d.includes('SAMPLE BIORETENTION CELL: 1,200 SF')
      && d.includes(`SAMPLE FENCE: 600 LF UNIT PRICE ${P}`), JSON.stringify(d));
    const was = R.sheetOf({ seq: 1, page: 1, sheet_number: 'C-310', sheet_title: 'SAMPLE SITE TELEPHONE', status: 'read', record: { sheet_kind: 'plan', stated_quantities: [] }, sig: 'w' }, 1);
    const now = R.sheetOf({ seq: 1, page: 1, sheet_number: 'C-310', sheet_title: 'SAMPLE SITE TELEPHONE', status: 'read', record: rec, sig: 'b' }, 1);
    const text = R.sheetText(now), changes = D.sheetChanges(was, now);
    const leaks = [...d, ...f, text, ...changes].filter(t => /ROBIN|PAT ROE|Pat Roe|555-0100|22\.00/.test(t));
    ok('a name beside a phone ("ROBIN SAMPLE CELL: 412-555-0100") goes from the review, the review model\'s input and a revision\'s changes', !leaks.length, JSON.stringify(leaks));
    ok('…while the quantity line stays in all three', d.includes('SAMPLE BIORETENTION CELL: 1,200 SF') && text.includes('- SAMPLE BIORETENTION CELL: 1,200 SF')
      && changes.includes('Quantity added: SAMPLE BIORETENTION CELL: 1,200 SF.'), JSON.stringify([text, changes]));
    ok('section F: a phone number and a name in a reader\'s error still go', f.length === 1 && !/555-0100|Pat Roe/.test(f[0]) && f[0].includes(CONTACT), JSON.stringify(f));
  });

  await part('Prices over more than one line: under a heading, and a sentence carried over a line break', async () => {
    const heading = (R.pricesOut || words)('UNIT PRICES:\nTOPSOIL 4.50\nSEED - 1.25 SY\nSOD 1,350 SY\nFENCE 22.00 LF');
    ok('lines of a word and a figure under "UNIT PRICES:" lose their prices; a quantity there stays', !['4.50', '1.25', '22.00'].some(f => has(heading, f))
      && heading.includes('SOD 1,350 SY'), heading);
    for (const t of ['NOT TO EXCEED\n45.00', 'The unit price for topsoil\n4,500', 'Unit price, approx.\n45.00, 52.00']) {
      const c = R.clean(t);
      ok(`clean(): ${JSON.stringify(t)} — no price (read again as one line)`, !['45.00', '4,500', '52.00'].some(f => has(c, f)), c);
    }
    const rec = { sheet_kind: 'plan', notes: [{ label: 'NOTE 7', text: 'THE UNIT PRICE FOR TOPSOIL\n4,500 AND FOR SEED 1,250.' }, { label: 'NOTE 8', text: 'NOT TO EXCEED\n45.00' },
      { label: 'NOTE 9', text: 'PROVIDE 1,350 SY\nOF TOPSOIL' }] };
    const text = R.sheetText(R.sheetOf({ seq: 1, page: 1, sheet_number: 'C-120', sheet_title: 'SAMPLE NOTES', status: 'read', record: rec, sig: 'n' }, 1));
    ok('the review model is handed no price from a note carried over a line break; a quantity in one stays', !['4,500', '1,250', '45.00'].some(f => has(text, f))
      && /PROVIDE 1,350 SY\s+OF TOPSOIL/.test(text), text);
  });

  await part('Item and section numbers in a list stay, also after one that was left out as money', async () => {
    const t = R.clean('Unit price for sections 3.10 and 3.20 is in the bid.');
    ok('"sections 3.10 and 3.20": 3.20 stays', has(t, '3.20'), t);
    const u = R.clean('Unit price for items 2.01, 2.02 is 45.00 and 52.00.');
    ok('"items 2.01, 2.02 is 45.00 and 52.00": the items stay, the prices go', has(u, '2.01') && has(u, '2.02') && !has(u, '45.00') && !has(u, '52.00'), u);
  });

  await part('Review passages and the set\'s title: the cut form of the head, and a title with prices', async () => {
    const cut = R.sheetWords('Plan set "SAMPLE FIELD PLANS" \u2014 review written 2026-12\u2026\n- Unit price 450.00 / 900.00 / 950.00 (sheet C-101)');
    ok('a review passage whose head line was cut ("…") gets the review\'s pass', !['450.00', '900.00', '950.00'].some(f => has(cut, f)), cut);
    const title = 'SAMPLE FIELD PLANS UNIT PRICES 45.00, 52.00 AND 60.00';
    const sh = R.sheetOf({ seq: 1, sheet_number: 'C-101', sheet_title: 'SAMPLE', status: 'read', record: { sheet_kind: 'plan', notes: [{ label: 'NOTE 1', text: 'SAMPLE' }] }, sig: 's1' }, 1);
    const sent = R.groupParams(R.planGroups([sh])[0], { title }).params.messages[0].content[0].text;
    ok('the review call names the set without its prices', !['45.00', '52.00', '60.00'].some(f => has(sent, f)) && sent.includes('SAMPLE FIELD PLANS UNIT PRICES'), sent.slice(0, 300));
    const chunks = R.chunksOf(title, 'C. Specifications that matter\n- Topsoil 1,350 SY (sheet C-102)', '2026-12-01');
    ok('the stored review passages\' head names it without its prices', chunks.length && chunks.every(c => !['45.00', '52.00', '60.00'].some(f => has(c.body, f)))
      && /1,350 SY/.test(chunks[0].body), JSON.stringify(chunks.map(c => c.body.slice(0, 200))));
  });

  await part('Pairing and the sheets-added line: from sheet numbers as the cleaning was (pinned at 3ba9bef8)', async () => {
    const g = numberSet();
    ok('two sheets whose numbers differ only in a figure the new pass leaves out are not paired (as before)', JSON.stringify(g.pairs) === JSON.stringify(GOLDEN.numberPairs), JSON.stringify(g.pairs));
    ok('…and what is shown of their numbers, and the sheets-added line, carry no price', ![...g.was, g.extra].some(t => ['45.00', '52.00', '60.00', '61.00', '70.00'].some(f => has(t, f))),
      JSON.stringify([g.was, g.extra]));
    ok('…and the comparison\'s group signature (with its sheets-added line) is as before', JSON.stringify(g.groups) === JSON.stringify(GOLDEN.numberGroups), JSON.stringify(g.groups));
  });

  await part('Read beside what leads it: items under a trade named for prices, a quantity as written after an item that names a price', async () => {
    const T = require(root('api/lib/mathis-plan-tools.js'));
    const FIGS = ['4.50', '1.25', '4,500', '45.00'];
    const left = t => FIGS.filter(f => has(t, f));
    // The reader lists items under a trade named for prices ("Topsoil 4.50"
    // under "Unit prices"), each item a few words and a figure.
    const answer = { specs: [], issues: [], trades: [
      { trade: 'Unit prices', items: [{ text: 'Topsoil 4.50', sheets: ['S1'] }, { text: 'Seed 1.25', sheets: ['S1'] }] },
      { trade: 'Earthwork', items: [{ text: 'Topsoil 1,350 SY', sheets: ['S1'] }, { text: 'Subgrade at 2.50% slope', sheets: ['S1'] }] }] };
    const kept = items => JSON.stringify(items.filter(x => /Topsoil 1,350 SY|Subgrade at 2\.50% slope/.test(x.text)).map(x => x.text))
      === JSON.stringify(['Topsoil 1,350 SY', 'Subgrade at 2.50% slope']);
    const saved = R.cleanAnswer(answer);
    const savedItems = saved.trades.flatMap(t => t.items);
    ok('a group\'s answer as saved: the items under "Unit prices" lose their figures; a quantity and a slope under another trade stay',
      !left(JSON.stringify(saved)).length && kept(savedItems) && savedItems.filter(x => x.text.includes(P)).length === 2, JSON.stringify(saved.trades));
    const sh = R.sheetOf({ seq: 1, sheet_number: 'C-101', sheet_title: 'SAMPLE SITE PLAN', status: 'read', sig: 's1',
      record: { sheet_kind: 'plan', title_block: tb('C-101', 'SAMPLE SITE PLAN'), notes: [{ label: 'NOTE 1', text: 'SAMPLE' }] } }, 1);
    const plan = R.planGroups([sh]);
    // Written from a saved answer as the reader gave it (an older build's, its figures in it).
    const written = R.composeSections([sh], plan, { [plan[0].sig]: { seqs: plan[0].seqs, value: answer } });
    const g = written.parts.find(p => p.key === 'g').items;
    ok('the review as written: the same, each item still in its trade', !left(JSON.stringify(written)).length && kept(g)
      && g.filter(x => x.group === 'Unit prices' && x.text.includes(P)).length === 2, JSON.stringify(g));
    // As an older build stored it: the items with their figures.
    const older = { version: 1, sheetCount: 1, parts: [{ key: 'g', title: 'Scope by trade', items: [
      { text: 'Topsoil 4.50', refs: [{ seq: 1, page: 1, sheet: 'C-101', title: null }], group: 'Unit prices' },
      { text: 'Seed 1.25', refs: [{ seq: 1, page: 1, sheet: 'C-101', title: null }], group: 'Unit prices' },
      { text: 'Topsoil 1,350 SY', refs: [{ seq: 1, page: 1, sheet: 'C-101', title: null }], group: 'Earthwork' },
      { text: 'Subgrade at 2.50% slope', refs: [{ seq: 1, page: 1, sheet: 'C-101', title: null }], group: 'Earthwork' }] }] };
    const served = R.servedSections(older);
    ok('stored before, as served (GET ?review, the drawer, read_plan_review): the items under "Unit prices" without their figures, the rest as stored',
      !left(JSON.stringify(served)).length && kept(served.parts[0].items) && served.parts[0].items.every((x, i) => x.group === older.parts[0].items[i].group
        && JSON.stringify(x.refs) === JSON.stringify(older.parts[0].items[i].refs)), JSON.stringify(served.parts[0].items));
    const toMathis = T.reviewText(served);
    const body = R.bodyOf('Sample Set', served, '2026-12-01');
    const line = 'Unit prices:\n- Topsoil [price left out] (sheet C-101)\n- Seed [price left out] (sheet C-101)\nEarthwork:\n- Topsoil 1,350 SY (sheet C-101)';
    ok('what Mathis is handed of it reads as the review\'s body and search passages do', toMathis.includes(line) && body.includes(line) && !left(toMathis).length, toMathis);
    ok('…also from sections not served first (the whole text through the prices pass)', !left(T.reviewText(older)).length
      && T.reviewText(older).includes('Topsoil 1,350 SY (sheet C-101)'), T.reviewText(older));

    // A quantity as written after its item: the item names a lump sum or a
    // unit price, the figure is in the as-written text alone.
    const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const Q = [['SAMPLE KIOSK LUMP SUM', '4,500 LS', `${P} LS`], ['SAMPLE TABLE UNIT PRICE', '45.00 EA', `${P} EA`], ['TOPSOIL UNIT PRICE', '4.50 SY', `${P} SY`],
      ['SAMPLE TABLE', '12 EA', '12 EA'], ['SAMPLE BIORETENTION CELL', '1,100 SF', '1,100 SF'], ['SAMPLE BENCH UNIT PRICE 450.00', '12 EA', '12 EA'],
      ['MOBILIZATION', '1 LS', '1 LS'], ['', '1,350 SY', '1,350 SY']];
    const items = M.itemsOf([{ seq: 1, page: 1, number: 'C-101', numberToday: 'C-101',
      record: { stated_quantities: Q.map(([item, as_written]) => ({ item, as_written })) } }]);
    ok('itemsOf: a figure the item names as a price is left out of its quantity as written; every other quantity stays as written',
      JSON.stringify(items.map(it => it.asWritten)) === JSON.stringify(Q.map(x => x[2])), JSON.stringify(items.map(it => [it.text, it.asWritten])));
    ok('…so the comparison reads no figure there (its row says check), and the others give theirs as before',
      JSON.stringify(items.map(it => M.amountOf(it.asWritten))) === JSON.stringify([null, null, null, { n: 12, unit: 'EA' }, { n: 1100, unit: 'SF' }, { n: 12, unit: 'EA' },
        { n: 1, unit: 'LS' }, { n: 1350, unit: 'SY' }]), JSON.stringify(items.map(it => M.amountOf(it.asWritten))));
    ok('…their keys and units are as the cleaning was', items.every((it, i) => it.key === md5(`quantity|${norm(cleanToday(Q[i][0], 400)
      || (cleanToday(Q[i][1], 200) ? 'Quantity' : ''))}|`).slice(0, 24)) && JSON.stringify(items.map(it => it.unit)) === '["LS","EA","SY","EA","SF","EA","LS","SY"]',
    JSON.stringify(items.map(it => [it.key, it.unit])));
    const st = it => ({ sheet: it.sheet, place: null, item: it.text, asWritten: it.asWritten });
    const cmp = { link: null, note: null, bid: true, unmatchedLines: 0, orphans: [], match: { state: 'ready' }, notInBid: [st(items[2])], rows: [
      { costCode: '600', subCode: null, description: 'SAMPLE KIOSK', unit: 'LS', bidQuantity: 1, difference: null, percent: null, check: true, statements: [st(items[0])], specs: [] },
      { costCode: '700', subCode: null, description: 'SAMPLE TABLE', unit: 'EA', bidQuantity: 12, difference: null, percent: null, check: true, statements: [st(items[1])], specs: [] }] };
    const ct = M.compareText('Sample Plans', cmp);
    ok('…and what Mathis is handed of those rows says check, with no figure', !left(ct).length && /^- 600 SAMPLE KIOSK: bid 1 LS;.*SAMPLE KIOSK LUMP SUM — \[price left out\] LS; check$/m.test(ct)
      && /^- 700 SAMPLE TABLE: bid 12 EA;.*; check$/m.test(ct), ct);
  });

  await part('Speed: a line of 40,000 prices after a price word is cleaned in well under a second', async () => {
    const s = `UNIT PRICE ${Array.from({ length: 40000 }, (x, i) => `${i}.25`).join(', ')}`;
    const t0 = Date.now(); const out = words(s); const ms = Date.now() - t0;
    ok(`reviewWords took ${ms} ms and left no price`, ms < 1500 && !/\d\.25/.test(out), `${ms} ms`);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
