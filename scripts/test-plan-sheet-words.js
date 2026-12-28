#!/usr/bin/env node
'use strict';
/**
 * A plan sheet's words as anyone is shown them, without a database:
 * api/lib/plan-review.js sheetWords (prices, contacts and the names beside
 * them left out; quantities, grades, spacing, specs and the sheet's layout
 * kept) and api/lib/mathis-library.js planPassages (a sheet's stored
 * passages cleaned as one whole, so nothing cut across two of them is
 * shown). The owner's rule (2026-12-23): no dollar amounts for plan reading
 * anywhere in the AI console.
 *
 * Run: node scripts/test-plan-sheet-words.js
 *
 * Every figure, name, phone number and email below is invented; the
 * owner's plan sets are never used.
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-plan-sheet-words';

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
async function part(name, fn) {
  console.log(`\n${name}`);
  try { await fn(); } catch (err) { failed++; console.error(`  ✗ ${name} threw: ${err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : err}`); }
}

const R = require(root('api/lib/plan-review.js'));
const lib = require(root('api/lib/mathis-library.js'));
const docText = require(root('api/lib/doc-text.js'));
const plans = require(root('api/lib/mathis-plans.js'));
const read = require(root('api/lib/plan-read.js'));
const sw = t => R.sheetWords(t);
const P = '[price left out]', N = '[name removed]';

(async () => {
  await part('Prices written on a sheet are left out, however they are laid out', async () => {
    const cases = [
      ['a whole-dollar unit price and amount in a bid row', '2 | TOPSOIL | 1,350 | SY | 45 | 60,750', `2 | TOPSOIL | 1,350 | SY | ${P} | ${P}`],
      ['under a thousand, no cents', '1 | MOBILIZATION | 1 | LS | 850 | 850', `1 | MOBILIZATION | 1 | LS | ${P} | ${P}`],
      ['the unit before the quantity', '4 | TOPSOIL | SY | 150 | 4.70 | 705.00', `4 | TOPSOIL | SY | 150 | ${P} | ${P}`],
      ['a dotted unit', '4 | SEED | 1,350 | S.Y. | 4.50 | 6,075.00', `4 | SEED | 1,350 | S.Y. | ${P} | ${P}`],
      ['a rate over a dotted unit', 'TOPSOIL 4.50/S.Y.', `TOPSOIL ${P}/S.Y.`],
      ['a worked total', 'SEED 150 SY @ 4.30 = 645.00', `SEED 150 SY @ ${P} = ${P}`],
      ['a dotted leader', 'MOBILIZATION (LUMP SUM) .......... 750.00', `MOBILIZATION (LUMP SUM) .......... ${P}`],
      ['an allowance with no comma', 'ALLOWANCE FOR TESTING 2500', `ALLOWANCE FOR TESTING ${P}`],
      ['a lump sum cell', '6 | MOBILIZATION | LS | 950.00', `6 | MOBILIZATION | LS | ${P}`],
      ['a price in words and figures', 'UNIT PRICE: FOUR DOLLARS AND FIFTY CENTS (4.50)', `UNIT PRICE: ${P} DOLLARS AND ${P} CENTS (${P})`],
      ['each', 'BENCHES 1,200.00 EACH', `BENCHES ${P} EACH`],
      ['a K figure', 'ALLOWANCE 25K FOR SEED', `ALLOWANCE ${P} FOR SEED`],
      ['a price word on the line before', 'UNIT PRICE:\n45.00', `UNIT PRICE:\n${P}`],
      ['a contract amount', 'CONTRACT AMOUNT 1,250,000', `CONTRACT AMOUNT ${P}`],
      ['a text layer\'s row, one cell a line', '1,350\nSY\n4.50\n6,075.00', `1,350\nSY\n${P}\n${P}`],
      ['…the unit before the quantity', '7\nSAMPLE WORK\nSY\n1,350\n4.70\n705.00\n8', `7\nSAMPLE WORK\nSY\n1,350\n${P}\n${P}\n8`],
    ];
    for (const [what, input, want] of cases) {
      const got = sw(input);
      ok(`${what}: ${JSON.stringify(input)}`, got === want, JSON.stringify(got));
    }
    // Runs of any length: every figure after the first price on its line,
    // or under a price heading.
    const f = Array.from({ length: 30 }, (x, i) => `${100 + i * 10}.00`);
    const run = sw(`UNIT PRICES ${f.slice(0, 25).join(' ')}`);
    ok('a run of 25 prices on one line: all 25', run === `UNIT PRICES ${Array(25).fill(P).join(' ')}`, run);
    const bar = sw(`ITEM 4 | 1,350 | SY | ${f.join(' | ')}`);
    ok('a bid line with 30 prices after its quantity and unit: all 30, the quantity stays', bar === `ITEM 4 | 1,350 | SY | ${Array(30).fill(P).join(' | ')}`, bar);
    const col = sw(`UNIT PRICE\n${f.join('\n')}`);
    ok('a column of 30 under "UNIT PRICE": all 30', col === `UNIT PRICE\n${Array(30).fill(P).join('\n')}`, col);
    const rows = sw(`BID FORM\nUNIT PRICE\n${f.map((v, i) => `ITEM ${i + 1} ${v}`).join('\n')}\n\nSEED 1,350 SY`);
    ok('rows "ITEM 1 100.00" … "ITEM 30 390.00" under "UNIT PRICE": every price, every item number stays, the quantity after stays',
      rows === `BID FORM\nUNIT PRICE\n${f.map((v, i) => `ITEM ${i + 1} ${P}`).join('\n')}\n\nSEED 1,350 SY`, rows);
  });

  await part('A read table: a column headed as a price is left out, its other columns stay', async () => {
    const T = (name, columns, rows) => ({ name, where: { place: 'lower right' }, columns, rows });
    const text = read.recordToText({ tables: [
      T('Schedule', ['QTY', 'UNIT', 'DESCRIPTION', 'UNIT PRICE', 'AMOUNT'], [['1,350', 'SY', 'TOPSOIL', '4.50', '6,075.00'], ['2,000', 'LF', 'EDGING', '3.00', '6,000.00']]),
      T('Bid tab', ['ITEM', 'DESCRIPTION', 'UNIT', 'QTY', 'UNIT PRICE', 'TOTAL'], [['1', 'MOBILIZATION', 'LS', '1', '25,000', '25,000']]),
      T('BID FORM', ['ITEM', 'DESCRIPTION', 'QTY', 'UNIT', 'UNIT PRICE', 'AMOUNT'], [['2', 'BONDS AND INSURANCE', '', 'LS', '', '500.00'], ['3', 'INLET', '2', 'EA', '350', '700']]),
      T('LUMP SUM ITEMS', ['ITEM', 'LUMP SUM'], [['CONSTRUCTION STAKEOUT', '950.00']]),
      T('QUANTITIES', ['ITEM', 'QTY', 'UNIT'], [['TOPSOIL', '1,350.00', 'SY'], ['STONE', '400', 'TON']]),
      T('SPOT GRADES', ['POINT', 'ELEV'], [['A', '952.25'], ['B', '1,234.50']]),
    ] });
    const got = sw(text);
    const want = ['Tables:',
      '- Schedule (lower right)', '  QTY | UNIT | DESCRIPTION | UNIT PRICE | AMOUNT', `  1,350 | SY | TOPSOIL | ${P} | ${P}`, `  2,000 | LF | EDGING | ${P} | ${P}`,
      '- Bid tab (lower right)', '  ITEM | DESCRIPTION | UNIT | QTY | UNIT PRICE | TOTAL', `  1 | MOBILIZATION | LS | 1 | ${P} | ${P}`,
      '- BID FORM (lower right)', '  ITEM | DESCRIPTION | QTY | UNIT | UNIT PRICE | AMOUNT', `  2 | BONDS AND INSURANCE |  | LS |  | ${P}`, `  3 | INLET | 2 | EA | ${P} | ${P}`,
      '- LUMP SUM ITEMS (lower right)', '  ITEM | LUMP SUM', `  CONSTRUCTION STAKEOUT | ${P}`,
      '- QUANTITIES (lower right)', '  ITEM | QTY | UNIT', '  TOPSOIL | 1,350.00 | SY', '  STONE | 400 | TON',
      '- SPOT GRADES (lower right)', '  POINT | ELEV', '  A | 952.25', '  B | 1,234.50'].join('\n');
    ok('every price cell goes; item numbers, quantities, units and grades stay, line for line', got.slice(got.indexOf('Tables:')) === want,
      got.slice(got.indexOf('Tables:')));
  });

  await part('What is not a price stays exactly as written', async () => {
    const keep = [
      'TOPSOIL | 1,350 | SY', 'TOTAL | 2,400 | SY', 'AMOUNT: 3 COATS', '#5 BARS @ 12" O.C. EACH WAY', '#4 BARS @ 12.00 O.C.', 'FENCE POSTS @ 10.00 MAX SPACING',
      'LIGHT POLE @ STA 12+50.00', 'CROSS SLOPE @ 1.50 PERCENT', 'TOP OF WALL 1,234.50', 'FG | 1,234.50 | 1,236.00', 'MATCH EXISTING GRADE @ 952.25',
      'HIGH POINT @ 952.25 LOW POINT @ 948.10', 'TW/BW @ 952.25 948.00 950.50', 'INV. @ 948.75 (12" HDPE)', 'SPOT GRADES: 952.25 952.50 953.00',
      'BENCHMARK: N 312,456.78, E 1,234,567.89, ELEV 1,052.25', 'REV 2 12.01.2026 ISSUED FOR BID', 'DATE: 11/03/2026', 'SEE SHEET C-1.01 FOR DETAILS',
      'DWG NO. 2026-0145-C101', 'SPEC SECTION 32 18 23.33 SYNTHETIC TURF', 'ASTM D1557, 95% COMPACTION', '4,000 PSI CONCRETE AT 28 DAYS', '12" HDPE @ 0.50% MIN',
      'ADD 1,350 TO THE TOPSOIL QUANTITY', 'ADD 2.00 FT OF STONE', 'BID ALTERNATE 2: ADD LIGHTING', 'FIELD 360.00 x 160.00', 'INFILL 4.50 LBS/SF',
      'CROWN 1.00% FROM CENTER', 'ALLOWANCE: 2 EACH', 'ESTIMATE 400 CY', 'COST CODE 4100', 'BUDGET: 12 WEEKS', 'BUDGET 2027 PHASE', 'TOTAL AREA 12,500 SF',
      'CONCRETE 4,000 PSI @ 28 DAYS', '@ 3 LOCATIONS', 'SHEET C-2.00 OF 12', 'C1.00', 'L-2.01',
      'OWNER: SAMPLE TOWNSHIP SCHOOL DISTRICT', 'SUPERINTENDENT: VERIFY ALL DIMENSIONS', 'ENGINEER: ASTM D1557 COMPACTION', 'Engineer Approved Materials Only',
      'SITE PLAN P.E.', '[contact removed] FOR FIELD QUESTIONS',
      'Notes:\n- 4. ALL SITE WORK IS INCLUDED IN THE LUMP SUM\n- 5. SEED ALL DISTURBED AREAS',
      'Notes:\n- 4. RESTORE PAVEMENT AT NO ADDITIONAL COST\n- 5. 1,350 SY OF SOD',
      'PROJECT ENGINEER: [contact removed]\n\nQuantities as written on the sheet (never measured):\n- TOPSOIL: 1,350 SY',
      'SEAL: PA PE [contact removed]\nSITE GRADING PLAN',
      'TABLE\tA\t\tB  C', 'UNIT\nSY\n150\n200\n300',
    ];
    const changed = keep.map(k => [k, sw(k)]).filter(([k, v]) => k !== v);
    ok(`${keep.length} lines of grades, spacing, quantities, specs, dates, sheet numbers, headings and spacing: none changed`, changed.length === 0,
      JSON.stringify(changed));
    const many = Array.from({ length: 12 }, (x, i) => `- ${i + 1}. PROVIDE ${100 + i} SY OF SOD`).join('\n');
    ok('a list\'s line breaks and item numbers stay', sw(`UNIT PRICE 4.50\n${many}`) === `UNIT PRICE ${P}\n${many}`, sw(`UNIT PRICE 4.50\n${many}`));
  });

  await part('Names beside a contact, a licence, a title or a role are left out', async () => {
    const cases = [
      ['a four-word name', 'CONTACT MARY ANN BETH SAMPLE AT [contact removed]', `CONTACT ${N} AT [contact removed]`],
      ['an owner', 'OWNER: ROBIN SAMPLE', `OWNER: ${N}`],
      ['an owner\'s representative with an initial', 'OWNER\'S REPRESENTATIVE: ROBIN Q SAMPLE', `OWNER'S REPRESENTATIVE: ${N}`],
      ['prepared for', 'PREPARED FOR: ROBIN SAMPLE, OWNER', `PREPARED FOR: ${N}, OWNER`],
      ['surveyed by', 'SURVEYED BY CASEY SAMPLE', `SURVEYED BY ${N}`],
      ['engineer of record', 'ENGINEER OF RECORD: ROBIN SAMPLE', `ENGINEER OF RECORD: ${N}`],
      ['two labels on a line', 'DESIGNED BY: C. SAMPLE  DRAWN BY: R. SAMPLE', `DESIGNED BY: ${N}  DRAWN BY: ${N}`],
      ['a title with its dots and no comma', 'ROBIN SAMPLE P.E.', `${N} P.E.`],
      ['a seal whose number took its label', 'SEAL: PE 012345 ROBIN SAMPLE', `[contact removed] ${N}`],
      ['a licence number, then the name', 'SEAL: PA PE [contact removed] JANE ROE', `SEAL: PA PE [contact removed] ${N}`],
      ['the name alone on the line after a licence number', 'PA PE [contact removed]\nJORDAN ROE', `PA PE [contact removed]\n${N}`],
      ['a raw phone number and the name before it', 'FIELD QUESTIONS: CASEY SAMPLE 412-555-0100', `FIELD QUESTIONS: ${N} [contact removed]`],
      ['a raw email and the name before it', 'Questions: Casey Sample casey.sample@example.com', `Questions: ${N} [contact removed]`],
      ['a name alone on the line before its contact line', 'ROBIN SAMPLE\nPHONE: 555-555-0100', `${N}\n[contact removed]`],
    ];
    for (const [what, input, want] of cases) {
      const got = sw(input);
      ok(`${what}: ${JSON.stringify(input)}`, got === want, JSON.stringify(got));
    }
  });

  await part('Fast on any text: a long run of figures or commas takes well under two seconds', async () => {
    const inputs = [['commas', '1,'.repeat(20000)], ['figures', '1 '.repeat(20000)], ['money', '1,234.50 '.repeat(4500)],
      ['names', 'SAMPLE '.repeat(6000) + '[contact removed]'], ['heading rows', `UNIT PRICE\n${'ITEM 1 1,350.00\n'.repeat(3000)}`], ['cells', `- T\n  ${'1 | '.repeat(10000)}`]];
    for (const [what, t] of inputs) {
      const at = Date.now();
      sw(t);
      const ms = Date.now() - at;
      ok(`${what} (${t.length} characters): ${ms} ms`, ms < 2000);
    }
  });

  await part('A sheet\'s stored passages are cleaned as one whole: nothing cut across two of them is shown', async () => {
    const planPassages = lib._test && lib._test.planPassages;
    ok('(mathis-library.js gives planPassages for this test)', typeof planPassages === 'function');
    if (typeof planPassages !== 'function') return;
    const where = 'Plan set "Sample South Field Plans", sheet C-501 NOTES (page 3)';
    const cont = `${where}, continued — read from the sheet's pictures and text layer.`;
    const tail = ` ${'KEEP THE FIELD CLEAN '.repeat(12)}`;
    const bad = /\bROBIN\b|\bQUINN\b|4\.50|675\.00|JORDAN|\bROE\b/;
    const cases = [['a name before its removed contact', ' QUESTIONS TO CONTACT ROBIN SAMPLE AT [contact removed] BEFORE WORK.'],
      ['another name before its removed contact', ' W348 CONTACT QUINN SAMPLE AT [contact removed] NOW.'],
      ['a bid line', ' TOPSOIL 1,350 SY 4.50 675.00 PER BID FORM.'], ['an @ price', ' MOBILIZATION 1 LS @ 4.50 PER BID FORM.'],
      ['a licence number and the name after it', ' SEAL: PA PE [contact removed] JORDAN ROE, PROFESSIONAL ENGINEER.']];
    for (const [what, mid] of cases) {
      let tried = 0;
      const leaks = [], differ = [];
      // A line longer than a passage, so every cut falls inside it, at every space.
      for (let k = 1400; k <= 1720; k++) {
        const line = `GENERAL NOTE 1: ${Array.from({ length: k }, (x, i) => 'AB'[i % 2]).join('').replace(/(.{7})/g, '$1 ')}${mid}${tail}`;
        const text = `${where} — read.\n${line}\n- NOTE 2 KEEP THIS LINE`;
        const rows = docText.chunkPages([{ page: 3, text, continued: cont }], { size: lib.CHUNK_CHARS })
          .map((x, i) => ({ chunk_no: 3000 + i, page: 3, body: x.body }));
        if (rows.length < 2) continue;
        tried++;
        const shown = [...planPassages(rows).values()];
        if (shown.some(t => bad.test(t))) leaks.push(k);
        const own = shown.map((t, i) => (i ? t.slice(t.indexOf('\n') + 1) : t)).join(' ').replace(/\s+/g, ' ');
        if (own !== sw(text).replace(/\s+/g, ' ')) differ.push(k);
      }
      ok(`${what}: across ${tried} cuts none is shown, and the passages together read as the whole sheet cleaned`, tried > 100 && !leaks.length && !differ.length,
        `leaks at ${leaks.slice(0, 5)} differ at ${differ.slice(0, 5)}`);
    }
    // A sheet read only from its text layer: each cell of a bid form on its own line.
    const cells = n => {
      const v = ['ITEM', 'DESCRIPTION', 'QTY', 'UNIT', 'UNIT PRICE', 'AMOUNT'];
      for (let i = 1; i <= n; i++) v.push(String(i), `SAMPLE WORK VT${i}X${'Z'.repeat((i * 7) % 11)}`, '1,350', 'SY', '4.50', '675.00');
      return v.join('\n');
    };
    const sheetRow = text => ({ seq: 1, sheet_number: 'C-501', sheet_title: 'BID FORM', scan: false, problem: null, text_cut: false, source_name: 'sheet-1.pdf',
      project_title: 'Sample', record: null, text_layer: text });
    let cuts = 0, opensOnPrice = 0;
    const leaks = [], lost = [];
    for (let n = 20; n <= 400; n++) {
      const rows = plans._test.chunksFor('Sample Audit Plans', [sheetRow(cells(n))]).filter(x => x.page != null)
        .map(x => ({ chunk_no: x.chunkNo, page: x.page, body: x.body }));
      cuts += rows.length - 1;
      rows.forEach((x, i) => { if (i && /^4\.50$/.test(x.body.split('\n')[1])) opensOnPrice++; });
      const shown = [...planPassages(rows).values()];
      if (shown.some(t => /4\.50|675\.00/.test(t))) leaks.push(n);
      if (shown.join('\n').split('1,350').length - 1 !== n) lost.push(n);
    }
    ok(`a text layer's bid form cut ${cuts} ways (${opensOnPrice} opening on a unit price): no price shown, every quantity stays`,
      cuts > 1000 && opensOnPrice > 100 && !leaks.length && !lost.length, `leaks ${leaks.slice(0, 5)} lost ${lost.slice(0, 5)}`);
    // The index and the review (no page) are cleaned a passage at a time; a lone passage as itself.
    const idx = planPassages([{ chunk_no: 1, page: null, body: 'Plan set "Sample", sheets:\nC-101 BID FORM UNIT PRICE $5,000 PREPARED FOR ROBIN SAMPLE' }]);
    ok('a passage with no page (the index): cleaned on its own', idx.get(1) === `Plan set "Sample", sheets:\nC-101 BID FORM UNIT PRICE ${P} PREPARED FOR ${N}`, idx.get(1));
    const two = planPassages([{ chunk_no: 1000, page: 1, body: `${where} — read.\nTables:\n- LUMP SUM ITEMS (right)\n  ITEM | LUMP SUM\n  SAMPLE WORK 1 | 950.00` },
      { chunk_no: 1001, page: 1, body: `${cont}\n  SAMPLE WORK 2 | 975.00\n  SAMPLE WORK 3 | 990.00` }]);
    ok('a table\'s header in one passage, its rows in the next: the rows are read by the header (each passage keeps its own first line)',
      two.get(1000) === `${where} — read.\nTables:\n- LUMP SUM ITEMS (right)\n  ITEM | LUMP SUM\n  SAMPLE WORK 1 | ${P}`
        && two.get(1001) === `${cont}\n  SAMPLE WORK 2 | ${P}\n  SAMPLE WORK 3 | ${P}`, JSON.stringify([...two.values()]));
  });

  await part('What the review, revisions and the comparison are built from is unchanged', async () => {
    // dropMoney and clean() stay as they were, so stored reviews and their signatures stay valid.
    ok('dropMoney: one pass, as before', R.dropMoney('ITEM 4 | 1,350 | SY | 450.00 | 900.00 | 950.00') === `ITEM 4 | 1,350 | SY | ${P} | ${P} | 950.00`,
      R.dropMoney('ITEM 4 | 1,350 | SY | 450.00 | 900.00 | 950.00'));
    ok('clean(): as before', R.clean('UNIT PRICE $5,000 FOR TOPSOIL. CONTACT ROBIN SAMPLE, P.E. AT [contact removed].')
      === `UNIT PRICE ${P} FOR TOPSOIL. CONTACT ${N}, P.E. AT [contact removed].`, R.clean('UNIT PRICE $5,000 FOR TOPSOIL. CONTACT ROBIN SAMPLE, P.E. AT [contact removed].'));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
