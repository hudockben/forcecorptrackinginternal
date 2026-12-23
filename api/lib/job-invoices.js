'use strict';
/**
 * A job's invoices, read the way its own page reads them.
 *
 * Every job page (tracker.html, paving.html, kiewit-pinetree.html and
 * kiewit-mansio.html, built from it) keeps what a job billed its owner on the
 * job itself: p.invoices, one line per invoice — { id, date, amount, number,
 * note }, a share of a combined invoice carrying `combo` — and, for a job
 * keyed in before there were lines, the one figure p['invoiced'] (Invoiced to
 * Date), which the pages read as one line with no date. The Project
 * Dashboard's card lists them, adds them up as Invoiced to Date and draws
 * them by year; Home sets them against each contract as Left to Bill.
 *
 * The readers below are the pages' own, word for word (the block after
 * "Invoices: what a job billed, and when" on each page), and so are the two
 * a change to the lines goes through (_invOwn, _invSync: Mathis's invoice
 * cards, kinds/invoices.js):
 * scripts/test-mathis-job-invoices.js lifts each one from all four pages and
 * checks these give the same answer, so the two cannot drift. Mathis reads a
 * job's invoices through these alone — never a second reading of them.
 *
 * One thing to keep in mind where an amount leaves here: the pages read it
 * with parseFloat, so '$12,500' is 0 to them (an amount box holds a plain
 * number). Mathis's data engine reads a string more kindly ('$' and ','
 * dropped), so whatever hands an amount on hands the number worked out here.
 */

// ── Word for word from the job pages ──────────────────────────────────────

const INV_LEGACY_ID = 'invoiced-to-date';

/** An amount as the boxes keep it, '12500.5', as a number: parseFloat, as
 *  every reader of Invoiced to Date takes it; 0 for none. */
function _invAmount(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/** To the cent, so a total of many lines is what they add up to on paper. */
function _invCents(v) { return Math.round(v * 100) / 100 + 0; }

/** A line's date, YYYY-MM-DD, or '' for none, or for one that is not a date.
 *  A year before 1900 is no date: 12/15/25 typed into a date box is year 0025
 *  there, and it put the invoice in a year 0025 — out of 2025, and not under
 *  No date either, where it is flagged to be dated. */
function _invDate(line) {
  const d = String((line && line.date) || '').trim().slice(0, 10);
  return /^(19|2\d)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(d) ? d : '';
}

/** The job's invoices, each a copy: its lines, or for a job with none yet,
 *  its Invoiced to Date figure as one line with no date (`legacy`). */
function _invLines(p) {
  if (!p) return [];
  if (Array.isArray(p.invoices)) return p.invoices.filter(l => l && typeof l === 'object').map(l => ({ ...l }));
  const v = String(p['invoiced'] == null ? '' : p['invoiced']).trim();
  return _invAmount(v) ? [{ id: INV_LEGACY_ID, date: '', amount: v, number: '', note: '', legacy: true }] : [];
}

/** What the job has billed: its invoices added up, to the cent. */
function _invTotal(p) {
  return _invCents(_invLines(p).reduce((s, l) => s + _invAmount(l.amount), 0));
}

/** What the job billed by the year its invoices are dated in, { 'YYYY':
 *  amount }, with '' for the invoices that have no date. */
function _invByYear(p) {
  const out = {};
  _invLines(p).forEach(l => {
    const y = _invDate(l).slice(0, 4);
    out[y] = (out[y] || 0) + _invAmount(l.amount);
  });
  Object.keys(out).forEach(y => { out[y] = _invCents(out[y]); });
  return out;
}

/** The job's own list of invoices, to change. A job with none yet takes its
 *  Invoiced to Date figure in as the first line, with no date. */
function _invOwn(p) {
  if (!Array.isArray(p.invoices)) p.invoices = _invLines(p).map(({ legacy, ...l }) => l);
  return p.invoices;
}

/** After a change to the lines: Invoiced to Date follows their total. */
function _invSync(p) {
  const t = _invTotal(p);
  p['invoiced'] = t ? String(t) : '';
}

// ── Home's per-job billing ────────────────────────────────────────────────

/**
 * What is left to bill on one job, and what it billed over its contract, as
 * Home's stage cards work them job by job (tracker.html and paving.html
 * leftToBill and overBilled, per job: the cell of a job's row): each contract
 * less all its job has invoiced to date, whatever the dates. A job with no
 * contract on file bills against nothing, so both are unknown (null) — never
 * $0 left to bill.
 */
function billing(contract, invoiced) {
  const whole = Number(contract) || 0;
  if (!whole) return { leftToBill: null, overContract: null };
  const inv = Number(invoiced) || 0;
  return { leftToBill: Math.max(0, whole - inv), overContract: Math.max(0, inv - whole) };
}

// ── For Mathis ────────────────────────────────────────────────────────────

/** A stored amount as the page reads it, or null where the box holds no
 *  number (blank, or text the page reads as 0): its box shows nothing. */
function amountOrNull(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/** The job's Retention % as typed on its card: a percent, or null for none. */
function retentionOf(p) {
  const n = parseFloat(p && p.retention);
  return Number.isFinite(n) ? n : null;
}

/**
 * The job's invoices as rows: one per line of the card's Invoices list, in
 * its order. `date` is null for none (the No date group); `amount` the
 * number the page counts, null where the box holds none; `combined` a share
 * of a combined invoice; `carriedOver` the old Invoiced to Date figure read
 * as one line.
 */
function invoiceRows(p) {
  return _invLines(p).map(l => ({
    date: _invDate(l) || null,
    invoice_number: String(l.number == null ? '' : l.number).trim() || null,
    amount: amountOrNull(l.amount),
    note: String(l.note == null ? '' : l.note).trim() || null,
    combined: !!(l.combo && typeof l.combo === 'object'),
    carried_over: !!l.legacy,
  }));
}

module.exports = {
  INV_LEGACY_ID,
  _invAmount,
  _invCents,
  _invDate,
  _invLines,
  _invTotal,
  _invByYear,
  _invOwn,
  _invSync,
  billing,
  amountOrNull,
  retentionOf,
  invoiceRows,
};
