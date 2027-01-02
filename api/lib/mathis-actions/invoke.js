'use strict';
/**
 * Run a page's own handler in-process (PLAN 1.6).
 *
 * The request carries the CONFIRMING request's own Authorization header, so
 * requireAuth re-reads the users row now and every check the page's request
 * passes through runs unchanged: the division guard, the level check, the
 * shape checks, the compare-and-set. `req.mathis` is set on the request
 * object itself — no header, body or query field can carry it over HTTP.
 * Each knob it holds makes a write stricter, names ids, or loosens it exactly
 * to what the page lets the confirming login's level do there, and no
 * further. A handler reads a knob only as an own property of `req.mathis`,
 * never from the body, a header or the query. The knobs come from the kind's
 * `run` at the moment it runs (kinds/common.js runCall's `over.mathis`):
 * never stored with an action, and never taken from a stored call. Rules a
 * handler keys on `req.mathis` for a job's record, a job's construction
 * schedule or a division's bonus settings (the keys that carry a version,
 * api/lib/job-version.js) apply to those keys alone; any other key a kind
 * writes runs as it does without them.
 *
 * The handler's status and JSON body are the outcome. None of the handlers
 * called here streams.
 */

// The page build Mathis's requests carry: the floor every page handler
// accepts, raised to the build of the pages that change a list one entry at a
// time (MIN_LIST_REV, 8), which POST /api/data/<key> asks of every caller,
// and to every Quarry page floor (MIN_QUARRY_REV, 7B), so that no later raise
// of one of them shuts Mathis out.
const { MIN_PAGE_REV, MIN_LIST_REV, MIN_QUARRY_REV } = require('../page-rev');
const PAGE_REV = String(Math.max(MIN_PAGE_REV, MIN_LIST_REV, ...Object.values(MIN_QUARRY_REV || {})));
const MATHIS_CALL = Symbol.for('fct.mathis-call');

// Required lazily: the handlers pull in the database driver, and a unit test
// of the action layer swaps it before they load.
//
// A change Mathis makes to a job record, a bid line or a job's cost rows, if
// one is ever added, goes through the page's own handler here
// (api/data/[key].js, api/bid-items.js), never a second write path. And it
// never sends `costFree`: that flag says the sending page drew no job money,
// so the server keeps the stored prices as they are. Mathis is not such a
// page. Without the flag, a level 2's change to a price through Mathis is
// refused with "Reload", as an old page's is, and level 3 and admin price a
// line as they do on the page.
const HANDLERS = {
  'purchase-orders': () => require('../../purchase-orders'),
  'po-catalog':      () => require('../../po-catalog'),
  // The vault's own three upload steps (PR 1F): the ticket, and the register,
  // PATCH and DELETE of api/documents.js. Run as the confirming login, so the
  // division role, the purchasing carve-out and the folder rules all apply.
  documents:             () => require('../../documents'),
  'document-upload-url': () => require('../../document-upload-url'),
  // Turf Procurement and its supplier contacts (PR 3): the sheet's own row
  // POST, PATCH, DELETE and restore (action=send), and the contact picker's
  // remember, the Suppliers tab's edit and delete.
  procurement:           () => require('../../procurement'),
  'supplier-contacts':   () => require('../../supplier-contacts'),
  // The Home tab's deadlines (post and delete), and the company's hours a
  // work day on the Executive Equipment tab (PR 3, G2). The job Documents
  // kinds use `documents` above: its PATCH, DELETE and folder POST.
  deadlines:               () => require('../../deadlines'),
  'equipment-utilization': () => require('../../equipment-utilization'),
  // The office records (PR 3, G3): the Team Directory and the Scheduler's
  // crew list, vacation hours, Custom Reporting's reports, schedules and
  // contacts, the Auto Reports, the report branding, the Safety Center's
  // documents, and the Scheduler board's rows (the data handler's PATCH, and
  // the board's own read for its jobs).
  employees:                 () => require('../../employees'),
  vacation:                  () => require('../../vacation'),
  'custom-reports':          () => require('../../custom-reports'),
  'custom-report-schedules': () => require('../../custom-report-schedules'),
  'email/report-schedules':  () => require('../../email/report-schedules'),
  'report-contacts':         () => require('../../report-contacts'),
  'company/branding':        () => require('../../company/branding'),
  'safety-documents':        () => require('../../safety-documents'),
  'data/[key]':              () => require('../../data/[key]'),
  'scheduler/board':         () => require('../../scheduler/board'),
  // Own timesheet entries and payroll's paths on them (PR 3, G4): the
  // Timesheet's entries handler (create, PUT, submit, delete, lunch, coding
  // and the rate refresh), and the form's own reads of jobs and supervisors.
  'timesheet-entries':       () => require('../../timesheet-entries'),
  'timesheet-jobs':          () => require('../../timesheet-jobs'),
  'timesheet-supervisors':   () => require('../../timesheet-supervisors'),
  // Fuel, Fuel Admin, the driver's haul report and Quarry Sales drafts (PR 3,
  // G5): the fuel entries handler (create, PUT, submit, approve, unapprove,
  // balance, delete), Fuel Admin's vehicles and saved statement matches, the
  // driver schedule's report POST, the quarry sales drafts, and the forms'
  // own reads of their pick lists.
  'fuel-submissions':         () => require('../../fuel-submissions'),
  'fuel-vehicles':            () => require('../../fuel-vehicles'),
  'fuel-statement-matches':   () => require('../../fuel-statement-matches'),
  'fuel-employees':           () => require('../../fuel-employees'),
  'driver/schedule':          () => require('../../driver/schedule'),
  'quarry-sales-submissions': () => require('../../quarry-sales-submissions'),
  'quarry-sales-lists':       () => require('../../quarry-sales-lists'),
  // A job's bid lines (PR 4 G4): the line save, add and remove.
  'bid-items': () => require('../../bid-items'),
};

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.ended = true; return this; },
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    end() { this.ended = true; return this; },
    writeHead(c) { this.statusCode = c; return this; },
    write() { return true; },
  };
  return res;
}

/**
 * invoke('purchase-orders', { method, query, body, authorization, mathis })
 *   -> { status, body }
 */
async function invoke(name, { method, query, body, authorization, mathis }) {
  const load = HANDLERS[name];
  if (!load) throw new Error(`No handler ${name}`);
  const handler = load();
  const req = {
    method: String(method || 'GET').toUpperCase(),
    url: `/api/${name}`,
    query: Object.assign({}, query || {}),
    body: body === undefined ? {} : body,
    headers: {
      authorization: String(authorization || ''),
      'x-fct-page-rev': PAGE_REV,
      'content-type': 'application/json',
    },
  };
  if (mathis) req.mathis = mathis;   // own property: see mathisKnobs in api/purchase-orders.js
  // Made by the action layer: the mark that lets a request use a Mathis
  // card's rid on POST /api/data/<key> (api/lib/list-entries.js). It loosens
  // nothing: a page's request without it is refused such a rid.
  req[MATHIS_CALL] = true;
  const res = fakeRes();
  await handler(req, res);
  return { status: res.statusCode, body: res.body };
}

module.exports = { invoke, fakeRes, HANDLERS, PAGE_REV };
