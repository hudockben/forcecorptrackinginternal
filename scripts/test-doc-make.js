#!/usr/bin/env node
'use strict';
/**
 * Mathis makes a document (C): the writers and the rules of
 * api/lib/doc-make.js, with no database and no model.
 *
 * Run: node scripts/test-doc-make.js
 *
 * What it holds the maker to:
 *   - its ZIP, XML escape and sheet-name rules are the report engine's own
 *     (custom-reports-engine.js, lifted here and compared byte for byte), and
 *     its CSV is the widget's (mathis.js qCsv) on rows with no blanks;
 *   - an Excel workbook and a Word file read back (doc-text.js extractText)
 *     with the letterhead, the title, "Prepared <date>", the table, the
 *     lines under it and the legend; a text cell that looks like a formula
 *     is never a formula; a control character in a value never breaks the
 *     file;
 *   - a cell the level holds back prints "Not shown at your level", never a
 *     0 and never "—", a grouped one included (the engine's own `made`, from
 *     a real query over invented records); a total that leaves some out says
 *     so; an unknown prints "—" with the legend; a column the engine marks
 *     as not read (unreadMarks, with unreadFigures) prints "could not be
 *     read" in every format, a grouped sum and its total included, with no
 *     "unknown, not zero" legend;
 *   - the model's words: no figure that is not typed or printed ("the total
 *     was 18,250" refused, "400 tons" typed allowed), never a dollar amount
 *     ("$500" refused);
 *   - a plan turn's file: every money cell "[price left out]", no dollar
 *     format anywhere in the workbook, and "$12,500" refused;
 *   - a document for outside (the model's flag alone, an RFQ or a letter, or
 *     typed words naming an outside recipient): no column with a held cell,
 *     no level words, no "Not included" lines; the card says what was left
 *     out;
 *   - the offering rules (toolsFor) and the gate's make words (intent.js);
 *   - the named limits are the owner's: 50 a day, 25 MB live, PDF 4 MB,
 *     others 5 MB, 24 hours.
 *
 * Each guard names a deliberate break, loaded from the module's own source
 * with one change, and shows the check catches it.
 *
 * Every name and figure here is invented.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { sliceSource, evalSlice } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const DM_PATH = root('api/lib/doc-make.js');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  \u2713 ${label}`); }
  else { failed++; console.log(`  \u2717 ${label}${detail !== undefined && detail !== '' ? '  \u2014 ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}
const section = t => console.log('\n' + t);
const J = v => JSON.stringify(v);

let dm = null, loadError = null;
try { dm = require(DM_PATH); } catch (e) { loadError = e; }
if (!dm) {
  for (const name of ['api/lib/doc-make.js loads', 'its ZIP is the engine\'s', 'its CSV is the widget\'s', 'held cells print as held',
    'the model\'s words are checked', 'a plan turn drops money', 'a document for outside', 'make_document is offered by the rules']) {
    assert(name, false, loadError ? loadError.message.split('\n')[0] : 'missing');
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
const { extractText } = require(root('api/lib/doc-text.js'));
const engine = require(root('api/lib/mathis-data/engine.js'));
const data = require(root('api/lib/mathis-data'));
const tools = require(root('api/lib/mathis-tools.js'));
const intent = require(root('api/lib/mathis-actions/intent.js'));
const mctx = require(root('api/lib/mathis-context.js'));

/** doc-make.js loaded from its own source with one change: a deliberate break. */
function variant(from, to) {
  const src = fs.readFileSync(DM_PATH, 'utf8');
  if (!src.includes(from)) throw new Error(`the break's marker moved: ${from}`);
  const m = new Module(DM_PATH, module);
  m.filename = DM_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(DM_PATH));
  m._compile(src.replace(from, to), DM_PATH);
  return m.exports;
}
async function textOf(buf, kind) {
  const r = await extractText(buf, { kind, filename: `x.${kind}` });
  return (r.pages || []).map(p => p.text).join('\n');
}
async function quiet(fn) {
  const keep = { error: console.error, warn: console.warn };
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = keep.error; console.warn = keep.warn; }
}
/** The entries of a stored ZIP, by name. */
function unzip(buf) {
  const out = new Map();
  let at = 0;
  while (at + 30 <= buf.length && buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18), nameLen = buf.readUInt16LE(at + 26), extra = buf.readUInt16LE(at + 28);
    const name = buf.slice(at + 30, at + 30 + nameLen).toString('utf8');
    const start = at + 30 + nameLen + extra;
    out.set(name, buf.slice(start, start + size).toString('utf8'));
    at = start + size;
  }
  return out;
}

// ── Invented records ────────────────────────────────────────────────────────
const CO = 'MAKETEST';
const LETTERHEAD = { name: 'Sample Turf Co.', logo: null, contact: '' };
const user = (divisionRoles, extra = {}) => ({ userId: 7, username: 'make_login', companyCode: CO, role: 'level1',
  divisionRoles, allowedDivisions: Object.keys(divisionRoles || {}), isPlatformAdmin: false, ...extra });
const IC_BLOBS = () => ({
  fct_intercompany_billing_entries: [
    { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Test Company One', customer: 'Test Customer One',
      actual_date: '2026-12-02', total_hours: 10, total: 1500, haul_fee: 150, driver: 'Test Driver B' },
    { id: 'i2', source: 'dust', source_id: 'dc-1', company_name: 'Test Company Two', customer: 'Test Customer Two',
      actual_date: '2026-12-03', total_hours: 4, total: 1234, v1_total: 400, gallons_ub: 50, driver: 'Test Driver A', haul_fee: 77 },
  ],
  fct_intercompany_rates: { truck: 100 },
  fct_projects: [{ id: 't1', name: 'Job 1001 Maple Park Fields', job_number: '1001', status: 'Active', contract_amount: 100000 }],
  fct_paving_projects: [{ id: 'p1', name: 'Job 2002 Cedar Lot', job_number: '2002', status: 'Active', contract_amount: 50000 }],
});
function stubSql(blobs) {
  return (strings, ...values) => {
    const text = strings.join('$?');
    if (/FROM app_data/.test(text)) {
      const k = String(values[0]);
      const b = k.startsWith(`${CO}:`) ? k.slice(CO.length + 1) : null;
      return Promise.resolve(b && blobs[b] !== undefined ? [{ value: blobs[b] }] : []);
    }
    return Promise.resolve([]);
  };
}
async function query(authz, input) {
  return quiet(() => data.runQuery({ sql: stubSql(IC_BLOBS()), companyCode: CO, authz }, input));
}
const entryOf = (out, n = 1) => ({ handle: `q${n}`, dataset: out.digest.dataset, made: out.made, digest: out.digest });
const turnOf = (results, message, extra = {}) => ({ turnResults: results, makeTurn: Object.assign({ message, question: message }, extra) });
const SRC = { plan: false };

// A digest as the engine gives one, with every kind of cell in it.
const TICKETS = () => ({
  dataset: 'truck_hauls', label: 'Truck hauls',
  columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'job', label: 'Job', type: 'text' },
    { key: 'tons', label: 'Tons', type: 'number' }, { key: 'rate', label: 'Rate', type: 'price' },
    { key: 'charge', label: 'Charge', type: 'money' }, { key: 'paid', label: 'Paid', type: 'bool' }],
  rows: [
    { date: '2026-12-14', job: 'Job 1001 Maple Park Fields', tons: 400, rate: 12.5, charge: 5000, paid: true },
    { date: '2026-12-15', job: '=HYPERLINK("http://example.invalid","x")', tons: -2.5, rate: 0.045, charge: -40, paid: false },
    { date: '2026-12-16', job: '+Acme Stone Co., "north" pit', tons: 12, rate: 3, charge: 36, paid: false },
  ],
  matchedRows: 3, query: { filters: [], limit: 40 },
});
const TICKETS_MADE = () => ({ held: [], heldAll: [], heldSome: [], totalsHeldAll: [], totalsHeldSome: [], money: ['charge'], types: {}, divisions: ['trucking'] });

(async () => {
  // ── 1. The copies ─────────────────────────────────────────────────────────
  section('1. The ZIP, XML escape and sheet names are the report engine\'s; the CSV is the widget\'s');
  {
    const eng = fs.readFileSync(root('custom-reports-engine.js'), 'utf8');
    const lifted = sliceSource(eng, 'const CRC_TABLE', 'function colName', 'the engine\'s zip', ['function zip(', 'const xesc']);
    const sheetSrc = sliceSource(eng, 'function sheetName(raw, used)', '/* The workbook:', 'the engine\'s sheetName', 'used.add(');
    const ctx = vm.createContext({ Uint8Array, Uint32Array, DataView, String, Math, Number, Set });
    evalSlice(`${lifted}\n${sheetSrc}\nthis.zip = zip; this.xesc = xesc; this.sheetName = sheetName;`, ctx, 'the engine\'s zip');
    const files = [
      { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
      { name: 'xl/worksheets/sheet1.xml', data: 'Job 1001 Maple Park Fields \u2014 \u00e9t\u00e9 \u{1F69A} lone \uD800 end' },
      { name: 'na\u00efve/\u00fcml.xml', data: '' },
    ];
    const mine = dm.zip(files);
    const theirs = Buffer.from(ctx.zip(files));
    assert('the ZIP of the same entries is byte for byte the engine\'s (UTF-8 names, an emoji, a lone surrogate, an empty entry)',
      mine.equals(theirs), `${mine.length} vs ${theirs.length}`);
    assert('…and the same entries give the same bytes twice (no dates)', dm.zip(files).equals(mine));
    // Break: a ZIP that writes a modified time into its headers.
    const dated = variant('local.writeUInt16LE(20, 4);           // version needed',
      'local.writeUInt16LE(20, 4); local.writeUInt16LE(0x6000, 10); local.writeUInt16LE(0x5A21, 12);');
    assert('break: a ZIP writing dates into its headers fails the comparison', !dated.zip(files).equals(theirs));

    const nasty = 'a < b & "c" > d \u0001\u0008\u000B\u000C\u001F\uFFFE\uFFFF \t\n\r ok';
    assert('xesc is the engine\'s, on markup and every control character XML 1.0 cannot carry', dm.xesc(nasty) === ctx.xesc(nasty), dm.xesc(nasty));
    const sheetCases = ['Truck: hauls [Dec]/week?', 'x'.repeat(40), 'Truck hauls', 'TRUCK HAULS', 'truck hauls', "'quoted'", '', '***'];
    const u1 = new Set(), u2 = new Set();
    const a = sheetCases.map(n => dm.sheetName(n, u1)), b = sheetCases.map(n => ctx.sheetName(n, u2));
    assert('sheet names follow the engine\'s rules (no []:*?/\\, 31 at most, unique ignoring case, never blank)',
      J(a) === J(b) && a.every(n => n.length <= 31 && !/[\[\]:*?\/\\]/.test(n) && n) && new Set(a.map(n => n.toLowerCase())).size === a.length, J(a));

    // The CSV: the widget's own qCsv, lifted from mathis.js.
    const widget = fs.readFileSync(root('mathis.js'), 'utf8');
    const qsrc = sliceSource(widget, 'var Q_NUMERIC = ', 'function qCopy(', 'the widget\'s qCsv', ['function qPlain(', 'function qCsv(']);
    const wctx = vm.createContext({ String, Number, isFinite, Math });
    evalSlice(`function esc(s){return String(s);} function rate(v){return '';} function money(v){return '';} function num(v){return '';} function text(v){return '';} var CELL_UNKNOWN='';\n${qsrc}\nthis.qCsv = qCsv;`, wctx, 'the widget\'s qCsv');
    const dg = TICKETS();
    const table = dm.buildTable({ handle: 'q1', dataset: dg.dataset, digest: dg, made: TICKETS_MADE() }, { columns: [], caption: '' }, { outside: false, plan: false });
    const csv = dm.csv(table);
    const body = csv.slice(3).toString('utf8');
    const expected = wctx.qCsv(dg.columns, dg.rows);
    assert('the CSV starts with a UTF-8 BOM', csv[0] === 0xEF && csv[1] === 0xBB && csv[2] === 0xBF);
    assert('…and its rows are the widget\'s CSV of the same result (a formula guarded, a negative figure bare, quotes doubled)',
      body === expected, `${J(body)}\nvs ${J(expected)}`);
    assert('…the formula cell goes with a leading quote, the + cell too, never live', /"'=HYPERLINK\(""http/.test(body) && /"'\+Acme Stone Co\., ""north"" pit"/.test(body), body);
    // Every text cell Excel would read as a formula: = + - @, a tab, a return.
    const risky = Object.assign(TICKETS(), { rows: ['-2+3+cmd|\' /C calc\'!A0', '@SUM(A1:A9)', '\tleading tab', '\rleading return', '=1+1', '+1']
      .map((job, i) => ({ date: '2026-12-14', job, tons: 1 + i, rate: 1, charge: 1, paid: true })) });
    const riskyCsv = dm.csv(dm.buildTable({ handle: 'q1', dataset: 'x', digest: risky, made: TICKETS_MADE() }, { columns: [], caption: '' }, { outside: false, plan: false }))
      .slice(3).toString('utf8');
    const riskyRows = riskyCsv.split('\r\n').slice(1);
    assert('a text cell starting with = + - @, a tab or a return goes with a leading quote, as the widget\'s CSV does',
      riskyCsv === wctx.qCsv(risky.columns, risky.rows) && riskyRows.length >= 6
        && ["'-2+3", "'@SUM", "'\tleading", "'\rleading", "'=1+1", "'+1"].every(p => riskyCsv.includes(p)), J(riskyCsv));
    const blanks = dm.buildTable({ handle: 'q1', dataset: 'x', digest: Object.assign(TICKETS(), {
      rows: [{ date: '2026-12-14', job: 'Job 2002 Cedar Lot', tons: null, rate: null, charge: null, paid: null }] }), made: TICKETS_MADE() },
    { columns: [], caption: '' }, { outside: false, plan: false });
    const bcsv = dm.csv(blanks).slice(3).toString('utf8').split('\r\n');
    assert('a blank prints "—" in the CSV, and the legend is its last line', bcsv[1] === '2026-12-14,Job 2002 Cedar Lot,—,—,—,—'
      && bcsv[bcsv.length - 1] === `"${dm.UNKNOWN_LEGEND}"`, J(bcsv));
  }

  // ── 2. Excel and Word read back ───────────────────────────────────────────
  section('2. Excel and Word read back with the letterhead, the table and the lines under it');
  {
    const dg = TICKETS();
    dg.rows.push({ date: '2026-12-17', job: 'Job 2002 Cedar Lot', tons: null, rate: null, charge: null, paid: null });
    const t = dm.buildTable({ handle: 'q1', dataset: dg.dataset, digest: dg, made: TICKETS_MADE() }, { columns: [], caption: 'Hauls this week' }, { outside: false, plan: false });
    const doc = { format: 'xlsx', title: 'Truck hauls <b>this</b> week \u0001\uFFFE', prepared: 'Prepared Dec 23, 2026', letterhead: LETTERHEAD,
      plan: false, blocks: [{ type: 'heading', text: 'Week of Dec 14' }, { type: 'paragraph', text: 'Hauled 400 tons.' }, t] };
    const x = dm.xlsx(doc);
    const xt = await textOf(x, 'xlsx');
    const w = dm.docx(doc);
    const wt = await textOf(w, 'docx');
    for (const [name, txt] of [['Excel', xt], ['Word', wt]]) {
      assert(`${name}: the company name, the title (markup as text), "Prepared Dec 23, 2026", the words and the table read back`,
        txt.includes('Sample Turf Co.') && txt.includes('Truck hauls <b>this</b> week') && txt.includes('Prepared Dec 23, 2026')
          && txt.includes('Week of Dec 14') && txt.includes('Hauled 400 tons.') && txt.includes('Job 1001 Maple Park Fields')
          && txt.includes('=HYPERLINK') && txt.includes(dm.UNKNOWN_LEGEND), txt.slice(0, 600));
      assert(`${name}: the control characters are gone and the file still reads`, !/[\u0001\uFFFE]/.test(txt));
    }
    const parts = unzip(x);
    const sheet = parts.get('xl/worksheets/sheet1.xml') || '';
    assert('Excel: the formula-looking text is an inline string, never a formula cell', !/<f>/.test(sheet) && /t="inlineStr"><is><t xml:space="preserve">=HYPERLINK/.test(sheet));
    assert('Excel: figures are numbers under the engine\'s formats (dollars on money and price, two places on figures, dates as dates)',
      /<c r="E\d+" s="2"><v>5000<\/v>/.test(sheet) && /<c r="D\d+" s="2"><v>0.045<\/v>/.test(sheet) && /<c r="C\d+" s="3"><v>-2.5<\/v>/.test(sheet)
        && /<c r="A\d+" s="4"><v>46370<\/v>/.test(sheet) && (parts.get('xl/styles.xml') || '').includes(dm.xesc(dm.FMT.money)), sheet.slice(0, 400));
    assert('Excel: the header row is frozen and printed on every page', /state="frozen"/.test(sheet) && /_xlnm\.Print_Titles/.test(parts.get('xl/workbook.xml') || ''));
    assert('Word: the main part is declared, so the file opens as Word', /word\/document\.xml" ContentType="application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml"/
      .test(unzip(w).get('[Content_Types].xml') || ''));
    // Break: an escape that leaves "<" as it is.
    const loose = variant(".replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')\n  // XML 1.0",
      ".replace(/&/g, '&amp;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')\n  // XML 1.0");
    let broken;
    try { broken = await textOf(loose.xlsx(doc), 'xlsx'); } catch (e) { broken = `threw: ${e.message}`; }
    assert('break: an XML escape that leaves "<" unescaped no longer reads back the title', !broken.includes('Truck hauls <b>this</b> week'), broken.slice(0, 200));
    assert('the file name is the title with no path characters, 120 at most',
      dm.fileNameOf('Hauls: north/south \\ "pit" <1>?*|', 'xlsx') === 'Hauls north south pit 1.xlsx'
        && dm.fileNameOf('x'.repeat(300), 'pdf') === `${'x'.repeat(120)}.pdf` && dm.fileNameOf('../..', 'csv') === 'Document.csv',
      dm.fileNameOf('Hauls: north/south \\ "pit" <1>?*|', 'xlsx'));
  }

  // ── 3. Held, unknown and partial ──────────────────────────────────────────
  section('3. A held cell prints as held (never 0 or a dash), from the engine\'s own query');
  {
    const trk3 = user({ trucking: 'level3' });
    const grouped = await query(trk3, { dataset: 'intercompany_billing', group_by: ['from_division'],
      metrics: [{ fn: 'count_distinct', field: 'driver' }, { fn: 'sum', field: 'customer_total' }] });
    // The digest leaves that group's distinct count blank (the held marks'
    // finishMetric: never 0 over rows that all held the field).
    assert('the engine: Trucking level 3, distinct drivers by sending division, the Dust Control group all held (its digest leaves it blank)',
      grouped.digest && grouped.made && J(grouped.made.heldAll) === J([[1, 'count_distinct_driver'], [1, 'sum_customer_total']])
        && grouped.digest.rows[1].count_distinct_driver === null, J(grouped.made));
    const gt = dm.buildTable(entryOf(grouped), { columns: [], caption: '' }, { outside: false, plan: false });
    const dustRow = gt.rows[1];
    assert('the file: the Dust Control group prints "Not shown at your level" in both figures, never 0 and never "—"',
      dustRow[0].text === 'Dust Control' && dustRow[1].k === 'held' && dustRow[1].text === dm.HELD_WORDS && dustRow[2].text === dm.HELD_WORDS, J(dustRow));
    assert('…the Trucking group\'s figures print', gt.rows[0][1].text === '1' && gt.rows[0][2].text === '$1,500.00', J(gt.rows[0]));
    assert('…and a total that leaves some out says so, with the "Not included" line naming what and why',
      gt.notes.includes(dm.PARTIAL_WORDS) && gt.notes.some(n => /^Not included: Driver and Customer charge, on 1 entry sent from Dust Control — not shown/.test(n)), J(gt.notes));
    const x = await textOf(dm.xlsx({ title: 'Drivers', prepared: 'Prepared Dec 23, 2026', letterhead: LETTERHEAD, plan: false, blocks: [gt] }), 'xlsx');
    const line = x.split('\n').find(l => l.startsWith('Dust Control')) || '';
    assert('…the workbook reads back "Dust Control | Not shown at your level | Not shown at your level"',
      line === 'Dust Control | Not shown at your level | Not shown at your level', line);
    const allHeld0 = variant('held.has(pair(i, col.key)) || heldAll.has(pair(i, col.key)) || keyHeld.has(pair(i, col.key)))));', 'held.has(pair(i, col.key)) || keyHeld.has(pair(i, col.key)))));');
    const bt = allHeld0.buildTable(entryOf(grouped), { columns: [], caption: '' }, { outside: false, plan: false });
    assert('break: a maker that skips the all-held groups prints the Dust Control count as a dash, never the held words (caught)',
      bt.rows[1][1].k === 'unknown' && bt.rows[1][1].text === '—', J(bt.rows[1]));

    const list = await query(trk3, { dataset: 'intercompany_billing', columns: ['date', 'source', 'customer_total', 'driver', 'haul_fee'] });
    const lt = dm.buildTable(entryOf(list), { columns: [], caption: '' }, { outside: false, plan: false });
    const dust = lt.rows.find(r => r[1].text === 'Dust Tracking') || [];
    assert('a list: the entry sent from Dust Control prints its charge, driver and fee as held; nothing of them is in the file',
      dust.slice(2).every(c => c.text === dm.HELD_WORDS), J(dust));
    for (const fmt of ['xlsx', 'docx', 'csv']) {
      const docx = { title: 'Intercompany', prepared: 'Prepared Dec 23, 2026', letterhead: LETTERHEAD, plan: false, blocks: [lt] };
      const buf = fmt === 'csv' ? dm.csv(lt) : dm[fmt](docx);
      const raw = buf.toString('utf8') + (fmt === 'csv' ? '' : [...unzip(buf).values()].join(''));
      assert(`${fmt}: the planted 1234, "Test Driver A" and the fee 77 are nowhere in the bytes`,
        !/1,?234/.test(raw) && !raw.includes('Test Driver A') && !/>77</.test(raw) && !/,77\b/.test(raw), raw.slice(0, 200));
    }
    const html = dm.pdfHtml({ title: 'Intercompany', prepared: 'Prepared Dec 23, 2026', letterhead: LETTERHEAD, blocks: [lt] });
    assert('the PDF\'s page: neither, and the held words in their place', !/1,?234/.test(html) && !html.includes('Test Driver A') && html.includes(dm.HELD_WORDS));
    const counts = dm.countsOf([lt]);
    assert('the counts: 2 rows, 3 held cells, no unknown', counts.rows === 2 && counts.held === 3 && counts.unknown === 0, J(counts));

    const t3 = await query(user({ turf: 'level3', paving: 'level2' }), { dataset: 'jobs', columns: ['division', 'job', 'net_profit'] });
    const jt = dm.buildTable(entryOf(t3), { columns: [], caption: '' }, { outside: false, plan: false });
    assert('Turf level 3 and Paving level 2, net profit by job: Turf\'s rows only, and "Not included: Paving — …" under the table',
      jt.rows.length === 1 && jt.rows[0][1].text === 'Job 1001 Maple Park Fields'
        && jt.notes.some(n => /^Not included: Paving — Net profit .* level 2 opens in Paving\.$/.test(n)), J([jt.rows, jt.notes]));

    // A held value used as the grouping: the entry sent from Dust Control has
    // its driver held back, so it falls in the blank group. That group is
    // held, never "—" with "no value on file".
    const byDriver = await query(trk3, { dataset: 'intercompany_billing', group_by: ['driver'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'hours' }] });
    const dt = dm.buildTable(entryOf(byDriver), { columns: [], caption: '' }, { outside: false, plan: false });
    const heldRow = dt.rows.find(r => r[0].k !== 'v') || [];
    assert('grouped by a held field: the held group\'s key prints "Not shown at your level", never "—"',
      heldRow[0] && heldRow[0].k === 'held' && heldRow[0].text === dm.HELD_WORDS && heldRow[2].text === '4', J(dt.rows));
    const dc = dm.countsOf([dt]);
    assert('…the card counts it as held, not unknown', dc.held === 1 && dc.unknown === 0, J(dc));
    const dx = await textOf(dm.xlsx({ title: 'Hours by driver', prepared: 'Prepared Dec 23, 2026', letterhead: LETTERHEAD, plan: false, blocks: [dt] }), 'xlsx');
    assert('…and the file reads "Not shown at your level | 1 | 4", with no "unknown, not zero" legend',
      dx.includes('Not shown at your level | 1 | 4') && !dx.includes(dm.UNKNOWN_LEGEND) && !/\n— \|/.test(dx), dx);
    // Mixed: the held entry and one with truly no invoice date fall together.
    const byMonth = await query(trk3, { dataset: 'intercompany_billing', group_by: ['invoice_sent:month'], metrics: [{ fn: 'count' }] });
    const mt = dm.buildTable(entryOf(byMonth), { columns: [], caption: '' }, { outside: false, plan: false });
    assert('held on some entries and blank on the others: held words, and a line under the table says it counts both',
      mt.rows.length === 1 && mt.rows[0][0].text === dm.HELD_WORDS && mt.rows[0][1].text === '2'
        && mt.notes.some(n => /^"Not shown at your level" under .+ also counts entries with no .+ on file\.$/.test(n)), J([mt.rows, mt.notes]));

    // A total fed only by held rows prints the held words (never 0 or "—").
    const dustOnly = await query(trk3, { dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Dust Control' }],
      group_by: ['customer'], metrics: [{ fn: 'count_distinct', field: 'driver' }, { fn: 'sum', field: 'customer_total' }] });
    const tt = dm.buildTable(entryOf(dustOnly), { columns: [], caption: '' }, { outside: false, plan: false });
    assert('a total fed only by entries the level holds back: "Not shown at your level" in both totals, never 0',
      tt.total && tt.total[1].k === 'held' && tt.total[2].k === 'held' && J(dustOnly.digest.totals.count_distinct_driver) === 'null', J(tt.total));
    // A ratio whose `per` is held prints the held words in that group.
    const ratio = await query(trk3, { dataset: 'intercompany_billing', group_by: ['from_division'], metrics: [{ fn: 'ratio', field: 'hours', per: 'ub_gallons' }] });
    const rt = dm.buildTable(entryOf(ratio), { columns: [], caption: '' }, { outside: false, plan: false });
    const rdust = rt.rows.find(r => r[0].text === 'Dust Control') || [];
    assert('a ratio over a field held on every entry of a group: that group prints the held words', rdust[1] && rdust[1].k === 'held', J(rt.rows));

    // The engine's server-only notes never ride in the digest (the model's
    // copy and the page's are made from it).
    const leaked = [];
    for (const out of [list, grouped, byDriver, dustOnly]) {
      const dj = J(out.digest);
      for (const [k, v] of Object.entries(out.made)) {
        if (Array.isArray(v) && v.length && Array.isArray(v[0]) && dj.includes(J(v))) leaked.push(k);
      }
    }
    assert('the digest carries none of `made`\'s held cells (only the maker reads them)', leaked.length === 0
      && J(list.made.held).length > 10 && J(byDriver.made.keysHeld).length > 10, J(leaked));

    // Figures that could not be read (the engine's unreadMarks): a Dust
    // Control login below level 3 whose intercompany lists fail on this
    // turn. The panel says "could not be read" in those columns; so does the
    // file, never "—" with "no value on file: unknown, not zero". The note
    // names neither "invoice_total" nor "Invoice total", so only the marks
    // can say which columns.
    const Y = String(new Date().getFullYear());
    const dustSql = (strings, ...values) => {
      const text = strings.join('$?');
      if (/FROM app_data/.test(text)) {
        const k = String(values[0]);
        const b = k.startsWith(`${CO}:`) ? k.slice(CO.length + 1) : null;
        if (b === 'fct_intercompany_companies') return Promise.reject(new Error('stub: the intercompany lists failed'));
        return Promise.resolve(b === 'dust_other_billing_rows' || b === 'dust_ees_other_rows' || b === 'fct_intercompany_billing_entries' ? [{ value: [] }] : []);
      }
      if (/FROM dust_control_entries/.test(text)) {
        return Promise.resolve([
          { id: 'u1', date: `${Y}-01-05`, start_time: '08:00', end_time: '10:00', company: 'Test Company One', location: 'Pad 1', state: 'PA', v1_rate: 100, gallons_ub: 100, inv_number: 'INV-100' },
          { id: 'u2', date: `${Y}-01-06`, start_time: '08:00', end_time: '10:00', company: 'Test Customer Two', location: 'Pad 2', state: 'PA', v1_rate: 100, gallons_ub: 0, inv_number: 'INV-200' },
        ]);
      }
      if (/FROM dust_settings/.test(text)) return Promise.resolve([{ v: 2 }]);
      return Promise.resolve([]);
    };
    const dust2 = user({ dust: 'level2' });
    const dq = (input) => quiet(() => data.runQuery({ sql: dustSql, companyCode: CO, authz: dust2 }, input));
    const ul = await dq({ dataset: 'dust_billing', columns: ['date', 'customer', 'invoice_total', 'invoice_number'], limit: 50 });
    assert('the engine: dust billing below Dust level 3, the intercompany lists unread: unreadMarks names Invoice total and Invoice # (the fixture holds)',
      ul.digest && J(ul.digest.unreadMarks) === J({ columns: ['invoice_total', 'invoice_number'] }) && (ul.digest.unreadFigures || []).length === 1
        && !/invoice_total|invoice total/i.test(ul.digest.unreadFigures[0]) && ul.digest.rows.length === 2, J(ul.digest && [ul.digest.unreadMarks, ul.digest.unreadFigures]));
    const ut = dm.buildTable(entryOf(ul), { columns: [], caption: '' }, { outside: false, plan: false });
    assert('the file: those columns are marked unread, the date and customer not',
      J(ut.columns.map(c => [c.key, c.unread])) === J([['date', false], ['customer', false], ['invoice_total', true], ['invoice_number', true]]), J(ut.columns.map(c => [c.key, c.unread])));
    assert('…every row prints "could not be read" in both, never "—"',
      ut.rows.length === 2 && ut.rows.every(r => r[2].k === 'unread' && r[2].text === dm.UNREAD_WORDS && r[3].k === 'unread' && r[3].text === dm.UNREAD_WORDS), J(ut.rows));
    assert('…the card counts no unknown', dm.countsOf([ut]).unknown === 0, J(dm.countsOf([ut])));
    const udoc = { title: 'Dust billing', prepared: 'Prepared Dec 23, 2026', letterhead: LETTERHEAD, plan: false, blocks: [ut] };
    const ux = await textOf(dm.xlsx(udoc), 'xlsx');
    const uw = await textOf(dm.docx(udoc), 'docx');
    const uc = dm.csv(ut).toString('utf8');
    const uh = dm.pdfHtml(udoc);
    assert('…the workbook, the Word file, the CSV and the PDF\'s page say "could not be read", with no "unknown, not zero" legend',
      ux.includes('Test Customer Two | could not be read | could not be read') && uc.includes('Test Customer Two,could not be read,could not be read')
        && /could not be read<\/td>/.test(uh) && uw.split(dm.UNREAD_WORDS).length - 1 >= 5
        && [ux, uw, uc, uh].every(s => !s.includes(dm.UNKNOWN_LEGEND)), J([ux.slice(0, 300), uc.slice(0, 300)]));
    const ug = await dq({ dataset: 'dust_billing', group_by: ['customer'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'invoice_total' }], limit: 50 });
    const sumKey = ((ug.digest.columns || []).find(c => /invoice_total/.test(c.key)) || {}).key;
    const gu = dm.buildTable(entryOf(ug), { columns: [], caption: '' }, { outside: false, plan: false });
    const sumAt = gu.columns.findIndex(c => c.key === sumKey);
    assert('grouped by customer: the sum of the invoice totals prints "could not be read" on every group and in the total; the count prints',
      sumKey && J(ug.digest.unreadMarks) === J({ columns: [sumKey] }) && sumAt > 0
        && gu.rows.every(r => r[sumAt].k === 'unread') && gu.total && gu.total[sumAt].k === 'unread'
        && gu.rows.every(r => r[sumAt - 1].k === 'v') && dm.countsOf([gu]).unknown === 0, J([gu.columns.map(c => c.key), gu.rows, gu.total]));
    // Marks with nothing saying what could not be read are ignored, as the panel ignores them.
    const bare = { ...ul.digest }; delete bare.unreadFigures;
    const bt2 = dm.buildTable({ ...entryOf(ul), digest: bare }, { columns: [], caption: '' }, { outside: false, plan: false });
    assert('(guard) unreadMarks without unreadFigures: ignored, the blanks print "—"', bt2.rows.every(r => r[2].k === 'unknown'), J(bt2.rows));
    const noMarks = variant('const unreadKey = c => unreadMarked.has(c.key)\n    || ', 'const unreadKey = c => ');
    const nt = noMarks.buildTable(entryOf(ul), { columns: [], caption: '' }, { outside: false, plan: false });
    assert('break: a maker that reads only the note\'s words prints "—" with the "unknown, not zero" legend (caught)',
      nt.rows.every(r => r[2].k === 'unknown' && r[2].text === '—')
        && (await textOf(noMarks.xlsx({ ...udoc, blocks: [nt] }), 'xlsx')).includes(dm.UNKNOWN_LEGEND), J(nt.rows));
  }

  // ── 4. The model's words ──────────────────────────────────────────────────
  section('4. The model\'s words: no figure that is not typed or printed, never a dollar amount');
  {
    const dg = TICKETS();
    const results = [{ handle: 'q1', dataset: dg.dataset, digest: dg, made: TICKETS_MADE() }];
    const make = (message, blocks, extra = {}, src = SRC) => dm.compose(turnOf(results, message), Object.assign({ format: 'xlsx', title: 'Truck hauls', blocks }, extra), src, LETTERHEAD, '2026-12-23');
    const tbl = { type: 'table', handle: 'q1' };
    assert('"the total was 18,250" (in no cell and not typed) is refused, naming the figure',
      make('make a spreadsheet of the hauls', [{ type: 'paragraph', text: 'The total was 18,250 for the week.' }, tbl]).error === dm.MSG.figure('18,250'));
    assert('"$500" is refused: dollar amounts go in cells only', make('make a spreadsheet', [{ type: 'paragraph', text: 'About $500 more than last week.' }, tbl]).error === dm.MSG.dollar);
    assert('…"500 dollars" too', make('make a spreadsheet', [{ type: 'paragraph', text: 'About 500 dollars more.' }, tbl]).error === dm.MSG.dollar);
    assert('"400 tons" typed by the user is allowed', !make('make a spreadsheet of the 400 tons on Job 1001', [{ type: 'paragraph', text: 'The 400 tons on Job 1001.' }, tbl]).error);
    assert('a figure printed in a cell is allowed ("5,000" and "12" are in the table)', !make('make a spreadsheet', [{ type: 'paragraph', text: 'One haul came to 5,000; another was 12 tons.' }, tbl]).error);
    assert('a figure in the title is checked too', make('make a spreadsheet', [tbl], { title: 'Hauls over 9,999' }).error === dm.MSG.figure('9,999'));
    assert('a table names a result of this turn; another handle is refused with the list', /There is no result "q2" this turn\. The results this turn are: q1 \(truck_hauls\)\./
      .test(make('make it', [{ type: 'table', handle: 'q2' }]).error || ''));
    assert('…and with no result at all, the model is told to call query_data first',
      /call query_data first/.test(dm.compose(turnOf([], 'make it'), { format: 'pdf', title: 'x', blocks: [tbl] }, SRC, LETTERHEAD, '2026-12-23').error || ''));
    assert('a column the result does not have is refused, naming its columns', /has no column "cost"/.test(make('make it', [{ type: 'table', handle: 'q1', columns: ['job', 'cost'] }]).error || ''));
    assert('a figure only the user typed (in no cell) is allowed', !make('make a spreadsheet of the 777 tons', [{ type: 'paragraph', text: 'The 777 tons asked about.' }, tbl]).error);
    // A dollar amount however it is written.
    for (const t of ['The charge was 5,000.00$ for the day.', 'The charge was 5000 EUR.', 'Charge: 5,000.00 \u20ac.', 'About 12k dollars over budget.',
      'Roughly 12 grand.', 'About twelve thousand dollars.', 'EUR 40 a ton.', 'At 40 euros a ton.', 'At \u20b940 a ton.', 'At \u00a240 a ton.',
      'Thousands of dollars were spent.', 'Forty bucks a load.', 'At 12 cents a gallon.', 'CAD$ 12 a ton.']) {
      assert(`refused as a dollar amount: "${t}"`, make('make a spreadsheet', [{ type: 'paragraph', text: t }, tbl]).error === dm.MSG.dollar);
    }
    assert('a multiplier makes another figure: "40 K" is 40,000, in no cell', make('make a spreadsheet', [{ type: 'paragraph', text: 'Bid: 40 K.' }, tbl]).error === dm.MSG.figure('40 K'));
    assert('a figure written in words is checked: "four thousand three hundred twenty-one"',
      make('make a spreadsheet', [{ type: 'paragraph', text: 'The charge was four thousand three hundred twenty-one.' }, tbl]).error
        === dm.MSG.figure('four thousand three hundred twenty-one'));
    assert('…one in the table is allowed ("five thousand" is the 5,000 cell), and a small count in words is prose',
      !make('make a spreadsheet', [{ type: 'paragraph', text: 'One haul came to five thousand; two jobs in all.' }, tbl]).error);
    for (const t of ['All dollar amounts are in the table.', 'Hauls to Bucks County.', 'The grand total is under the table.', 'Fence of 12 m on Job 1001.']) {
      assert(`not a dollar amount: "${t}"`, !make('make a spreadsheet', [{ type: 'paragraph', text: t }, tbl]).error, make('make a spreadsheet', [{ type: 'paragraph', text: t }, tbl]).error);
    }
  }

  // ── 5. A plan turn ────────────────────────────────────────────────────────
  section('5. A plan turn\'s file: no money anywhere');
  {
    const dg = TICKETS();
    const results = [{ handle: 'q1', dataset: dg.dataset, digest: dg, made: TICKETS_MADE() }];
    const r = dm.compose(turnOf(results, 'make a spreadsheet of the bid items'), { format: 'xlsx', title: 'Bid items',
      blocks: [{ type: 'paragraph', text: 'Unit prices at 400/ton on the sheet.' }, { type: 'table', handle: 'q1' }] }, { plan: true }, LETTERHEAD, '2026-12-23');
    const t = r.doc && r.doc.blocks.find(b => b.type === 'table');
    if (!r.doc) console.log('    compose said:', r.error);
    assert('every money and price cell is "[price left out]"; the tons stay', t && t.rows.every(row => row[3].text === dm.PRICE_OUT && row[4].text === dm.PRICE_OUT)
      && t.rows[0][2].text === '400', J(t && t.rows[0]));
    const x = r.doc ? dm.xlsx(r.doc) : Buffer.alloc(0);
    const parts = unzip(x);
    assert('the workbook carries no dollar format and no cell in the money style', !/\$/.test(parts.get('xl/styles.xml') || '')
      && !/ s="2"/.test(parts.get('xl/worksheets/sheet1.xml') || ''), (parts.get('xl/styles.xml') || '').slice(0, 300));
    assert('the words go through the plan rule (a rate is left out)', r.doc && (r.doc.blocks[0].text || '') === `Unit prices at ${dm.PRICE_OUT}/ton on the sheet.`, r.doc && r.doc.blocks[0].text);
    assert('…and a price in a cell cannot anchor a figure in the words (it is not printed)', dm.compose(turnOf(results, 'make it'), { format: 'xlsx', title: 'Bid',
      blocks: [{ type: 'paragraph', text: 'Rate 12.50 on the sheet.' }, { type: 'table', handle: 'q1' }] }, { plan: true }, LETTERHEAD, '2026-12-23').error === dm.MSG.figure('12.50'));
    assert('"$12,500" in the words is refused', dm.compose(turnOf(results, 'make it'), { format: 'docx', title: 'Bid',
      blocks: [{ type: 'paragraph', text: 'Bid total $12,500.' }] }, { plan: true }, LETTERHEAD, '2026-12-23').error === dm.MSG.dollar);
    // A dollar amount written inside a text cell (a description, a note).
    const orders = { dataset: 'purchase_orders', label: 'Orders', columns: [{ key: 'po', label: 'PO', type: 'text' },
      { key: 'description', label: 'Description', type: 'text' }, { key: 'qty', label: 'Qty', type: 'number' }, { key: 'total', label: 'Total', type: 'money' }],
    rows: [{ po: 'PO-0100', description: 'Stone base @ $18.50/ton, 400 tons', qty: 400, total: 7400 },
      { po: 'PO-0101', description: 'Fill at twelve dollars a load, quote 2,250.00 total, 25 \u20ac fee', qty: 10, total: 120 }],
    matchedRows: 2, query: { filters: [], limit: 40 } };
    const oResults = [{ handle: 'q1', dataset: 'purchase_orders', digest: orders, made: Object.assign(TICKETS_MADE(), { money: ['total'] }) }];
    const oMake = plan => dm.compose(turnOf(oResults, 'make a spreadsheet of the orders'), { format: 'csv', title: 'Orders',
      blocks: [{ type: 'table', handle: 'q1' }] }, { plan }, LETTERHEAD, '2026-12-23');
    const oPlan = oMake(true), oPlain = oMake(false);
    const planCsv = oPlan.doc ? dm.csv(oPlan.printed[0]).toString('utf8') : '';
    assert('a plan turn: a dollar amount inside a text cell is left out too, in the bytes; the quantity stays',
      planCsv && !/\$|18\.50|twelve dollars|2,250\.00|\u20ac/.test(planCsv) && planCsv.includes('Stone base @ [price left out]/ton, 400 tons')
        && /,400,\[price left out\]/.test(planCsv), planCsv);
    assert('…an ordinary turn prints the description as the page does', oPlain.doc && dm.csv(oPlain.printed[0]).toString('utf8').includes('Stone base @ $18.50/ton'));
    // A sign after the number, and a number with a size word or letter; a quantity or a length stays.
    const sized = Object.assign({}, orders, { rows: [
      { po: 'PO-0102', description: 'Quote 1,200$ for the load', qty: 1, total: 100 },
      { po: 'PO-0103', description: 'Budget 45k, contingency 1.2 million, add 3.5M', qty: 1, total: 100 },
      { po: 'PO-0104', description: 'Covers 50k sq ft at 2.5 mm, 45k tons', qty: 1, total: 100 }], matchedRows: 3 });
    const sMake = dm.compose(turnOf([{ handle: 'q1', dataset: 'purchase_orders', digest: sized, made: Object.assign(TICKETS_MADE(), { money: ['total'] }) }],
      'make a spreadsheet of the orders'), { format: 'csv', title: 'Orders', blocks: [{ type: 'table', handle: 'q1' }] }, { plan: true }, LETTERHEAD, '2026-12-23');
    const sCsv = sMake.doc ? dm.csv(sMake.printed[0]).toString('utf8') : '';
    assert('a plan turn: "1,200$" leaves no number before the mark', sCsv.includes('Quote [price left out] for the load') && !/1,200/.test(sCsv), sCsv || sMake.error);
    assert('…"45k", "1.2 million" and "3.5M" are left out', sCsv.includes('Budget [price left out], contingency [price left out], add [price left out]')
      && !/45k,|1\.2 million|3\.5M/.test(sCsv), sCsv || sMake.error);
    assert('…"50k sq ft", "2.5 mm" and "45k tons" stay', sCsv.includes('Covers 50k sq ft at 2.5 mm, 45k tons'), sCsv || sMake.error);
  }

  // ── 6. For outside ────────────────────────────────────────────────────────
  section('6. A document for someone outside the company');
  {
    const list = await query(user({ trucking: 'level3' }), { dataset: 'intercompany_billing', columns: ['date', 'source', 'customer_total', 'driver', 'haul_fee'] });
    const results = [entryOf(list)];
    const make = (message, extra) => dm.compose(turnOf(results, message), Object.assign({ format: 'docx', title: 'Hauls',
      blocks: [{ type: 'table', handle: 'q1' }] }, extra), SRC, LETTERHEAD, '2026-12-23');
    const flag = make('make a Word file of the hauls', { for_outside: true });
    const t = flag.doc && flag.doc.blocks[0];
    assert('the model\'s flag alone makes it outside', flag.doc && flag.doc.outside === true);
    assert('…every column with a held cell is left out whole; no level words, no "Not included" lines',
      t && J(t.columns.map(c => c.key)) === J(['date', 'source']) && t.notes.length === 0
        && !t.rows.some(row => row.some(c => c.text === dm.HELD_WORDS)), J(t && [t.columns, t.notes]));
    assert('…and the card is told what and why', t && t.leftOut.some(l => /^Customer charge \(not shown at your level on 1 row\)$/.test(l))
      && t.leftOut.some(l => /^Driver/.test(l)), J(t && t.leftOut));
    const txt = await textOf(dm.docx(flag.doc), 'docx');
    assert('…the file reads back without "Not shown at your level" or "Not included"', !/Not shown at your level|Not included/.test(txt), txt);
    assert('an RFQ is outside without the flag', make('make an RFQ', { kind: 'rfq' }).doc.outside === true);
    assert('a letter is outside without the flag', make('write it up', { kind: 'letter' }).doc.outside === true);
    assert('typed words naming an outside recipient make it outside ("for Acme Stone Co.")', make('make a list of the hauls for Acme Stone Co.', {}).doc.outside === true);
    assert('"for the supplier" too', make('make a list of the hauls for the supplier', {}).doc.outside === true);
    assert('a report for ourselves is not outside', make('make a list of the hauls for the office', { kind: 'report' }).doc.outside === false);
    for (const m of ['make a PDF of the hauls to send to Acme Stone', 'send Acme Stone Co. a PDF of the hauls', 'make a PDF I can email to Acme Stone',
      'make a spreadsheet of the tickets for Pinecrest Paving', 'Email the list to Northfield Builders']) {
      assert(`an outside recipient named: "${m}"`, dm.outsideWords(m) === true);
    }
    for (const m of ['make a PDF of the hauls for Turf', 'send me a PDF of the hauls', 'send the list to Kiewit Pinetree', 'email it to Dust Control',
      'make a PDF for Job 1001 Maple Park Fields', 'export the hauls for December']) {
      assert(`inside the company: "${m}"`, dm.outsideWords(m) === false);
    }
    // A grouping held on some entries, and a table with no column left.
    const byDriver = await query(user({ trucking: 'level3' }), { dataset: 'intercompany_billing', group_by: ['driver'], metrics: [{ fn: 'sum', field: 'hours' }] });
    const outKey = dm.compose(turnOf([entryOf(byDriver)], 'make a spreadsheet of hours by driver for Acme Stone Co.'), { format: 'xlsx', title: 'Hours by driver',
      blocks: [{ type: 'table', handle: 'q1' }] }, SRC, LETTERHEAD, '2026-12-23');
    assert('for outside, grouped by a field held on some entries: refused in words, no file', !outKey.doc && outKey.error === dm.MSG.outsideKey('Driver'), J(outKey));
    const empty = make('write a letter about the charges', { kind: 'letter', blocks: [{ type: 'paragraph', text: 'Charges for your entries.' },
      { type: 'table', handle: 'q1', columns: ['customer_total', 'driver', 'haul_fee'] }] });
    assert('for outside, every chosen column held somewhere: refused in words, never an empty table', !empty.doc && empty.error === dm.MSG.outsideEmpty, J(empty));
  }

  // ── 7. The limits and the sentences ───────────────────────────────────────
  section('7. The owner\'s limits, each a named constant');
  {
    const MB = 1024 * 1024;
    assert('50 drafts a day, 25 MB live, a PDF 4 MB, other files 5 MB, 24 hours, Chrome\'s start 15 s, 75 s left for a PDF',
      dm.DRAFTS_PER_DAY === 50 && dm.LIVE_MAX_BYTES === 25 * MB && dm.PDF_MAX_BYTES === 4 * MB && dm.FILE_MAX_BYTES === 5 * MB
        && dm.DRAFT_TTL_MS === 24 * 3600 * 1000 && dm.PDF_LAUNCH_MS === 15000 && dm.PDF_MIN_LEFT_MS === 75000 && dm.SWEEP_BATCH === 100 && dm.SWEEP_TIME_MS === 40000);
    assert('the refusals say it in plain words', dm.MSG.today === 'You have made 50 files today. Ask again tomorrow, or save the ones you need.'
      && dm.MSG.live === 'Your unsaved files come to 25 MB. Save or wait for older ones to clear (24 hours), then ask again.'
      && dm.MSG.pdfBig === 'The PDF would be over 4 MB. Narrow the question or ask for Excel instead.'
      && dm.MSG.time === 'The time for this question is nearly up: ask again to make the file.'
      && dm.MSG.pdfFail === 'The PDF could not be made right now. Ask for Word or Excel instead.');
  }

  // ── 8. Offering and the gate ──────────────────────────────────────────────
  section('8. make_document is offered only by the rules; the gate reads make words');
  {
    const names = (authz, renders, makeTurn) => tools.toolsFor(mctx.divisionScope(authz), null, authz, { renders, makeTurn }).map(t => t.name);
    const L3 = user({ turf: 'level3' });
    const all = ['query', 'library', 'browse', 'preview', 'open', 'action', 'files', 'multi', 'plans', 'compare'];
    assert('offered to a console that claims \'make\', in a turn that may make one, to a login with a library', names(L3, all.concat('make'), true).includes('make_document'));
    assert('not to a console that does not claim \'make\' (every console until F1)', !names(L3, all, true).includes('make_document'));
    assert('not in a turn that may not make one (a shared conversation, no turn id)', !names(L3, all.concat('make'), false).includes('make_document'));
    assert('not to a login with no library (field only)', !names(user({ timesheet: 'level1' }), all.concat('make'), true).includes('make_document'));
    assert('its step label is fixed, never the model\'s title', tools.stepLabel('make_document', { title: 'Secret plan' }) === 'Making the file');
    const def = dm.definition();
    assert('its input: format, title and blocks; a table names a handle, never a figure',
      def.name === 'make_document' && J(def.input_schema.required) === J(['format', 'title', 'blocks'])
        && !/"(?:value|figure|amount|rows)"/.test(J(def.input_schema.properties.blocks)), J(def.input_schema.required));

    const make = ['query', 'action', 'make'];
    const g = (message, renders, o = {}) => intent.gate(Object.assign({ message, renders, threadOwned: true, shared: false, needs: null, fileCount: 0 }, o));
    for (const m of ['make a PDF of last week\'s production', 'make a spreadsheet of last week\'s truck tickets', 'export the truck tickets to excel',
      'can you make a Word document of the hauls', 'make an RFQ for Job 1001 Maple Park Fields', 'make it a CSV']) {
      assert(`make words: "${m}"`, intent.readMake(m).make === true);
    }
    for (const m of ['create a folder called Permits in Job 1001 documents', 'show me last week\'s production', 'make a PO for this order',
      'create a custom report of hauls', 'how do I make a PDF', 'save the draft']) {
      assert(`not make words: "${m}"`, intent.readMake(m).make === false);
    }
    const sheet = 'make a spreadsheet of last week\'s truck tickets';
    // Without the claim the words read as before C: docs8 A's make help (no
    // purchase-order or family tool, and the make line: docs8 F1, a reload
    // lets them ask for the file).
    const noMake = g(sheet, ['query', 'action']);
    assert('a console without \'make\': "make a spreadsheet…" reads as before (A\'s make help, no tool)',
      noMake.makeHelp === true && noMake.po === false && !noMake.offer && !noMake.make, J(noMake));
    assert('a console with \'make\': it is a document, not a purchase order', g(sheet, make).po === false && g(sheet, make).make === true);
    assert('…and A\'s make help (F1: "reload the page" or "made in the console") is only for a widget without the claim', g(sheet, make).makeHelp === false, J(g(sheet, make)));
    assert('…"make a PO for this order" is still a purchase order', g('make a PO for Job 1001 Maple Park Fields', make).po === true);
    assert('…a shared conversation never reads make words', !g(sheet, make, { shared: true }).make);
    // Words that name a purchase order are a purchase-order request first.
    const caps = ['query', 'library', 'browse', 'preview', 'open', 'action', 'files', 'multi', 'plans', 'compare', 'make'];
    for (const m of ['make a PO from this PDF for Turf Job 1001 code 200', 'create a PO from this invoice and attach the document',
      'make a PO for the stone on this list', 'create a PO for Job 1001 from the bid list', 'create a PO for Job 1001 from the attached word document']) {
      assert(`a PO asked for with a file word: the purchase-order tools stay open, and it is not a document: "${m}"`,
        g(m, caps, { fileCount: 1 }).po === true && intent.readMake(m).make === false, J(g(m, caps, { fileCount: 1 })));
    }
    const both = g('add a delivery to PO-0120 and make a pdf', caps);
    assert('"add a delivery to PO-0120 and make a pdf": both, the order\'s tools and the document', both.po === true && both.make === true, J(both));
    for (const m of ['export the purchase orders to excel', 'make a PDF of the open POs']) {
      assert(`a document about orders is a document: "${m}"`, intent.readMake(m).make === true);
    }
    // docs9 F1: with 'make' claimed, "it" beside a file asked to be made is
    // still that file, never one attached earlier: no filing tool, and no
    // make line (this console makes it). A file named in the
    // filing words is still filed.
    const madeThenFiled = g('make a PDF of the open POs and attach it to PO-0118', caps, { hadFiles: true });
    assert('a console with \'make\': "make a PDF ... and attach it to PO-0118" with a file earlier offers no filing tool and no make-help line',
      madeThenFiled.make === true && madeThenFiled.files === false && madeThenFiled.makeHelp === false, J(madeThenFiled));
    const namedThenFiled = g('make a PDF of the open POs and attach gate-photo.png to PO-0118', caps, { hadFiles: true });
    assert('…but "... and attach gate-photo.png to PO-0118" names the earlier file: the filing tools', namedThenFiled.files === true, J(namedThenFiled));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
