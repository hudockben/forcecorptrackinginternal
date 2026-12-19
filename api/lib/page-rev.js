'use strict';
/**
 * Which build of a job page a request came from, and what an out-of-date one
 * may still do.
 *
 * A browser tab keeps running the page it loaded until someone reloads it,
 * and tabs are left open for days — on an office PC, on a laptop that sleeps
 * and wakes. Fixing the page does nothing for those tabs: they go on running
 * the code that was fixed. In December 2026 Turf's Home figures swung from
 * one look to the next, and contract amounts, bid lines and invoices the
 * team had entered read zero again, as older copies of the jobs would. The
 * stored data was not there to inspect, so what saved them is not known.
 * What was reproduced, against the server as it then stood, is three ways a
 * page saves its own, older copy of every job over the stored one. One was
 * in the pages as they then were and is fixed in them: a load that put a job
 * back on the list posted every job's embedded daily rows again and saved
 * each of those jobs from its own copy. The other two are in pages from
 * before earlier fixes, which only a tab left open still runs:
 *
 *   - a page from before the "never save from a failed read" fix took one
 *     failed read of the job index for "no index", and saved its own copy of
 *     every job — this browser's, or the old single list's — over the stored
 *     records;
 *   - a page from before the archive took an archived job for one that had
 *     dropped off the index, put it back, and with it saved every job again
 *     from its own copy — on every reload, about once a minute — so a bid
 *     line a colleague saved in between was gone.
 *
 * The server took all of it: a job's save said nothing of how old the page
 * sending it was. So each job page now says which build it is, on every
 * request (the X-FCT-Page-Rev header, which the page adds to all its API
 * calls), and the server holds an out-of-date page to this:
 *
 *   - it cannot save a job: its record (whole, or a partial update), or one
 *     of its bid lines. Refused, answered 409 with a line the page shows:
 *     reload, then make the change again (a bid line from a page that names
 *     no build is answered 404 instead, which is what has such a page show
 *     that line: see refuseOldBidLine);
 *   - nor delete what goes with one: a whole job's daily entries, documents
 *     and Procurement rows, or a sub code's entries across the jobs. Each is
 *     half of a change whose other half — the job's record, its bid lines —
 *     it cannot save: the entries went and the job stayed;
 *   - its save of the job index moves the index's stamp and nothing else, so
 *     the other pages still read again after it — the list of jobs is the
 *     stored one's (it writes the index on every daily entry, and a list read
 *     before a colleague made a job took that job off everyone's);
 *   - nor does it change the list of jobs some other way, none of which a
 *     page has used in a long while: a partial update of the index, a save of
 *     the old single list (a job on it with no record of its own is still
 *     put back as a job by the pages), or of the jobs table (/api/projects);
 *   - nor add a daily entry to a job that has no record. A job it made was
 *     refused, so its entries would be kept under a job no page lists
 *     (refuseOldEntry);
 *   - it is not shown what it would act on wrongly: an archived job reads as
 *     deleted and is not listed among the stored jobs, and the old single
 *     list reads as empty — the first it would put back as a job, the second
 *     it would save over the stored records (oldJobPage, by the Referer: the
 *     other pages that read these are answered as before).
 *
 * Daily entries are otherwise left alone: an out-of-date page still adds,
 * changes and deletes them, one at a time or a day's worth at once.
 *
 * Every refusal is logged ("[old-page] refused ..."): what the tab tried,
 * the account it is signed in as, and the browser it runs in. Nobody can be
 * asked to reload every device, so the log is how the tabs still on an old
 * build are found: the few accounts it names, and which of a person's
 * devices. One account refused a save of every job within the same moment is
 * a tab that was saving its old copies.
 *
 * MIN_PAGE_REV is the oldest build the server takes job saves from. Raise it,
 * and the FCT_PAGE_REV of tracker.html, paving.html and kiewit-pinetree.html
 * with it (kiewit-mansio.html is built from kiewit-pinetree.html, so it follows:
 * scripts/build-kiewit-mansio.js), whenever a release fixes something an open
 * tab would otherwise go on doing to stored jobs. A page that sends no build is
 * older than any.
 *
 * Build 3 (December 2026): the job pages draw what a job costs at level 3 and
 * admin only, a level 1 reads the Schedule without changing it, and a Turf
 * level 2 edits the bid without its prices. A tab from before still offers a
 * level 2 the price box (every price it typed would be refused now:
 * api/lib/job-money-keep.js), and a level 1 or a salesman Mark Complete and
 * the Projection Planner; at its next job save it is told to reload.
 *
 * Build 4 (December 2026): below level 3 the job pages draw from what the
 * server sends that level, where it holds job money back (a bid line's
 * "priced" mark and percent-complete weight, a Daily Tracking row's "no
 * price" flags), and send none of it: no rate or price with a Daily Tracking
 * row (each says costFree, and the server prices it), no price in the
 * browser's copy of the jobs, no read of the inventory or the Scale of
 * Economy entries. A tab of build 3 below level 3 would read the bid lines
 * as unpriced once the prices are no longer sent, and offer to delete or
 * re-code a priced one: so below level 3 the server takes job saves from
 * build 4 on. Admin and level 3 are not asked to reload: build 4 is build 3
 * for them, and their saves from build 3 are taken as before
 * (MIN_PAGE_REV_PRICING).
 *
 * The job index, read (GET), carries the build this server asks of the
 * caller in the X-FCT-Min-Page-Rev header (minPageRevFor): a page from build
 * 3 on that finds itself older says so in a banner, without waiting for a
 * save to be refused. Advisory: it blocks nothing, and a tab from before
 * build 3 does not read it.
 */

const { mayPriceBid } = require('./auth');

// The oldest build the server takes job saves from, at every level: the build
// every caller is current at (Mathis sends it as its own: mathis-actions/invoke.js).
const MIN_PAGE_REV = 4;
// The oldest build taken from a caller who may set job money in the division
// (admin and level 3: auth.js mayPriceBid). A later raise that concerns every
// level raises both.
const MIN_PAGE_REV_PRICING = 3;

// The job pages, by file name, and the division each keeps the jobs of.
const JOB_PAGES = {
  'tracker.html': 'turf',
  'paving.html': 'paving',
  'kiewit-pinetree.html': 'kiewit',
  'kiewit-mansio.html': 'mansio',
};

function header(req, name) {
  const h = (req && req.headers) || {};
  const v = h[name] !== undefined ? h[name] : h[name.toLowerCase()];
  return Array.isArray(v) ? String(v[0] || '') : String(v == null ? '' : v);
}

/**
 * The build the page named, a whole number; 0 where it named none. A header
 * sent twice reaches a handler as one value, "1, 1": the oldest build it
 * names then, and none where a part of it is not a build.
 */
function pageRev(req) {
  const v = ((req && req.headers) || {})['x-fct-page-rev'];
  const named = (Array.isArray(v) ? v.join(',') : String(v == null ? '' : v)).split(',').map(s => s.trim());
  return named.every(s => /^\d{1,9}$/.test(s)) ? Math.min(...named.map(Number)) : 0;
}

/**
 * The oldest build the server takes job saves from this caller in this
 * division: MIN_PAGE_REV_PRICING from one who may set job money there,
 * MIN_PAGE_REV from anyone else (and wherever the caller or the division is
 * not named).
 */
function minPageRevFor(payload, division) {
  return payload && division && mayPriceBid(payload, division) ? MIN_PAGE_REV_PRICING : MIN_PAGE_REV;
}

/**
 * Whether the request came from a page of a build the server takes job saves
 * from: `payload`, the caller's token, and `division`, the division of what
 * the request saves or deletes (minPageRevFor).
 */
function isCurrentPage(req, payload, division) {
  return pageRev(req) >= minPageRevFor(payload, division);
}

/**
 * The division of the job page a request came from, where that page is out of
 * date: 'turf', 'paving', 'kiewit' or 'mansio'. null for a current page, and for any
 * request that does not name a job page as where it came from — another page
 * (Intercompany and Payroll read job records too), a script, or a browser
 * that sends no Referer.
 */
function oldJobPage(req) {
  // What it reads is held back from a page of a build before 3, as it was
  // before build 4: build 4 changes what a tab of build 3 may save below
  // level 3, not what it reads.
  if (pageRev(req) >= MIN_PAGE_REV_PRICING) return null;
  const ref = header(req, 'referer') || header(req, 'referrer');
  if (!ref) return null;
  let path = '';
  try { path = new URL(ref, 'http://x').pathname; } catch { return null; }
  const file = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(JOB_PAGES, file) ? JOB_PAGES[file] : null;
}

// One line of the log, whatever it is handed: no line breaks, and not long.
const logText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max);

// What an out-of-date page is told. The page shows `detail`.
const RELOAD = Object.freeze({
  error: 'Reload',
  detail: 'This page is out of date, so the change was not saved. Reload the page, then make the change again.',
});

// A refusal, in the log: `what` is what was refused, in a few words ("a save
// of fct_project_abc"), `who` the signed-in account as its token names it,
// and `req` gives the build the page named (0: none) and the browser, which
// tells a person's office PC from their laptop. Never throws: the log is not
// what the page waits for.
function logRefusal(req, who, what) {
  try {
    const user = who && (who.username || who.userId);
    console.warn(`[old-page] refused ${logText(what, 160) || 'a save'}`
      + ` — user ${logText(user, 80) || 'unknown'}${who && who.companyCode ? ` (${logText(who.companyCode, 40)})` : ''}`
      + `, page build ${pageRev(req)}, browser ${logText(header(req, 'user-agent'), 160) || 'not named'}`);
  } catch { /* said above */ }
}

/**
 * The answer to a job save from an out-of-date page: 409, with the line the
 * page shows. Logged first (logRefusal).
 */
function refuseOldPage(res, req, who, what) {
  logRefusal(req, who, what);
  return res.status(409).json(RELOAD);
}

/**
 * The answer to a bid line from an out-of-date page.
 *
 * A page that names a build shows a refused bid line's reason itself: 409, as
 * above. The pages from before they named one mostly do not: a Turf or
 * Paving page from before 3 December 2026, and every Kiewit page, shows a
 * 409 here as "Changes could not be saved to the server. Your edits are kept
 * locally." — nothing about reloading, and the edit is not kept, so the
 * office would go on keying a bid that is never saved. Every one of those
 * pages does take a 404 here for "this job has no record yet" and saves the
 * whole job instead, and that save is refused with the line they do show
 * (the 409 above). So a page that names no build is answered 404, with the
 * same body. Nothing is saved either way.
 */
function refuseOldBidLine(res, req, who, what) {
  if (pageRev(req) > 0) return refuseOldPage(res, req, who, what);
  logRefusal(req, who, what);
  return res.status(404).json(RELOAD);
}

/**
 * The answer to a daily entry an out-of-date page adds to a job that has no
 * record: 404, with the same body. Not 409: every page takes a 409 on a daily
 * entry for "payroll took this row back", drops its copy and shows the save
 * as done. A 404 it shows as not saved, and does not send again.
 */
function refuseOldEntry(res, req, who, what) {
  logRefusal(req, who, what);
  return res.status(404).json(RELOAD);
}

module.exports = { MIN_PAGE_REV, MIN_PAGE_REV_PRICING, JOB_PAGES, pageRev, minPageRevFor, isCurrentPage, oldJobPage, refuseOldPage, refuseOldBidLine, refuseOldEntry };
