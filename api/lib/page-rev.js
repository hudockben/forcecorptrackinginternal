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
 *   - it cannot save a job: its record (whole, or a partial update), one
 *     of its bid lines, its construction schedule, or the division's bonus
 *     settings. Refused, answered 409 with a line the page shows: reload,
 *     then make the change again (a bid line from a page that names no build
 *     is answered 404 instead, which is what has such a page show that line:
 *     see refuseOldBidLine; a schedule 401: see refuseOldSchedule);
 *   - nor delete what goes with one: a whole job's daily entries, documents
 *     and Procurement rows, or a sub code's entries across the jobs. Each is
 *     half of a change whose other half — the job's record, its bid lines —
 *     it cannot save: the entries went and the job stayed;
 *   - nor save what it saves beside a job's record, as one change with it:
 *     Cost Tracking's rows (a job set Complete completes its rows) and the
 *     Scale of Economy units (a unit set there is set on the jobs' bid
 *     lines). Taken while the job's save was refused, the rows said Complete
 *     and the job did not. Refused (409) as the job's save is;
 *   - nor send to Procurement what it holds of a job's bid: a send of bid
 *     lines (each row takes the line's quantity and unit as the page has
 *     them, and keeps them as the bid's at send), or a row's bid figures at
 *     send set from the line ("Use bid qty"). A bid line's edit, or a Procore
 *     estimate imported over the bid, was refused and kept in the tab, and
 *     sent on would have Procurement say the bid was what it never was
 *     (refuseOldSheet, api/procurement.js);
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
 * Build 5 (December 2026): every save of a job's record, a bid line, a
 * job's construction schedule or a division's bonus settings names the
 * version of the record it was read at (api/lib/job-version.js), and is
 * written only over the record at that version; a page whose save meets a
 * newer one reads the job again and puts the person's change on it. Builds
 * 2, 3 and 4 name no version, so none of them may save a job any longer, at
 * any level: both floors are 5. The construction schedule and the bonus
 * settings, which were saved from any build, are held to it as well. An old
 * page's schedule save is answered 401, not 409 (refuseOldSchedule): every
 * old build shows a refused schedule save as "kept in this tab" though
 * nothing is saved, and signs out on a 401, which ends the edits that would
 * be lost. Cost Tracking's rows and the Scale of Economy units are held to
 * it too: a page saves them beside a job's record, and an old page's were
 * taken while its job's save was refused, half of one change saved. So is
 * what an old page sends to Procurement from its copy of the bid, whose own
 * save was refused. Builds 3 and 4 still read archived jobs as archived
 * (MIN_READ_REV).
 *
 * Build 8 (December 2026): every list (a division's pick lists and
 * suppliers, the CRM's records, the construction templates, the Scale of
 * Economy entries and units, Lucius's fields and spots) is saved one change
 * at a time on the version the page read (api/lib/list-entries.js), and a
 * whole save of one names that version. A page before build 8 saves a list
 * whole from the copy it holds, and took back whatever a colleague had
 * changed since: its whole save of a list, or merge into one, is refused
 * with the reload line (MIN_LIST_REV), at every level, before any check of
 * the caller's level, which old pages show as "kept" (a 403). So is its
 * rename of a supplier's contacts, Procurement rows and purchase orders
 * (api/supplier-contacts.js), whose list half is refused, and a build 6
 * page's rename of a CRM pick list's value, whose rewrite of the CRM's
 * records is refused (list-entries.js CRM_RECORDS_ENDPOINT_REV). Its job
 * saves and daily entries are taken as before (MIN_PAGE_REV stays 5). One
 * exception: a build 5 to 7 tab sets a Scale of Economy unit and saves the
 * jobs' bid units beside it, and those jobs' saves are taken, so its whole
 * map of the units is taken where it differs from the stored map in one
 * unit at most and does not set that unit back as it was before its latest
 * change (the person's own change on an up-to-date copy), and refused
 * otherwise (list-entries.js saveOldUnitMap).
 *
 * The job index, read (GET), carries the build this server asks of the
 * caller in the X-FCT-Min-Page-Rev header: a page from build 3 on that
 * finds itself older says so in a banner, without waiting for a save to be
 * refused. Advisory: it blocks nothing, and a tab from before build 3 does
 * not read it. It is the job floor (minPageRevFor), or MIN_LIST_REV for a
 * caller who may change some list in the division (list-entries.js
 * mayWriteListsIn; api/data/[key].js sets it), so a person whose page offers
 * no list edit is not told to reload for lists.
 */

const { mayPriceBid } = require('./auth');

// The oldest build the server takes job saves from, at every level: the build
// every caller is current at (Mathis sends it as its own: mathis-actions/invoke.js).
const MIN_PAGE_REV = 5;
// The oldest build taken from a caller who may set job money in the division
// (admin and level 3: auth.js mayPriceBid). A later raise that concerns every
// level raises both: build 5's did.
const MIN_PAGE_REV_PRICING = 5;
// The oldest build that reads an archived job as archived, not as a deleted
// one (oldJobPage): build 3 on. Not raised with the floors above, which say
// what a page may save, not what it may read.
const MIN_READ_REV = 3;
// The oldest build the server will take a whole save of a list from (a
// lists record, the CRM's records, the construction templates, the Scale of
// Economy entries and units, Lucius's fields and spots), or a merge into
// one, or a supplier's rename of its contacts: the build whose pages save a
// list one change at a time on the version they read
// (api/lib/list-entries.js). Not a floor for job saves (MIN_PAGE_REV).
const MIN_LIST_REV = 8;
// The oldest build of the Payroll page the server reads the time list to
// (payroll.html authHeaders, sent as X-FCT-Payroll-Rev; see
// refuseOldPayrollRead). Not a floor for the job pages, which name their build
// in a header of their own.
const MIN_PAYROLL_REV = 1;

// The Quarry page's own builds (7B), by key: the oldest build of quarry.html
// whose changes of that key are taken. A key is listed once the Quarry page
// changes it one line at a time (api/lib/quarry-entries.js); a whole save
// from an older tab is refused with the reload line, one from a current page
// with "saved one line at a time" (it never sends one). Build 1 (7B-2) saves
// Sales Tracking one line at a time. Every GET of a fct_quarry_* key names
// the highest of these (X-FCT-Min-Quarry-Rev), so an older page says it is
// out of date before a save of its is refused. Mathis sends a build at or
// above every floor (mathis-actions/invoke.js).
const MIN_QUARRY_REV = Object.freeze({ fct_quarry_sales: 1 });
/** The highest Quarry page floor (0 with none listed): what X-FCT-Min-Quarry-Rev says. */
const maxQuarryRev = () => Math.max(0, ...Object.values(MIN_QUARRY_REV));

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

/** The oldest Quarry page build taken for `key` (MIN_QUARRY_REV); 0 for a key not listed. */
function minQuarryRevFor(key) {
  return Object.prototype.hasOwnProperty.call(MIN_QUARRY_REV, key) ? MIN_QUARRY_REV[key] : 0;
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
  // What it reads is held back from a page of a build before 3 (MIN_READ_REV),
  // as it was before builds 4 and 5: they change what an older tab may save,
  // not what it reads.
  if (pageRev(req) >= MIN_READ_REV) return null;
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
// tells a person's office PC from their laptop. `build` says which build that
// is where it is not a job page's ("payroll build 0"). Never throws: the log
// is not what the page waits for.
function logRefusal(req, who, what, build) {
  try {
    const user = who && (who.username || who.userId);
    console.warn(`[old-page] refused ${logText(what, 160) || 'a save'}`
      + ` — user ${logText(user, 80) || 'unknown'}${who && who.companyCode ? ` (${logText(who.companyCode, 40)})` : ''}`
      + `, ${build ? logText(build, 40) : `page build ${pageRev(req)}`}, browser ${logText(header(req, 'user-agent'), 160) || 'not named'}`);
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
 * The answer to a save of a job's construction schedule from an out-of-date
 * page: 401, with the reload line, and the cookie fct_signout_note=old-page,
 * which the sign-in page reads to say why. Logged first (logRefusal).
 *
 * Not a sign that the caller is signed out. Every build before 5 saves the
 * schedule with a fetch of its own that shows any refusal as "⚠ Save failed —
 * kept in this tab", on that edit and every one after it, though nothing is
 * saved and nothing is kept once the tab is closed; and answers a 401, and
 * only a 401, by signing out (logout()). So the old tab goes to the sign-in
 * page at its first schedule save, having lost that one save's edits, and the
 * sign-in page says the page was out of date and the change is to be made
 * again (index.html). A 409 would have left it saving nothing for as long as
 * it stayed open. A current page never meets this: it names its build on
 * every request.
 */
function refuseOldSchedule(res, req, who, what) {
  logRefusal(req, who, what);
  res.setHeader('Set-Cookie', SIGNOUT_NOTE_COOKIE);
  return res.status(401).json(RELOAD);
}
// The note the sign-in page shows once (index.html), for a quarter of an hour.
const SIGNOUT_NOTE_COOKIE = 'fct_signout_note=old-page; Max-Age=900; Path=/; SameSite=Lax; Secure';

/**
 * The answer to a write to Procurement from an out-of-date page (what it
 * sends there from its own copy of a job's bid: api/procurement.js): 409,
 * the reload line as `message` as well, which is what the Procurement sheet
 * (procurement.js, on the Turf page) shows of a refusal: its api() reads
 * message, not detail. `error` names the refusal as that sheet needs it
 * named: Reload for a send (its checklist shows any 409's message), stale_bid
 * for a row's change (the sheet puts the row's cells back to what was saved
 * for a stale_bid, and keeps any other refusal on screen, to be sent again
 * with every later edit of the row). Logged first (logRefusal).
 */
function refuseOldSheet(res, req, who, what, error = RELOAD.error) {
  logRefusal(req, who, what);
  return res.status(409).json({ ok: false, error, message: RELOAD.detail, detail: RELOAD.detail });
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

// ── The Payroll page ────────────────────────────────────────────────────────
//
// Payroll works its reports and exports out in the page, from the time list
// it reads (GET /api/timesheet-entries): the hours report, the detail lines,
// Reports > Projects, both workbooks and the PDFs. A tab left open keeps the
// page it loaded, so when the rule for a figure changes in the page, an open
// tab goes on printing and exporting it by the old rule from the list it reads
// after the change, for as long as it stays open. Build 1 (December 2026): a
// day payroll split across jobs reads its prevailing hours by the job each
// part went to; a tab from before reads the whole day by the job it was filed
// on, and would pay the parts sent to a prevailing-wage job at the standard
// rate in its exports.
//
// So the Payroll page names its build on every request (X-FCT-Payroll-Rev),
// and the time list is not read to a Payroll tab of an older one: answered
// 409, with a line such a tab shows where the list would be ("Couldn't load
// time entries — " and the line). Nothing it saves is refused: its approvals
// write what the current page writes. Nor is a read of one worker's days
// (?user_id=N: the refetch of a day before Approve & Inject, which opens the
// approve window and drives no report or export), so an old tab's approval
// still sees what was coded since its list loaded. A tab from before build 1
// names none, and is known by where its request came from (its Referer is
// payroll.html: vercel.json sends Referrer-Policy same-origin, as
// api/lib/payroll-machines.js reads it). A request that names no page (a
// script, a browser that sends no Referer) is answered as before.

/**
 * The build the Payroll page named, a whole number; 0 where it named none.
 * Read as pageRev reads X-FCT-Page-Rev: a header sent twice reaches a handler
 * as one value, "1, 1", and is the oldest build it names, or none where a
 * part of it is not a build.
 */
function payrollRev(req) {
  const v = ((req && req.headers) || {})['x-fct-payroll-rev'];
  const named = (Array.isArray(v) ? v.join(',') : String(v == null ? '' : v)).split(',').map(s => s.trim());
  return named.every(s => /^\d{1,9}$/.test(s)) ? Math.min(...named.map(Number)) : 0;
}

/** Whether the request came from a Payroll page older than MIN_PAYROLL_REV. */
function oldPayrollPage(req) {
  if (payrollRev(req) >= MIN_PAYROLL_REV) return false;
  const ref = header(req, 'referer') || header(req, 'referrer');
  if (!ref) return false;
  let path = '';
  try { path = new URL(ref, 'http://x').pathname; } catch { return false; }
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase() === 'payroll.html';
}

// What such a tab shows, after "Couldn't load time entries — ".
const PAYROLL_RELOAD = Object.freeze({
  error: 'this page is out of date, so it cannot show the latest hours. Reload the page (F5)',
  detail: 'This page is out of date, so it cannot show the latest hours. Reload the page (F5).',
  reload: true,
});

/** The answer to a read of the time list from an out-of-date Payroll page: 409. Logged first (logRefusal). */
function refuseOldPayrollRead(res, req, who) {
  logRefusal(req, who, 'a read of the time list', `payroll build ${payrollRev(req)}`);
  return res.status(409).json(PAYROLL_RELOAD);
}

module.exports = {
  MIN_PAGE_REV, MIN_PAGE_REV_PRICING, MIN_READ_REV, MIN_LIST_REV, MIN_PAYROLL_REV, MIN_QUARRY_REV, JOB_PAGES, RELOAD, PAYROLL_RELOAD,
  SIGNOUT_NOTE_COOKIE,
  pageRev, minPageRevFor, minQuarryRevFor, maxQuarryRev, isCurrentPage, oldJobPage, refuseOldPage, refuseOldBidLine, refuseOldSchedule, refuseOldEntry,
  refuseOldSheet, payrollRev, oldPayrollPage, refuseOldPayrollRead,
};
