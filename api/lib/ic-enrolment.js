'use strict';
/* Which Dust Control billing lines are intercompany money.
 *
 * A Dust Control line whose customer is a company enrolled for Dust Control
 * on the Intercompany page is billed to that company through Intercompany:
 * dust.html's three syncs send it to the intercompany billing list, and its
 * rates and totals are what the sending division bills the other company.
 * The owner's decision 9 makes intercompany money level 3 and admin only, so
 * below level 3 in Dust Control Mathis shows such a line without its rates,
 * totals or invoice figures, and says it is billed through Intercompany.
 *
 * A line counts as enrolled when either holds:
 *   - its customer's name matches a company on fct_intercompany_companies
 *     whose divisions include 'dust', trimmed and in lower case, the way
 *     dust.html matches it: Tracking by `company`, Other Billing by
 *     `customer`, EES Other by `name`, else `customer`;
 *   - an entry on fct_intercompany_billing_entries names it: source 'dust',
 *     'dust-other-billing' or 'dust-ees-other' with the line's id as its
 *     source_id. dust.html keeps such an entry when the company is taken off
 *     the list later ("never wipe history"), so the money it carries was
 *     still sent to Intercompany.
 *
 * Reads go through the caller's own reader (mathis-context readBlob), which
 * checks the caller's access; a list that could not be read is named, never
 * read as empty, so nothing is shown on a guess.
 */

const { IC_SOURCES, isDustSource } = require('./ic-sources');

const COMPANIES_KEY = 'fct_intercompany_companies';
const BILLING_KEY = 'fct_intercompany_billing_entries';

// Each Dust Control book, by the label Mathis gives it, and the source tag
// dust.html sends its lines under.
const BOOK_SOURCE = {
  'Tracking': IC_SOURCES.DUST_TRACKING,
  'Other Billing': IC_SOURCES.DUST_OTHER_BILLING,
  'EES Other': IC_SOURCES.DUST_EES_OTHER,
};

const nameKey = v => String(v == null ? '' : v).trim().toLowerCase();

/** The name one line of a book is matched to a company by, as dust.html's sync reads it. */
function lineName(book, row) {
  if (!row) return null;
  if (book === 'Tracking') return row.company;
  if (book === 'Other Billing') return row.customer;
  if (book === 'EES Other') return row.name || row.customer;
  return null;
}

/**
 * The enrolment, from the two lists as stored: `companyFor(book, row)` is
 * the name of the company a line is billed to through Intercompany, or null.
 */
function dustEnrolment(companies, entries) {
  // Later companies of the same name win, as dust.html's Map does.
  const enrolled = new Map();
  for (const c of Array.isArray(companies) ? companies : []) {
    if (!c || typeof c !== 'object') continue;
    const divisions = c.divisions || [];
    if (typeof divisions.includes !== 'function' || !divisions.includes('dust')) continue;
    const k = nameKey(c.name);
    if (k) enrolled.set(k, String(c.name).trim());
  }
  const sent = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== 'object' || !isDustSource(e.source)) continue;
    const id = e.source_id == null ? '' : String(e.source_id);
    if (!id) continue;
    sent.set(`${e.source}|${id}`, String(e.company_name == null ? '' : e.company_name).trim());
  }
  return {
    companyFor(book, row) {
      const byName = enrolled.get(nameKey(lineName(book, row)));
      if (byName) return byName;
      const source = BOOK_SOURCE[book];
      if (!source || !row || row.id == null || row.id === '') return null;
      const k = `${source}|${String(row.id)}`;
      if (!sent.has(k)) return null;
      return sent.get(k) || 'another company';
    },
  };
}

/**
 * Read both lists through `readBlob(c, key)` and build the enrolment.
 * { unread: [] , companyFor } when both were read; { unread: [what] } when
 * either could not be (an error, a refusal, or something that is not a
 * list), with no companyFor: the caller holds every line's figures.
 */
async function readDustEnrolment(c, readBlob) {
  const [co, bill] = await Promise.all([readBlob(c, COMPANIES_KEY), readBlob(c, BILLING_KEY)]);
  const list = r => (r && r.status === 'empty' ? [] : r && r.status === 'ok' && Array.isArray(r.value) ? r.value : null);
  const companies = list(co);
  const entries = list(bill);
  const unread = [];
  if (companies === null) unread.push('the intercompany company list');
  if (entries === null) unread.push('the intercompany billing list');
  if (unread.length) return { unread };
  return Object.assign({ unread }, dustEnrolment(companies, entries));
}

/** The words a held line carries in place of its money. */
const billedThrough = company => `billed to ${company} through Intercompany`;

module.exports = { COMPANIES_KEY, BILLING_KEY, BOOK_SOURCE, lineName, dustEnrolment, readDustEnrolment, billedThrough };
