#!/usr/bin/env node
'use strict';
/**
 * A job's invoices, dated: what was billed, and when.
 *
 * Run: node scripts/test-invoices.js
 *
 * A job that runs over the new year — Woodland Hills, worked November to
 * February — is billed in both years, and the office wants to see what was
 * invoiced in each against what was spent in each, not the whole bill in the
 * year the job finished. So a job's billing is a list of invoices, each with
 * a date (p.invoices: { id, date, amount, number, note }), keyed on the
 * project card under Contract & Financials. Invoiced to Date is their total.
 *
 * Checked here, on the code lifted from each division page:
 *
 *   - the helpers (Turf, Paving and Kiewit carry them word for word): a job
 *     keyed in before invoices were dated reads its one Invoiced to Date
 *     figure as a line with no date — its total stands, and it counts in no
 *     year until the office dates it; the lines, where a job has them, are
 *     what was billed, whatever an old figure says; totals to the cent; the
 *     first change writes the old figure out as a real line; Invoiced to Date
 *     follows the lines' total, so every reader of the old figure (Net
 *     Profit, Bonus Amount, the custom reports) still reads what was billed;
 *   - the project card's list (all three pages): its year-by-year table —
 *     invoiced by invoice date against cost by entry date — and its editing:
 *     a date, a number, an amount, a note changed in place, an invoice added
 *     and deleted, the old figure carried over, read-only without edit
 *     rights, a name or a note shown as text, never markup;
 *   - Home's Invoiced vs Cost figures (Turf and Paving, which have Cost
 *     Booked): every invoice in the period its own date falls in, a year's
 *     months, a quarter, a month, and the ones with no date in the No date
 *     row under All years and left out, named, of any year;
 *   - the jobs poll, on all three pages: it does not read the jobs back while
 *     a save of the page's own has not landed. Read back then, a job was
 *     drawn without the edit, and the next edit to it saved the stale copy
 *     over it — an invoice deleted came back.
 */

const fs   = require('fs');
const path = require('path');

const FILES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html'];
const HOME_FILES = ['tracker.html', 'paving.html'];
const read = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');

let passed = 0, failed = 0;
// Checks that wait on a promise run in order at the end.
const checksAsync = [];
function check(label, cond, detail) {
  let ok = false, why;
  try { ok = Boolean(cond()); } catch (e) { why = 'threw: ' + e.message; }
  if (ok) { passed++; console.log('  ✓ ' + label); return; }
  failed++;
  if (why === undefined && detail) { try { why = typeof detail === 'function' ? detail() : detail; } catch (e) { why = 'detail threw: ' + e.message; } }
  console.error('  ✗ ' + label + (why ? '  — ' + why : ''));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function extractFunction(src, name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
function extractConst(src, name) {
  const m = new RegExp(`const ${name}\\s*=`).exec(src);
  if (!m) throw new Error(`${name} not found`);
  const end = src.slice(m.index).search(/;[ \t]*\r?\n/);
  return src.slice(m.index, m.index + end + 1);
}
// The invoice block: from its heading to the project card it serves.
const invBlock = src => {
  const a = src.indexOf('/* ── Invoices: what a job billed, and when');
  const b = src.indexOf('function projectCardHTML(p) {');
  if (a < 0 || b < a) throw new Error('invoice block not found');
  return src.slice(a, b);
};

// The page's invoice code, over a stub of what it reads besides: `env` gives
// perm, the jobs, the DOM's elements by id, saveProject, uid and confirm.
function load(file, env = {}) {
  const src = read(file);
  const code = [invBlock(src), extractFunction(src, 'fmt'), extractFunction(src, '_dailySortDate'),
                extractFunction(src, 'escJs'), extractConst(src, '_cbEsc')].join('\n\n');
  const log = { saves: [], asked: [] };
  const els = env.els || {};
  let n = 0;
  const api = new Function('perm', 'projectsList', 'document', 'saveProject', 'uid', 'confirm', 'CSS', 'dailyRowCost', `
    const getProj = id => projectsList.find(p => p.id === id);
    ${code}
    return { INV_LEGACY_ID, _invAmount, _invCents, _invDate, _invLines, _invTotal, _invByYear, _invOwn, _invSync,
             _invMoney, _invTotalText, _invBlockHTML, _invYearsHTML, _invRender, _invRefresh, invSet, invAdd, invDel };`)(
    env.perm || { canEdit: true }, env.projects || [],
    { getElementById: id => els[id] || null },
    id => log.saves.push(id),
    () => 'new' + (++n),
    m => { log.asked.push(m); return env.confirm === undefined ? true : env.confirm; },
    { escape: s => String(s) },
    r => Number(r.cost) || 0);
  return Object.assign(api, { log, els });
}

// ── The helpers, on every page ──────────────────────────────────────────────
console.log('\n══════════ the helpers ══════════');
check('Turf, Paving and Kiewit carry the invoice block word for word',
  () => new Set(FILES.map(f => invBlock(read(f)))).size === 1,
  () => FILES.map(f => `${f}: ${invBlock(read(f)).length}`).join(', '));

for (const file of FILES) {
  console.log(`\n[${file}]`);
  const I = load(file);
  const legacy = { id: 'lg', invoiced: '164970.64' };
  check('a job keyed in before invoices were dated reads its figure as one line with no date',
    () => same(I._invLines(legacy), [{ id: 'invoiced-to-date', date: '', amount: '164970.64', number: '', note: '', legacy: true }]),
    () => JSON.stringify(I._invLines(legacy)));
  check('  its total stands', () => I._invTotal(legacy) === 164970.64);
  check('  and it is in no year', () => same(I._invByYear(legacy), { '': 164970.64 }));
  check('a job with no figure and no lines has billed nothing',
    () => same(I._invLines({}), []) && same(I._invLines({ invoiced: '' }), []) && same(I._invLines({ invoiced: '0' }), [])
      && I._invTotal({}) === 0);
  const wh = { id: 'wh', invoiced: '5000', invoices: [
    { id: 'a', date: '2025-12-15', amount: '3000.10', number: '1001' },
    { id: 'b', date: '2026-03-31', amount: '1999.90', number: '1002' },
    { id: 'c', date: '2026-04-30', amount: '-150', note: 'credit' },
    { id: 'd', date: '', amount: '' }] };
  check('a job\'s lines added up, to the cent, a credit taken off', () => I._invTotal(wh) === 4850, () => I._invTotal(wh));
  check('  by the year each is dated in', () => same(I._invByYear(wh), { 2025: 3000.1, 2026: 1849.9, '': 0 }), () => JSON.stringify(I._invByYear(wh)));
  check('  the lines are what was billed, whatever an old figure still says',
    () => I._invTotal({ ...wh, invoiced: '12' }) === 4850 && I._invTotal({ invoices: [], invoiced: '450' }) === 0);
  check('  floating-point dust does not reach the total', () => I._invTotal({ invoices: [{ amount: '0.1' }, { amount: '0.2' }] }) === 0.3);
  check('the lines read are copies: changing one changes nothing on the job',
    () => { const ls = I._invLines(wh); ls[0].amount = '1'; return wh.invoices[0].amount === '3000.10'; });
  check('a date is a calendar date or none',
    () => I._invDate({ date: '2025-12-15' }) === '2025-12-15' && I._invDate({ date: '2025-12-15T05:00:00Z' }) === '2025-12-15'
      && I._invDate({ date: '2025-13-01' }) === '' && I._invDate({ date: '12/15/2025' }) === '' && I._invDate({ date: '' }) === ''
      && I._invDate({}) === '' && I._invDate(null) === '');
  // 12/15/25 typed into a date box is year 0025 there: no date, so it is
  // flagged to be dated, not counted in a year 0025 and left out of 2025.
  check('a year before 1900 is no date — a two-digit year typed in a date box',
    () => I._invDate({ date: '0025-12-15' }) === '' && I._invDate({ date: '0202-12-15' }) === '' && I._invDate({ date: '1899-12-31' }) === ''
      && I._invDate({ date: '1900-01-01' }) === '1900-01-01' && I._invDate({ date: '2999-12-31' }) === '2999-12-31' && I._invDate({ date: '3025-01-01' }) === '');
  check('  and a line dated so counts in no year, under No date',
    () => same(I._invByYear({ invoices: [{ amount: '3000', date: '0025-12-15' }, { amount: '500', date: '2025-12-02' }] }), { '': 3000, '2025': 500 }),
    () => JSON.stringify(I._invByYear({ invoices: [{ amount: '3000', date: '0025-12-15' }, { amount: '500', date: '2025-12-02' }] })));
  check('an amount reads as every reader of Invoiced to Date reads it (parseFloat), 0 for none',
    () => I._invAmount('12500.5') === 12500.5 && I._invAmount('') === 0 && I._invAmount('abc') === 0 && I._invAmount(7) === 7);
  const own = { id: 'o', invoiced: '1800' };
  check('the first change writes the old figure out as a real line, its id kept, its mark dropped',
    () => { const l = I._invOwn(own); return same(l, [{ id: 'invoiced-to-date', date: '', amount: '1800', number: '', note: '' }]) && l === own.invoices; },
    () => JSON.stringify(own.invoices));
  check('  once', () => I._invOwn(own) === own.invoices && own.invoices.length === 1);
  check('  a job with nothing billed starts an empty list', () => { const p = {}; return same(I._invOwn(p), []) && Array.isArray(p.invoices); });
  check('Invoiced to Date follows the lines\' total', () => {
    const p = { invoices: [{ amount: '100.25' }, { amount: '50' }], invoiced: '9' };
    I._invSync(p);
    const a = p.invoiced;
    p.invoices = [];
    I._invSync(p);
    return a === '150.25' && p.invoiced === '';
  });
}

// ── The project card's year-by-year table ───────────────────────────────────
console.log('\n══════════ the project card: invoiced against cost, year by year ══════════');
const WOODLAND = () => ({
  id: 'wh', 'project-name': 'Woodland Hills', invoiced: '5000',
  invoices: [{ id: 'a', date: '2025-12-15', amount: '3000', number: '1001' },
             { id: 'b', date: '2026-03-31', amount: '2000', number: '1002' }],
  dailyRows: [{ date: '2025-11-12', cost: 500 }, { date: '2026-02-03', cost: 700 }, { date: '2026-02-04', cost: 300 }],
});
const text = h => h.replace(/<[^>]+>/g, ' ').replace(/&minus;/g, '−').replace(/\s+/g, ' ').trim();
const rowsOfTable = h => [...h.matchAll(/<tr[^>]*>([^]*?)<\/tr>/g)].map(m => text(m[1]));
for (const file of FILES) {
  console.log(`\n[${file}]`);
  // Level 3 and admin: the cost dated in each year beside what was billed.
  const I = load(file, { perm: { canEdit: true, canSeeJobCost: true } });
  const h = I._invYearsHTML(WOODLAND());
  check('newest year first: what was billed in it, what was spent in it, and the one less the other',
    () => same(rowsOfTable(h), ['Year Invoiced Cost Invoiced − Cost', '2026 $2,000.00 $1,000.00 $1,000.00',
                                '2025 $3,000.00 $500.00 $2,500.00', 'Total $5,000.00 $1,500.00 $3,500.00']),
    () => JSON.stringify(rowsOfTable(h)));
  check('  and says how each is dated', () => text(h).includes('Invoiced by the date on each invoice; cost by the date of each daily entry.'));
  const lg = { id: 'lg', invoiced: '1800', dailyRows: [{ date: '2026-05-05', cost: 1200 }, { date: '', cost: 40 }] };
  const hl = I._invYearsHTML(lg);
  check('the old figure is in a No date row, below the years, and the cost no entry dates beside it',
    () => same(rowsOfTable(hl), ['Year Invoiced Cost Invoiced − Cost', '2026 $0.00 $1,200.00 -$1,200.00',
                                 'No date $1,800.00 $40.00 —', 'Total $1,800.00 $1,240.00 $560.00']),
    () => JSON.stringify(rowsOfTable(hl)));
  check('  and the note asks for its date', () => text(hl).includes('$1,800.00 invoiced has no date, so it counts in no year: set the date it was billed.')
    && text(hl).includes('$40.00 of cost is on daily entries whose date cannot be read.'), () => text(hl));
  check('a job with no invoices shows no table', () => I._invYearsHTML({ id: 'x', dailyRows: [{ date: '2026-01-01', cost: 5 }] }) === '');
  // Below level 3 what a job costs is not shown: the years carry what was
  // billed in them, and nothing of the cost.
  const L2 = load(file, { perm: { canEdit: true, canSeeJobCost: false } });
  const h2 = L2._invYearsHTML(WOODLAND());
  check('below level 3: the years with what was billed in them, and no cost',
    () => same(rowsOfTable(h2), ['Year Invoiced', '2026 $2,000.00', '2025 $3,000.00', 'Total $5,000.00']),
    () => JSON.stringify(rowsOfTable(h2)));
  check('  and says how they are dated, without the cost', () => text(h2).includes('Invoiced by the date on each invoice.') && !/cost/i.test(text(h2)), () => text(h2));
  const hl2 = L2._invYearsHTML(lg);
  check('  the old figure in a No date row, and no cost of undated entries',
    () => same(rowsOfTable(hl2), ['Year Invoiced', 'No date $1,800.00', 'Total $1,800.00']) && !text(hl2).includes('$40.00')
      && !text(hl2).includes('1,200') && !/cost/i.test(text(hl2)), () => JSON.stringify(rowsOfTable(hl2)) + ' ' + text(hl2));
}

// ── The project card's list: editing ───────────────────────────────────────
console.log('\n══════════ the project card: the list ══════════');
const dom = id => ({
  [`inv-block-${id}`]: { innerHTML: '', querySelector: () => null },
  [`inv-total-${id}`]: { value: '' },
  [`inv-years-${id}`]: { innerHTML: '' },
});
const rowEl = () => {
  const cls = new Set();
  return { tr: { classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), has: c => cls.has(c) } },
           box() { const tr = this.tr; return { closest: () => tr }; } };
};
for (const file of FILES) {
  console.log(`\n[${file}]`);
  {
    const p = { id: 'lg', 'project-name': 'Legacy', invoiced: '1800', dailyRows: [] };
    const I = load(file, { projects: [p], els: dom('lg') });
    const html = I._invBlockHTML(p);
    check('the old figure shows as one row with no date, its note box saying where it came from',
      () => (html.match(/<tr data-inv=/g) || []).length === 1 && html.includes('<tr data-inv="invoiced-to-date" class="inv-undated">')
        && html.includes('value="1800"') && html.includes('placeholder="Carried over from Invoiced to Date"'), () => html);
    const r = rowEl();
    I.invSet('lg', 'invoiced-to-date', 'date', '2025-10-31', r.box());
    check('dating it writes it out as the job\'s first line, with that date', () => same(p.invoices, [{ id: 'invoiced-to-date', date: '2025-10-31', amount: '1800', number: '', note: '' }]),
      () => JSON.stringify(p.invoices));
    check('  saves the job, keeps Invoiced to Date, and marks the row dated', () => same(I.log.saves, ['lg']) && p.invoiced === '1800'
      && I.els['inv-total-lg'].value === '$1,800.00' && !r.tr.classList.has('inv-undated'));
    check('  the years under the list follow', () => text(I.els['inv-years-lg'].innerHTML).includes('2025 $1,800.00'), () => text(I.els['inv-years-lg'].innerHTML));
    I.invSet('lg', 'invoiced-to-date', 'amount', '1500', r.box());
    check('changing its amount moves Invoiced to Date', () => p.invoiced === '1500' && I.els['inv-total-lg'].value === '$1,500.00');
    const half = { ...r.box(), validity: { badInput: true } };
    I.invSet('lg', 'invoiced-to-date', 'amount', '', half);
    check('a number half typed (the box reads \'\' while it shows "1500.") is not taken for the amount',
      () => p.invoices[0].amount === '1500' && p.invoiced === '1500');
    I.invSet('lg', 'invoiced-to-date', 'date', 'not a date', r.box());
    check('a date that is not one is none', () => p.invoices[0].date === '' && r.tr.classList.has('inv-undated'));
    I.invSet('lg', 'invoiced-to-date', 'date', '2025-10-31', r.box());
    I.invSet('lg', 'invoiced-to-date', 'date', '0025-10-31', r.box());
    check('  nor is one with a two-digit year (0025): the line is left undated, and marked', () => p.invoices[0].date === '' && r.tr.classList.has('inv-undated'));
    // No min: with one, an arrow key in the box's empty year starts at it (1900),
    // a date that counts, not at this year (scripts/test-invoices-browser.js
    // presses it). A max of 9999 keeps the year to four digits.
    check('  the date box has no min — an arrow key in its empty year starts at this year — and a four-digit year',
      () => { const h = I._invBlockHTML(p); const box = (h.match(/<input type="date"[^>]*>/) || [''])[0];
              return /aria-label="Invoice date"/.test(box) && / max="9999-12-31"/.test(box) && !/ min=/.test(box); },
      () => (I._invBlockHTML(p).match(/<input type="date"[^>]*>/) || [''])[0]);
    I.invSet('lg', 'invoiced-to-date', 'id', 'x');
    I.invSet('lg', 'invoiced-to-date', 'legacy', true);
    check('only the date, number, amount and note are set from a box', () => p.invoices[0].id === 'invoiced-to-date' && !('legacy' in p.invoices[0]));
  }
  {
    const p = { id: 'wh', 'project-name': 'Woodland Hills', dailyRows: [] };
    const els = dom('wh');
    let focused = null;
    els['inv-block-wh'].querySelector = sel => (/data-inv="new1"/.test(sel) && /type="date"/.test(sel) ? { focus: () => { focused = sel; } } : null);
    const I = load(file, { projects: [p], els });
    check('a job with nothing billed says so', () => I._invBlockHTML(p).includes('No invoices yet.'));
    I.invAdd('wh');
    check('Add Invoice puts a blank line at the foot, saves the job and readies its date box',
      () => same(p.invoices, [{ id: 'new1', date: '', amount: '', number: '', note: '' }]) && same(I.log.saves, ['wh'])
        && els['inv-block-wh'].innerHTML.includes('<tr data-inv="new1" class="inv-undated">') && focused !== null, () => els['inv-block-wh'].innerHTML);
    I.invSet('wh', 'new1', 'amount', '3000');
    I.invSet('wh', 'new1', 'date', '2025-12-15');
    I.invSet('wh', 'new1', 'number', '1001');
    I.invAdd('wh');
    I.invSet('wh', 'new2', 'amount', '2000');
    I.invSet('wh', 'new2', 'date', '2026-03-31');
    check('two invoices, one a year: Invoiced to Date is both', () => p.invoiced === '5000' && els['inv-total-wh'].value === '$5,000.00');
    const asked = I.log.asked.length;
    const I2 = load(file, { projects: [p], els, confirm: false });
    I2.invDel('wh', 'new1');
    check('deleting an invoice with an amount asks first; No keeps it',
      () => I2.log.asked.length === 1 && /Delete the invoice 1001 for \$3,000\.00 dated 12\/15\/2025\?/.test(I2.log.asked[0]) && p.invoices.length === 2
        && asked === 0, () => JSON.stringify(I2.log.asked));
    I.invDel('wh', 'new1');
    check('  Yes takes it off, saves, and Invoiced to Date follows', () => p.invoices.length === 1 && p.invoices[0].id === 'new2'
      && p.invoiced === '2000' && I.log.saves.length > 0 && !els['inv-block-wh'].innerHTML.includes('data-inv="new1"'));
    I.invAdd('wh');
    const before = I.log.asked.length;
    I.invDel('wh', 'new3');
    check('  a blank line goes without asking', () => I.log.asked.length === before && p.invoices.length === 1);
    I.invSet('wh', 'gone', 'amount', '5');
    check('a box whose line is gone from the job draws the list as the job stands, and saves nothing',
      () => p.invoices.length === 1 && p.invoiced === '2000');
  }
  {
    const p = { id: 'ro', 'project-name': 'Read Only', invoiced: '700', dailyRows: [] };
    const I = load(file, { projects: [p], els: dom('ro'), perm: { canEdit: false } });
    const html = I._invBlockHTML(p);
    check('without edit rights the list is read-only: no Add, no delete, every box disabled',
      () => !html.includes('invAdd(') && !html.includes('invDel(') && !html.includes('invSet(')
        && (html.match(/<input /g) || []).length === (html.match(/ disabled>/g) || []).length, () => html);
    I.invSet('ro', 'invoiced-to-date', 'amount', '1');
    I.invAdd('ro');
    I.invDel('ro', 'invoiced-to-date');
    check('  and changes nothing if called', () => !('invoices' in p) && p.invoiced === '700' && I.log.saves.length === 0);
  }
  {
    const evil = '"><img src=x onerror=alert(1)>';
    const p = { id: "o'k", 'project-name': 'Evil', invoices: [{ id: "l'1", date: '2026-01-02', amount: '5', number: evil, note: evil }], dailyRows: [] };
    const I = load(file, { projects: [p] });
    const html = I._invBlockHTML(p);
    check('a number or a note is shown as text, never markup', () => !html.includes('<img') && html.includes('&quot;&gt;&lt;img'), () => html);
    check('  and an apostrophe in an id does not break the handlers', () => html.includes("invSet('o\\'k','l\\'1','amount',this.value,this)"), () => html.slice(0, 600));
  }
}

// ── Home: Invoiced vs Cost ──────────────────────────────────────────────────
console.log('\n══════════ Home: invoiced by period ══════════');
const HOME_FNS = ['projIsDone', '_homeStageOf', '_homePeriodMonths', '_homeMonthDate', '_homeMonthOf', '_homePeriodRow', '_homeInvoiceView'];
function homeLoad(file) {
  const src = read(file);
  const helpers = src.slice(src.indexOf('/* ── Invoices: what a job billed, and when'), src.indexOf('function _invTotalText('));
  const code = [helpers, extractConst(src, 'HOME_OWN_DATES'), ...HOME_FNS.map(n => extractFunction(src, n))].join('\n\n');
  return new Function('fmt', `${code}\n return { view: _homeInvoiceView };`)(n => Number(n).toFixed(2));
}
const HOME = [
  { id: 'wh', 'project-name': 'Woodland Hills', status: 'In Progress', invoices: [
    { id: 'a', date: '2025-12-15', amount: '3000' }, { id: 'b', date: '2026-03-31', amount: '2000' }] },
  { id: 'rt', 'project-name': 'Retention Only', status: 'Complete', invoices: [
    { id: 'c', date: '2025-07-01', amount: '900' }, { id: 'd', date: '2026-01-20', amount: '100' }] },
  { id: 'lg', 'project-name': 'Legacy Figure', status: 'Complete', invoiced: '1800' },
  // A line with no amount carries nothing: no row, no year.
  { id: 'bl', 'project-name': 'Blank Line', status: 'Awarded', invoices: [{ id: 'e', date: '2027-05-01', amount: '' }] },
  { id: 'bd', 'project-name': 'Bidding Job', status: 'Bidding', invoices: [{ id: 'f', date: '2026-03-02', amount: '250' }] },
];
// A view's rows as { row: amount }, in row order, so two are compared whatever order they were filled in.
const amounts = v => Object.fromEntries(Object.entries(v.rows).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, r]) => [k, r.amount]));
for (const file of HOME_FILES) {
  console.log(`\n[${file}]`);
  const H = homeLoad(file);
  const all = H.view(HOME, { year: '', part: '' });
  check('every year: each invoice in the year it is dated, the old figure in the No date row',
    () => same(amounts(all), { 2025: 3900, 2026: 2350, '': 1800 }) && all.totals.amount === 8050 && all.totals.jobs === 4
      && all.totals.invoices === 6, () => JSON.stringify(amounts(all)) + ' ' + JSON.stringify(all.totals));
  check('  a job billed over two years is in both, each with what it billed there',
    () => all.rows['2025'].list.find(j => j.id === 'wh').amount === 3000 && all.rows['2026'].list.find(j => j.id === 'wh').amount === 2000);
  check('  a line with no amount is in no row and no year', () => !Object.keys(all.rows).some(k => k.startsWith('2027')) && !all.years.includes('2027')
    && !all.totals.list.some(j => j.id === 'bl'));
  check('  the years invoices are dated in, for the year picker', () => same(all.years.slice().sort(), ['2025', '2026']));
  check('  each job\'s record names its stage now, Other for one in none',
    () => all.totals.list.find(j => j.id === 'rt').stage === 'done' && all.totals.list.find(j => j.id === 'wh').stage === 'ip'
      && all.totals.list.find(j => j.id === 'bd').stage === 'other');
  check('  and nothing is left out', () => all.noDateOut.invoices === 0);
  const y26 = H.view(HOME, { year: '2026', part: '' });
  check('2026: by month', () => same(amounts(y26), { '2026-01': 100, '2026-03': 2250 }) && y26.totals.amount === 2350,
    () => JSON.stringify(amounts(y26)));
  check('  the old figure, with no date, is left out and named',
    () => y26.noDateOut.amount === 1800 && y26.noDateOut.invoices === 1 && same(y26.noDateOut.jobs, [{ id: 'lg', name: 'Legacy Figure', amount: 1800 }]),
    () => JSON.stringify(y26.noDateOut));
  const q1 = H.view(HOME, { year: '2026', part: 'Q1' }), q2 = H.view(HOME, { year: '2026', part: 'Q2' });
  const mar = H.view(HOME, { year: '2026', part: '03' });
  check('Q1 2026 holds January and March; Q2 holds nothing; March alone its two invoices',
    () => same(amounts(q1), { '2026-01': 100, '2026-03': 2250 }) && same(amounts(q2), {}) && q2.totals.amount === 0
      && same(amounts(mar), { '2026-03': 2250 }) && mar.totals.jobs === 2, () => JSON.stringify([amounts(q1), amounts(q2), amounts(mar)]));
  check('  a part of a year still names what has no date', () => q2.noDateOut.amount === 1800);
  const y25 = H.view(HOME, { year: '2025', part: '' });
  check('2025: December\'s invoice on Woodland Hills, July\'s on Retention Only', () => same(amounts(y25), { '2025-07': 900, '2025-12': 3000 }));
}

// ── The jobs poll waits for a save of the page's own ────────────────────────
console.log('\n══════════ the jobs poll and a save not landed ══════════');
// One page's poll over a stub of its state: `tick()` runs a poll, and says
// what it did; the saves waiting are the state's, changed between ticks.
function pollHarness(file, state) {
  const src = read(file);
  return new Function('state', `
    let _lastIndexSig = null, _lastProjIndexTs = 1000, activeTab = 'info';
    const log = [];
    const projectsList = [{ id: 'a' }];
    const _saveProjTimers = state.timers, _biSavePending = state.lines, _bidSavesOut = state.out;
    let _projSavesOut = 0;
    const apiGet = async () => ({ ids: ['a'], _ts: state.ts });
    const _isEditing = () => false;
    const loadProjects = async () => { log.push('read the jobs'); _lastProjIndexTs = state.ts; return true; };
    const _homeRedrawData = () => {}, renderHomeTab = () => {}, _procRerender = () => {};
    const renderProjectInfoComputed = () => log.push('drawn');
    // The schedules' completion (Turf, Kiewit): read once for the jobs read.
    const _bidCsComplete = {};
    const _loadAllBidCsCompletion = async () => { projectsList.forEach(p => { _bidCsComplete[p.id] = new Set(); }); };
    ${extractFunction(src, '_indexSig')}
    ${extractFunction(src, '_projSavesPending')}
    ${extractFunction(src, '_pollProjects')}
    return {
      tick: async () => { log.length = 0; await _pollProjects(); return log.join(', '); },
      out: n => { _projSavesOut = n; },
    };`)(state);
}
for (const file of FILES) {
  checksAsync.push(async () => {
    console.log(`\n[${file}]`);
    const free = pollHarness(file, { timers: {}, lines: {}, out: {}, ts: 2000 });
    const r0 = await free.tick();
    check('with nothing waiting, an index moved by another page reads the jobs back and draws them', () => r0 === 'read the jobs, drawn', () => r0);
    const CASES = [
      ['a job\'s save waiting out its debounce', st => { st.timers.a = 1; }, st => { delete st.timers.a; }],
      ['a bid line\'s save waiting out its debounce', st => { st.lines.b1 = 'a'; }, st => { delete st.lines.b1; }],
      ['a job\'s save out to the server', (st, h) => { if (file === 'tracker.html') st.out.a = new Set([1]); else h.out(1); },
                                          (st, h) => { delete st.out.a; h.out(0); }],
    ];
    for (const [what, wait, land] of CASES) {
      const st = { timers: {}, lines: {}, out: {}, ts: 2000 };
      const h = pollHarness(file, st);
      wait(st, h);
      const r1 = await h.tick();
      check(`with ${what}, the poll leaves the jobs as they are`, () => r1 === '', () => r1);
      land(st, h);
      const r2 = await h.tick();
      check('  and once it has landed, the next tick reads them back', () => r2 === 'read the jobs, drawn', () => r2);
      const r3 = await h.tick();
      check('  once', () => r3 === '', () => r3);
    }
  });
}

(async () => {
  for (const c of checksAsync) await c();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
