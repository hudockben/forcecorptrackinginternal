'use strict';

const { neon }        = require('@neondatabase/serverless');
const { syncForKey }  = require('../lib/sync-normalized');
const { guardInjectedBlobWrite } = require('../lib/injected-blob-guard');
const { QUARRY_SALES_BLOB } = require('../lib/quarry-sales-injected');
// Dust Other Billing carries payroll-injected rows but, unlike the Truck
// Tracking and Dust Control Tracking grids, is read straight off this generic
// blob endpoint — so its read-time orphan sweep has to live here.
const { sweepInjectedObRows } = require('../lib/dust-ob-injected');
// The server's write stamps on the lists payroll and the scale house write
// into are no page's field (lib/injected-stores.js withoutStamps).
const { withoutStamps } = require('../lib/injected-stores');
const QUARRY_ENTRIES = require('../lib/quarry-entries');
// What a job page left open since before the current build may still do.
const { MIN_LIST_REV, pageRev, minPageRevFor, maxQuarryRev, isCurrentPage, oldJobPage, refuseOldPage, refuseOldSchedule } = require('../lib/page-rev');
// A save that would wipe a list: refused (api/lib/wipe-guard.js).
const { wipeSpecFor, checkWipe, refuseWipe, refuseUnchecked } = require('../lib/wipe-guard');
// Machines renamed from the equipment register: old names saved by a stale tab
// are put through the aliases (api/lib/equipment-rename.js).
const { renameForSave, loadAliasMaps } = require('../lib/equipment-rename');
// Mathis's calls (PR 4): its checks on a job record, and the index stamp after one lands.
const MK = require('../lib/mathis-knobs');
const { bumpJobIndex, jobOfKey, refileJobIndex } = require('../lib/job-index');
const {
  requireAuth,
  hasDivisionAccess,
  hasAnyDivisionAccess,
  mapOnlyHeld,
  divisionForKey,
  isSharedKey,
  isCrossDivisionKey,
  isIcQuarryReadOnlyGet,
  CROSS_DIVISION_CONTRIBUTORS,
  // Who may change a job's bid lines (api/bid-items.js), and who may set job
  // money — a line's price, Cost Tracking's bid figures — admin and level 3.
  mayEditBid,
  mayPriceBid,
  isSalesIn,
  // Who is sent a division's CRM and Turf's Lucius: sales, level 3, admin.
  crmReaderIn,
  // A caller's level in a division (who changes a construction schedule).
  levelFor,
  // What a level may do in a division: canUpload is level 2 and up, the
  // pages' perm.canEdit (who changes a job's Field Type and Scope of Work).
  capabilities,
} = require('../lib/auth');
// Trucking and daily-row money the sales level is not sent, and what is sent
// below level 3 of Cost Tracking's rows, of a job's record and of a
// division's lists (api/lib/money-redact.js).
const { truckingEntryWithoutMoney, costRowShown, redactJob, salesJobShown, SALES_HIDDEN_JOB_KEYS, SALES_CARD_JOB_KEYS, SALES_COPY_MARKER,
  bidWeightsById, redactLists, noStore, scheduleShownToSales, SCHEDULE_PM_MARKER } = require('../lib/money-redact');
// A job's assigned machines, sent to a Payroll page left open since before
// Payroll read them from its own endpoint (api/lib/payroll-machines.js).
const { readsJobMachines, assignedMachines, fromOldPayrollTab } = require('../lib/payroll-machines');
// Inventory entries' links to the Daily Tracking rows they drew
// (api/lib/inventory-links.js).
const { unlinkInventoryRows, rowsLetGoBySave } = require('../lib/inventory-links');
// An out-of-date job page's save of the inventory keeps an entry's link to a
// row still in Daily Tracking (api/lib/row-links.js); one of its saves that
// changes nothing is answered ok (api/lib/old-page-saves.js).
const { keepLinksOfOldPage, letGoOfGoneRows } = require('../lib/row-links');
const { sameJobCopy, scheduleCleanupOnly } = require('../lib/old-page-saves');
// Job money a save below level 3 does not change (api/lib/job-money-keep.js).
// And the markers a bid line is read with in place of its price, which are
// never stored, and which say a copy was read without its prices
// (READ_MARKERS there).
// A copy read by the sales level keeps the stored contract and invoices
// whoever saves it, and its marker is never stored (keepSalesHidden,
// readAsSales, withoutSalesMarker there); what a sales save sent of them is
// named in the answer whatever its value (salesKeysChanged, SALES_KEPT_DETAIL;
// of the sales level's own copy, all but its Field Type and Scope of Work).
const { keepBid, keepCarriedRows, keepCostRows, changesBeyondStatus, keepSalesHidden, salesKeysChanged, readAsSales, withoutSalesMarker,
  salesKeptDetail, refuseMoney, hasReadMarker, carriesReadMarkers, withoutReadMarkers,
  // A bid line read by the sales level carries its change orders as one net
  // entry, and a construction schedule it read is without its PM, marked
  // pmHidden: a save of either keeps the stored ones (the PUT and PATCH
  // handlers).
  hasNetChangeOrder, readsPmHidden, keepSchedulePm, withoutPmMarker,
  // A job's Field Type and Scope of Work below level 2: kept as stored by a
  // whole save, named in the answer with their stored values, refused in a
  // partial update.
  CARD_PICK_KEYS, keepCardPicks, cardPicksChanged, cardPicksStored, picksKeptDetail, PICKS_MERGE_REFUSAL } = require('../lib/job-money-keep');
// How many times a save that keeps job money reads again and retries after
// another save landed between its read and its write (the purchase-order
// lists' compare-and-set, api/lib/po-sync.js).
const { CAS_ATTEMPTS } = require('../lib/po-sync');
// How many times a save whose money is kept as stored (api/lib/page-money.js)
// is merged afresh and written again after another save landed between the
// keep's read and its write.
const KEPT_WRITE_TRIES = 3;
// A merge into a division's lists below level 3: the employee, equipment
// and supplier lists are not merged in (api/lib/lists-keep.js).
const { notMergedBelowLevel3, refuseLists } = require('../lib/lists-keep');
// The version of a job's record, a job's construction schedule and a
// division's bonus settings (api/lib/job-version.js): a save that sends
// `baseVersion` is written only over the record it read, in one statement;
// a read that asks with `versions=1` is told each record's version. Opt-in:
// a request that does neither runs as before. And the machines renamed in a
// division, which a reread job names by their new names (renames below).
const JV = require('../lib/job-version');
// The lists (a division's pick lists, the CRM's records, the construction
// templates, the Scale of Economy entries and units, Lucius's fields and
// spots), changed one entry at a time on the version read (POST), and their
// version on a read with versions=1 or a whole save that names one
// (api/lib/list-entries.js). A whole save of one, or a merge into one, is
// taken only from a page of build 8 on (MIN_LIST_REV), from a caller who
// may change every list it holds, and on the version it read (or where
// there is none yet): the PUT and PATCH handlers below.
const LE = require('../lib/list-entries');

// The machines renamed in each division a set of job keys belongs to, read
// once (api/lib/equipment-rename.js loadAliasMaps): names only, no rate. A
// job read with its version carries its division's, so a page that put its
// own change on the record read again can tell a machine it removed under
// the old name. `renames` where the keys are of one division (as a page
// reads them), `renamesByDivision` where they are of several; nothing where
// none is a job's.
async function renamesFor(sql, companyCode, jobKeys) {
  const divisions = [...new Set(jobKeys.map(k => divisionForKey(k) || 'turf'))];
  if (!divisions.length) return {};
  const maps = await loadAliasMaps(sql, companyCode);
  const of = d => Object.assign({}, maps[d] || {});
  if (divisions.length === 1) return { renames: of(divisions[0]) };
  return { renamesByDivision: Object.fromEntries(divisions.map(d => [d, of(d)])) };
}

// fct_fin_settings: turf's Analytics ▸ Financials bonus percentages. Paving,
// kiewit and mansio keep theirs under their own prefixes (fct_paving_fin_settings,
// fct_kiewit_fin_settings, fct_mansio_fin_settings), which the patterns below
// already admit.
const ALLOWED_KEYS = ['fct_projects', 'fct_projects_index', 'fct_lists', 'fct_cost_rows', 'fct_purchase_orders', 'fct_presence', 'fct_trucking', 'fct_inventory', 'fct_scale_manual', 'fct_soe_units', 'fct_truck_division', 'fct_truck_division_lists', 'fct_trucking_schedule', 'fct_trucking_labor_schedule', 'fct_fin_settings'];
// Keys this endpoint reads but does not write, each with what the caller is
// told. No page has saved any of them here in a long while:
//   fct_purchase_orders      the old single purchase-order list. Orders are
//                            saved through /api/purchase-orders, into each
//                            division's own list; a save of this rewrote the
//                            purchase_orders mirror rows and their deliveries
//                            by id (syncPurchaseOrders), asking nothing but
//                            Turf access of the caller.
//   fct_truck_division,      the Trucking division's haul log and rosters.
//   fct_truck_division_lists trucking.html has saved them only through
//                            /api/truck-division since April 2026; a save
//                            here skipped its checks (no empty log, no save
//                            without the drivers, customers and units), so
//                            `{}` stored empty rosters over the office's.
const NOT_WRITTEN_HERE = Object.freeze({
  fct_purchase_orders: 'The old purchase order list cannot be saved here. Purchase orders are saved from the Purchase Orders tab.',
  fct_truck_division: 'Truck Tracking is saved from the Trucking page, not here.',
  fct_truck_division_lists: 'The Trucking rosters are saved from the Trucking page, not here.',
});
// The divisions' pick-list blobs: one object holding the employee roster, the
// equipment list, suppliers, cost codes and the rest, each as an array. A PUT
// may not empty any of those arrays that holds more than one entry — see the
// list-wipe check in the PUT handler. Below level 3 in the key's division the
// employee and equipment lists, which carry the pay and machine rates, are
// kept as stored, and so is every stored supplier (api/lib/lists-keep.js);
// and they are read without the rates, each supplier as its name alone
// (listsForCaller below).
const LIST_BLOB_KEYS = new Set(['fct_lists', 'fct_paving_lists', 'fct_kiewit_lists', 'fct_mansio_lists']);
// The lists a whole save of such a blob would empty or drop: each that
// holds more than one entry in `prev` and none in `next`, named with its
// count ("employees (12)").
function listsWiped(prev, next) {
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return [];
  const into = next && typeof next === 'object' && !Array.isArray(next) ? next : {};
  return Object.keys(prev)
    .filter(k => Array.isArray(prev[k]) && prev[k].length > 1 && !(Array.isArray(into[k]) && into[k].length > 0))
    .map(k => `${k} (${prev[k].length})`);
}
function refuseListsWipe(res, scopedKey, key, wiped) {
  const named = wiped.join(', ');
  console.warn(`[data] refused list wipe for ${scopedKey}: ${named}`);
  return res.status(409).json({
    error: 'Refusing to wipe lists',
    detail: `Cannot empty ${named} in "${key}". Pass ?force=1 to override.`,
  });
}

// The only prefixes /api/data/_keys will enumerate. Keeping this to the
// job divisions' project-blob prefixes is what stops it becoming a general key
// scanner.
const KEY_SCAN_PREFIXES = ['fct_project_', 'fct_paving_project_', 'fct_kiewit_project_', 'fct_mansio_project_'];

// A job's blob, whose bidItems is the job's bid (see the PUT handler).
const PROJECT_BLOB_RE = /^fct_(?:paving_|kiewit_|mansio_)?project_[a-zA-Z0-9_-]+$/;
// Each division's Cost Tracking rows: a bid quantity and bid cost per code.
// Below level 3 (mayPriceBid) each row is read as its id, codes and status
// alone (costRowShown), and the answer says `moneyHidden`: Paving's and
// Kiewit's Home list the rows At Risk or On Hold, and a job set Complete
// completes its rows, saved back by id with the bid figures kept as stored.
const COST_ROWS_RE = /^fct_(?:paving_|kiewit_|mansio_)?cost_rows$/;
// Each division's Scale of Economy units, by cost code and sub code.
const SOE_UNITS_RE = /^fct_(?:paving_|kiewit_|mansio_)?soe_units$/;
// What a job page saves beside a job's record, as one change with it: Cost
// Tracking's rows (a job set Complete completes its rows) and the Scale of
// Economy units (a unit set there is set on the jobs' bid lines of those
// codes, and each such job saved). Held to the page's build as the job's
// record is (the PUT and PATCH handlers): a tab left open saved the rows
// Complete and was then refused the job's save, so the rows said Complete
// while the job stayed In Progress. Refused whole, as its job's save is, it
// is told to reload, and nothing of the change is saved.
const savedWithJobs = key => COST_ROWS_RE.test(key) || SOE_UNITS_RE.test(key);
// Each division's records of what a job costs that the pages show only to
// level 3 and admin: the Inventory tab's entries (each with its unit cost),
// Scale of Economy's manual entries (each a job's cost), and the Financials
// bonus settings. Below level 3 in the key's division they are neither read
// nor saved here: a read is refused (403), and a batch read leaves them out
// and names them under `refused`. A save of the scale entries or the
// settings is refused. A save of the inventory keeps the stored entries
// whole: the one change such a page makes to them is to let go of a deleted
// Daily Tracking row (the row's delete does that here too, api/daily-rows.js),
// and only that is taken (api/lib/inventory-links.js).
const INVENTORY_RE = /^fct_(?:paving_|kiewit_|mansio_)?inventory$/;
const LEVEL3_ONLY = Object.freeze([
  { re: INVENTORY_RE, what: 'Inventory is' },
  { re: /^fct_(?:paving_|kiewit_|mansio_)?scale_manual$/, what: 'Scale of Economy entries are' },
  { re: /^fct_(?:paving_|kiewit_|mansio_)?fin_settings$/, what: 'The Financials settings are' },
]);
const level3OnlyKey = key => LEVEL3_ONLY.find(k => k.re.test(key)) || null;
// An inventory list as read: without the stamps of who added an entry by a
// whole save and of an entry's Undo (`_a`, `_ab`, `_r`, written by
// api/lib/linked-entries.js), which the tab shows nowhere.
const INVENTORY_HIDDEN = Object.freeze(['_r', '_a', '_ab']);
const inventoryShown = v => (!Array.isArray(v) ? v : v.map(e => (
  e && typeof e === 'object' && !Array.isArray(e) && INVENTORY_HIDDEN.some(k => Object.prototype.hasOwnProperty.call(e, k))
    ? Object.fromEntries(Object.entries(e).filter(([k]) => !INVENTORY_HIDDEN.includes(k))) : e)));
// Each division's CRM records and Turf's Lucius records are read by those
// whose page shows them (auth.js crmReaderIn): sales, level 3 and admin in
// the key's division. Level 1 and 2 have no CRM tab, and are not sent them:
// a read is refused (403), and a batch read leaves them out and names them
// under `refused`, as for LEVEL3_ONLY. A page that is refused one takes it as
// a failed read, which changes nothing (tracker.html apiGetChecked), never as
// an empty list. Their changes are held to the same levels, one at a time
// (api/lib/list-entries.js LIST_LEVELS) and whole: a save (PUT, PATCH) is
// refused (403) as a read is.
const CRM_ONLY = Object.freeze([
  { re: /^fct_(?:paving_|kiewit_|mansio_)?crm_[a-zA-Z0-9_-]+$/, what: 'The CRM is' },
  { re: /^fct_lucius_[a-zA-Z0-9_-]+$/, what: 'Lucius is' },
]);
const crmOnlyKey = key => CRM_ONLY.find(k => k.re.test(key)) || null;
const notCrmReaderFor = (key, payload) => !crmReaderIn(payload, divisionForKey(key) || 'turf');
// Below level 3 in the key's division: mayPriceBid, which checks the
// caller's access to the division before its level (levelFor falls back to
// the account's role).
const belowLevel3For = (key, payload) => !mayPriceBid(payload, divisionForKey(key) || 'turf');
// The sales level in the key's division, its access to the division checked
// first, as above.
function salesFor(key, payload) {
  const division = divisionForKey(key) || 'turf';
  return hasDivisionAccess(payload, division) && isSalesIn(payload, division);
}
// What the caller is told, in the shape of the job-money refusals
// (api/lib/job-money-keep.js REFUSALS).
function refuseLevel3(res, spec, saving) {
  return res.status(403).json({
    error: 'Refused',
    detail: `${spec.what} level 3 and admin only${saving ? ', so this was not saved.' : '.'}`,
  });
}
// Each division's job index ({ ids, _ts }; Turf's lists its archived jobs too),
// and the single list each kept its jobs in before they were stored a record
// apiece. Nothing deletes that old list, and nothing current saves it.
const JOB_INDEX_KEYS = new Set(['fct_projects_index', 'fct_paving_projects_index', 'fct_kiewit_projects_index', 'fct_mansio_projects_index']);
// The key prefix of the jobs' records each index lists.
const JOB_RECORD_PREFIX = Object.freeze({
  fct_projects_index: 'fct_project_', fct_paving_projects_index: 'fct_paving_project_',
  fct_kiewit_projects_index: 'fct_kiewit_project_', fct_mansio_projects_index: 'fct_mansio_project_',
});
const OLD_JOB_LIST_KEYS = new Set(['fct_projects', 'fct_paving_projects', 'fct_kiewit_projects', 'fct_mansio_projects']);
// That old list saved below level 3 in its division: refused, in the shape of
// the job-money refusals (api/lib/job-money-keep.js REFUSALS).
function refuseOldJobList(res) {
  return res.status(403).json({
    error: 'Refused',
    detail: 'The old job list is saved by level 3 and admin only, so this was not saved.',
  });
}
const isArchivedRecord = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && v.archived === true;
// Who archives or restores a job by saving its record whole: whom a job page
// offers Archive Job and Restore. Turf level 3 and admin (tracker.html,
// perm.canDeleteProject; a platform admin is admin there); no one in Paving,
// Kiewit Pinetree or Kiewit Mansio, whose pages keep no archive (an archived
// record leaves their job list, paving.html _jobFileAs, and nothing there
// brings it back). The owner's call, 26 December. Anyone else's save that
// would archive or restore a job is refused (403) in the write's own
// statement (the PUT handler; api/lib/job-version.js archiveChange). A save
// that leaves the archive as stored, or that the archive conditions refuse
// already (a copy from before an archive or a restore: 409 Archived), is
// answered as before.
const mayArchiveJob = (payload, division) => division === 'turf' && mayPriceBid(payload, division);
// Turf's trucking entries as they were kept before each division had its own
// list (api/trucking.js). Nothing current reads or saves it here, but it is
// still readable, under the Trucking division's grant (auth.js). Its rates are
// trucking money, which the sales level is not sent: read by a caller who is
// sales in Turf, whose entries these are, its entries come without `rate`, as
// from /api/trucking. (A sales value in Trucking reads as no access there,
// auth.js accessFromRow, so such a caller is refused the key.) Each division
// checked for access first: levelFor falls back to the account's role in any
// other division.
const OLD_TRUCKING_KEY = 'fct_trucking';
function oldTruckingForCaller(value, payload) {
  if (!Array.isArray(value)) return value;
  const sales = ['turf', 'trucking'].some(d => hasDivisionAccess(payload, d) && isSalesIn(payload, d));
  return sales ? value.map(truckingEntryWithoutMoney) : value;
}
// A job's record, and each job of the old single job lists, read below level
// 3 in the key's division (mayPriceBid, which checks the caller's access to
// the division first: levelFor falls back to the account's role): without
// what its bid is priced at (api/lib/money-redact.js redactJob). Each bid
// line goes without its price, marked `priced` where it has one and with its
// weight in percent complete (`pctWeight`); the split by year without each
// year's bid budget; the Daily Tracking rows the record still carries (from
// before each row was stored on its own) without their money. A save of such
// a copy keeps the stored prices and works each year's bid budget out from
// them (api/lib/job-money-keep.js keepBid, keepYears); a carried row moved
// out takes its money from the record (api/lib/daily-money.js), and a save
// of the record below level 3 keeps the stored rows as they are
// (keepCarriedRows).
// Level 1 and 2 still see the contract, the invoices, what is invoiced to
// date and the retention on the job pages, so those are sent to them as
// stored. The sales level sees a job's identity alone (salesFor above): its
// read goes without them too, and without the change orders and the split by
// year (salesJobShown, SALES_HIDDEN_JOB_KEYS), marked as such a copy
// (SALES_COPY_MARKER); its save, and any save of such a copy, keeps each of
// them as stored (keepSalesHidden, in the PUT handler), and neither makes a
// job's record where there is none. Admin and level 3 read the record as
// stored.
// A job's record stored as something that is not a record (an array, which a
// merge of an array once made of one, wrapping the record whole; text; a
// number) is sent below level 3 as none (null), as a deleted job's is: no page
// reads it as a job, and what it wraps would go as stored, its money with it.
const carriesJobMoney = k => PROJECT_BLOB_RE.test(k) || OLD_JOB_LIST_KEYS.has(k);
const recordOrNone = v => (v === null || v === undefined || (typeof v === 'object' && !Array.isArray(v)) ? v : null);
function jobForCaller(key, value, payload) {
  if (!belowLevel3For(key, payload)) return value;
  const shown = salesFor(key, payload) ? salesJobShown : redactJob;
  // An old list as stored: a list of jobs, or one job alone (the shape
  // api/lib/sync-normalized.js reads too). Anything else is left be.
  if (OLD_JOB_LIST_KEYS.has(key)) return Array.isArray(value) ? value.map(shown) : shown(value);
  return shown(recordOrNone(value));
}

// Cost Tracking's rows as sent below level 3 (COST_ROWS_RE above).
const costRowsShown = value => (Array.isArray(value) ? value.map(costRowShown) : value);

// A division's lists, read below level 3 in the key's division (mayPriceBid,
// which checks the caller's access to the division first: levelFor falls back
// to the account's role): each man without his pay rates, each machine
// without its rate, each supplier as its name alone, the rest as stored
// (api/lib/money-redact.js redactLists). Pay and machine rates are level 3
// and admin money, and a supplier's state, address, phone and website are
// drawn on Admin → Suppliers alone, which is theirs. The names stay: the
// pickers, Procurement and the purchase orders read them. A page below level
// 3 prices nothing from the rates: the server prices its Daily Tracking rows
// and trucking entries from the lists as stored (api/lib/daily-money.js,
// api/lib/trucking-keep.js), and a save of what it read keeps the stored
// rates and details (api/lib/lists-keep.js). Admin and level 3 read the
// record as stored.
// And the CRM's pick lists (list-entries.js CRM_LISTS: contact types,
// organization types, field types, turf products, sources, loss reasons and
// lead contacts) only to those the CRM is sent to (auth.js crmReaderIn:
// sales, level 3 and admin in the division), as the CRM's records are; level
// 1 and 2 have no CRM tab. The mark that they were filled stays, so no page
// fills them again. Whole saves and merges of the record are level 3 and
// admin's alone (LE.wholeSaveRefusal), who are sent them, and a change to
// one of them is sales, level 3 and admin's (LE.LIST_LEVELS). Their first
// filling (the seed) is theirs too: a seed from a login that is not sent them
// is answered ok and writes nothing (LE.applyOps, ctx.crmReader), no list
// filled and no mark set.
const hasCrmLists = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(LE.CRM_LISTS).some(l => Object.prototype.hasOwnProperty.call(v, l));
function withoutCrmLists(v) {
  const out = Object.assign({}, v);
  for (const l of Object.keys(LE.CRM_LISTS)) delete out[l];
  return out;
}
const listsForCaller = (key, value, payload) => {
  const v = belowLevel3For(key, payload) ? redactLists(value) : value;
  return hasCrmLists(v) && !crmReaderIn(payload, divisionForKey(key) || 'turf') ? withoutCrmLists(v) : v;
};

// A job's construction schedule read by the sales level in the key's
// division: without its header's PM, marked pmHidden
// (api/lib/money-redact.js scheduleShownToSales); one stored as something
// that is not a record (an array a merge once made of one, the PM inside) as
// none (null). Its save keeps the stored PM (the PUT handler). Everyone else
// reads it as stored.
const scheduleForCaller = (key, value, payload) => (JV.isScheduleKey(key) && salesFor(key, payload) ? scheduleShownToSales(recordOrNone(value)) : value);

// Who changes a job's construction schedule: those whose page edits it, the
// levels each division's page shows the Construction tab to
// (perm.visibleTabs). Level 1 edits nothing on the job pages (perm.canEdit)
// and is shown no Construction tab on any of them. Turf's page shows level 2
// none either (its tabs: Project Dashboard, Schedule, Purchase Orders,
// Procurement, Trucking, Documents), while Kiewit Pinetree's and Kiewit
// Mansio's show level 2 the tab, where it edits the schedule. A save or merge
// of a schedule by a level shown no tab is refused (SCHEDULE_NO_TAB). No Turf
// level 2 page sends one: the tab is the only place a Turf schedule is saved
// from (tracker.html _csSend), and the reads elsewhere (the bid's completion
// badges, the job summary, the auto report) save nothing. A schedule's delete
// (its null), which no page sends, is admin and level 3's alone, as a job's
// is: refused to the sales level and level 1 and 2. Everyone else saves as
// before (the sales level, Turf's, keeping the stored PM, below). The
// caller's access to the division is checked above.
const SCHEDULE_NO_TAB = Object.freeze({
  turf:   Object.freeze(['level1', 'level2']),
  kiewit: Object.freeze(['level1']),
  mansio: Object.freeze(['level1']),
});
function scheduleWriteRefusal(key, deleting, payload) {
  const division = divisionForKey(key) || 'turf';
  if (deleting && !mayPriceBid(payload, division)) return 'Your level in this division cannot delete a construction schedule.';
  if ((SCHEDULE_NO_TAB[division] || ['level1']).includes(levelFor(payload, division))) return 'Your level in this division cannot change a construction schedule.';
  return null;
}

function isAllowedKey(k) {
  return ALLOWED_KEYS.includes(k)
    || /^fct_project_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_trend_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_crm_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_lucius_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_intercompany[_a-zA-Z0-9-]*$/.test(k)
    || /^dust_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_paving_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_kiewit_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_mansio_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_quarry_[a-zA-Z0-9_-]+$/.test(k)
    || /^fct_scheduler[_a-zA-Z0-9-]*$/.test(k)
    || /^fct_conschedule_[a-zA-Z0-9_-]+$/.test(k);
}

/**
 * Returns true if the JWT payload is permitted to read/write this blob key.
 * Maps key prefix → division and verifies divisionRoles[division] != 'no_access'.
 * Shared keys (presence/heartbeat) are accessible to any authenticated user.
 * Keys without a division-specific prefix (turf-default) require turf access.
 * The Scheduler's keys (fct_scheduler*) are held as the Scheduler page lets
 * in (auth.js mapOnlyHeld): a platform admin or a Scheduler entry in the role
 * map, never an older account's division list alone.
 */
function isKeyAllowedForUser(key, payload) {
  if (isSharedKey(key)) return true;
  // Cross-division blobs (e.g. fct_intercompany_billing_entries) aggregate
  // rows from multiple source divisions. Source-division users have to be
  // able to read+write them so "Send to Intercompany" actually persists,
  // even if the user has no intercompany role. Paving is not one of them
  // (auth.js CROSS_DIVISION_CONTRIBUTORS), so no Paving login, sales
  // included, is sent the billing list unless it also holds one of them.
  // A sales value set by hand in Trucking, Dust Control or Intercompany reads
  // as no access there (auth.js accessFromRow), so it is refused these lists
  // together with the haul log and the dust rows they are sent from.
  if (isCrossDivisionKey(key)) {
    return hasAnyDivisionAccess(payload, CROSS_DIVISION_CONTRIBUTORS);
  }
  const division = divisionForKey(key) || 'turf';
  if (division === 'scheduler') return mapOnlyHeld(payload, division);
  return hasDivisionAccess(payload, division);
}

/**
 * Turf's job index `index` ({ ids, archived, _ts }), each job it lists filed
 * by its record: under `archived` where the record is archived, under `ids`
 * otherwise — a job restored since, at the end of the jobs. A page writes the
 * index from its own lists, and one that had not read an archive or a restore
 * made on another computer filed the job where it no longer is: the jobs poll
 * waits while a box is being typed in, and every save writes the index. The
 * pages file each job by its record wherever the index lists it, but the
 * server's readers — the timesheet job picker, the scheduler board, the
 * executive report, the purchase orders' job list — read `ids` alone: a job
 * restored meanwhile was missing from them, and the night's report left out
 * its production, until another page's save wrote the index again. Deleted
 * jobs, and jobs with no record, stay where they are listed. The index as it
 * came when nothing moves.
 */
async function fileJobsByRecord(sql, companyCode, index) {
  const ids = index.ids.filter(id => id != null && id !== '').map(String);
  const archived = Array.isArray(index.archived) ? index.archived.filter(id => id != null && id !== '').map(String) : [];
  const listed = [...new Set([...ids, ...archived])];
  if (!listed.length) return index;
  const prefix = `${companyCode}:fct_project_`;
  // Each listed job's record, where it is one (a deleted job's is JSON null):
  // archived or not.
  const rows = await sql`
    SELECT key, (value->'archived' = 'true'::jsonb) AS archived FROM app_data
    WHERE key = ANY(${listed.map(id => prefix + id)}) AND jsonb_typeof(value) = 'object'
  `;
  const record = new Map(rows.map(r => [r.key.slice(prefix.length), r.archived === true]));
  const toArchive = id => record.get(id) === true;
  const toJobs = id => record.get(id) === false;
  const moved = ids.some(toArchive) || archived.some(toJobs);
  if (!moved) return index;
  const seen = new Set(), jobs = [], kept = [];
  ids.forEach(id => { if (!seen.has(id)) { seen.add(id); (toArchive(id) ? kept : jobs).push(id); } });
  archived.forEach(id => { if (!seen.has(id)) { seen.add(id); (toJobs(id) ? jobs : kept).push(id); } });
  return { ...index, ids: jobs, archived: kept };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-FCT-Page-Rev');
  res.setHeader('Access-Control-Expose-Headers', 'X-FCT-Min-Page-Rev, X-FCT-Min-Quarry-Rev');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;

  const key = req.query.key;
  const sql = neon(process.env.DATABASE_URL);
  // A job page left open since before the current build (api/lib/page-rev.js)
  // is not shown what it would act on wrongly. An archived job reads to it as
  // a deleted one, and is not listed among the stored jobs: a page from before
  // the archive took one for a job that had dropped off the index, put it
  // back, and saved every job again from its own copy — on every reload. And
  // the old single list reads as empty: a page from before the failed-read
  // fix saved it over the stored records, and at every load posted its daily
  // rows again, deleted ones with them.
  const fromOldJobPage = Boolean(oldJobPage(req));

  // ── Batch GET: fetch multiple keys in one query ──
  if (key === '_batch' && req.method === 'GET') {
    const keysParam = req.query.keys;
    if (!keysParam) return res.status(400).json({ error: 'keys query param required (comma-separated)' });
    // Filter to keys that are both syntactically allowed AND permitted for this user's divisions.
    // Leaving out keys the user can't access (rather than 403) keeps batch reads
    // resilient when a UI batch list happens to include cross-division keys.
    // Each key left out so is named under `refused` (only where there is
    // one): those the caller has no access to, and those its level in the
    // key's division does not read (LEVEL3_ONLY). A page that reads only
    // `values` sees what it saw before; nothing is left out unsaid.
    const asked = [...new Set(keysParam.split(',').filter(isAllowedKey))];
    const refused = asked.filter(k => !isKeyAllowedForUser(k, payload) || (level3OnlyKey(k) && belowLevel3For(k, payload))
      || (crmOnlyKey(k) && notCrmReaderFor(k, payload)));
    const keys = asked.filter(k => !refused.includes(k));
    // Who may read these, and what of them, depends on who asks: no copy
    // kept by the browser for whoever signs in next.
    if (asked.some(k => level3OnlyKey(k) || crmOnlyKey(k) || COST_ROWS_RE.test(k) || LIST_BLOB_KEYS.has(k) || JV.isScheduleKey(k))) noStore(res);
    const answer = values => Object.assign({ values }, refused.length ? { refused } : {});
    // Asked with versions=1 (api/lib/job-version.js): each versioned key's
    // version and age beside the values, read in the same statement (one
    // reading of the database's clock per row), and the machines renamed
    // in the division of the job keys returned; a list key's version and age
    // too (api/lib/list-entries.js). Without it, as before.
    const withVersions = JV.wantsVersions(req);
    const versions = {}, ages = {};
    if (!keys.length) return res.json(withVersions ? Object.assign(answer({}), { versions, ages }) : answer({}));
    const scopedKeys = keys.map(k => `${payload.companyCode}:${k}`);
    const rows = withVersions
      ? await sql`
          SELECT key, value,
                 to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
                 FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) * 1000)::float8 AS age
          FROM app_data WHERE key = ANY(${scopedKeys})
        `
      : await sql`SELECT key, value FROM app_data WHERE key = ANY(${scopedKeys})`;
    const prefix = payload.companyCode + ':';
    const result = {};
    rows.forEach(r => {
      const k = r.key.replace(prefix, '');
      result[k] = fromOldJobPage && PROJECT_BLOB_RE.test(k) && isArchivedRecord(r.value) ? null : withoutStamps(k, r.value);
      // A value held back from an out-of-date page (above) has no version.
      if (withVersions && (JV.isVersionedKey(k) || LE.isListKey(k))) {
        const hidden = result[k] === null && r.value !== null;
        versions[k] = hidden ? null : r.version;
        ages[k] = hidden ? null : r.age;
      }
    });
    // The crew Scheduler's bookings and crews: without who added each and
    // when (api/lib/scheduler-entries.js forReader), as the single read.
    keys.filter(k => (k === 'fct_scheduler_assignments' || k === 'fct_scheduler_crews') && Object.prototype.hasOwnProperty.call(result, k))
      .forEach(k => { result[k] = require('../lib/scheduler-entries').forReader(k, result[k]); });
    // Cost Tracking's rows below level 3: id, codes and status (above), and
    // the keys so sent named under `moneyHidden`.
    const moneyHidden = keys.filter(k => COST_ROWS_RE.test(k) && belowLevel3For(k, payload));
    moneyHidden.forEach(k => {
      if (Object.prototype.hasOwnProperty.call(result, k)) result[k] = costRowsShown(result[k]);
    });
    // And the records whose money a page's level is not sent (api/lib/page-money.js).
    moneyHidden.push(...require('../lib/page-money').batchHide(keys, result, payload, res));
    // A division's lists below level 3: without rates or supplier details
    // (listsForCaller above).
    keys.filter(k => LIST_BLOB_KEYS.has(k) && Object.prototype.hasOwnProperty.call(result, k))
      .forEach(k => { result[k] = listsForCaller(k, result[k], payload); });
    // What is sent of the old trucking list depends on who asks (above): no
    // copy kept by the browser for whoever signs in next.
    if (keys.includes(OLD_TRUCKING_KEY)) {
      noStore(res);
      if (Object.prototype.hasOwnProperty.call(result, OLD_TRUCKING_KEY)) {
        result[OLD_TRUCKING_KEY] = oldTruckingForCaller(result[OLD_TRUCKING_KEY], payload);
      }
    }
    // Nor of a job's record (above).
    if (keys.some(carriesJobMoney)) {
      noStore(res);
      keys.filter(k => carriesJobMoney(k) && Object.prototype.hasOwnProperty.call(result, k))
        .forEach(k => { result[k] = jobForCaller(k, result[k], payload); });
    }
    // Nor of a job's construction schedule: to the sales level without its
    // PM (scheduleForCaller above).
    keys.filter(k => JV.isScheduleKey(k) && Object.prototype.hasOwnProperty.call(result, k))
      .forEach(k => { result[k] = scheduleForCaller(k, result[k], payload); });
    // Nor of the Dust Control money below level 3 in Dust Control, as on a
    // single read (api/lib/dust-money.js); those keys named under moneyHidden.
    // The old Dust Control rows record, below level 3 there: left out and
    // named under refused.
    if (keys.some(k => require('../lib/dust-money').isMoneyKey(k) || k === 'dust_rows')) {
      noStore(res);
      moneyHidden.push(...await require('../lib/dust-money').batchHide(sql, payload, keys, result));
      require('../lib/dust-money').batchRefused(keys, payload).forEach(k => { delete result[k]; refused.push(k); });
    }
    // Nor an inventory list's stamps of who (inventoryShown above).
    keys.filter(k => INVENTORY_RE.test(k) && Object.prototype.hasOwnProperty.call(result, k))
      .forEach(k => { result[k] = inventoryShown(result[k]); });
    const versioned = withVersions
      ? Object.assign({ versions, ages }, await renamesFor(sql, payload.companyCode, Object.keys(result).filter(k => PROJECT_BLOB_RE.test(k))))
      : {};
    return res.json(Object.assign(answer(result), moneyHidden.length ? { moneyHidden } : {}, versioned));
  }

  // GET /api/data/_keys?prefix=fct_paving_project_
  //   → { prefix, ids: ['abc', 'def', ...] }
  //
  // Lists the project ids this company has stored under one project-blob
  // prefix. Used by the client's project recovery pass, which previously
  // asked /api/projects for ids — that reads the normalized table, which only
  // ever receives turf projects, so paving and kiewit recovered nothing.
  //
  // Deliberately NOT a general key scanner: the prefix must be one of the
  // job divisions' project prefixes, so this cannot be turned into an
  // enumeration of auth, config or any other blob. Returns ids only; the caller fetches the
  // blobs it actually wants through _batch.
  if (key === '_keys' && req.method === 'GET') {
    const prefix = String(req.query.prefix || '');
    if (!KEY_SCAN_PREFIXES.includes(prefix)) {
      return res.status(400).json({ error: `prefix must be one of: ${KEY_SCAN_PREFIXES.join(', ')}` });
    }
    // Division access is decided by the prefix itself; the suffix is a project
    // id and carries no authorization meaning.
    if (!isKeyAllowedForUser(prefix + 'x', payload)) {
      return res.status(403).json({ error: 'You do not have access to this division\'s data' });
    }
    const scoped = `${payload.companyCode}:${prefix}`;
    // LEFT(...)= rather than LIKE: in SQL LIKE an underscore matches any single
    // character, so 'fct_project_%' also matches 'fct_projects_index' and any
    // other near-miss key. Comparing a fixed-length slice has no wildcards.
    // Tombstones are skipped: deleting a project stores null under its key
    // rather than removing the row, so a null here means "deleted", not
    // "lost". That null is JSON null, which `value IS NOT NULL` alone let
    // through (it is not SQL NULL), so every deleted job was listed too.
    // Callers can therefore treat every id returned as a project that should
    // exist.
    // Nor, to a job page that is out of date, the archived ones (above).
    const rows = await sql`
      SELECT key FROM app_data
      WHERE LEFT(key, ${scoped.length}) = ${scoped} AND value IS NOT NULL AND value <> 'null'::jsonb
        AND (NOT ${fromOldJobPage}::boolean OR value->'archived' IS DISTINCT FROM 'true'::jsonb)
    `;
    const ids = rows
      .map(r => r.key.slice(scoped.length))
      .filter(id => /^[a-zA-Z0-9_-]+$/.test(id));
    return res.json({ prefix, ids });
  }

  if (!isAllowedKey(key)) {
    return res.status(400).json({ error: `Unknown key "${key}". Allowed: ${ALLOWED_KEYS.join(', ')}, fct_project_*, fct_trend_*` });
  }

  if (!isKeyAllowedForUser(key, payload)) {
    // Read-only escape hatch: intercompany users can GET the quarry daily and
    // crushing blobs so the IC Quarry sub-tab can render labor hours (both are
    // auto-pulled into the per-location IC rollup) without granting them
    // broader quarry-division access.
    if (!isIcQuarryReadOnlyGet(key, payload, req.method)) {
      return res.status(403).json({ error: 'You do not have access to this division\'s data' });
    }
  }
  // A partial update of a record with money in it that this caller's level
  // is not sent (api/lib/page-money.js): refused. No page sends one.
  if (require('../lib/page-money').refusesWrite(key, req.method, payload)) {
    return res.status(403).json({ error: 'Refused', detail: 'Pay rates are level 3 and admin only, so this was not saved.' });
  }

  // Keys read here but never written here (NOT_WRITTEN_HERE): no page saves
  // them through this endpoint, and a save of one skipped the checks of the
  // endpoint that does write it.
  if ((req.method === 'PUT' || req.method === 'PATCH') && Object.prototype.hasOwnProperty.call(NOT_WRITTEN_HERE, key)) {
    return res.status(403).json({ error: NOT_WRITTEN_HERE[key] });
  }

  // Inventory, Scale of Economy entries and the Financials settings, below
  // level 3 in the key's division (LEVEL3_ONLY): not read, merged into or
  // saved. The inventory's whole save is taken in, its stored entries kept
  // (the PUT handler). Who may read them depends on who asks: no copy kept
  // by the browser for whoever signs in next.
  const level3Only = level3OnlyKey(key);
  if (level3Only && req.method === 'GET') noStore(res);
  const keepsInventory = req.method === 'PUT' && INVENTORY_RE.test(key) && belowLevel3For(key, payload);
  if (level3Only && !keepsInventory && ['GET', 'PUT', 'PATCH'].includes(req.method) && belowLevel3For(key, payload)) {
    return refuseLevel3(res, level3Only, req.method !== 'GET');
  }
  // Below level 3 in Dust Control: the dust lists and settings saved here,
  // and the old Dust Control rows record read or saved, refused. No page
  // does either; the Dust Control page saves its lists through
  // /api/dust-config, which keeps the pay rates (api/lib/dust-money.js).
  const dustRefused = require('../lib/dust-money').refusesData(key, req.method, payload);
  if (dustRefused) return res.status(dustRefused.status).json(dustRefused.body);
  // The main workspace's Dust Control records from before companies were
  // separated (api/lib/own-records.js), saved here at level 3: from a
  // preview, while the old record is still to be copied to it on the live
  // site, refused as the Dust Control page's own save is (written there, a
  // record of its own would stop the copy for good); on the live site the
  // copy is made first and the save lands on it. No page saves them here.
  if ((req.method === 'PUT' || req.method === 'PATCH') && (key === 'dust_lists' || key === 'dust_settings')) {
    const notOnPreview = await require('../lib/own-records').ownerSaveRefusal(sql, payload.companyCode, [key]);
    if (notOnPreview) return res.status(409).json({ error: 'Not saved on a preview', detail: notOnPreview });
  }
  // The CRM and Lucius, read or saved whole below the levels whose page shows
  // them (CRM_ONLY): refused, in the same shape. No page of those levels
  // saves them (they have no CRM tab), so a save is never taken in blind,
  // over records its sender cannot read; their changes one at a time are
  // held to the same levels (LE.handlePost).
  const crmOnly = crmOnlyKey(key);
  if (crmOnly && req.method === 'GET') noStore(res);
  if (crmOnly && ['GET', 'PUT', 'PATCH'].includes(req.method) && notCrmReaderFor(key, payload)) {
    const saving = req.method !== 'GET';
    return res.status(403).json({ error: 'Refused', detail: `${crmOnly.what} sales, level 3 and admin only${saving ? ', so this was not saved.' : '.'}` });
  }

  // Namespace the DB key by company so each company's data is isolated
  const scopedKey = `${payload.companyCode}:${key}`;
  if (req.method === 'PATCH' && /^fct_trucking_(?:labor_)?schedule$/.test(key)) return require('../lib/dispatch-entries').refusePatch(res);

  // The crew Scheduler's bookings, site times and notes, and its crews
  // (api/lib/scheduler-entries.js): changed one at a time on the version read
  // (POST), and merged by id when the page saves them whole (the PUT handler,
  // after the wipe check). Never by a partial update, which no page sends.
  const SE = key === 'fct_scheduler_assignments' || key === 'fct_scheduler_crews' ? require('../lib/scheduler-entries') : null;
  if (SE && req.method === 'POST') return SE.handlePost(sql, req, res, payload, key, scopedKey);
  if (SE && req.method === 'PATCH') return SE.refusePatch(res);
  // Quarry Sales Tracking's lines (api/lib/quarry-entries.js): changed one
  // line at a time, or several all or nothing, on the version read (POST),
  // as the Quarry page does from build 1 (7B-2) and Mathis does. Never by a
  // partial update. Its whole save (PUT, below) is weighed by the page's
  // build (QE.refuseWholeSave): refused from every page since 7B-2.
  const QE = QUARRY_ENTRIES.isOpKey(key) ? QUARRY_ENTRIES : null;
  if (QE && req.method === 'POST') return QE.handlePost(sql, req, res, payload, key, scopedKey);
  if (QE && req.method === 'PATCH') return QE.refusePatch(res);
  // A list changed one entry at a time, on the version read
  // (api/lib/list-entries.js): no page sends one yet. Every other method is
  // answered as before.
  // An inventory entry changed one at a time, with its cost row
  // (api/lib/linked-entries.js): level 3 and admin only, refused before
  // anything is read.
  if (req.method === 'POST' && INVENTORY_RE.test(key)) return require('../lib/linked-entries').handleInventoryPost(sql, req, res, payload, key);
  if (req.method === 'POST') return LE.handlePost(sql, req, res, payload, key, scopedKey);

  if (req.method === 'GET') {
    // The job index says which build of the job pages this server takes
    // this caller's saves from in its division (api/lib/page-rev.js): a page
    // that finds itself older shows that it is out of date, before a save of
    // its is refused. Advisory. The job floor (minPageRevFor), or the lists'
    // (MIN_LIST_REV) for a caller who may change some list in the division
    // (list-entries.js mayWriteListsIn): a person whose page offers no list
    // edit is not asked to reload for the lists, and their job saves and
    // daily entries are taken from build 5 on.
    if (JOB_INDEX_KEYS.has(key)) {
      const division = divisionForKey(key) || 'turf';
      res.setHeader('X-FCT-Min-Page-Rev', String(Math.max(minPageRevFor(payload, division),
        LE.mayWriteListsIn(payload, division) ? MIN_LIST_REV : 0)));
    }
    // Every Quarry list says the oldest build of the Quarry page the server
    // takes its tabs' changes from (the highest floor, page-rev.js
    // MIN_QUARRY_REV): a page of an older build says it is out of date
    // before a save of its is refused. Advisory; a read is never refused.
    if (/^fct_quarry_/.test(key) && maxQuarryRev() > 0) res.setHeader('X-FCT-Min-Quarry-Rev', String(maxQuarryRev()));
    // updated_at is returned so a caller doing a read-modify-write can hand it
    // back as `baseUpdatedAt` on the PUT and have the write rejected if anyone
    // else changed the blob in between. Purely additive — callers that ignore
    // it keep the previous last-writer-wins behaviour. Not for a key that
    // carries a version (a job's record, its schedule, the bonus settings):
    // a save of one names the version below, and is refused `baseUpdatedAt`.
    // Asked with versions=1, a versioned key's record also carries its
    // version and its age, read in the same statement, and a job's the
    // machines renamed in its division (api/lib/job-version.js, renamesFor
    // above), and a list key's its version and age (api/lib/list-entries.js).
    // Without it, as before.
    // Quarry Sales Tracking's too: the version Delete N Rows and Bulk Upload
    // name as read (quarry-entries.js), to the microsecond.
    const withVersion = JV.wantsVersions(req) && (JV.isVersionedKey(key) || LE.isListKey(key) || Boolean(QE));
    const rows = withVersion
      ? await sql`
          SELECT value, updated_at,
                 to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
                 FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) * 1000)::float8 AS age
          FROM app_data WHERE key = ${scopedKey}
        `
      : await sql`SELECT value, updated_at FROM app_data WHERE key = ${scopedKey}`;
    const versioned = async hidden => (!withVersion ? {} : Object.assign(
      { version: !hidden && rows.length ? rows[0].version : null, age: !hidden && rows.length ? rows[0].age : null },
      PROJECT_BLOB_RE.test(key) ? await renamesFor(sql, payload.companyCode, [key]) : {}));
    let value = rows.length ? rows[0].value : null;
    // To a job page that is out of date: no old single list, and an archived
    // job as a deleted one (above).
    if (fromOldJobPage && (OLD_JOB_LIST_KEYS.has(key) || (PROJECT_BLOB_RE.test(key) && isArchivedRecord(value)))) {
      return res.json(Object.assign({ value: null, updated_at: null }, await versioned(true)));
    }

    // A payroll row that outlived its timesheet entry is a row nobody can
    // remove: the Other Billing tab refuses to delete payroll's rows, and
    // payroll can only un-approve an entry that still exists and still owns
    // that id. So the list is healed on the way out, the same way api/trucking
    // and api/dust-rows heal theirs. Non-fatal and a no-op in the steady state:
    // it costs one indexed lookup, and only when the list actually carries
    // injected rows.
    if (key === 'dust_other_billing_rows' && Array.isArray(value)) {
      try {
        const swept = await sweepInjectedObRows(sql, payload.companyCode, value);
        value = swept.rows;
      } catch (err) {
        console.error('[dust-ob-injected] GET sweep failed:', err.message);
      }
    }
    // An inventory list: without its stamps of who (inventoryShown above).
    if (INVENTORY_RE.test(key)) value = inventoryShown(value);

    // Without the server's write stamps (above); before the Dust Control
    // money answer below, which answers two of those lists. Quarry Sales
    // Tracking keeps `_l`, the version each line was read at, and a line
    // with no id of its own (or one an earlier line has) is given one first
    // (quarry-entries.js forReader); its updated_at then the heal's.
    if (QE) {
      const shown = await QE.forReader(sql, payload.companyCode, key, value);
      value = shown.value;
      if (shown.version && rows.length) {
        rows[0].updated_at = shown.version;
        if (withVersion) rows[0].version = shown.version;
      }
    } else value = withoutStamps(key, value);

    // Dust Control money below level 3 in Dust Control (api/lib/dust-money.js):
    // Product Cost pay rates, the lists' pay rates, and the amounts of rows
    // billed through Intercompany are not sent, and the answer says so
    // (moneyHidden) at that level, even an empty one. Its updated_at as
    // stored. Not kept by the browser, at any level.
    if (require('../lib/dust-money').isMoneyKey(key)) {
      noStore(res);
      const shown = await require('../lib/dust-money').dataForCaller(sql, payload, key, value);
      return res.json(Object.assign({
        value: shown.value,
        updated_at: rows.length && rows[0].updated_at ? new Date(rows[0].updated_at).toISOString() : null,
      }, shown.moneyHidden ? { moneyHidden: true } : {}, await versioned(false)));
    }

    // The old trucking list: without rates to the sales level (above).
    if (key === OLD_TRUCKING_KEY) {
      noStore(res);
      value = oldTruckingForCaller(value, payload);
    }
    // A job's record: below level 3, without its bid prices (above). Its
    // updated_at as stored.
    if (carriesJobMoney(key)) {
      noStore(res);
      const asStored = value;
      value = jobForCaller(key, value, payload);
      // A Payroll page left open since before Payroll read a job's machines
      // from its own endpoint reads the job's record for them, and the sales
      // level is sent it without them (SALES_CARD_JOB_KEYS). A login with
      // payroll access and the job's division is sent them on that read, as
      // from /api/timesheet-job-costcodes (api/lib/payroll-machines.js), and
      // nothing else of the card. Only on a single read that names no page
      // build and comes from payroll.html: the job pages name their build on
      // every request, and never get them so. Who gets them is decided by
      // the login (readsJobMachines), not by the page.
      if (fromOldPayrollTab(req) && PROJECT_BLOB_RE.test(key) && salesFor(key, payload)
          && readsJobMachines(payload, divisionForKey(key) || 'turf')
          && value && typeof value === 'object' && !Array.isArray(value)
          && asStored && typeof asStored === 'object' && !Array.isArray(asStored) && Array.isArray(asStored.assigned_equipment)) {
        value = Object.assign({}, value, { assigned_equipment: assignedMachines(asStored) });
        console.log(`[old-payroll-tab] machines sent with ${key} to ${payload.username || payload.userId} (${payload.companyCode})`);
      }
    }

    // A division's lists: below level 3, without rates or supplier details
    // (listsForCaller above). Its updated_at as stored. Not kept by the
    // browser.
    if (LIST_BLOB_KEYS.has(key)) {
      noStore(res);
      value = listsForCaller(key, value, payload);
    }

    // A job's construction schedule: to the sales level without its PM
    // (scheduleForCaller above). Its updated_at as stored. Not kept by the
    // browser.
    if (JV.isScheduleKey(key)) {
      noStore(res);
      value = scheduleForCaller(key, value, payload);
    }

    // Cost Tracking's rows: below level 3, each row's id, codes and status,
    // and the answer says so (COST_ROWS_RE above). Not kept by the browser.
    // The crew Scheduler's bookings and crews: without who added each and
    // when, which no page shows (scheduler-entries.js forReader).
    if (SE) value = SE.forReader(key, value);

    let moneyHidden = false;
    if (COST_ROWS_RE.test(key)) {
      noStore(res);
      if (belowLevel3For(key, payload)) { value = costRowsShown(value); moneyHidden = true; }
    }
    // And the records whose money a page's level is not sent: said on every
    // answer below that level, not kept by the browser (api/lib/page-money.js).
    const pageMoney = require('../lib/page-money').forCaller(key, value, payload);
    if (pageMoney.applies) { noStore(res); value = pageMoney.value; moneyHidden = moneyHidden || pageMoney.moneyHidden; }

    return res.json(Object.assign({
      value,
      updated_at: rows.length && rows[0].updated_at
        ? new Date(rows[0].updated_at).toISOString()
        : null,
    }, moneyHidden ? { moneyHidden: true } : {}, await versioned(false)));
  }

  if (req.method === 'PUT') {
    let { value } = req.body;
    if (value === undefined) {
      return res.status(400).json({ error: '`value` field is required in request body' });
    }
    // A job's record and a job's construction schedule are records: a value
    // that is not one (an array, text, a number, true) is refused, at every
    // level. No page sends one. Stored, every page loaded it as a job, and the
    // keeps below, which weigh a record (the sales level's PM, contract,
    // invoices and pin; the prices below level 3), let it through whole: a
    // save that took them all, a delete by a level that may not delete.
    if ((PROJECT_BLOB_RE.test(key) || JV.isScheduleKey(key))
        && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
      return res.status(400).json({ error: '`value` must be a record (an object), or null to delete it.' });
    }

    // A job is saved only by a page of the current build (api/lib/page-rev.js).
    // A tab left open runs the page it loaded, and one from before a fix went
    // on saving its own copy of every job over the stored ones: all of a
    // job's record refused here — a save, a delete, an archive. So are its
    // construction schedule and the division's bonus settings, which carry a
    // version as a job's record does (api/lib/job-version.js) and which no
    // page before build 5 can send. A schedule's refusal is a 401, which
    // every old build answers by signing out (refuseOldSchedule); a bonus
    // key reaches here only at level 3 (LEVEL3_ONLY above), where the old
    // pages show the reload line.
    if (JV.isVersionedKey(key) && !isCurrentPage(req, payload, divisionForKey(key) || 'turf')) {
      const what = `${value === null ? 'a delete' : 'a save'} of ${key}`;
      // Unless it changes nothing (api/lib/old-page-saves.js): a job's record
      // as this caller is sent it, which such a page saves after an Inventory
      // entry's edit it has just saved; a schedule with only the one-time
      // cleanup of its rows, which it saves as it opens one. Answered ok, and
      // nothing written: refused, the first said a change that was saved was
      // not, and the second signed the tab out though nothing was changed.
      if (value !== null && (PROJECT_BLOB_RE.test(key) || JV.isScheduleKey(key))) {
        let unchanged = false;
        try {
          const now = await sql`SELECT value FROM app_data WHERE key = ${scopedKey}`;
          const was = now.length ? now[0].value : null;
          if (PROJECT_BLOB_RE.test(key)) unchanged = sameJobCopy(value, jobForCaller(key, was, payload));
          else {
            const jobKey = key.replace('conschedule_', 'project_');
            const job = await sql`SELECT value FROM app_data WHERE key = ${`${payload.companyCode}:${jobKey}`}`;
            // Weighed without the PM where the caller is the sales level, or
            // the copy was read so (pmHidden): such a copy holds none, and a
            // save of one keeps the stored PM. Nothing is written here.
            const pmOff = (salesFor(key, payload) || readsPmHidden(value)) ? v => keepSchedulePm(v, null) : v => v;
            unchanged = scheduleCleanupOnly(pmOff(value), pmOff(was), {
              job: job.length ? jobForCaller(jobKey, job[0].value, payload) : null,
              companyName: payload.companyName, companyCode: payload.companyCode, now: Date.now(),
            });
          }
        } catch (err) { console.error('[data] old page\'s save unread against the stored one:', err.message); }
        if (unchanged) return res.json({ ok: true });
      }
      return JV.isScheduleKey(key) ? refuseOldSchedule(res, req, payload, what) : refuseOldPage(res, req, payload, what);
    }
    // Nor, from such a page, Cost Tracking's rows or the Scale of Economy
    // units, which it saves beside a job's record (savedWithJobs above):
    // refused as its job's save is, at every level, so that neither half of
    // the change is saved without the other.
    if (savedWithJobs(key) && !isCurrentPage(req, payload, divisionForKey(key) || 'turf')) {
      return refuseOldPage(res, req, payload, `a save of ${key}`);
    }
    // A quarry list changed one line at a time (quarry-entries.js) is never
    // saved whole once its key has a floor (page-rev.js MIN_QUARRY_REV; Sales
    // Tracking from 7B-2): below the floor (an older Quarry tab, which names
    // no build) it is refused with the reload line, logged, at the lists'
    // place, before the level, pay and wipe checks (an old page shows a 403
    // as "kept locally"); from a page of build 1 on (which never sends one),
    // "saved one line at a time". A delete and ?force=1 alike, at every
    // level, nothing written.
    if (QE && QE.refuseWholeSave(req, res, payload, key, `${value === null ? 'a delete' : 'a save'} of ${QE.tabName(key)}`)) return;
    // A list (api/lib/list-entries.js: a division's pick lists and suppliers,
    // the CRM's records, the construction templates, the Scale of Economy
    // entries and units, Lucius's fields and spots) is saved whole only by a
    // page of build 8 on (MIN_LIST_REV), which changes a list one entry at a
    // time and saves one whole only on the version it read (a CSV Replace
    // all). An older page saves the whole list from the copy it holds, and
    // took back whatever a colleague had added, changed or removed since:
    // refused with the reload line, which every build shows as not kept, at
    // every level and before the level check below (an old page shows a 403
    // as "kept locally"), logged. Then who may change every list the key
    // holds (LIST_LEVELS). Then the version: a save on the version it read
    // is written only over that version (below); one that names none only
    // makes the list where there is none yet, and over one is told it
    // changed (Conflict); the stamp Procurement's old supplier add sent
    // (baseUpdatedAt) is not taken for a list.
    // A build 5 to 7 tab's map of the Scale of Economy units, sent without a
    // version, is weighed instead (list-entries.js saveOldUnitMap): such a
    // tab saves the jobs' bid units beside it, and its job saves are taken.
    const listKey = LE.isListKey(key);
    const listBaseNamed = listKey && req.body.baseVersion !== undefined && req.body.baseVersion !== null;
    let listCreate = false;
    if (listKey) {
      const oldUnitMap = SOE_UNITS_RE.test(key) && !listBaseNamed && pageRev(req) < MIN_LIST_REV;
      if (pageRev(req) < MIN_LIST_REV && !oldUnitMap) return refuseOldPage(res, req, payload, `${value === null ? 'a delete' : 'a save'} of the list ${key}`);
      const words = LE.wholeSaveRefusal(payload, key);
      if (words) {
        console.warn(`[data] refused a whole save of ${key}: user ${payload.username || payload.userId}`);
        return res.status(403).json({ error: 'Refused', detail: words });
      }
      if (oldUnitMap) return LE.saveOldUnitMap(sql, req, res, payload, key, scopedKey, value);
      if (!listBaseNamed && req.body.baseUpdatedAt !== undefined && req.body.baseUpdatedAt !== null) {
        return res.status(400).json({ error: JV.SEND_BASE_VERSION });
      }
      listCreate = !listBaseNamed;
    }
    // A job is deleted (its record made null) only by whom the job pages let
    // delete one: admin and level 3 in its division (perm.canDeleteProject;
    // /api/projects holds the job's rows to the same). A delete takes the
    // whole record, its bid and prices with it, so the money a save below
    // level 3 keeps (below) would be kept from none.
    if (PROJECT_BLOB_RE.test(key) && value === null && !mayPriceBid(payload, divisionForKey(key) || 'turf')) {
      return res.status(403).json({ error: 'Your level in this division cannot delete a job.' });
    }
    // A construction schedule: saved by those whose page edits it, deleted by
    // admin and level 3 alone (scheduleWriteRefusal above).
    if (JV.isScheduleKey(key)) {
      const words = scheduleWriteRefusal(key, value === null, payload);
      if (words) {
        console.warn(`[data] refused ${value === null ? 'a delete' : 'a save'} of ${key}: user ${payload.username || payload.userId}`);
        return res.status(403).json({ error: words });
      }
    }
    // A Mathis save of a schedule (api/lib/mathis-knobs.js): only by whom may
    // change one from chat, before its base version is read, so a login the
    // tiers refuse is told so, never Conflict. A page's own save never meets it.
    if (MK.isScheduleKeyAny(key)) {
      const mathisWords = MK.scheduleRefusal(req, key, payload, value === null);
      if (mathisWords) return res.status(403).json({ error: 'Refused', detail: mathisWords });
    }
    // Its save of the job index moves the stamp alone. Every daily entry
    // saves the index, so refusing it would tell a foreman on an open tab
    // that an entry which was saved was not; and the stamp is what has the
    // other pages read the jobs and rows again. But the list is the stored
    // one's: this page's was read before a colleague made a job, or archived
    // one, and saved, took that job off everyone's list.
    // So too a save of the index by a login below level 3 in its division
    // (mayPriceBid), from any page, in each of the four job divisions. No
    // page below level 3 makes, deletes, archives or restores a job (Add
    // Project and Delete are level 3's and admin's on all four job pages,
    // Archive Job and Restore Turf's level 3's and admin's alone:
    // perm.canDeleteProject), so its lists change nothing of its own.
    // Stored as sent, a job it left off `ids`, or listed under `archived`,
    // went off the server's readers of the index (the timesheet job picker,
    // the Scheduler board, the reports, the purchase orders' job list) as if
    // archived, until another page's save wrote it back: an archive by a
    // level that may not make one (mayArchiveJob). Where no index is stored
    // at all, or one in an older shape with no list of jobs (a bare list), its
    // save makes one as before: a page that finds the jobs with no index
    // lists them (tracker.html loadProjects).
    const indexDivision = JOB_INDEX_KEYS.has(key) ? (divisionForKey(key) || 'turf') : null;
    const indexOldPage = indexDivision !== null && !isCurrentPage(req, payload, indexDivision);
    let indexKept = indexOldPage;
    let indexHeld;   // the index as stored, where read below
    if (indexDivision !== null && !indexOldPage && !mayPriceBid(payload, indexDivision)) {
      const cur = await sql`SELECT value FROM app_data WHERE key = ${scopedKey}`;
      indexHeld = cur.length ? cur[0].value : null;
      indexKept = Boolean(indexHeld) && typeof indexHeld === 'object' && !Array.isArray(indexHeld) && Array.isArray(indexHeld.ids);
    }
    if (indexKept) {
      const ts = Number(value && typeof value === 'object' && !Array.isArray(value) ? value._ts : NaN);
      // A stamp is a time in milliseconds: one the column cannot hold is none.
      if (Number.isSafeInteger(Math.trunc(ts)) && ts > 0) {
        // But a job it lists that the stored list has not, and that has a
        // record of its own, not deleted (null) and not archived, is listed
        // again: what a current page's read of the jobs does (its scan of
        // the records, loadProjects). Such a page finds that job in its own
        // scan on every read of the jobs and saves its list; kept as stored,
        // the next read found it missing again, and the page saved again: a
        // save a minute for as long as it stayed open, every page reading
        // the jobs again after each.
        // A current page is sent the archived jobs too, and its scan lists
        // one the stored lists have not as well: Turf's under `archived`
        // (tracker.html _archivedBack), so there it is listed again under
        // `archived`, and a live job it names there under the jobs, each
        // where its record files it; the other divisions' pages keep no list
        // of archived jobs and list it with the jobs (their scan of the
        // records), so there it is listed again with the jobs, as their save
        // stored it before. So too a job of the old single list with no
        // record yet, which its scan lists (pass 1). Only a job the stored
        // lists have not: nothing listed is moved or taken off.
        const idsOf = list => (Array.isArray(list) ? list.filter(id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)) : []);
        const turfIndex = key === 'fct_projects_index';
        const sentIds = idsOf(value.ids);
        const sentArchived = !indexOldPage && turfIndex ? idsOf(value.archived) : [];
        let back = [], backArchived = [];
        if (sentIds.length || sentArchived.length) {
          let was = indexHeld;
          if (was === undefined) {
            const cur = await sql`SELECT value FROM app_data WHERE key = ${scopedKey}`;
            was = cur.length ? cur[0].value : null;
          }
          if (was && typeof was === 'object' && !Array.isArray(was) && Array.isArray(was.ids)) {
            const listed = new Set([...was.ids, ...(Array.isArray(was.archived) ? was.archived : [])].map(String));
            const missing = [...new Set(sentIds.concat(sentArchived).filter(id => !listed.has(id)))];
            if (missing.length) {
              const prefix = `${payload.companyCode}:${JOB_RECORD_PREFIX[key]}`;
              const found = await sql`
                SELECT key, jsonb_typeof(value) AS kind, (value->'archived' IS NOT DISTINCT FROM 'true'::jsonb) AS is_archived FROM app_data
                WHERE key = ANY(${missing.map(id => prefix + id)})
              `;
              const idOf = r => String(r.key).slice(prefix.length);
              const archivedOf = new Map(found.filter(r => r.kind === 'object').map(r => [idOf(r), r.is_archived === true]));
              // And, for a current page, a job of the old single list (fct_projects
              // and its like) with no record of its own at all, not a deleted one:
              // its scan puts that job back on its list (tracker.html loadProjects,
              // pass 1) at every read, and gives it a record where its level may.
              let fromOldList = new Set();
              const noRow = indexOldPage ? [] : missing.filter(id => !found.some(r => idOf(r) === id));
              if (noRow.length) {
                const old = await sql`SELECT value FROM app_data WHERE key = ${`${payload.companyCode}:${key.replace(/_index$/, '')}`}`;
                const list = old.length && Array.isArray(old[0].value) ? old[0].value : [];
                const onList = new Set(list.filter(j => j && typeof j === 'object' && j.id != null).map(j => String(j.id)));
                fromOldList = new Set(noRow.filter(id => onList.has(id)));
              }
              back = missing.filter(id => archivedOf.get(id) === false || (archivedOf.get(id) === true && !indexOldPage && !turfIndex)
                || fromOldList.has(id));
              backArchived = missing.filter(id => archivedOf.get(id) === true && !indexOldPage && turfIndex);
            }
          }
        }
        await sql`
          -- Not a versioned key: the job index, which every daily entry saves.
          UPDATE app_data
          SET value = jsonb_set(
                CASE WHEN jsonb_typeof(value->'ids') = 'array'
                     THEN jsonb_set(value, '{ids}', (value->'ids') || COALESCE((
                       SELECT jsonb_agg(to_jsonb(x)) FROM unnest(${back}::text[]) AS x
                       WHERE NOT ((app_data.value->'ids') ? x)
                         AND NOT COALESCE((app_data.value->'archived') ? x, false)), '[]'::jsonb))
                       || (CASE WHEN cardinality(${backArchived}::text[]) > 0
                                THEN jsonb_build_object('archived',
                                  (CASE WHEN jsonb_typeof(value->'archived') = 'array' THEN value->'archived' ELSE '[]'::jsonb END) || COALESCE((
                                    SELECT jsonb_agg(to_jsonb(x)) FROM unnest(${backArchived}::text[]) AS x
                                    WHERE NOT ((app_data.value->'ids') ? x)
                                      AND NOT COALESCE((app_data.value->'archived') ? x, false)), '[]'::jsonb))
                                ELSE '{}'::jsonb END)
                     ELSE value END,
                '{_ts}', to_jsonb(${Math.trunc(ts)}::bigint)),
              updated_at = NOW()
          WHERE key = ${scopedKey} AND jsonb_typeof(value) = 'object'
        `;
      }
      return res.json({ ok: true, listKept: true });
    }

    // Nor does it save the old single list (fct_projects and its like). No
    // page has saved one since each job was given a record of its own, but
    // the pages still read it: a job on it with no record is put back as a
    // job, and where there is no index at all it is taken for the jobs.
    if (OLD_JOB_LIST_KEYS.has(key) && !isCurrentPage(req, payload, divisionForKey(key) || 'turf')) {
      return refuseOldPage(res, req, payload, `a save of the old job list ${key}`);
    }
    // Nor, below level 3 in its division, by anyone: its jobs carry their bid
    // prices and the Daily Tracking rows they still hold, whose money is
    // taken when the row is moved out (api/lib/daily-money.js). No page saves
    // it at any level.
    if (OLD_JOB_LIST_KEYS.has(key) && !mayPriceBid(payload, divisionForKey(key) || 'turf')) {
      return refuseOldJobList(res);
    }

    // Machines renamed from the equipment register (api/equipment-rename.js).
    // A tab that loaded before a rename still holds the old names, and its
    // next save of a list, a job, the Inventory or Trucking tab, the quarry's
    // days or the Scheduler would put them back. Each old name is renamed
    // here, before anything below weighs the save — so a stale list differs
    // from the stored one in nothing but what it changed, and the wipe check
    // does not take its old names for entries it dropped. A no-op for every
    // other key, and for a company that has renamed nothing.
    value = await renameForSave(sql, payload.companyCode, key, value);
    if (/^fct_trucking_(?:labor_)?schedule$/.test(key)) return require('../lib/dispatch-entries').saveWhole(sql, req, res, payload, key, scopedKey, value);

    // The version the save was read at (api/lib/job-version.js), for a key
    // that carries one: written only over the record at that version, in the
    // write's own statement, and none of the `baseUpdatedAt` check below
    // (which such a key may not send: 400). A save of one that names no
    // version only makes the record, where there is none yet: over one, it
    // is told what the record now is, as a save on an old version is. The
    // version written goes in the answer where the request asks with
    // versions=1.
    const versionedKey = JV.isVersionedKey(key);
    const { base: baseVersion, error: baseError } = JV.readBase(req.body, key);
    if (baseError) return res.status(400).json({ error: baseError });
    // A list key's (api/lib/list-entries.js) the same way, where the save
    // names the version it read: written only over that version, in the
    // write's own statement. One that names none runs as before.
    const { base: listBase, error: listBaseError } = LE.readListBase(req.body, key);
    if (listBaseError) return res.status(400).json({ error: listBaseError });
    // A Mathis save of a job's whole record (api/lib/mathis-knobs.js): a new
    // job (the create knob: level 3 and admin, its record made and listed in
    // one statement); else only a Turf job's archive or restore, on the
    // version it read. A page's own save never meets either.
    if (PROJECT_BLOB_RE.test(key) && value !== null && MK.isMathisCall(req)) {
      if (MK.knob(req, key, 'create') === true) return MK.createJob(sql, req, res, payload, key, value, syncForKey);
      const mathisWhole = await MK.wholeSaveRefusal(sql, req, payload, key, value, baseVersion);
      if (mathisWhole) return res.status(403).json({ error: 'Refused', detail: mathisWhole });
    }
    const answerVersion = (versionedKey || listBase !== null) && JV.wantsVersions(req);
    let writtenVersion = null;

    // Dust Control Other Billing audit: capture previous blob so we can
    // diff it against the incoming one after the upsert lands. Reused
    // below for the bulk-wipe protection check so we only read once.
    let _prevValue = null;
    let _prevValueLoaded = false;
    // Whether that read failed: the checks below then see nothing stored,
    // which the wipe check must not take for an empty list.
    let _prevReadFailed = false;
    async function _loadPrev() {
      if (_prevValueLoaded) return _prevValue;
      try {
        const prev = await sql`SELECT value FROM app_data WHERE key = ${scopedKey}`;
        _prevValue = prev.length ? prev[0].value : null;
      } catch (err) {
        console.error('[data] read prev failed:', err.message);
        _prevReadFailed = true;
      }
      _prevValueLoaded = true;
      return _prevValue;
    }

    // The bulk-wipe check (below): an empty array never replaces a stored
    // list of more than one entry without ?force=1. True where it answered.
    async function refuseEmptyList() {
      if (!(Array.isArray(value) && value.length === 0 && req.query.force !== '1')) return false;
      const prev = await _loadPrev();
      if (!(Array.isArray(prev) && prev.length > 1)) return false;
      console.warn(`[data] refused empty-array PUT for ${scopedKey}: ${prev.length} items would have been wiped`);
      res.status(409).json({
        error: 'Refusing to wipe data',
        detail: `Cannot replace ${prev.length} items in "${key}" with an empty array. Pass ?force=1 to override.`,
      });
      return true;
    }

    let _obOldValue = null;
    if (key === 'dust_other_billing_rows') {
      _obOldValue = await _loadPrev();
    }

    // The intercompany rates are one record, saved whole (saveRates in
    // intercompany.html). A tab still open on a build from before a rate was
    // added (Kiewit Mansio's labor rate, mansioLabor) saves them without it,
    // and the rate would be gone. So a rate a save leaves out is kept as
    // stored: no build drops one, each changes only the ones it shows.
    if (key === 'fct_intercompany_rates' && value && typeof value === 'object' && !Array.isArray(value)) {
      const prev = await _loadPrev();
      if (prev && typeof prev === 'object' && !Array.isArray(prev)) value = Object.assign({}, prev, value);
    }

    // Optimistic concurrency. Shared blobs (above all the intercompany billing
    // list, which trucking and both dust tabs read-modify-write) had no way to
    // detect a concurrent writer: whoever PUT last silently erased the other's
    // entries. A caller that passes the `updated_at` it read gets a 409 instead
    // of overwriting a newer value, and can re-read and retry. Omitting the
    // field keeps the old last-writer-wins behaviour, so no existing caller
    // changes behaviour. Never for a key that carries a version: readBase
    // above refuses it there (400), and its version is checked in the write.
    // A base that matched proves the page read the value as it stands, which
    // the wipe check below takes as leave to drop entries.
    let _baseMatched = false;
    if (req.body.baseUpdatedAt !== undefined && req.body.baseUpdatedAt !== null) {
      const base = Date.parse(req.body.baseUpdatedAt);
      if (isNaN(base)) {
        return res.status(400).json({ error: '`baseUpdatedAt` must be an ISO timestamp' });
      }
      const cur = await sql`SELECT updated_at FROM app_data WHERE key = ${scopedKey}`;
      const curTs = cur.length && cur[0].updated_at ? new Date(cur[0].updated_at).getTime() : null;
      // Compare instants, not strings — the driver may hand back a Date and the
      // client always sends the ISO form, so the two never match textually.
      if (curTs === null || curTs !== base) {
        return res.status(409).json({
          error: 'Conflict',
          detail: `"${key}" changed since it was read. Re-read and retry.`,
          updated_at: curTs === null ? null : new Date(curTs).toISOString(),
        });
      }
      _baseMatched = true;
    }

    // An empty list in place of a stored one of more than one entry, without
    // ?force=1: refused (refuseEmptyList, above). For the Intercompany
    // billing list it is weighed here, on the list as sent: the dust keep
    // next puts entries back into it, and a save that sent none would
    // otherwise go through with every other division's entries gone.
    if (key === 'fct_intercompany_billing_entries' && await refuseEmptyList()) return;

    // Dust Control money (api/lib/dust-money.js): below level 3 in Dust
    // Control a save keeps the pay rates and the amounts billed through
    // Intercompany it was not sent, and so does one built from a copy read
    // without them; the Intercompany billing list saved by a login with dust
    // access has its dust entries priced by the server, and none removed
    // while its row still bills, nor replaced by something that is not a
    // list (409). 503 where what it keeps cannot be read. Where it kept
    // anything, the write is made on the value it read (keptWrite, below).
    // Trucking entries for the hauls saved before companies were separated
    // (api/lib/own-records.js): one for an old haul this company does not
    // hold is left out, and from a preview the main workspace's trucking
    // entries are not changed while its haul list is still to be copied.
    let icLeftOut = null;
    if (key === 'fct_intercompany_billing_entries') {
      const icKept = await require('../lib/own-records').keepIcTruckEntries(sql, payload.companyCode, value);
      if (icKept && icKept.status) return res.status(icKept.status).json(icKept.body);
      if (icKept && icKept.same) return res.json({ ok: true, updated_at: icKept.updatedAt });
      if (icKept) {
        value = icKept.value;
        if (await refuseEmptyList()) return;
      }
      // From a login below Truck Tracking level 2 (level 1, sales, no
      // access: Dust Control and Intercompany logins too), a trucking entry
      // stands as the haul log's row has it, and none is added for a haul
      // the log does not hold: such a login changes no row of the log, and a
      // page loading the log rebuilds rows from these entries
      // (api/lib/haul-log-level.js). An entry left out from a login with
      // Trucking access (a Truck Tracking page opened before that change) is
      // answered 409 Partly saved, the rest stored: a plain 200 had it mark
      // the row "IC Sent".
      const HLL = require('../lib/haul-log-level');
      const icLog = await HLL.keepIcHaulsInLog(sql, payload, value);
      if (icLog && icLog.leftOut && hasDivisionAccess(payload, 'trucking')) icLeftOut = HLL.icLeftOutBody(icLog.leftOut);
      if (icLog && icLog.same) return icLeftOut ? res.status(409).json(icLeftOut) : res.json({ ok: true, updated_at: icLog.updatedAt });
      if (icLog) {
        value = icLog.value;
        if (await refuseEmptyList()) return;
      }
    }

    const DUST_MONEY = require('../lib/dust-money');
    const sentBeforeDustKeep = value;
    const dustKept = await DUST_MONEY.keepOnSave(sql, payload, key, value, req.body);
    if (dustKept && dustKept.status) return res.status(dustKept.status).json(dustKept.body);
    if (dustKept && dustKept.same) return icLeftOut ? res.status(409).json(icLeftOut) : res.json({ ok: true, updated_at: dustKept.updatedAt });
    if (dustKept) value = dustKept.value;
    let dustReprice = dustKept && dustKept.reprice ? dustKept.reprice : null;

    // A job's construction schedule: the version first, then the wipe check
    // below, against the schedule as it stands at that version. Weighed
    // against a newer one — a template a colleague applied, rows a colleague
    // added — the page's copy reads as a wipe and is refused "reload", where
    // it only missed the colleague's save. A version that moved (or a
    // schedule gone) is answered Conflict before it, and so is a save that
    // names none (it only makes a schedule) where one is there; the write
    // below is on the version too, so the schedule checked is the one it
    // replaces. A read that fails is refused as the wipe check's is.
    if (JV.isScheduleKey(key)) {
      let row;
      try { row = await JV.readVersioned(sql, scopedKey); }
      catch (err) {
        console.error('[data] read prev failed:', err.message);
        return refuseUnchecked(res, key);
      }
      if (baseVersion !== null ? JV.refuseOnBase(res, row, { base: baseVersion, key }) : JV.refuseCreate(res, row, { key })) return;
      _prevValue = row.value;
      _prevValueLoaded = true;
    }
    // A list's whole save on the version it read: the version first too, so
    // the wipe checks below weigh it against the list it would replace. A
    // version that moved, or no list there, is answered Conflict before
    // them. (Below level 3 a division's lists are not saved whole at all:
    // the level check above.) One that names no version only makes the
    // list: where there is one, it is answered Conflict here, and the write
    // below makes it only where there is still none.
    if (listBase !== null || listCreate) {
      let row;
      try { row = await JV.readVersioned(sql, scopedKey); }
      catch (err) {
        console.error('[data] read prev failed:', err.message);
        return refuseUnchecked(res, key);
      }
      if (listCreate) {
        if (row.exists) return res.status(409).json(LE.listConflictBody());
      } else if (LE.refuseListOnBase(res, row, { base: listBase, key })) return;
      _prevValue = row.value;
      _prevValueLoaded = true;
    }

    // The inventory, saved from below level 3 (LEVEL3_ONLY above): the
    // stored entries are kept whole. Such a page holds a copy read before it
    // stopped being sent one, or none at all, and the one change it makes to
    // the entries is to let go of a Daily Tracking row it deleted
    // (_detachLinkedRows): an entry it no longer links whose row is gone from
    // Daily Tracking lets go of it here too, and nothing else is taken
    // (api/lib/inventory-links.js). Answered ok, as nothing is for the page
    // to send again: the row's delete lets go of it as well.
    if (keepsInventory) {
      const division = divisionForKey(key) || 'turf';
      try {
        const gone = await rowsLetGoBySave(sql, payload.companyCode, division, value);
        if (gone.length) await unlinkInventoryRows(sql, payload.companyCode, division, gone);
      } catch (err) { console.error('[inventory-links] PUT', key, err.message); }
      return res.json({ ok: true, inventoryKept: true });
    }

    // Bulk-wipe protection: refuse to overwrite a non-trivial existing
    // array blob with an empty array. This is the single catastrophic
    // failure mode for all the division blobs (paving cost rows, POs,
    // trucking, quarry daily/crushing/sales, dust other billing, etc.) —
    // a frontend race or stale poll that submits `[]` would silently
    // wipe everything. Single-row deletes still work because the count==1
    // case is allowed. Pass `?force=1` to override for genuine wipes.
    if (await refuseEmptyList()) return;

    // The same protection one level down, for the pick-list blobs. Those are
    // objects, so the check above never saw them — and a turf page whose read
    // of fct_lists failed would save its empty defaults straight over the
    // company's employees, equipment and suppliers. A list holding more than
    // one entry cannot be emptied, or dropped, by a whole-blob save. That also
    // stops a tab still running the old page. Removing entries one at a time
    // still works, as it does above.
    if (LIST_BLOB_KEYS.has(key) && req.query.force !== '1') {
      const wiped = listsWiped(await _loadPrev(), value);
      if (wiped.length) return refuseListsWipe(res, scopedKey, key, wiped);
    }

    // A save that would wipe a list: one that keeps none, or less than half,
    // of what is stored while bringing new entries — what a page whose read
    // of the list failed sends (api/lib/wipe-guard.js). Weighed on what the
    // page sent, before the payroll and scale-house rows are put back below:
    // those are not the tab's, and the rule counts only the tab's own.
    if (wipeSpecFor(key) && req.query.force !== '1' && !_baseMatched) {
      const prev = await _loadPrev();
      if (_prevReadFailed) return refuseUnchecked(res, key);
      const refusal = checkWipe(key, prev, value, false);
      if (refusal) return refuseWipe(res, req, payload, key, refusal);
    }
    // The Scheduler's bookings and crews: merged onto what is stored, by id.
    if (SE) return SE.saveWhole(sql, req, res, payload, key, scopedKey, value);

    // The inventory, saved at level 3 or admin from a job page that is out of
    // date (below level 3 its stored entries are kept whole, above): an entry
    // whose link it cuts keeps the stored one, where that row is still in
    // Daily Tracking, as a save of the trucking list does (api/lib/row-links.js).
    // Such a page cuts the link before it deletes the row, and its delete of
    // a sub code's rows is refused: cut, the entry no longer drove its row.
    // Its delete of one row lets go of the link itself (api/daily-rows.js).
    let invLinksKept = [];
    const invDivision = divisionForKey(key) || 'turf';
    if (INVENTORY_RE.test(key) && Array.isArray(value) && !isCurrentPage(req, payload, invDivision)) {
      const prev = await _loadPrev();
      if (_prevReadFailed) return refuseUnchecked(res, key);
      try {
        const kept = await keepLinksOfOldPage(sql, payload.companyCode, invDivision, value, prev, 'inv_row_id');
        value = kept.list;
        invLinksKept = kept.kept;
      } catch (err) {
        console.error('[data] linked rows unread before save:', err.message);
        return refuseUnchecked(res, key);
      }
    }

    // Payroll owns the rows it injects into the quarry Daily/Crushing blobs.
    // Those tabs save the whole list, and the copy being saved was read before
    // any approval that has landed since — so an ordinary edit would otherwise
    // delete labor payroll approved seconds earlier, with the entry still
    // reading 'approved' and the tab refusing to let anyone re-add the row.
    // A no-op for every key that carries no injected rows.
    // Money this caller's level is not sent, or that a copy it read was sent
    // without, kept as stored (api/lib/page-money.js); a save the server
    // cannot check is refused, and one that changes nothing writes nothing.
    // `payKept` in the answer: a rate typed was not stored (the page stops
    // showing it).
    const PAGE_MONEY = require('../lib/page-money');
    const sentBeforePayKeep = value;
    const moneyKept = await PAGE_MONEY.keepOnSave(sql, key, value, payload, req.body);
    if (moneyKept.status === 403) return res.status(403).json({ error: 'Refused', detail: moneyKept.detail });
    if (moneyKept.status) return refuseUnchecked(res, key);
    if (moneyKept.same) return res.json(Object.assign({ ok: true, updated_at: moneyKept.updated_at }, moneyKept.payKept ? { payKept: true } : {}));
    value = moneyKept.value;
    // Where money was kept, the write is made on the value the keep read
    // (keptWrite, below): `again` merges the save afresh, as here, onto a
    // value saved in between. The dust keep above the same way.
    let keptWrite = null;
    if (moneyKept.kept) {
      keptWrite = {
        stamp: moneyKept.stamp,
        again: async () => {
          const k = await PAGE_MONEY.keepOnSave(sql, key, sentBeforePayKeep, payload, req.body);
          if (k.status || k.same) return k;
          try { return { value: await guardInjectedBlobWrite(sql, payload.companyCode, key, k.value), stamp: k.stamp }; }
          catch (err) { console.error('[injected-blob-guard] PUT', key, err.message); return { status: 503 }; }
        },
      };
    } else if (dustKept && dustKept.kept) {
      keptWrite = {
        stamp: dustKept.stamp,
        again: async () => {
          const k = await DUST_MONEY.keepOnSave(sql, payload, key, sentBeforeDustKeep, req.body);
          if (!k || k.status) return { status: 503 };
          if (k.same) return { same: true, updated_at: k.updatedAt };
          if (k.reprice) dustReprice = k.reprice;
          try { return { value: await guardInjectedBlobWrite(sql, payload.companyCode, key, k.value), stamp: k.stamp }; }
          catch (err) { console.error('[injected-blob-guard] PUT', key, err.message); return { status: 503 }; }
        },
      };
    }

    // Sales Tracking's form sales: the office corrects them on the row as
    // stored (api/quarry-sales-submissions.js ?action=correct), and this save
    // carries whatever its page read before that. The guard below takes the
    // stored row over the page's, so the write has to land on the value the
    // guard read: one landing in between would otherwise be put back, with
    // the submitter's list still saying it was made. The stamp is read ahead
    // of the guard's own read, so a change between the two is a miss as well.
    if (key === QUARRY_SALES_BLOB && Array.isArray(value)) {
      const stampNow = async () => {
        const [row] = await sql`SELECT updated_at::text AS stamp FROM app_data WHERE key = ${scopedKey}`;
        return row ? row.stamp : null;
      };
      const sentSales = value;
      try {
        keptWrite = {
          stamp: await stampNow(),
          again: async () => {
            try {
              const stamp = await stampNow();
              return { value: await guardInjectedBlobWrite(sql, payload.companyCode, key, sentSales), stamp };
            } catch (err) { console.error('[injected-blob-guard] PUT', key, err.message); return { status: 503 }; }
          },
        };
      } catch (err) {
        console.error('[data] Sales Tracking unread before save:', err.message);
        return refuseUnchecked(res, key);
      }
    }

    let stored = value;
    try { stored = await guardInjectedBlobWrite(sql, payload.companyCode, key, value); }
    catch (err) {
      console.error('[injected-blob-guard] PUT', key, err.message);
      // Where money was kept (here or by the dust keep), the copy as sent
      // holds none for the rows the guard owns (payroll's tsq- and tso-):
      // stored as sent, they lost it. Refused.
      if (keptWrite) return refuseUnchecked(res, key);
    }

    // Turf's job index, each job filed by its record (fileJobsByRecord). A
    // failed read files nothing: the index is stored as the page sent it.
    // Only level 3's and admin's come here, and a save made where no index
    // with a list of jobs was stored: a save below level 3 keeps the lists as
    // stored (above).
    if (key === 'fct_projects_index' && stored && typeof stored === 'object' && !Array.isArray(stored) && Array.isArray(stored.ids)) {
      try { stored = await fileJobsByRecord(sql, payload.companyCode, stored); }
      catch (err) { console.error('[projects-index] filing by record failed:', err.message); }
    }

    // A job's construction schedule saved by the sales level, or a copy it
    // read (pmHidden) saved by anyone: its header's PM as stored, whatever
    // was sent (keepSchedulePm; none where none is stored). The schedule as
    // stored is the one read on the version above (_prevValue), the one the
    // write below replaces. The marker is never stored.
    if (JV.isScheduleKey(key) && stored && typeof stored === 'object' && !Array.isArray(stored)) {
      stored = (salesFor(key, payload) || readsPmHidden(stored)) ? keepSchedulePm(stored, _prevValue) : withoutPmMarker(stored);
    }

    // A deleted job stays deleted. Deleting one stores null as its record, and
    // a save of the job over that null — from a page still holding the job: one
    // open since before the delete, or one running the old recovery pass that
    // put a deleted job back from the pre-migration list — brought it back on
    // everyone's list, its contract and invoices counted again. So a job's
    // record is never written over a null: the write is skipped in the same
    // statement (no delete can land between a check and it) and answered 409
    // Deleted (api/lib/job-version.js missAnswer). The null itself — the
    // delete — is written as before.
    const savesJob = PROJECT_BLOB_RE.test(key) && stored !== null && stored !== undefined;

    // An archived job stays archived, and a restored one stays restored. A
    // job taken off the list into the archive keeps its record (archived,
    // archivedAt), its bid and its daily entries, so its production rates
    // still count in Cost Tracking. A save of it as a page read it before it
    // was archived — one open since, its copy of the job still listed and its
    // edits still going — put it back on everyone's list, as deleted jobs used
    // to come back. So a job's save has to carry the archive it was read
    // under: archivedAt names each archive, and a restore keeps the name of
    // the archive it undid. A save carrying another is refused here, in the
    // same statement as the write, and answered 409 Archived:
    //   archived, a new archive      — written (archiving: a new name) over a
    //                                  record that is not archived, made on
    //                                  the record as it stands: the last
    //                                  restore it carries (restoredAt) the
    //                                  record's;
    //   archived, any other          — refused (a copy from before a restore:
    //                                  its own archive's, or an older one's;
    //                                  or the archived record read again with
    //                                  a change put on it, which a page that
    //                                  meets a newer version makes);
    //   not archived, the same name  — written (an edit, or the restore itself);
    //   not archived, another name   — refused (a copy from before the archive,
    //                                  or from before its restore).
    // So over an archived record a whole save lands only as its restore. A
    // restore is never undone by a clock: the names are compared as they
    // stand, not as times, which each page stamps by its own computer's.
    // And the archive and the restore are made only by whom the pages let
    // make them (mayArchiveJob above: Turf level 3 and admin): anyone else's
    // save lands only where the record's archive stays as stored — an edit
    // of a job not archived. One that would archive or restore the job is
    // refused, in the same statement, and answered 403 (job-version.js weigh,
    // 'archive-level' / 'restore-level'), its login and the key logged. The
    // copies the conditions above refuse are answered 409 Archived as before.
    const mayArchive = PROJECT_BLOB_RE.test(key) && mayArchiveJob(payload, divisionForKey(key) || 'turf');
    const savesArchived = Boolean(stored && typeof stored === 'object' && stored.archived === true);
    const savesArchiveName = String((stored && typeof stored === 'object' && stored.archivedAt) || '');
    const savesRestoreName = String((stored && typeof stored === 'object' && stored.restoredAt) || '');

    // Every save of a job's record, its construction schedule or the bonus
    // settings is checked against the version it names (api/lib/job-version.js,
    // readBase above), in the write's own statement: written only where the
    // record is still at that version, stamped with a version no other write
    // of the record shares. One that names none only makes the record: it is
    // written where there is none (INSERT ... ON CONFLICT (key) DO NOTHING),
    // and over one it is told what the record is, as a save on an old version
    // is. And under the archive conditions above: over an archived record a
    // whole save lands only as its restore — a copy re-read from the archived
    // record with a change put on it is not written into the archive. A
    // write that misses is answered by what the record now is: deleted,
    // archived (or restored) since, Conflict, or Refused where nothing moved
    // (missAnswer). No compare-and-set loop: such a save is written once or
    // told why not. A job's delete (its null) names no version: it deletes
    // the job as it stands, as the person asked (its typed name).
    const onVersion = baseVersion !== null;
    const versionOpts = { base: baseVersion, key, archive: { whole: JV.archiveOf(stored), mayChange: mayArchive },
      who: `user ${payload.username || payload.userId} (${payload.companyCode})` };
    // The record as it stands, with its version.
    const readNowOnVersion = () => sql`
      SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      FROM app_data WHERE key = ${scopedKey}
    `;
    // A job's record written on its version (the keepers' merge, or a whole
    // save that keeps nothing).
    const writeJobOnVersion = next => sql`
      UPDATE app_data
      SET value = ${JSON.stringify(next)},
          updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
      WHERE key = ${scopedKey}
        AND updated_at = ${baseVersion}::timestamptz
        AND app_data.value <> 'null'::jsonb
        AND CASE WHEN ${savesArchived}::boolean
                 THEN app_data.value->'archived' IS DISTINCT FROM 'true'::jsonb
                      AND COALESCE(app_data.value->>'archivedAt', '') <> ${savesArchiveName}
                      AND COALESCE(app_data.value->>'restoredAt', '') = ${savesRestoreName}
                 ELSE COALESCE(app_data.value->>'archivedAt', '') = ${savesArchiveName}
            END
        AND (${mayArchive}::boolean
             OR COALESCE(app_data.value->'archived' = 'true'::jsonb, false) = ${savesArchived}::boolean)
      RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    `;
    // A record made by a save that names no version: written where there is
    // none, else nothing (the miss is answered by missAnswer).
    const createOnly = next => sql`
      INSERT INTO app_data (key, value, updated_at)
      VALUES (${scopedKey}, ${JSON.stringify(next)}, clock_timestamp())
      ON CONFLICT (key) DO NOTHING
      RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    `;

    // Job money a save below level 3 does not change (api/lib/job-money-keep.js):
    // a job's bid prices, and Cost Tracking's bid figures. Kept as stored
    // where the caller may not set them in the key's division (mayPriceBid),
    // or where the page says it draws no job money (`costFree`), whoever
    // sends it. A caller below level 3 whose page does not say so — a tab
    // opened before the pages drew no money, a login moved down since its
    // page loaded, a script — is refused where its save would change stored
    // money: it is told so, and nothing is dropped unseen. Worked out against
    // the record it writes over: a job's record read with its version, merged
    // and written once on that version (below); Cost Tracking's rows read,
    // merged, and written only if nothing was saved in between (a
    // compare-and-set on updated_at), else read again, CAS_ATTEMPTS times.
    // Admin and level 3, on a page that draws the money, save as before.
    // The money is kept as stored too where the job's bid carries the markers
    // a line is read with in place of its price (api/lib/job-money-keep.js
    // READ_MARKERS), whoever sends it: a copy read below level 3 and saved by
    // a login moved up since (a page saves its own copy again as it loads).
    // Its prices were left out of it, so it keeps the stored ones as a save
    // below level 3 does, and is not made new with a line it read priced.
    // Stored as sent, it lost them.
    const moneyDivision = divisionForKey(key) || 'turf';
    // A copy read by the sales level (readAsSales: see the keep below) goes
    // through the keep as a copy read without its prices does, whoever saves it.
    const salesCopy = savesJob && readAsSales(stored);
    const readCopy = savesJob && (carriesReadMarkers(stored) || salesCopy);
    const costFree = req.body.costFree === true || readCopy;
    const savesCostRows = COST_ROWS_RE.test(key);
    const keepsMoney = (savesJob || savesCostRows) && (costFree || !mayPriceBid(payload, moneyDivision));
    // The record as it stands, and the stamp the compare-and-set writes on
    // (cost rows, which carry no version).
    const readNow = () => sql`SELECT value, updated_at::text AS t FROM app_data WHERE key = ${scopedKey}`;
    // A bid line's read markers (`priced`, `pctWeight`: api/lib/job-money-keep.js
    // READ_MARKERS) are the server's reading of the prices, not part of the
    // job: taken off every line before the record is stored, at every level.
    // Where money is kept, after the keep has weighed them (a job with no
    // record whose line was read priced is not made without its prices). So
    // is the mark of a copy read by the sales level (withoutSalesMarker).
    if (savesJob && !keepsMoney) stored = withoutSalesMarker(withoutReadMarkers(stored));

    // A job's bid saved whole, as the bid page saves a section it renamed:
    // the same write, handing back the bid it replaced, read in the same
    // statement so it is the one this save overwrote. Its codes are what the
    // job's purchase orders still carry (below).
    const savesBid = PROJECT_BLOB_RE.test(key) && stored && typeof stored === 'object' && Array.isArray(stored.bidItems);
    let bidBefore = null;
    // The keys of a job's contract, invoices and card a sales save sent,
    // kept as stored (below): named in the answer.
    let salesKept = [];
    // The job's Field Type and Scope of Work a save below level 2 sent other
    // than as stored, kept as stored (below): named in the answer, with the
    // stored values (picksBack), which a page puts back in place of its pick.
    let picksNamed = [], picksBack = null;
    if (keepsMoney && savesJob) {
      // A copy read by the sales level carries each line's change orders as
      // one net entry (money-redact.js salesBidLineShown), so its lines'
      // codes, quantity and change orders are kept as stored whoever saves
      // it, as for a caller who may not change bid lines (keepBid).
      const opts = { mayPrice: mayPriceBid(payload, moneyDivision), mayEditBid: mayEditBid(payload, moneyDivision) && !salesCopy, costFree };
      // A job saved by the sales level, which is sent its identity alone: its
      // contract, change orders, invoices and retention are kept as stored
      // (api/lib/job-money-keep.js keepSalesHidden), whatever the save sends
      // of them, and the rest of it lands. Every save below level 3 comes
      // here. So does a copy read by the sales level, whoever saves it (a tab
      // opened as sales, its login moved up since): kept the same way.
      const salesKeeps = salesCopy || salesFor(key, payload);
      // Below level 2, not the sales level nor its copy (owner's answer of
      // 2026-12-25): a stored job's Field Type and Scope of Work kept as
      // stored, whatever the save sends, and named where it sent one other
      // than as stored (api/lib/job-money-keep.js keepCardPicks). The rest
      // of the save lands. A job with no record is made as sent.
      const picksKept = !salesKeeps && !capabilities(payload, moneyDivision).canUpload;
      // One read of the record and its version, the keep worked out against
      // it, and one write on that version. The record read is the record a
      // write on the version replaces, so nothing the keep did not see is
      // written over.
      const cur = await readNowOnVersion();
      // No record, saved by the sales level or from a copy read by it:
      // refused ('insert-sales', below), whatever version the page holds, for
      // the sales level makes no job's record either way. Otherwise, on a
      // version: no record, a deleted one, one the archive conditions refuse,
      // or another version, answered before anything is weighed; with none,
      // any record there is.
      const salesNoRecord = salesKeeps && !cur.length;
      if (!salesNoRecord && (onVersion ? JV.refuseOnBase(res, JV.rowOf(cur), versionOpts) : JV.refuseCreate(res, JV.rowOf(cur), versionOpts))) return;
      if (!cur.length) {
        // No record: made as sent, unless below level 3 with prices. No
        // Daily Tracking rows carried in (keepCarriedRows).
        const kept = keepBid(stored, null, opts);
        if (kept.refuse) return refuseMoney(res, kept.refuse, payload, `a save of ${key}`);
        // Nor by the sales level, nor from a copy read by it, whoever sends
        // it: such a copy holds the job without its contract and invoices,
        // which the division's old single job list may still hold (the
        // pages give a job on it with no record one, from the copy they
        // read). Made from it, the job had none on any page; and they are
        // not the sales level's to set. Nothing is stored: level 1 and up
        // make the record as they load the jobs, the old list's money with
        // it. A job record, not a daily row: refused as the bid prices'
        // rule refuses ('insert-read-copy'), once per load of the jobs.
        if (salesKeeps) return refuseMoney(res, 'insert-sales', payload, `a save of ${key}`);
        const fresh = withoutSalesMarker(withoutReadMarkers(keepCarriedRows(kept.value, null)));
        const made = await createOnly(fresh);
        if (!made.length) return JV.missAnswer(sql, scopedKey, res, versionOpts);
        stored = fresh;
        writtenVersion = made[0].version;
      } else {
        const was = cur[0].value;
        const kept = keepBid(stored, was, opts);
        if (kept.refuse) return refuseMoney(res, kept.refuse, payload, `a save of ${key}`);
        // The Daily Tracking rows the record carries: the stored ones it
        // still lists, none added (keepCarriedRows). No read markers. A sales
        // save: the contract and the invoices as stored (keepSalesHidden).
        const next = withoutSalesMarker(withoutReadMarkers(keepCarriedRows(salesKeeps ? keepSalesHidden(kept.value, was)
          : picksKept ? keepCardPicks(kept.value, was) : kept.value, was)));
        // What a sales login's save sent of them: named in the answer,
        // whatever the value, so a guess is never told right or wrong. A tab
        // opened at level 1 or 2, its login moved down to sales since, still
        // offers the job card, and its change there is not stored: it is told
        // so. A sales tab's own copy is read without them: one put back on
        // it (the person's change re-applied on a Conflict's re-read of the
        // job) is named too, all but its Field Type and Scope of Work, which
        // the pages say of themselves (salesKeysChanged).
        salesKept = salesFor(key, payload) ? salesKeysChanged(kept.value, was) : [];
        picksNamed = picksKept ? cardPicksChanged(kept.value, was) : [];
        picksBack = picksNamed.length ? cardPicksStored(was, picksNamed) : null;
        // Written once, on the version, or told why not.
        const wrote = await writeJobOnVersion(next);
        if (!wrote.length) return JV.missAnswer(sql, scopedKey, res, versionOpts);
        writtenVersion = wrote[0].version;
        stored = next;
        bidBefore = was && typeof was === 'object' && !Array.isArray(was) ? was.bidItems : null;
      }
    } else if (keepsMoney && savesCostRows) {
      const mayPrice = mayPriceBid(payload, moneyDivision);
      let written = false;
      for (let attempt = 0; attempt < CAS_ATTEMPTS && !written; attempt++) {
        const cur = await readNow();
        if (!cur.length) {
          // No rows stored yet (a page moving its old local copy up): as sent.
          const made = await sql`
            -- Not a versioned key: Cost Tracking's rows.
            INSERT INTO app_data (key, value, updated_at)
            VALUES (${scopedKey}, ${JSON.stringify(stored)}, NOW())
            ON CONFLICT (key) DO NOTHING
            RETURNING 1 AS ok
          `;
          if (made.length) written = true;
          continue;
        }
        const was = cur[0].value;
        let next = stored;
        if (Array.isArray(was)) {
          if (!costFree && !mayPrice && changesBeyondStatus(stored, was)) {
            return refuseMoney(res, 'cost-rows', payload, `a save of ${key}`);
          }
          next = keepCostRows(stored, was);
        }
        const wrote = await sql`
          -- Not a versioned key: Cost Tracking's rows.
          UPDATE app_data SET value = ${JSON.stringify(next)}, updated_at = NOW()
          WHERE key = ${scopedKey} AND updated_at::text IS NOT DISTINCT FROM ${cur[0].t}::text
          RETURNING 1 AS ok
        `;
        if (wrote.length) { stored = next; written = true; }
      }
      if (!written) return refuseMoney(res, 'busy-rows', payload, `a save of ${key}`);
    } else if (savesBid) {
      // On its version: an UPDATE on it (the record is there, at that
      // version, or the save is told why not), the bid it replaced read in
      // the same statement. With none: made, where there is no record (no
      // bid it replaced).
      const was = onVersion ? await sql`
        WITH prev AS (SELECT value->'bidItems' AS bid FROM app_data WHERE key = ${scopedKey})
        UPDATE app_data
        SET value = ${JSON.stringify(stored)},
            updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
        WHERE key = ${scopedKey}
          AND updated_at = ${baseVersion}::timestamptz
          AND app_data.value <> 'null'::jsonb
          AND CASE WHEN ${savesArchived}::boolean
                   THEN app_data.value->'archived' IS DISTINCT FROM 'true'::jsonb
                        AND COALESCE(app_data.value->>'archivedAt', '') <> ${savesArchiveName}
                        AND COALESCE(app_data.value->>'restoredAt', '') = ${savesRestoreName}
                   ELSE COALESCE(app_data.value->>'archivedAt', '') = ${savesArchiveName}
              END
          AND (${mayArchive}::boolean
               OR COALESCE(app_data.value->'archived' = 'true'::jsonb, false) = ${savesArchived}::boolean)
        RETURNING (SELECT bid FROM prev) AS bid_before,
                  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      ` : await createOnly(stored);
      if (!was.length) return JV.missAnswer(sql, scopedKey, res, versionOpts);
      bidBefore = onVersion ? was[0].bid_before : null;
      writtenVersion = was[0].version;
    } else if (savesJob) {
      const wrote = onVersion ? await writeJobOnVersion(stored) : await createOnly(stored);
      if (!wrote.length) return JV.missAnswer(sql, scopedKey, res, versionOpts);
      writtenVersion = wrote[0].version;
    } else if (versionedKey && onVersion) {
      // On its version, the rest of the keys that carry one: a job's
      // construction schedule (its version checked once already, ahead of
      // the wipe check), a division's bonus settings, and a job's delete
      // (its null: the archived job's delete names the version it read).
      const wrote = await sql`
        UPDATE app_data
        SET value = ${JSON.stringify(stored)},
            updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
        WHERE key = ${scopedKey}
          AND updated_at = ${baseVersion}::timestamptz
        RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      `;
      if (!wrote.length) return JV.missAnswer(sql, scopedKey, res, { base: baseVersion, key });
      writtenVersion = wrote[0].version;
    } else if (versionedKey && PROJECT_BLOB_RE.test(key)) {
      // A job's delete (its null) that names no version: the job as it
      // stands, as the person who typed its name asked; stamped as every
      // write of a job's record is, so a page holding a copy from before
      // meets another version.
      const wrote = await sql`
        INSERT INTO app_data (key, value, updated_at)
        VALUES (${scopedKey}, ${JSON.stringify(stored)}, clock_timestamp())
        ON CONFLICT (key)
        DO UPDATE SET value = EXCLUDED.value,
                      updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
        RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      `;
      writtenVersion = wrote[0].version;
    } else if (versionedKey) {
      // A construction schedule or the bonus settings that name no version:
      // made, where there are none yet (a schedule's was weighed above).
      const made = await createOnly(stored);
      if (!made.length) return JV.missAnswer(sql, scopedKey, res, { base: null, key });
      writtenVersion = made[0].version;
    } else if (listBase !== null) {
      // A list's whole save on the version it read (api/lib/list-entries.js,
      // its version checked once already, ahead of the wipe checks).
      const wrote = await sql`
        UPDATE app_data
        SET value = ${JSON.stringify(stored)},
            updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
        WHERE key = ${scopedKey}
          AND updated_at = ${listBase}::timestamptz
        RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      `;
      if (!wrote.length) return LE.listMissAnswer(sql, scopedKey, res, { base: listBase, key });
      writtenVersion = wrote[0].version;
    } else if (listCreate) {
      // A list's whole save that names no version: made, where there is none
      // yet (one there was answered Conflict above; one made since is too).
      const made = await createOnly(stored);
      if (!made.length) return LE.listMissAnswer(sql, scopedKey, res, { base: null, key });
      writtenVersion = made[0].version;
    } else if (keptWrite) {
      // Money kept as stored (api/lib/page-money.js, api/lib/dust-money.js):
      // written only where the value is still the one the keep read (a
      // compare-and-set on its updated_at), so a save landing in between, a
      // level 3 one changing a rate, is never written over with the rate this
      // save read. Missed, the save is merged afresh onto what is there now
      // and tried again, KEPT_WRITE_TRIES times in all; then refused, nothing
      // written.
      let next = stored, stamp = keptWrite.stamp, written = false;
      for (let attempt = 1; !written; attempt++) {
        const wrote = stamp === null || stamp === undefined
          ? await sql`
            -- Not a versioned key: money kept, made where there is none.
            INSERT INTO app_data (key, value, updated_at)
            VALUES (${scopedKey}, ${JSON.stringify(next)}, NOW())
            ON CONFLICT (key) DO NOTHING
            RETURNING 1 AS ok`
          : await sql`
            -- Not a versioned key: money kept, written on the value it read.
            UPDATE app_data SET value = ${JSON.stringify(next)}, updated_at = NOW()
            WHERE key = ${scopedKey} AND updated_at::text = ${stamp}
            RETURNING 1 AS ok`;
        if (wrote.length) { stored = next; written = true; break; }
        if (attempt >= KEPT_WRITE_TRIES) {
          console.warn(`[data] ${scopedKey}: a save with money kept lost ${attempt} rounds to other saves; refused`);
          return refuseUnchecked(res, key);
        }
        const again = await keptWrite.again();
        if (again.status === 403) return res.status(403).json({ error: 'Refused', detail: again.detail });
        if (again.status) return refuseUnchecked(res, key);
        if (again.same) return res.json(Object.assign({ ok: true, updated_at: again.updated_at }, moneyKept.payKept ? { payKept: true } : {}));
        next = again.value;
        stamp = again.stamp;
      }
    } else if (INVENTORY_RE.test(key) && Array.isArray(stored)) {
      // The inventory at level 3 and admin (below it, kept above): merged
      // onto the list as stored, under a compare-and-set, then its mirror and
      // the links kept above (api/lib/linked-entries.js saveWholeInventory).
      const out = await require('../lib/linked-entries').saveWholeInventory({ req, sql, payload, key, sent: stored, linksKept: invLinksKept });
      return res.status(out.status).json(out.body);
    } else {
      // Not a versioned key (api/lib/job-version.js): as it was.
      await sql`
        -- Not a versioned key: every other key, saved whole as it was.
        INSERT INTO app_data (key, value, updated_at)
        VALUES (${scopedKey}, ${JSON.stringify(stored)}, NOW())
        ON CONFLICT (key)
        DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      `;
    }
    // Mirror into normalized tables — awaited before response so serverless doesn't kill it.
    // Mirrors what was stored, not what was sent, so the mirror can't delete the
    // payroll rows the guard just kept.
    try { await syncForKey(sql, payload.companyCode, key, stored); }
    catch (err) { console.error('[sync-normalized] PUT', key, err.message); }
    // A Mathis archive or restore of a Turf job (the one whole save of a job
    // a Mathis call makes: MK.wholeSaveRefusal above): the job refiled in its
    // index where its record now files it, and the stamp moved, as the page's
    // own archive and restore save it (api/lib/job-index.js). The change
    // stands if the index cannot move.
    if (PROJECT_BLOB_RE.test(key) && MK.isMathisCall(req) && stored && typeof stored === 'object' && !Array.isArray(stored)) {
      try { await refileJobIndex(sql, payload.companyCode, divisionForKey(key) || 'turf', (jobOfKey(key) || {}).id, stored.archived === true); }
      catch (err) { console.error('[data] PUT index refile', key, err.message); }
    }

    // A row whose link was kept above and that was deleted meanwhile: its
    // entries let go of it now (api/lib/row-links.js).
    if (invLinksKept.length) {
      try { await letGoOfGoneRows(sql, payload.companyCode, invDivision, invLinksKept, unlinkInventoryRows); }
      catch (err) { console.error('[row-links] PUT', key, err.message); }
    }

    // A cost or sub code renamed on the bid: the job's purchase orders on the
    // old codes take the new ones. Procurement matches a row to its order by
    // the codes, and an order left on the old ones read as no order at all —
    // the row Not Ordered and Late, and Create PO raising a second one
    // (api/lib/bid-po-codes.js). Non-fatal: the bid is saved either way.
    // From the bid as stored (where money was kept, the merged one).
    const storedBid = PROJECT_BLOB_RE.test(key) && stored && typeof stored === 'object' && Array.isArray(stored.bidItems);
    if (storedBid && Array.isArray(bidBefore)) {
      try {
        const poCodes = require('../lib/bid-po-codes');
        const job = poCodes.projectBlobOf(key);
        if (job) {
          await poCodes.carryBidCodeRenames(sql, {
            companyCode: payload.companyCode, division: job.division, projectId: job.projectId,
            before: bidBefore, after: stored.bidItems,
          });
        }
      } catch (err) { console.error('[bid-po-codes] PUT', key, err.message); }
    }

    // Emit audit entries for the Dust Other Billing tab. Diffed against what
    // was STORED rather than what was sent: the guard above now applies to this
    // key too, so a save that tried to drop or overwrite a payroll row was
    // corrected before it landed, and auditing the client's version would log
    // an edit the blob never took.
    if (key === 'dust_other_billing_rows') {
      try {
        const { auditObChanges } = require('../lib/dust-ob-audit');
        await auditObChanges(sql, payload, _obOldValue, stored);
      } catch (err) { console.error('[dust-ob-audit] PUT', err.message); }
    }

    // Dust rows saved where their money is the server's: the Intercompany
    // entries of the rows whose pricing changed, repriced (api/lib/dust-money.js).
    if (dustReprice) await dustReprice();

    // A job saved where its money is kept (below level 3, or a page that
    // draws none): the answer says what each bid line now weighs in percent
    // complete, the bid as stored (bidWeightsById), so the page that saved
    // it reads its own change — a quantity, a change order — without reading
    // the job again. Never a price.
    // And where a sales save sent the contract, the invoices or the card,
    // which ones (`kept`), with the line the pages show; where a save
    // below level 2 sent the Field Type or Scope of Work other than as
    // stored, which ones, with its line and their stored values (`picks`, a
    // box the record has none of left out), which the pages put back. And,
    // asked with versions=1, the version a save on a version wrote.
    const keptSaid = Object.assign(salesKept.length ? { kept: salesKept, detail: salesKeptDetail(salesKept) }
      : picksNamed.length ? { kept: picksNamed, detail: picksKeptDetail(picksNamed), picks: picksBack } : {},
      moneyKept.payKept ? { payKept: true } : {});
    const versionWritten = answerVersion ? { version: writtenVersion } : {};
    if (keepsMoney && savesJob && stored && typeof stored === 'object' && Array.isArray(stored.bidItems) && stored.bidItems.length) {
      return res.json(Object.assign({ ok: true, weights: bidWeightsById(stored.bidItems) }, keptSaid, versionWritten));
    }
    // Intercompany billing entries left out (above): the rest is stored.
    if (icLeftOut) return res.status(409).json(icLeftOut);
    return res.json(Object.assign({ ok: true }, keptSaid, versionWritten));
  }

  // ── PATCH — merge fields into existing JSONB blob (partial update) ──
  if (req.method === 'PATCH') {
    let { fields } = req.body;
    // An object of fields, not an array: `value || [...]` makes the record an
    // array that wraps it whole ([record, ...]). None of the refusals below,
    // which look for a field by name, saw one in it; the record then loaded
    // as no job on any page, and every read sent it as stored, the sales
    // level's and level 1's included (jobForCaller above sends such a record
    // as none).
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      return res.status(400).json({ error: '`fields` object required in body' });
    }
    // A Mathis change to a job record (api/lib/mathis-knobs.js): only the
    // keys of the per-key tier table, at the confirming login's level in the
    // job's division (api/lib/job-field-tiers.js), before every refusal
    // below, so a tier refusal answers before any Conflict. A page's own
    // save never meets it.
    const mathisRefusal = MK.patchRefusal(req, key, fields, payload);
    if (mathisRefusal) return res.status(403).json({ error: 'Refused', detail: mathisRefusal });
    // …and never a Mathis merge into a Construction Schedule: its cards send
    // the whole schedule with their one change (kinds/conschedule.js).
    const mathisSchedule = MK.schedulePatchRefusal(req, key);
    if (mathisSchedule) return res.status(403).json({ error: 'Refused', detail: mathisSchedule });
    // Old machine names renamed, as on a whole save (see the PUT handler).
    fields = await renameForSave(sql, payload.companyCode, key, fields);
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      return res.status(400).json({ error: '`fields` object required in body' });
    }
    // Use JSONB concatenation operator to merge fields into existing value,
    // then return the merged result so we can sync the full updated value.
    // Only into an object. A deleted job is stored as JSON null (the project
    // delete PUTs null), and `null || fields` is the array [null, fields]:
    // merged into, it came back as an array every page then loaded as a job.
    // Nothing to merge into — no row, or one that holds no object — is a 404,
    // so the caller knows nothing was written.
    // Nor into an archived job, which stays as it was archived (see the PUT
    // handler): a page that read the job before it was archived merged its
    // invoice into it unseen. But a page that holds the job archived names
    // the archive (`archivedAs`, its archivedAt): merged into that archive
    // alone — a combined invoice's share taken off the job, shared again
    // among the jobs left on the list or deleted, as the archive's dialog
    // says it can be. Restored or archived again since, it is refused. And
    // the archive itself is changed only by a whole save, which carries the
    // archive it was read under.
    const isJob = PROJECT_BLOB_RE.test(key);
    // Nor from a page that is out of date (see the PUT handler): a job's
    // record, its construction schedule or the bonus settings (no page merges
    // into the last two: refused here so that none can), and the job index or
    // the old single list, whose list of jobs a merge of `ids` would replace
    // where the whole save's is kept as stored, and Cost Tracking's rows and
    // the Scale of Economy units (savedWithJobs; no page merges into them
    // either). 409 for every key here.
    if ((JV.isVersionedKey(key) || JOB_INDEX_KEYS.has(key) || OLD_JOB_LIST_KEYS.has(key) || savedWithJobs(key)) && !isCurrentPage(req, payload, divisionForKey(key) || 'turf')) {
      return refuseOldPage(res, req, payload, `a partial save of ${key}`);
    }
    // A list (see the PUT handler): merged into only by a page of build 8
    // on, then only by a caller who may change every list the key holds,
    // then only on the version it read (below). No page merges into a list.
    const listKey = LE.isListKey(key);
    if (listKey) {
      if (pageRev(req) < MIN_LIST_REV) return refuseOldPage(res, req, payload, `a partial save of the list ${key}`);
      const words = LE.wholeSaveRefusal(payload, key);
      if (words) {
        console.warn(`[data] refused a merge into ${key}: user ${payload.username || payload.userId}`);
        return res.status(403).json({ error: 'Refused', detail: words });
      }
      if ((req.body.baseVersion === undefined || req.body.baseVersion === null)
          && req.body.baseUpdatedAt !== undefined && req.body.baseUpdatedAt !== null) {
        return res.status(400).json({ error: JV.SEND_BASE_VERSION });
      }
    }
    if (isJob && ('archived' in fields || 'archivedAt' in fields)) {
      return res.status(400).json({ error: 'A job is archived or restored by saving it whole, not by a partial update.' });
    }
    // Nor the lists of a job index (`ids`, `archived`), below level 3 in its
    // division: a whole save of the index keeps them as stored there (see the
    // PUT handler), and a merge would store the caller's, a job it left off
    // `ids` gone from the server's readers of the index as if archived. No
    // page merges into a job index at any level.
    if (JOB_INDEX_KEYS.has(key) && ['ids', 'archived'].some(k => Object.prototype.hasOwnProperty.call(fields, k))
        && !mayPriceBid(payload, divisionForKey(key) || 'turf')) {
      console.warn(`[data] refused a merge of the job lists of ${key}: user ${payload.username || payload.userId} (${payload.companyCode})`);
      return res.status(403).json({ error: 'Refused', detail: 'The job list is changed by level 3 and admin only, so this was not saved.' });
    }
    // Nor by a level whose page shows no Construction tab: level 1, and
    // Turf's level 2 (scheduleWriteRefusal). Before the version is asked
    // for, so that such a merge is told in the same words whatever it sends.
    if (JV.isScheduleKey(key)) {
      const words = scheduleWriteRefusal(key, false, payload);
      if (words) return res.status(403).json({ error: words });
    }
    // The version it was read at, for a key that carries one
    // (api/lib/job-version.js): merged only into the record at that version,
    // in the merge's own statement. A merge changes a record that is there,
    // so one of these keys that names none is refused (400): read with
    // versions=1, the record's version comes with it. Other keys merge as
    // before.
    const { base: baseVersion, error: baseError } = JV.readBase(req.body, key);
    if (baseError) return res.status(400).json({ error: baseError });
    if (baseVersion === null && JV.isVersionedKey(key)) return res.status(400).json({ error: JV.NEEDS_BASE_VERSION });
    // A list key's version (api/lib/list-entries.js), where the merge names
    // the one it read: merged only into the list at that version, as above.
    // One that names none merges as before.
    const { base: listBase, error: listBaseError } = LE.readListBase(req.body, key);
    if (listBaseError) return res.status(400).json({ error: listBaseError });
    // One that names none merges into no list: where there is one, it is
    // told the list changed since it was read (Conflict), as a whole save
    // that names none is; where there is none, nothing to merge into (404).
    if (listKey && listBase === null) {
      let row;
      try { row = await JV.readVersioned(sql, scopedKey); }
      catch (err) {
        console.error('[data] read before merge failed:', err.message);
        return refuseUnchecked(res, key);
      }
      if (row.exists && row.value !== null && row.value !== undefined) return res.status(409).json(LE.listConflictBody());
      return res.status(404).json({ error: 'Not found', detail: `"${key}" holds nothing to merge into.` });
    }
    const onBase = baseVersion !== null ? baseVersion : listBase;
    // Nor is a job's bid merged in below level 3 (mayPriceBid): the merge
    // replaces the bid with the caller's, prices and all, and a save below
    // level 3 keeps the stored prices (see the PUT handler). No page merges a
    // bid in at any level: they save a line through /api/bid-items, or the
    // job whole.
    if (isJob && Object.prototype.hasOwnProperty.call(fields, 'bidItems')
        && !mayPriceBid(payload, divisionForKey(key) || 'turf')) {
      return res.status(403).json({ error: 'Your level in this division cannot replace a job\'s bid.' });
    }
    // Nor, by admin or level 3, a bid that carries the markers a line is read
    // with in place of its price (see the PUT handler): a copy read without
    // its prices, which a merge would store without them.
    if (isJob && Array.isArray(fields.bidItems) && fields.bidItems.some(hasReadMarker)) {
      return res.status(403).json({
        error: 'Refused',
        detail: 'This bid was read without its prices, so it was not saved. Reload the page, then make the change again.',
      });
    }
    // Nor one whose lines carry the sales level's net change order (a copy
    // read by it, whose change orders a merge would store as that entry).
    if (isJob && Array.isArray(fields.bidItems) && fields.bidItems.some(hasNetChangeOrder)) {
      return res.status(403).json({
        error: 'Refused',
        detail: 'This bid was read without its change orders, so it was not saved. Reload the page, then make the change again.',
      });
    }
    // Nor the Daily Tracking rows its record still carries, whose money is
    // taken when such a row is moved out (api/lib/daily-money.js): a whole
    // save below level 3 keeps the stored ones (keepCarriedRows). No page
    // merges them in at any level.
    if (isJob && Object.prototype.hasOwnProperty.call(fields, 'dailyRows')
        && !mayPriceBid(payload, divisionForKey(key) || 'turf')) {
      return res.status(403).json({ error: 'Your level in this division cannot replace the daily entries a job\'s record carries.' });
    }
    // Nor the old single job list, below level 3 (see the PUT handler).
    if (OLD_JOB_LIST_KEYS.has(key) && !mayPriceBid(payload, divisionForKey(key) || 'turf')) {
      return refuseOldJobList(res);
    }
    // Nor, below level 3 in its division, a division's employee, equipment
    // or supplier list: a merge replaces the list whole, and a whole save
    // keeps them as stored there (see the PUT handler). The other lists
    // merge as before. No page merges into the lists at any level.
    if (LIST_BLOB_KEYS.has(key) && notMergedBelowLevel3(fields).length && belowLevel3For(key, payload)) {
      return refuseLists(res, 'merge', payload, `a partial save of ${key} (${notMergedBelowLevel3(fields).join(', ')})`);
    }
    // A Mathis merge naming G3's knobs (api/lib/mathis-knobs.js patchKnobs):
    // a contract by year whose bids the server works out from the stored
    // record (keepYears), a key taken off (remove), or a card's Undo put back
    // exactly while the record holds what the card left (undoAction).
    let knobbed = null;
    try { knobbed = isJob ? await MK.patchKnobs(sql, req, key, scopedKey, fields, onBase) : null; }
    catch (err) {
      console.error('[data] read before merge failed:', err.message);
      return refuseUnchecked(res, key);
    }
    if (knobbed && knobbed.answer) return res.status(knobbed.answer.status).json(knobbed.answer.body);
    if (knobbed) fields = knobbed.fields;
    const removeKeys = knobbed ? knobbed.remove : [];
    // Nor its contract by year, whose bid figures are worked out from the
    // prices: a whole save below level 3 has each year's worked out by the
    // server from the stored prices (api/lib/job-money-keep.js keepYears),
    // and a merge would store the caller's. No page merges it in at any level.
    if (isJob && Object.prototype.hasOwnProperty.call(fields, 'contract-years') && !(knobbed && knobbed.kept)
        && !mayPriceBid(payload, divisionForKey(key) || 'turf')) {
      return res.status(403).json({ error: 'Your level in this division cannot replace a job\'s contract by year.' });
    }
    // Nor, by the sales level, a job's contract, change orders, invoices or
    // retention, which it is not sent and a whole save of its keeps as stored
    // (see the PUT handler). No page merges them in at that level: a combined
    // invoice's share is merged from the invoices, which are not its to see.
    if (isJob && SALES_HIDDEN_JOB_KEYS.some(k => Object.prototype.hasOwnProperty.call(fields, k))
        && belowLevel3For(key, payload) && salesFor(key, payload)) {
      const card = SALES_CARD_JOB_KEYS.filter(k => Object.prototype.hasOwnProperty.call(fields, k)).length;
      const money = SALES_HIDDEN_JOB_KEYS.filter(k => Object.prototype.hasOwnProperty.call(fields, k)).length - card;
      return res.status(403).json({ error: `Your level in this division cannot change a job's ${money && card ? 'contract, invoices or card' : card ? 'card' : 'contract or invoices'}.` });
    }
    // Nor, below level 2, a job's Field Type or Scope of Work (owner's answer
    // of 2026-12-25; the PUT handler keeps them as stored). No page merges
    // them in at any level. Weighed after the sales level's refusal, which
    // keeps its own words.
    if (isJob && CARD_PICK_KEYS.some(k => Object.prototype.hasOwnProperty.call(fields, k)) && !salesFor(key, payload)
        && !capabilities(payload, divisionForKey(key) || 'turf').canUpload) {
      return res.status(403).json({ error: PICKS_MERGE_REFUSAL });
    }
    // Nor, by anyone, the mark a copy read by the sales level carries, which
    // is never stored (see the PUT handler). No page merges it.
    if (isJob && Object.prototype.hasOwnProperty.call(fields, SALES_COPY_MARKER)) {
      return res.status(400).json({ error: 'A job read without its contract is saved whole, not by a partial update.' });
    }
    // Nor a construction schedule's mark of a copy read without its PM, by
    // anyone; nor its header, by the sales level, which is not sent the PM
    // and whose whole save keeps it (see the PUT handler): a merge of the
    // header replaces it whole. No page merges into a schedule.
    if (JV.isScheduleKey(key) && Object.prototype.hasOwnProperty.call(fields, SCHEDULE_PM_MARKER)) {
      return res.status(400).json({ error: 'A construction schedule read without its project manager is saved whole, not by a partial update.' });
    }
    if (JV.isScheduleKey(key) && Object.prototype.hasOwnProperty.call(fields, 'header') && salesFor(key, payload)) {
      return res.status(403).json({ error: 'Your level in this division cannot change a construction schedule\'s header by a partial update.' });
    }
    // A merge can wipe a list as a whole save can — `{ assignments: {} }`
    // into the scheduler's bookings — so the wipe check weighs what the merge
    // would leave (api/lib/wipe-guard.js). No page merges into these lists.
    if (wipeSpecFor(key) && req.query.force !== '1') {
      let cur;
      try {
        const now = await sql`SELECT value FROM app_data WHERE key = ${scopedKey}`;
        cur = now.length ? now[0].value : null;
      } catch (err) {
        console.error('[data] read before merge failed:', err.message);
        return refuseUnchecked(res, key);
      }
      if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
        const refusal = checkWipe(key, cur, { ...cur, ...fields }, false);
        if (refusal) return refuseWipe(res, req, payload, key, refusal);
      }
    }
    const archivedAs = isJob && typeof req.body.archivedAs === 'string' && req.body.archivedAs ? req.body.archivedAs : null;
    const nothingToMerge = r => r.status(404).json({ error: 'Not found', detail: `"${key}" holds nothing to merge into.` });
    const updated = onBase !== null ? await sql`
      UPDATE app_data
      SET value = (value - ${removeKeys}::text[]) || ${JSON.stringify(fields)}::jsonb,
          updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
      WHERE key = ${scopedKey}
        AND updated_at = ${onBase}::timestamptz
        AND jsonb_typeof(value) = 'object'
        AND jsonb_typeof(${JSON.stringify(fields)}::jsonb) = 'object'
        AND (NOT ${isJob}::boolean
             OR CASE WHEN ${archivedAs}::text IS NULL
                     THEN value->'archived' IS DISTINCT FROM 'true'::jsonb
                     ELSE value->'archived' = 'true'::jsonb AND value->>'archivedAt' = ${archivedAs}::text
                END)
      RETURNING value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ` : await sql`
      -- Not a versioned key: one is refused above without its version.
      UPDATE app_data
      SET value = value || ${JSON.stringify(fields)}::jsonb,
          updated_at = NOW()
      WHERE key = ${scopedKey} AND jsonb_typeof(value) = 'object'
        AND jsonb_typeof(${JSON.stringify(fields)}::jsonb) = 'object'
      RETURNING value
    `;
    // On a version, a merge that wrote nothing: nothing to merge into (no
    // record, or a deleted one) as before, an archive it did not name as
    // before, then another version (Conflict), else Refused (missAnswer). A
    // list's: nothing to merge into (no list, or a null), then another
    // version (Conflict, in the list's words), then nothing to merge into
    // (one that holds no object), else Refused (listMissAnswer).
    if (listBase !== null && !updated.length) {
      return LE.listMissAnswer(sql, scopedKey, res, {
        base: listBase, key, missing: nothingToMerge, nulled: nothingToMerge, notObject: nothingToMerge,
      });
    }
    if (baseVersion !== null && !updated.length) {
      return JV.missAnswer(sql, scopedKey, res, {
        base: baseVersion, key, archive: { merge: archivedAs }, missing: nothingToMerge, nulled: nothingToMerge,
      });
    }
    if (!updated.length) return nothingToMerge(res);
    // Mirror merged value into normalized tables — awaited before response.
    try { await syncForKey(sql, payload.companyCode, key, updated[0].value); }
    catch (err) { console.error('[sync-normalized] PATCH', key, err.message); }
    // A Mathis change to a job record moves its division's index stamp, so
    // every open page of the division reads it at its next poll
    // (api/lib/job-index.js). The change stands if the stamp cannot move.
    if (isJob && MK.isMathisCall(req)) {
      try { await bumpJobIndex(sql, payload.companyCode, divisionForKey(key) || 'turf'); }
      catch (err) { console.error('[data] PATCH index stamp', key, err.message); }
    }
    // And, asked with versions=1, the version a merge on a version wrote.
    return res.json(Object.assign({ ok: true }, onBase !== null && JV.wantsVersions(req) ? { version: updated[0].version } : {}));
  }

  res.status(405).json({ error: 'Method not allowed' });
};
