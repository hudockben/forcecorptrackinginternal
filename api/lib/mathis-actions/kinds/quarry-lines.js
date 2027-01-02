'use strict';
/**
 * Sales Tracking lines (7B-3): the quarry office's own lines on the Quarry
 * page's Sales Tracking tab, changed from a Mathis card through the page's own
 * endpoint, in-process as the confirming login (never a second write path):
 *
 *   quarry.sale.create   POST /api/data/fct_quarry_sales { ops: [add...] }
 *                        up to ten lines on one card, all or nothing
 *   quarry.sale.edit     POST /api/data/fct_quarry_sales { ops: [set...] }
 *                        up to ten lines, each on the line as the card read
 *                        it (`expect`); a scale-house sale's cells other than
 *                        Price / Ton through the office's correction, POST
 *                        /api/quarry-sales-submissions?action=correct (PR
 *                        686), one sale a card
 *   quarry.sale.delete   POST /api/data/fct_quarry_sales { ops: [remove] }
 *                        one line, its day, customer and tons typed (red)
 *   quarry.sale.restore  POST /api/data/fct_quarry_sales { ops: [restore] }
 *                        an Undo only: the delete this card's Undo is of
 *                        (`of`, its rid), by the same login within 24 hours
 *
 * One card is one request under one rid (`mathis.<card>`): the endpoint
 * writes its lines in one compare-and-set, keeps its receipt
 * (quarry_sale_req) and answers a replay of the same rid from it, so a lost
 * answer confirmed again writes nothing twice. A card's Undo is one request
 * too, all or nothing (the owner's answer to OQ1).
 *
 * Who: as the page. Every Quarry level (1, 2, 3, admin) and a platform admin
 * may add, change and delete Sales Tracking lines; the list holds no pay
 * (Price / Ton is a sale price). A Quarry Sales-only login (its own drafts:
 * ./quarry-sales.js) and an Intercompany login are offered none of these.
 * Lines from elsewhere: a scale-house sale (qss-) takes Price / Ton here and
 * its other cells through the office's correction, and is removed with the
 * ✕ on the page (with its submission); payroll's lines (tsq-, tst-, tso-)
 * are changed in Payroll.
 *
 * A card shows every figure the page shows a line: the date, the pit, the
 * customer, the product, the tons, the price a ton, the net (tons x price),
 * the sales tax (the customer's rate on the quarry's customer list, by id
 * then by name, as the page's rowTaxRate), the total due, the payment and who
 * recorded it. Amber notes (warnings): a month whose royalties are locked or
 * a sales-tax period marked filed (a re-date: the month it leaves and the one
 * it goes to; an Undo works them out again), more tons than one load (200),
 * a price over $1,000 a ton, and a line that reads like one already there.
 */

const crypto = require('crypto');
const R = require('../resolve');
const policy = require('../policy');
const C = require('./common');
const TS = require('./timesheet').helpers;

const { txt } = C;
const { clean, lower, rowsOf, dayText, needsOut, said } = TS;
/** A day as the user gave it (timesheet's dayOf, in Sales Tracking's words). */
const dayOf = (b, raw) => { const d = TS.dayOf(b, raw); return d.error ? { error: d.error.replace('a day the Timesheet can file', 'a day Sales Tracking takes') } : d; };

const DIVISION = 'quarry';
const FAMILY = 'quarry-sales';
const RECORDS = 'quarry-sales-lines';
const KEY = 'fct_quarry_sales';
const LISTS_KEY = 'fct_quarry_lists';
const ROY_KEY = 'fct_quarry_royalty_periods';
const STX_KEY = 'fct_quarry_salestax_periods';
const DATA = 'data/[key]';
const FORM = 'quarry-sales-submissions';
// Required when a card is built or run, never at load (the handlers pull in
// the database driver, which a test swaps first).
const E = () => require('../../blob-entries');
const IS = () => require('../../injected-stores');
const QE = () => require('../../quarry-entries');
const LE = () => require('../../list-entries');
const STORE = () => IS().QUARRY_SALE;
const MAX = 10;   // QE.MATHIS_MAX_LINES: the owner's answer to OQ1
const MAX_TONS = 200;
const MAX_PRICE = 1000;

const FORM_PREFIX = 'qss-';
const PAYROLL_PREFIXES = ['tsq-', 'tst-', 'tso-'];
const isForm = id => String(id || '').startsWith(FORM_PREFIX);
const isPayroll = id => PAYROLL_PREFIXES.some(p => String(id || '').startsWith(p));
const WORDS = {
  payroll: 'This row comes from Payroll: change it there.',
  formRemove: 'This sale came from the Quarry Sales form: remove it with the \u2715 on the Sales Tracking tab, which takes the submission with it.',
  formAlone: 'A sale from the Quarry Sales form is corrected on a card of its own: ask for it by itself.',
  formTwo: 'A sale from the Quarry Sales form takes its Price / Ton and its other cells as two changes: ask for the price on one card and the rest on another.',
  formBlank: label => `${label} can't be left blank on a submitted sale.`,
};

// ── The tools ───────────────────────────────────────────────────────────────

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const NUM = description => ({ type: 'number', description });
const LINE_PROPS = {
  date: S(40, 'The day of the sale, as typed ("today", "12/16", "Tuesday"). Leave out when they gave none.'),
  pit: S(120, 'The pit or location, as the user named it.'),
  customer: S(120, 'The customer, as the user named them.'),
  product: S(120, 'The product, as the user named it.'),
  tons: NUM('The tons, as typed.'),
  price_per_ton: NUM('The price a ton, as typed.'),
  payment: S(20, 'How it was paid, as the user said it ("cash", "credit").'),
  recorded_by: S(120, 'Who recorded it, as the user named them. Leave out unless they named someone.'),
};
const CLEAR_KEYS = ['pit', 'customer', 'product', 'tons', 'price_per_ton', 'payment', 'recorded_by'];
const REF = {
  date: S(40, 'The line\'s day as the user gave it, to say which line. Leave out when they gave none.'),
  customer: S(120, 'The line\'s customer as the user named them, to say which line.'),
  product: S(120, 'The line\'s product as the user named it, to say which line.'),
  pit: S(120, 'The line\'s pit as the user named it, to say which line.'),
  tons: NUM('The line\'s tons as the user gave them, to say which line.'),
  line_id: S(80, 'The line\'s id from query_data, when the user\'s words fit more than one line and you read which one they mean.'),
  line: S(200, 'A choice\'s text from an earlier question about which line.'),
};

const TOOLS = [
  {
    name: 'propose_quarry_sale_line', kind: 'quarry.sale.create', family: FAMILY, verb: 'create', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare new lines on the Sales Tracking tab (up to 10 on one card, all saved or none): for each, the date, pit, customer, product, tons, price a ton, payment and who recorded it, only as the user gave them. The date is today unless they said another day. Not a sale draft on the user\'s own Quarry Sales form.',
    schema: () => ({ type: 'object', additionalProperties: false, required: ['lines'], properties: {
      lines: { type: 'array', minItems: 1, maxItems: MAX, description: 'One item a line, in the order the user gave them.',
        items: { type: 'object', additionalProperties: false, properties: LINE_PROPS } },
    } }),
  },
  {
    name: 'propose_quarry_sale_line_change', kind: 'quarry.sale.edit', family: FAMILY, verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare a change to a line on the Sales Tracking tab (or to up to 10 lines the user\'s words all fit, with all_matching), for the user to confirm. Say which line with its day, customer, product, pit or tons as the user gave them. A sale from the Quarry Sales form: its Price / Ton, or its other cells on a card of their own.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: Object.assign({}, REF, {
      all_matching: { type: 'boolean', description: 'True only when the user asked to change every line their words fit ("all of Tuesday\'s lines").' },
      set: { type: 'object', additionalProperties: false, properties: LINE_PROPS, description: 'Only the fields the user asked to change, to what they said.' },
      clear: { type: 'array', maxItems: CLEAR_KEYS.length, items: { type: 'string', enum: CLEAR_KEYS }, description: 'Fields the user asked to blank out.' },
    }) }),
  },
  {
    name: 'propose_quarry_sale_line_delete', kind: 'quarry.sale.delete', family: FAMILY, verb: 'delete', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare deleting ONE line on the Sales Tracking tab. The user must type the line\'s day, customer and tons (as the card shows them) to confirm. A sale from the Quarry Sales form is removed with the \u2715 on the page.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: REF }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const LEVELS = ['level1', 'level2', 'level3', 'admin'];
const no = reason => ({ ok: false, tier: 'none', reason });
/** The page's rule (the endpoint's too): Quarry access at any level, or a platform admin. */
function linePolicy(authz, division) {
  if (!authz) return no('Your access could not be verified.');
  if (division !== DIVISION) return no('Sales Tracking lines are kept on the Quarry page.');
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const t = policy.rowTier(authz, DIVISION);
  if (!LEVELS.includes(t)) return no('Sales Tracking lines are changed by a Quarry login.');
  return { ok: true, tier: t };
}
const lineTier = (authz, division) => { const p = linePolicy(authz, division || DIVISION); return p.ok ? p.tier : 'none'; };

// ── Reading ─────────────────────────────────────────────────────────────────

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const STAMP_KEYS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const bare = e => { const o = {}; for (const k of Object.keys(e || {})) if (!STAMP_KEYS.includes(k)) o[k] = e[k]; return o; };
/** A line as the endpoint's `expect` compares it: its fields, the server's stamps aside. */
const linePrint = e => E().printOf(STORE(), e || {}, 'admin');
const numOrNull = v => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const isoDay = v => (/^\d{4}-\d{2}-\d{2}$/.test(txt(v).slice(0, 10)) ? txt(v).slice(0, 10) : '');

/** The stored list with its version: { ok, version, list: [{ id, entry }] } (a line with no id is never offered). */
async function readLines(sql, co) {
  const { readVersioned } = require('../../job-version');
  const r = await readVersioned(sql, `${co}:${KEY}`);
  if (!r.exists) return { ok: true, version: null, list: [] };
  const got = E().listEntries(STORE(), r.value);
  if (!got.ok) return { ok: false };
  return { ok: true, version: r.version, list: got.list.filter(x => isObj(x.entry)).map(x => ({ id: x.id, entry: x.entry })) };
}
const lineById = (st, id) => st.list.find(x => x.id === String(id)) || null;

/** The quarry's lists (names and ids; a customer's tax flag and rate), read as the page reads them. Never a rate of pay. */
async function readLists(sql, co) {
  const r = rowsOf(await sql`SELECT value FROM app_data WHERE key = ${`${co}:${LISTS_KEY}`}`)[0];
  const v = r && isObj(r.value) ? r.value : {};
  const bucket = k => (Array.isArray(v[k]) ? v[k] : []).filter(it => isObj(it) && it.id != null && it.id !== '' && clean(it.name))
    .map(it => Object.assign({ id: String(it.id), name: clean(it.name) }, k === 'customer' ? { taxable: it.taxable === true, taxRate: it.taxRate } : {}));
  return { location: bucket('location'), employees: bucket('employees'), customer: bucket('customer'), product: bucket('product') };
}

/** The months whose royalties are locked and the sales-tax periods marked filed (the page's lockedAt). */
async function readLocks(sql, co) {
  const keys = [`${co}:${ROY_KEY}`, `${co}:${STX_KEY}`];
  const rows = rowsOf(await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys}::text[])`);
  const of = k => { const x = rows.find(r => r.key === k); return x && isObj(x.value) ? x.value : {}; };
  const locked = v => new Set(Object.keys(v).filter(k => isObj(v[k]) && v[k].lockedAt));
  return { roy: locked(of(keys[0])), stx: locked(of(keys[1])) };
}

/** A line's figures as the card shows them. */
function viewOf(e) {
  const x = e || {};
  return {
    id: txt(x.id), date: isoDay(x.date),
    locationId: txt(x.locationId), locationName: clean(x.locationName),
    employeeId: txt(x.employeeId), employeeName: clean(x.employeeName),
    customerId: txt(x.customerId), customerName: clean(x.customerName),
    productId: txt(x.productId), productName: clean(x.productName),
    tons: numOrNull(x.tons), pricePerTon: numOrNull(x.pricePerTon), payment: clean(x.payment),
  };
}

// The page's parseTaxRate and rowTaxRate (quarry.html).
function parseTaxRate(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 1000) / 1000;
}
function taxRateOf(lists, v) {
  const list = lists.customer;
  let item = null;
  if (v.customerId) item = list.find(it => it.id === String(v.customerId));
  if (!item && v.customerName) item = list.find(it => lower(it.name) === lower(v.customerName));
  if (!item || !item.taxable) return 0;
  const rate = parseTaxRate(item.taxRate);
  return rate === null ? 0 : rate;
}
function figures(lists, v) {
  const net = v.tons != null && v.pricePerTon != null ? v.tons * v.pricePerTon : null;
  const rate = taxRateOf(lists, v);
  const tax = net != null && rate ? net * rate / 100 : null;
  return { net, rate, tax, total: net != null ? net + (tax || 0) : null };
}

// ── Words ───────────────────────────────────────────────────────────────────

/**
 * Money as the Quarry page's formatMoney writes it (toLocaleString, en-US,
 * two places). R.money rounds the raw double (toFixed), which puts a figure
 * such as 15.635 a cent under the page's cell; a card and the page must read
 * the same for the same line.
 */
const money = n => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** A card's day in its title: the day, or "undated" for a line whose stored date is not one the page shows. */
const dayTitle = iso => (iso ? dayText(iso) : 'undated');
const mmdd = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); return m ? `${m[2]}/${m[3]}` : 'undated'; };
const tonsText = n => (n == null ? 'Blank' : `${R.qtyText(n)} t`);
const moneyText = n => (n == null ? 'Blank' : money(n));
/** A line as a choice or a card's record: "12/02 Sample Customer A · Sample Quarry Product · 22 t". */
const lineLabel = v => [`${mmdd(v.date)} ${v.customerName || 'no customer'}`, v.productName || null, v.tons != null ? `${R.qtyText(v.tons)} t` : null]
  .filter(Boolean).join(' \u00b7 ');
/** A delete's typed name: "12/02 Sample Customer A 22 t". */
const deleteTyped = v => C.typeable([mmdd(v.date), v.customerName || null, v.tons != null ? `${R.qtyText(v.tons)} t` : null].filter(Boolean).join(' '));
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = mk => { const m = /^(\d{4})-(\d{2})$/.exec(mk); return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : mk; };
const quarterOf = mk => `${mk.slice(0, 4)}-Q${Math.floor((Number(mk.slice(5, 7)) - 1) / 3) + 1}`;
const periodLabel = k => { const q = /^(\d{4})-Q([1-4])$/.exec(k); return q ? `Q${q[2]} ${q[1]}` : monthLabel(k); };

/** Why a line carries no sales tax, in the page's words. */
const noTaxWhy = (lists, w) => (w.customerName && !lists.customer.some(it => (w.customerId && it.id === w.customerId) || lower(it.name) === lower(w.customerName))
  ? 'not on the customer list' : 'no sales tax for this customer');

function lineRows(P, lists, v, before) {
  const f = figures(lists, v);
  const fb = before ? figures(lists, before) : null;
  const rows = [];
  const add = (key, label, text, was) => rows.push(P.row(key, label, text, before && was !== undefined && was !== text ? { before: was } : {}));
  const taxText = (x, w) => (x.net == null ? '\u2014' : x.rate ? `${money(x.tax)} (${R.qtyText(x.rate)}%)` : `\u2014 (${noTaxWhy(lists, w)})`);
  add('date', 'Date', v.date ? dayText(v.date) : 'Blank', before && (before.date ? dayText(before.date) : 'Blank'));
  add('pit', 'Pit', v.locationName || 'Blank', before && (before.locationName || 'Blank'));
  add('customer', 'Customer', v.customerName || 'Blank', before && (before.customerName || 'Blank'));
  add('product', 'Product', v.productName || 'Blank', before && (before.productName || 'Blank'));
  add('tons', 'Tons', tonsText(v.tons), before && tonsText(before.tons));
  add('price', 'Price / Ton', moneyText(v.pricePerTon), before && moneyText(before.pricePerTon));
  add('net', 'Net', f.net == null ? '\u2014' : money(f.net), fb && (fb.net == null ? '\u2014' : money(fb.net)));
  add('tax', 'Sales tax', taxText(f, v), fb && taxText(fb, before));
  add('total', 'Total due', f.total == null ? '\u2014' : money(f.total), fb && (fb.total == null ? '\u2014' : money(fb.total)));
  add('payment', 'Payment', v.payment || 'Blank', before && (before.payment || 'Blank'));
  add('recorded_by', 'Recorded by', v.employeeName || 'Blank', before && (before.employeeName || 'Blank'));
  return rows;
}

// ── A card of several lines (RS-5) ──────────────────────────────────────────
// Ten blocks of eleven rows ran to ten phone screens with no sum to check
// against a ticket book. So a card of several lines shows what every line
// shares once, one short row a line (what is its own, its tons, net, sales
// tax and total due), and the totals as the page's summary adds them.

const SHARED_KEYS = ['date', 'pit', 'customer', 'product', 'price', 'tax', 'payment', 'recorded_by'];
/** A line's sales-tax rate in words, the same for every line of one customer. */
const rateNote = (lists, v) => { const r = figures(lists, v).rate; return r ? `${R.qtyText(r)}% of the net` : `\u2014 (${noTaxWhy(lists, v)})`; };
/** What a line's short row says of a field it does not share with the others. */
const PART = {
  date: v => (v.date ? dayText(v.date) : 'no date'),
  pit: v => v.locationName || 'no pit',
  customer: v => v.customerName || 'no customer',
  product: v => v.productName || 'no product',
  price: v => (v.pricePerTon == null ? 'no price' : `${money(v.pricePerTon)} a ton`),
  payment: v => v.payment || 'no payment',
  recorded_by: v => (v.employeeName ? `recorded by ${v.employeeName}` : 'recorded by no one'),
};
/** One line in a row: its own fields, then tons, net, sales tax and total due. */
function shortLine(lists, v, own, taxShared) {
  const f = figures(lists, v);
  const parts = own.map(k => PART[k](v));
  parts.push(v.tons == null ? 'no tons' : tonsText(v.tons));
  parts.push(`Net ${f.net == null ? '\u2014' : money(f.net)}`);
  if (!taxShared) parts.push(f.net == null ? 'Sales tax \u2014' : f.rate ? `Sales tax ${money(f.tax)} (${R.qtyText(f.rate)}%)` : noTaxWhy(lists, v));
  else if (f.rate) parts.push(`Sales tax ${f.net == null ? '\u2014' : money(f.tax)}`);
  parts.push(`Total due ${f.total == null ? '\u2014' : money(f.total)}`);
  return parts.join(' \u00b7 ');
}
/** The page's summary (updateSalesSummary): tons, net sales, sales tax and total due of the lines. */
function sumsOf(lists, lines) {
  let tons = 0, net = 0, tax = 0;
  for (const v of lines) {
    const f = figures(lists, v);
    if (v.tons != null) tons += v.tons;
    if (f.net != null) net += f.net;
    if (f.tax != null) tax += f.tax;
  }
  return { tons, net, tax, total: net + tax };
}
/** Tons as the page's summary writes them (formatTons). */
const tonsTotal = n => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })} t`;
const manySummary = (lists, lines) => { const s = sumsOf(lists, lines); return `${lines.length} lines \u00b7 ${tonsTotal(s.tons)} \u00b7 Total due ${money(s.total)}`; };

function manyBlocks(P, lists, lines, befores, extra) {
  const per = lines.map((v, i) => lineRows(P, lists, v, befores ? befores[i] : null));
  const rowAt = (i, k) => per[i].find(r => r.key === k);
  const note = v => rateNote(lists, v);
  const isShared = k => (k === 'tax'
    ? lines.every(v => note(v) === note(lines[0])) && (!befores || befores.every(v => note(v) === note(befores[0])))
    : per.every((_, i) => rowAt(i, k).after === rowAt(0, k).after && rowAt(i, k).before === rowAt(0, k).before));
  const shared = SHARED_KEYS.filter(isShared);
  const own = SHARED_KEYS.filter(k => k !== 'tax' && !shared.includes(k));
  const taxShared = shared.includes('tax');
  const top = shared.map(k => {
    if (k !== 'tax') return rowAt(0, k);
    const a = note(lines[0]), b = befores ? note(befores[0]) : a;
    return P.row('tax', 'Sales tax', a, b !== a ? { before: b } : {});
  });
  if (extra) top.push(extra);
  const blocks = [];
  if (top.length) blocks.push({ heading: `All ${lines.length} lines`, rows: top });
  blocks.push({ heading: 'Each line', rows: lines.map((v, i) => {
    const a = shortLine(lists, v, own, taxShared);
    const b = befores ? shortLine(lists, befores[i], own, taxShared) : a;
    return P.row('line', `Line ${i + 1}`, a, b !== a ? { before: b } : {});
  }) });
  const s = sumsOf(lists, lines), sb = befores ? sumsOf(lists, befores) : s;
  const tr = (key, label, fmt, k) => { const a = fmt(s[k]), b = fmt(sb[k]); return P.row(key, label, a, b !== a ? { before: b } : {}); };
  blocks.push({ heading: 'Totals', rows: [
    tr('sum_tons', 'Tons', tonsTotal, 'tons'), tr('sum_net', 'Net', money, 'net'), tr('sum_tax', 'Sales tax', money, 'tax'), tr('sum_total', 'Total due', money, 'total'),
  ] });
  return blocks;
}

/** The amber notes on a set of lines' months (each line's day now and, on a re-date, the day it leaves). */
function periodNotes(locks, days) {
  const out = [];
  const months = [...new Set(days.filter(Boolean).map(d => d.slice(0, 7)))].sort();
  for (const mk of months) {
    if (locks.roy.has(mk)) out.push(`Royalties for ${monthLabel(mk)} are locked: this change is not in the figures locked for that month.`);
  }
  const periods = [...new Set(months.flatMap(mk => [mk, quarterOf(mk)]).filter(k => locks.stx.has(k)))].sort();
  for (const k of periods) out.push(`Sales tax for ${periodLabel(k)} is marked filed: this change is not in the return filed for that period.`);
  return out;
}
function figureNotes(v) {
  const out = [];
  if (v.tons != null && v.tons > MAX_TONS) out.push(`${R.qtyText(v.tons)} tons on ${lineLabel(v)} is more than one load (${MAX_TONS} t): check the figure.`);
  if (v.pricePerTon != null && v.pricePerTon > MAX_PRICE) out.push(`${money(v.pricePerTon)} a ton on ${lineLabel(v)} is more than ${money(MAX_PRICE)}: check the figure.`);
  return out;
}
const sameLine = (a, b) => a.date && a.date === b.date && a.customerName && lower(a.customerName) === lower(b.customerName)
  && ((a.productId && a.productId === b.productId) || lower(a.productName) === lower(b.productName)) && a.tons != null && a.tons === b.tons;
/** The stored lines that read like `v` (same day, customer, product and tons), other than those named. */
const dupsOf = (st, v, not) => st.list.filter(x => !not.has(x.id) && sameLine(viewOf(x.entry), v)).map(x => x.id).sort();

// ── What the user said ──────────────────────────────────────────────────────

const PICKS = [
  // [the tool's key, the line's id and name fields, the lists' bucket, the word, the form's keys]
  ['pit', 'locationId', 'locationName', 'location', 'pit', 'location_id', 'location_name'],
  ['customer', 'customerId', 'customerName', 'customer', 'customer', 'customer_id', 'customer_name'],
  ['product', 'productId', 'productName', 'product', 'product', 'product_id', 'product_name'],
  ['recorded_by', 'employeeId', 'employeeName', 'employees', 'employee', 'employee_id', 'employee_name'],
];
const PAY_WORDS = [['Cash', /\bcash\b/i], ['Credit', /\bcredit\b|\bcharge(?:d)?\b|\bon\s+account\b/i]];
const AS_TYPED_RE = /^(.*?)\s*\(as typed(?:, no list tax rate)?\)\s*$/i;
const asTypedLabel = (name, key) => `${name} (as typed${key === 'customer' ? ', no list tax rate' : ''})`;

/** A name on the quarry's lists: { id, name }, or the question with the closest names (and "as typed", where the line may take a name off the list). */
function pickName(b, lists, key, raw, { kind, asTyped }) {
  const P = C.preview();
  const pick = PICKS.find(p => p[0] === key);
  const list = lists[pick[3]];
  let text = clean(raw);
  const typedBack = AS_TYPED_RE.exec(text);
  if (typedBack) text = clean(typedBack[1]);
  // A name off the lists only once the user chose it as typed (the choice's words are in what they typed).
  if (asTyped && text && b.typed.some(t => R.norm(t) === R.norm(asTypedLabel(text, key)))) return { id: '', name: text.slice(0, 200) };
  const labels = C.uniqueLabels(list, x => x.name, x => x.id);
  const got = C.pickNamed(b, list, text, { names: x => [x.name], label: x => labels.get(x.id), what: pick[4], where: 'on the quarry\'s lists' });
  if (got.hit) return { id: got.hit.id, name: got.hit.name };
  if (text && !b.inTyped(text)) return { out: { error: `Use the user's own words for the ${pick[4]}: ${text.slice(0, 60)} is not in what they typed.` } };
  const words = new Set(R.tokens(text));
  const score = x => R.tokens(x.name).filter(w => words.has(w)).length;
  const near = (got.choices.length < list.length ? got.choices : list.slice().sort((x, y) => score(y) - score(x)))
    .slice(0, R.MAX_CHOICES - (asTyped && text ? 1 : 0)).map(x => labels.get(x.id));
  if (asTyped && text) near.push(asTypedLabel(text, key));
  return { out: needsOut(P, kind, DIVISION, key, got.question, near) };
}

/** `base` with the user's fields set and cleared: { view } or { out }. */
function applySet(b, lists, base, set, clear, { kind, form }) {
  const v = Object.assign({}, base);
  const s = Object.assign({}, set || {});
  for (const k of Object.keys(s)) if (s[k] == null || s[k] === '') delete s[k];
  if (s.date) {
    const d = dayOf(b, s.date);
    if (d.error) return { out: { error: d.error } };
    if (d.iso) v.date = d.iso;
  }
  for (const [k, idK, nameK] of PICKS) {
    if (!s[k]) continue;
    const r = pickName(b, lists, k, s[k], { kind, asTyped: !form });
    if (r.out) return r;
    v[idK] = r.id;
    v[nameK] = r.name;
  }
  for (const [k, field, what, min] of [['tons', 'tons', 'tons', 0], ['price_per_ton', 'pricePerTon', 'price a ton', -1]]) {
    if (s[k] == null) continue;
    const n = Number(s[k]);
    if (!Number.isFinite(n) || n <= min) return { out: { error: `The ${what} must be ${min < 0 ? 'zero or more' : 'more than zero'}.` } };
    if (!R.anchoredNumber(n, b.typed)) return { out: { error: `Use the user's own ${what}: ${s[k]} is not in what they typed.` } };
    v[field] = n;
  }
  if (s.payment) {
    const hit = PAY_WORDS.find(([, re]) => re.test(s.payment));
    if (!hit) return { out: { error: `"${clean(s.payment).slice(0, 20)}" is not a payment Sales Tracking takes (Cash or Credit).` } };
    if (!said(b, hit[1])) return { out: { error: `Use the user's own words for the payment: they did not say ${hit[0].toLowerCase()}.` } };
    v.payment = hit[0];
  }
  for (const k of Array.isArray(clear) ? clear : []) {
    const p = PICKS.find(x => x[0] === k);
    if (form) return { out: { error: WORDS.formBlank(k === 'recorded_by' ? 'Employee' : k === 'pit' ? 'Location' : k === 'price_per_ton' ? 'Price / Ton' : k[0].toUpperCase() + k.slice(1)) } };
    if (p) { v[p[1]] = ''; v[p[2]] = ''; } else if (k === 'tons') v.tons = null; else if (k === 'price_per_ton') v.pricePerTon = null; else if (k === 'payment') v.payment = '';
  }
  return { view: v };
}

// The line's fields as the endpoint takes them ('' for blank).
const FIELDS = ['date', 'locationId', 'locationName', 'employeeId', 'employeeName', 'customerId', 'customerName', 'productId', 'productName', 'tons', 'payment', 'pricePerTon'];
const fieldValue = (v, f) => (v[f] == null ? '' : v[f]);
const rowOfView = v => Object.fromEntries(FIELDS.map(f => [f, fieldValue(v, f)]));
const sameField = (a, b) => JSON.stringify(a == null ? '' : a) === JSON.stringify(b == null ? '' : b);
const differs = (f, now, want) => (f === 'tons' || f === 'pricePerTon' ? numOrNull(now) !== numOrNull(want) : !sameField(now, want));
/**
 * The fields `after` changes on a line as the card read it (`view`, its
 * viewOf), as a set op names them: exactly what the user's words change.
 * Never a diff against the stored values, which the view reads tidied (a
 * date only as YYYY-MM-DD, names trimmed): that would send, blank or trim
 * fields nobody named, and no Undo could put them back (F3).
 */
function changedFields(view, after) {
  const out = {};
  for (const f of FIELDS) {
    const want = fieldValue(after, f);
    if (differs(f, fieldValue(view, f), want)) out[f] = want;
  }
  return out;
}
/** An Undo's fields: the values `fields` names (as stored before, untidied) where the line as stored now reads otherwise. */
function storedChanges(entry, fields) {
  const out = {};
  for (const f of FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fields || {}, f)) continue;
    const want = fields[f] == null ? '' : fields[f];
    if (differs(f, entry[f] === undefined ? '' : entry[f], want)) out[f] = want;
  }
  return out;
}
// A scale-house sale's cells as the office's correction names them (form keys).
const FORM_OF = { date: 'work_date', locationId: 'location_id', locationName: 'location_name', employeeId: 'employee_id', employeeName: 'employee_name',
  customerId: 'customer_id', customerName: 'customer_name', productId: 'product_id', productName: 'product_name', tons: 'tons', payment: 'payment' };
function formSet(fields, after) {
  const set = {};
  for (const [f, v] of Object.entries(fields)) if (FORM_OF[f]) set[FORM_OF[f]] = v;
  // A pick goes with its pair, as the line now reads: the correction re-spells the name from the id.
  for (const [, idK, nameK, , , idF, nameF] of PICKS) {
    if (Object.prototype.hasOwnProperty.call(fields, idK) || Object.prototype.hasOwnProperty.call(fields, nameK)) {
      set[idF] = fieldValue(after, idK);
      set[nameF] = fieldValue(after, nameK);
    }
  }
  return set;
}

/** Which lines the user named: { lines } (one, or every match with all_matching), or { out }. */
function pickLines(b, st, input, { kind, many }) {
  const P = C.preview();
  const pool0 = st.list;
  const views = new Map(pool0.map(x => [x.id, viewOf(x.entry)]));
  const labels = C.uniqueLabels(pool0, x => lineLabel(views.get(x.id)), x => x.id);
  const lab = x => labels.get(x.id);
  const choice = clean(input && input.line);
  if (choice) {
    const hit = pool0.filter(x => R.norm(lab(x)) === R.norm(choice));
    if (hit.length === 1 && b.typed.some(t => R.norm(t) === R.norm(lab(hit[0])))) return { lines: hit };
  }
  let pool = pool0;
  let named = false;
  if (input && clean(input.date)) {
    const d = dayOf(b, input.date);
    if (d.error) return { out: { error: d.error } };
    if (d.iso) { pool = pool.filter(x => views.get(x.id).date === d.iso); named = true; }
  }
  for (const [k, field] of [['customer', 'customerName'], ['product', 'productName'], ['pit', 'locationName']]) {
    const w = clean(input && input[k]);
    if (!w) continue;
    if (!b.inTyped(w)) return { out: { error: `Use the user's own words for the ${k}: ${w.slice(0, 60)} is not in what they typed.` } };
    const words = R.tokens(w);
    pool = pool.filter(x => { const have = new Set(R.tokens(views.get(x.id)[field])); return words.every(t => have.has(t)); });
    named = true;
  }
  if (input && input.tons != null) {
    const n = Number(input.tons);
    if (!Number.isFinite(n) || !R.anchoredNumber(n, b.typed)) return { out: { error: `Use the user's own tons: ${input.tons} is not in what they typed.` } };
    pool = pool.filter(x => views.get(x.id).tons === n);
    named = true;
  }
  // An id read from query_data narrows the lines the user's words fit; it never picks one they did not name.
  const lid = clean(input && input.line_id);
  if (lid && named && pool.some(x => x.id === lid)) pool = pool.filter(x => x.id === lid);
  if (!named && !choice) return { out: needsOut(P, kind, DIVISION, 'line', 'Which line? Give its day and customer.', pool0.slice(-R.MAX_CHOICES).map(lab)) };
  if (many && pool.length > 1) {
    if (pool.length > MAX) return { out: { error: `Those words fit ${pool.length} lines: one card changes up to ${MAX}. Narrow it down (a day, a customer, a product).` } };
    return { lines: pool };
  }
  if (pool.length === 1) return { lines: pool };
  return { out: needsOut(P, kind, DIVISION, 'line', pool.length ? 'Which line?' : 'No line on Sales Tracking matches that. Which one?',
    (pool.length ? pool : pool0.slice(-R.MAX_CHOICES)).map(lab)) };
}

// ── Cards ───────────────────────────────────────────────────────────────────

const newLineId = () => `${Date.now()}-m${crypto.randomBytes(4).toString('hex')}`;
const call = body => ({ handler: DATA, method: 'POST', query: { key: KEY }, body });
/** A card's lines: one line field by field; several as manyBlocks lays them out. `extra`: a row said once for them all (a delete's Status). */
function shown(card, lines, lists, before, extra) {
  const P = C.preview();
  if (lines.length === 1) card.blocks.push({ heading: 'Line', rows: lineRows(P, lists, lines[0], before ? before[0] : null).concat(extra ? [extra] : []) });
  else card.blocks.push(...manyBlocks(P, lists, lines, before || null, extra || null));
}
const addedBy = (card, b) => card.notes.push(`Added by Mathis for ${b.username}.`);
const lockPrint = (locks, days) => periodNotes(locks, days);

async function buildCreate(b, input) {
  const kind = 'quarry.sale.create';
  const P = C.preview();
  const pol = linePolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const asked = Array.isArray(input && input.lines) ? input.lines.filter(isObj) : [];
  if (!asked.length) return { error: 'Say what to put on the line (the customer, the product, the tons...).' };
  if (asked.length > MAX) return { error: `One card adds up to ${MAX} lines. Ask for the rest on another card.` };
  const [lists, st, locks] = await Promise.all([readLists(b.sql, b.co), readLines(b.sql, b.co), readLocks(b.sql, b.co)]);
  if (!st.ok) return { error: 'Sales Tracking could not be read just now. Nothing was prepared.' };
  const views = [];
  for (const s of asked) {
    if (!Object.keys(s).some(k => k !== 'date' && s[k] != null && s[k] !== '')) return { error: 'Say what to put on each line (the customer, the product, the tons...).' };
    const r = applySet(b, lists, viewOf({ date: b.today }), s, [], { kind, form: false });
    if (!r.view) return r.out;
    views.push(r.view);
  }
  const taken = new Set(st.list.map(x => x.id));
  views.forEach(v => { let id = newLineId(); while (taken.has(id)) id = newLineId(); taken.add(id); v.id = id; });
  const ids = views.map(v => v.id);
  const dups = views.map(v => dupsOf(st, v, new Set()));
  const days = views.map(v => v.date);
  const title = views.length > 1 ? `${views.length} new Sales Tracking lines` : `New Sales Tracking line \u00b7 ${dayTitle(views[0].date)}`;
  const record = views.length > 1 ? `${views.length} lines \u00b7 ${[...new Set(views.map(v => mmdd(v.date)))].join(', ')}` : lineLabel(views[0]);
  const card = P.baseCard(b, { kind, division: DIVISION, title, record,
    summary: views.length > 1 ? manySummary(lists, views) : [views[0].productName || null, views[0].tons != null ? tonsText(views[0].tons) : null].filter(Boolean).join(' \u00b7 ') || null });
  shown(card, views, lists);
  addedBy(card, b);
  views.forEach((v, i) => {
    if (dups[i].length) card.warnings.push(`Sales Tracking already has a line like ${lineLabel(v)} (same day, customer, product and tons). This would be another one.`);
    if (views.some((w, j) => j < i && sameLine(w, v))) card.warnings.push(`${lineLabel(v)} is on this card twice.`);
    card.warnings.push(...figureNotes(v));
  });
  card.warnings.push(...periodNotes(locks, days));
  P.section(card, 'afterwards', 'Afterwards', [
    views.length > 1 ? `All ${views.length} lines are saved on Sales Tracking together, or none is` : 'Saved on Sales Tracking, as a line added on the page is',
    `Undo (for 24 hours, while ${views.length > 1 ? 'every line is' : 'the line is'} as this card left it) deletes ${views.length > 1 ? 'them all' : 'it'}, with the name typed`,
  ]);
  const body = { ops: views.map(v => ({ op: 'add', id: v.id, row: rowOfView(v) })) };
  return {
    kind, verb: 'create', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `lines:${ids.join(',')}`.slice(0, 900), basePrint: C.printOf({ dups, locks: lockPrint(locks, days) }),
      before: { dups }, after: { lines: views.map(rowOfView).map((r, i) => Object.assign({ id: ids[i] }, r)) },
      request: { call: call(body), lines: views.map(v => ({ op: 'add', id: v.id, after: Object.assign({ id: v.id }, rowOfView(v)) })) } }],
  };
}

async function buildEdit(b, input, preset) {
  const kind = 'quarry.sale.edit';
  const P = C.preview();
  const pol = linePolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const [lists, st, locks] = await Promise.all([readLists(b.sql, b.co), readLines(b.sql, b.co), readLocks(b.sql, b.co)]);
  if (!st.ok) return { error: 'Sales Tracking could not be read just now. Nothing was prepared.' };
  let picked, afters, sends = null;
  if (preset) {
    // An Undo: the fields put back on each line, on the line as it is now,
    // as they were stored (a name with its own spacing), not as a card reads them.
    picked = [];
    afters = [];
    sends = [];
    for (const p of preset.lines) {
      const x = lineById(st, p.id);
      if (!x) return { error: 'A line this change made is no longer on Sales Tracking, so it cannot be put back.' };
      const fields = storedChanges(x.entry, p.fields);
      if (fields.date && !isoDay(fields.date)) return { error: `The day ${lineLabel(viewOf(x.entry))} had before (${txt(fields.date).slice(0, 20)}) is not one Sales Tracking takes, so Undo cannot put it back. Ask for the change you want instead.` };
      picked.push(x);
      afters.push(viewOf(Object.assign({}, x.entry, fields)));
      sends.push(fields);
    }
  } else {
    const set = (input && input.set) || {};
    const clear = (input && input.clear) || [];
    if (!Object.keys(set).some(k => set[k] != null && set[k] !== '') && !clear.length) return { error: 'Say what to change on the line.' };
    const got = pickLines(b, st, input, { kind, many: Boolean(input && input.all_matching) });
    if (!got.lines) return got.out;
    picked = got.lines;
    const payroll = picked.find(x => isPayroll(x.id));
    if (payroll) return { refused: WORDS.payroll, kind, division: DIVISION };
    const priceOnly = Object.keys(set).every(k => k === 'price_per_ton' || set[k] == null || set[k] === '') && clear.every(k => k === 'price_per_ton');
    if (picked.some(x => isForm(x.id)) && !priceOnly) {
      if (picked.length > 1) return { refused: WORDS.formAlone, kind, division: DIVISION };
      if (set.price_per_ton != null || clear.includes('price_per_ton')) return { refused: WORDS.formTwo, kind, division: DIVISION };
    }
    afters = [];
    for (const x of picked) {
      const r = applySet(b, lists, viewOf(x.entry), set, clear, { kind, form: isForm(x.id) && !priceOnly });
      if (!r.view) return r.out;
      afters.push(r.view);
    }
  }
  // Lines that already read that way are left off the card.
  const keep = picked.map((x, i) => ({ x, after: afters[i], fields: sends ? sends[i] : changedFields(viewOf(x.entry), afters[i]) })).filter(o => Object.keys(o.fields).length);
  if (!keep.length) return { error: `${picked.length > 1 ? 'Those lines already read' : `${lineLabel(viewOf(picked[0].entry))} already reads`} that way. Nothing was prepared.` };
  const form = keep.length === 1 && isForm(keep[0].x.id) && Object.keys(keep[0].fields).some(f => f !== 'pricePerTon');
  if (keep.some(o => isForm(o.x.id) && Object.keys(o.fields).some(f => f !== 'pricePerTon')) && !form) return { refused: WORDS.formAlone, kind, division: DIVISION };
  const befores = keep.map(o => viewOf(o.x.entry));
  const views = keep.map(o => Object.assign({}, o.after, { id: o.x.id }));
  const days = befores.map(v => v.date).concat(views.map(v => v.date));
  const title = keep.length > 1 ? `Change ${keep.length} Sales Tracking lines` : `Change a Sales Tracking line \u00b7 ${dayTitle(befores[0].date)}`;
  const record = keep.length > 1 ? `${keep.length} lines \u00b7 ${[...new Set(befores.map(v => mmdd(v.date)))].join(', ')}` : lineLabel(befores[0]);
  const card = P.baseCard(b, { kind, division: DIVISION, title, record,
    summary: [...new Set(keep.flatMap(o => Object.keys(o.fields)).map(f => ({ date: 'Date', locationId: 'Pit', locationName: 'Pit', customerId: 'Customer',
      customerName: 'Customer', productId: 'Product', productName: 'Product', employeeId: 'Recorded by', employeeName: 'Recorded by', tons: 'Tons',
      pricePerTon: 'Price / Ton', payment: 'Payment' })[f]))].join(', ') });
  shown(card, views, lists, befores);
  keep.forEach((o, i) => {
    const not = new Set(keep.map(k => k.x.id));
    if (dupsOf(st, views[i], not).length) card.warnings.push(`Sales Tracking already has a line like ${lineLabel(views[i])} (same day, customer, product and tons).`);
    card.warnings.push(...figureNotes(views[i]));
  });
  card.warnings.push(...periodNotes(locks, days));
  if (form) card.notes.push('This sale came from the Quarry Sales form: the office\'s correction changes it in Sales Tracking and on the submission the scale house sees.');
  P.section(card, 'afterwards', 'Afterwards', [
    keep.length > 1 ? `All ${keep.length} lines are changed together, or none is` : 'Saved on Sales Tracking, as a change made on the page is',
    `Undo (for 24 hours, while ${keep.length > 1 ? 'every line is' : 'the line is'} as this card left it) puts back what ${keep.length > 1 ? 'they' : 'it'} read before`,
  ]);
  const lines = keep.map((o, i) => ({ op: 'set', id: o.x.id, before: bare(o.x.entry), fields: o.fields, after: rowOfView(views[i]) }));
  const basePrint = C.printOf({ lines: keep.map(o => [o.x.id, linePrint(o.x.entry)]), locks: lockPrint(locks, days) });
  let req;
  if (form) {
    const sub = require('../../quarry-sales-injected').submissionIdFromSalesRowId(keep[0].x.id);
    if (!sub) return { refused: WORDS.formAlone, kind, division: DIVISION };
    const set = formSet(keep[0].fields, views[0]);
    const blank = Object.entries(set).find(([k, v]) => !/_id$/.test(k) && (v === '' || v == null));
    if (blank) return { error: WORDS.formBlank({ work_date: 'Date', location_name: 'Location', employee_name: 'Employee', customer_name: 'Customer', product_name: 'Product', tons: 'Tons', payment: 'Payment' }[blank[0]] || blank[0]) };
    const chk = require('../../../quarry-sales-submissions').correctionOf({ set });
    if (chk.error) return { error: chk.error };
    req = { call: { handler: FORM, method: 'POST', query: { action: 'correct', id: String(sub) }, body: { set } }, form: true, lines };
  } else {
    req = { call: call({ ops: lines.map(l => ({ op: 'set', id: l.id, fields: l.fields, expect: l.before })) }), lines };
  }
  return {
    kind, verb: 'edit', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `lines:${keep.map(o => o.x.id).join(',')}`.slice(0, 900), basePrint,
      before: { lines: lines.map(l => ({ id: l.id, entry: l.before })) }, after: { lines: lines.map(l => Object.assign({ id: l.id }, l.after)) }, request: req }],
  };
}

async function buildDelete(b, input, preset) {
  const kind = 'quarry.sale.delete';
  const P = C.preview();
  const pol = linePolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const [lists, st, locks] = await Promise.all([readLists(b.sql, b.co), readLines(b.sql, b.co), readLocks(b.sql, b.co)]);
  if (!st.ok) return { error: 'Sales Tracking could not be read just now. Nothing was prepared.' };
  let picked;
  if (preset) {
    // An Undo of lines this card's change added or put back: all of them, as they are now.
    picked = [];
    for (const p of preset.lines) {
      const x = lineById(st, p.id);
      if (!x) return { error: 'A line this change made is no longer on Sales Tracking, so there is nothing to undo.' };
      picked.push(x);
    }
  } else {
    const got = pickLines(b, st, input, { kind, many: false });
    if (!got.lines) return got.out;
    picked = got.lines;
  }
  if (picked.some(x => isPayroll(x.id))) return { refused: WORDS.payroll, kind, division: DIVISION };
  if (picked.some(x => isForm(x.id))) return { refused: WORDS.formRemove, kind, division: DIVISION };
  const views = picked.map(x => viewOf(x.entry));
  const typed = views.length > 1 ? `${views.length} lines` : deleteTyped(views[0]);
  const title = views.length > 1 ? `Delete ${views.length} Sales Tracking lines` : `Delete a Sales Tracking line \u00b7 ${dayTitle(views[0].date)}`;
  const record = views.length > 1 ? `${views.length} lines \u00b7 ${[...new Set(views.map(v => mmdd(v.date)))].join(', ')}` : lineLabel(views[0]);
  const card = P.baseCard(b, { kind, division: DIVISION, title, record,
    summary: views.length > 1 ? manySummary(lists, views) : [views[0].productName || null, views[0].tons != null ? tonsText(views[0].tons) : null].filter(Boolean).join(' \u00b7 ') || null });
  shown(card, views, lists, null, P.row('status', 'Status', 'Deleted', { before: 'On Sales Tracking' }));
  card.warnings.push(...periodNotes(locks, views.map(v => v.date)));
  P.section(card, 'afterwards', 'Afterwards', [
    views.length > 1 ? `All ${views.length} lines are deleted from Sales Tracking together, or none is` : 'Deleted from Sales Tracking, as the page deletes a line',
    'Undo (for 24 hours) puts back exactly what was deleted',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const lines = picked.map(x => ({ op: 'remove', id: x.id, before: bare(x.entry) }));
  return {
    kind, verb: 'delete', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `lines:${picked.map(x => x.id).join(',')}`.slice(0, 900),
      basePrint: C.printOf({ lines: picked.map(x => [x.id, linePrint(x.entry)]) }), before: { lines: lines.map(l => ({ id: l.id, entry: l.before })) }, after: null,
      request: { call: call({ ops: lines.map(l => ({ op: 'remove', id: l.id, expect: l.before })) }), lines, confirmText: typed } }],
  };
}

/** An Undo of a delete: every line it took, from its tombstone, only while the tombstone is that delete's (`of`, its rid). */
async function buildRestore(b, g) {
  const kind = 'quarry.sale.restore';
  const P = C.preview();
  const pol = linePolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const [lists, locks] = await Promise.all([readLists(b.sql, b.co), readLocks(b.sql, b.co)]);
  const views = g.lines.map(l => viewOf(l.entry));
  const title = views.length > 1 ? `Put back ${views.length} Sales Tracking lines` : `Put back a Sales Tracking line \u00b7 ${dayTitle(views[0].date)}`;
  const record = views.length > 1 ? `${views.length} lines \u00b7 ${[...new Set(views.map(v => mmdd(v.date)))].join(', ')}` : lineLabel(views[0]);
  const card = P.baseCard(b, { kind, division: DIVISION, title, record, summary: 'put back as deleted' });
  shown(card, views, lists, null, P.row('status', 'Status', 'On Sales Tracking', { before: 'Deleted' }));
  card.warnings.push(...periodNotes(locks, views.map(v => v.date)));
  P.section(card, 'afterwards', 'Afterwards', ['Put back on Sales Tracking exactly as it was deleted']);
  const lines = g.lines.map(l => ({ op: 'restore', id: l.id, before: null, after: bare(l.entry) }));
  return {
    kind, verb: 'restore', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `lines:${lines.map(l => l.id).join(',')}`.slice(0, 900),
      basePrint: C.printOf({ tombs: g.lines.map(l => [l.id, linePrint(l.entry)]) }), before: { lines: g.lines }, after: { lines: lines.map(l => Object.assign({ id: l.id }, l.after)) },
      request: { call: call({ ops: lines.map(l => ({ op: 'restore', id: l.id, of: g.of })) }), lines, of: g.of } }],
  };
}

// ── Confirm ─────────────────────────────────────────────────────────────────

/** The rid of a card's request (11.3 item 10). */
function ridOf(row, item) {
  const req = (item && item.request) || {};
  if (typeof req.rid === 'string' && req.rid) return req.rid;
  return Number(item && item.seq) > 1 ? `mathis.${row.id}.item.${item.seq}` : `mathis.${row.id}`;
}
/** A receipt of this card's request, written by this login for exactly this request, or null. */
async function receiptOf(sql, row, item) {
  const r = await sql`
    SELECT snapshot, deleted_by, reason FROM record_tombstones
     WHERE company_code = ${row.company_code} AND kind = ${STORE().reqKind} AND scope = ${KEY} AND record_id = ${ridOf(row, item)}`;
  const rec = rowsOf(r)[0] || null;
  if (!rec || rec.deleted_by !== row.username) return null;
  const snap = isObj(rec.snapshot) ? rec.snapshot : {};
  if (snap.print !== undefined && snap.print !== null && snap.print !== LE().opsPrint([item.request.call.body])) return null;
  return rec;
}
async function tombOf(sql, co, id) {
  const r = await sql`
    SELECT snapshot, deleted_by, via, reason, deleted_at FROM record_tombstones
     WHERE company_code = ${co} AND kind = ${STORE().kind} AND scope = ${KEY} AND record_id = ${String(id)}`;
  return rowsOf(r)[0] || null;
}
const opOf = item => (item.request.lines[0] || {}).op;
const recName = row => txt(row && row.card && row.card.record) || 'The line';
const many = item => item.request.lines.length > 1;
const changedWhy = (row, item) => `${many(item) ? 'One of these lines' : recName(row)} changed since this card was made. Nothing was changed.`;

/** The endpoint's answer when it is not a success. */
function failOf(a, item) {
  const body = (a && a.body) || {};
  if (!a || !a.status || a.status >= 500) return { outcome: 'error', answer: a };
  if (a.status === 409 && body.error === 'Busy') return { outcome: 'error', answer: a, message: 'Someone else was saving Sales Tracking at that moment, so this was not saved. Confirm again.' };
  if (a.status === 409 && body.error === 'Gone') return many(item) ? { outcome: 'stale', answer: a, why: 'One of these lines was removed since this card was made. Nothing was changed.' } : { outcome: 'gone', answer: a };
  if (a.status === 409 && (body.error === 'Conflict' || body.error === 'Changed')) return { outcome: 'stale', answer: a };
  if (a.status === 404 && item.request.form) return { outcome: 'gone', answer: a };
  const at = Number.isInteger(body.at) && many(item) ? ` (line ${body.at + 1} of ${item.request.lines.length}; nothing was saved)` : '';
  return { outcome: 'refused', answer: a, message: `${txt(body.detail) || C.answerWords(body, 'The change was refused.')}${at}` };
}

function messageOf(item, n) {
  const lines = item.request.lines;
  const what = lines.length > 1 ? `${lines.length} lines` : lineLabel(viewOf(lines[0].after || lines[0].before));
  switch (opOf(item)) {
    case 'add': return `Added ${what} to Sales Tracking.`;
    case 'set': return `Changed ${what} on Sales Tracking.`;
    case 'remove': return `Deleted ${what} from Sales Tracking.`;
    case 'restore': return `Put back ${what} on Sales Tracking.`;
    default: return n || 'Done.';
  }
}
/** What a landed request left: its version, and each line's id and fields as written. */
function afterOf(item, answer, version) {
  const results = Array.isArray(answer && answer.results) ? answer.results : answer && answer.op ? [answer] : [];
  const lines = item.request.lines.map(l => {
    const r = results.find(x => isObj(x) && String(x.id) === l.id);
    const rowV = r && isObj(r.row) ? r.row : r && isObj(r.entry) ? bare(r.entry) : null;
    return Object.assign({ id: l.id }, l.op === 'remove' ? {} : rowV || l.after || {});
  });
  return { version: version || null, lines };
}
const afterPrintOf = (after, item) => C.printOf({ op: opOf(item), version: after.version, ids: after.lines.map(l => l.id) });

async function preflight(ctx, row, item) {
  const co = row.company_code;
  const req = item.request;
  if (req.form) {
    const st = await readLines(ctx.sql, co);
    if (!st.ok) return { error: 'Sales Tracking could not be read just now.', status: 503 };
    const l = req.lines[0];
    const x = lineById(st, l.id);
    if (!x) return { gone: true };
    if (C.printOf({ lines: [[l.id, linePrint(x.entry)]], locks: lockPrint(await readLocks(ctx.sql, co), [viewOf(l.before).date, viewOf(l.after).date]) }) !== item.base_print) {
      return { stale: true, why: changedWhy(row, item) };
    }
    return { ok: true, current: x.entry };
  }
  if (await receiptOf(ctx.sql, row, item)) return { ok: true, current: null, replay: true };
  const st = await readLines(ctx.sql, co);
  if (!st.ok) return { error: 'Sales Tracking could not be read just now.', status: 503 };
  const op = opOf(item);
  const locks = op === 'add' || op === 'set' ? await readLocks(ctx.sql, co) : null;
  if (op === 'add') {
    if (req.lines.some(l => lineById(st, l.id))) return { stale: true, why: 'Sales Tracking changed since this card was made (a line with its id is there). Nothing was changed.' };
    const views = req.lines.map(l => viewOf(l.after));
    const dups = views.map(v => dupsOf(st, v, new Set()));
    if (C.printOf({ dups, locks: lockPrint(locks, views.map(v => v.date)) }) !== item.base_print) {
      return { stale: true, why: 'Sales Tracking changed since this card was made (a line like one of these was added or removed, or a month was locked or filed). Nothing was changed.' };
    }
    return { ok: true, current: null };
  }
  if (op === 'restore') {
    if (req.lines.some(l => lineById(st, l.id))) return { stale: true, why: `${recName(row)} is back on Sales Tracking since this card was made. Nothing was changed.` };
    for (const l of req.lines) {
      const t = await tombOf(ctx.sql, co, l.id);
      if (!t || t.reason !== 'deleted' || linePrint(t.snapshot) !== linePrint(l.after)) return { stale: true, why: `${recName(row)} was put back or deleted again since this card was made. Nothing was changed.` };
    }
    return { ok: true, current: null };
  }
  const xs = req.lines.map(l => lineById(st, l.id));
  if (xs.some(x => !x)) return many(item) ? { stale: true, why: 'One of these lines was removed since this card was made. Nothing was changed.' } : { gone: true };
  const print = op === 'set'
    ? C.printOf({ lines: xs.map(x => [x.id, linePrint(x.entry)]), locks: lockPrint(locks, req.lines.map(l => viewOf(l.before).date).concat(req.lines.map(l => viewOf(l.after).date))) })
    : C.printOf({ lines: xs.map(x => [x.id, linePrint(x.entry)]) });
  if (print !== item.base_print) return { stale: true, why: changedWhy(row, item) };
  return { ok: true, current: xs.map(x => x.entry) };
}

async function run(ctx, row, item) {
  const req = item.request;
  if (req.form) {
    const l = req.lines[0];
    // The correction on the row as the card read it (a knob of Mathis's own:
    // stricter only), which also answers the row as written.
    const a = await C.runCall(ctx, req.call, { mathis: { expectRow: l.before } });
    const body = (a && a.body) || {};
    if (!(a.status === 200 && body.ok)) return failOf(a, item);
    const rowV = isObj(body.row) ? bare(body.row) : Object.assign({}, l.before, l.fields);
    const after = { version: body.version || null, lines: [Object.assign({ id: l.id }, rowV)] };
    return { outcome: 'landed', answer: a, after, afterPrint: linePrint(rowV), message: messageOf(item) };
  }
  const a = await C.runCall(ctx, req.call, { body: Object.assign({ rid: ridOf(row, item) }, req.call.body) });
  const body = (a && a.body) || {};
  if (!(a.status === 200 && body.ok)) return failOf(a, item);
  const after = afterOf(item, body, body.version);
  return { outcome: 'landed', answer: a, after, afterPrint: afterPrintOf(after, item), message: messageOf(item) };
}

/** Did an interrupted attempt land? Its receipt says so (a correction: the row reads as the card set it). */
async function landed(sql, row, item) {
  const req = item.request;
  if (req.form) {
    const st = await readLines(sql, row.company_code);
    const l = req.lines[0];
    const x = st.ok ? lineById(st, l.id) : null;
    if (!x || linePrint(x.entry) === linePrint(l.before)) return { landed: false };
    if (Object.keys(l.fields).some(f => (f === 'tons' ? numOrNull(x.entry[f]) !== numOrNull(l.fields[f]) : /Name$/.test(f) ? false : !sameField(x.entry[f], l.fields[f])))) return { landed: false };
    const rowV = bare(x.entry);
    return { landed: true, after: { version: x.entry._t || null, lines: [Object.assign({ id: l.id }, rowV)] }, afterPrint: linePrint(rowV), message: messageOf(item) };
  }
  const rec = await receiptOf(sql, row, item);
  if (!rec || rec.reason !== 'applied') return { landed: false };
  const snap = isObj(rec.snapshot) ? rec.snapshot : {};
  const after = afterOf(item, isObj(snap.answer) ? snap.answer : {}, snap.version);
  return { landed: true, after, afterPrint: afterPrintOf(after, item), message: messageOf(item) };
}

function goneMessage(row, item) {
  if (opOf(item) === 'remove') return `${recName(row)} was already deleted. Nothing more was changed.`;
  return `${recName(row)} is not on Sales Tracking any more: it was deleted since this card was made. Nothing was changed.`;
}

// ── Undo ────────────────────────────────────────────────────────────────────

function inverse(kind) {
  return { 'quarry.sale.create': 'quarry.sale.delete', 'quarry.sale.edit': 'quarry.sale.edit',
    'quarry.sale.delete': 'quarry.sale.restore', 'quarry.sale.restore': 'quarry.sale.delete' }[kind] || null;
}

async function undoCheck(ctx, row, item) {
  const co = row.company_code;
  const changed = `${many(item) ? 'One of these lines' : recName(row)} changed since, so Undo is no longer offered. Ask for the change you want instead.`;
  try {
    const st = await readLines(ctx.sql, co);
    if (!st.ok) return { reason: 'Sales Tracking could not be read just now.', status: 503 };
    const req = item.request;
    const after = item.after || {};
    if (req.form) {
      const x = lineById(st, req.lines[0].id);
      if (!x) return { reason: `${recName(row)} is not on Sales Tracking any more, so there is nothing to undo.` };
      if (linePrint(x.entry) !== item.after_print) return { reason: changed };
      return { ok: true, current: { lines: [{ id: x.id, fields: pick(req.lines[0].before, Object.keys(req.lines[0].fields)) }] } };
    }
    const op = opOf(item);
    if (op === 'remove') {
      if (req.lines.some(l => lineById(st, l.id))) return { reason: `${recName(row)} is on Sales Tracking again, so there is nothing to undo.` };
      for (const l of req.lines) {
        const t = await tombOf(ctx.sql, co, l.id);
        if (!t || t.reason !== 'deleted') return { reason: `${recName(row)} is no longer kept to be put back, so Undo is no longer offered.` };
        // This card's own delete: its login, through Mathis, of the line as the card removed it.
        if (t.via !== 'mathis' || t.deleted_by !== row.username || linePrint(t.snapshot) !== linePrint(l.before)) return { reason: changed };
      }
      return { ok: true, current: { lines: req.lines.map(l => ({ id: l.id, entry: l.before })), of: ridOf(row, item) } };
    }
    // add, set, restore: every line still as this card's write left it (its `_t` that write's version).
    const xs = req.lines.map(l => lineById(st, l.id));
    if (xs.some(x => !x)) return { reason: `${many(item) ? 'One of these lines is' : `${recName(row)} is`} not on Sales Tracking any more, so there is nothing to undo.` };
    if (!after.version || xs.some(x => !E().sameVersion(txt(x.entry._t), after.version))) return { reason: changed };
    if (op !== 'set') return { ok: true, current: { lines: xs.map(x => ({ id: x.id })) } };
    // A change's before-values: the endpoint's history note of that write, never figures from the card.
    const out = [];
    for (const l of req.lines) {
      const r = await ctx.sql`
        SELECT snapshot FROM record_tombstones
         WHERE company_code = ${co} AND kind = ${STORE().wasKind} AND scope = ${`${KEY}@${after.version}`} AND record_id = ${l.id}`;
      const note = rowsOf(r)[0];
      const before = note && isObj(note.snapshot) && isObj(note.snapshot.before) ? note.snapshot.before : null;
      if (!before) return { reason: 'What these lines read before is no longer kept, so Undo is no longer offered.' };
      out.push({ id: l.id, fields: Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v == null ? '' : v])) });
    }
    return { ok: true, current: { lines: out } };
  } catch (err) {
    return { reason: 'Sales Tracking could not be read just now.', status: 503 };
  }
}
const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o && o[k] !== undefined ? o[k] : '']));

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind);
  let out = null;
  if (inv === 'quarry.sale.delete') out = await buildDelete(b, null, { lines: check.current.lines });
  else if (inv === 'quarry.sale.edit') out = await buildEdit(b, null, { lines: check.current.lines });
  else if (inv === 'quarry.sale.restore') out = await buildRestore(b, check.current);
  if (!out || out.error || out.refused) return out || { error: 'An undo card could not be made.' };
  // A put-back (Retry undo) is the card's own request: its own rid.
  if (Array.isArray(out.items) && out.items.length === 1 && b.ctx.actionId === row.id) out.items[0].request.rid = `mathis.${row.id}.back.${item.seq}`;
  return out;
}

// ── The registry entries ────────────────────────────────────────────────────

// A card of several lines adds a row a line and the totals (manyBlocks).
const ROWS = ['date', 'pit', 'customer', 'product', 'tons', 'price', 'net', 'tax', 'total', 'payment', 'recorded_by', 'status',
  'line', 'sum_tons', 'sum_net', 'sum_tax', 'sum_total'];
const SEES = { rows: ROWS, sections: ['afterwards'] };
const FIELDS_SEEN = C.cardFields({ level1: SEES, level2: SEES, level3: SEES, admin: SEES, platform: SEES });

function spec(key, o) {
  return {
    key, family: FAMILY, records: RECORDS, verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: linePolicy, cardTier: lineTier, cardFields: FIELDS_SEEN,
    confirmText: o.danger ? (rec => (rec && (rec.date !== undefined || rec.customerName !== undefined) ? deleteTyped(viewOf(rec)) : 'LINE')) : null,
    preflight, run, landed, goneMessage,
    touched: (row, item, after) => {
      const lines = (after && Array.isArray(after.lines) ? after.lines : null) || (item && item.request && item.request.lines) || [];
      return { kind: RECORDS, divisions: [DIVISION], ids: lines.map(l => txt(l.id)).filter(Boolean) };
    },
    inverse: () => inverse(key),
    noUndoNote: () => 'No Undo for this change.',
    noUndoAtLevel: () => 'Undo is not available at your level now.',
    undoCheck, buildUndo,
    readerSees: (row, authz) => linePolicy(authz, row.division || DIVISION).ok,
  };
}

const KINDS = {
  'quarry.sale.create': spec('quarry.sale.create', { verb: 'create', tool: 'propose_quarry_sale_line' }),
  'quarry.sale.edit': spec('quarry.sale.edit', { verb: 'edit', tool: 'propose_quarry_sale_line_change' }),
  'quarry.sale.delete': spec('quarry.sale.delete', { verb: 'delete', danger: true, tool: 'propose_quarry_sale_line_delete' }),
  'quarry.sale.restore': spec('quarry.sale.restore', { verb: 'restore' }),
};

const BUILDERS = {
  propose_quarry_sale_line: buildCreate,
  propose_quarry_sale_line_change: buildEdit,
  propose_quarry_sale_line_delete: buildDelete,
};

module.exports = { DIVISION, RECORDS, TOOLS, KINDS, BUILDERS, linePolicy,
  _test: { viewOf, lineLabel, deleteTyped, figures, taxRateOf, periodNotes, ridOf, changedFields, formSet, inverse, MAX } };
