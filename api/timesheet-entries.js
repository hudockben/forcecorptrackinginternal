'use strict';
/**
 * Timesheet entries — field-employee time submissions.
 *
 *   GET    /api/timesheet-entries                       — list entries
 *     Defaults to the caller's OWN rows, for every caller including payroll
 *     admins. Reading past your own time is an explicit opt-in, so a page that
 *     forgets to scope shows too little rather than the whole company.
 *     Query: ?status=draft|submitted|approved
 *            ?scope=crew  — a CODER's queue: submitted daily entries on a job
 *                           he himself worked that day, or that name him as
 *                           their supervisor (see the list handler)
 *            ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *            ?user_id=N      (admin only — one named user)
 *            ?scope=all      (admin only — every user in the company)
 *            ?division=X     (admin only — filter by which division was worked)
 *            ?include=payroll_split  — on the caller's OWN rows only: how
 *                           payroll split each approved day, as
 *                           payroll_split: [{ division, grid?, label, start?,
 *                           end?, hours }] (see attachPayrollSplit). Labels,
 *                           clocks and hours — never a rate or a cost code.
 *
 *   POST   /api/timesheet-entries                       — create draft
 *     Body matches entry shape; status forced to 'draft'.
 *     Field-user only (requires divisionRoles.timesheet access).
 *     A day split across two jobs is TWO of these calls, one per job, sharing a
 *     split_group_id (see normalizeSplitTag) — there is no multi-job entry
 *     shape, so payroll reviews each job as its own ordinary entry.
 *
 *   PUT    /api/timesheet-entries?id=N                  — update entry
 *     Field user  → own row, only if status='draft'
 *     Payroll admin → any row with status='submitted' (logs as ADMIN_EDIT)
 *
 *   POST   /api/timesheet-entries?action=submit&id=N    — draft → submitted
 *     Field-user only, must own the row, row must be in 'draft'.
 *
 *   POST   /api/timesheet-entries?action=approve&id=N   — submitted → approved
 *     Payroll-admin only, row must be in 'submitted'. For turf/paving daily
 *     entries the body MUST include a `split: [...]` array — each element is
 *     { cost_code, sub_code, equipment, labor_hours, equip_hours, quantity, is_travel }.
 *     sum(labor_hours) across the array must equal computed_hours + travel_hours.
 *     On success, one daily_tracking row is inserted per split element, tagged
 *     with timesheet_entry_id.
 *     For quarry daily entries the body MUST include a `quarry: {...}` object of
 *     the activity-specific value fields (daily: rate, fuelGallons, ppg,
 *     equipment/task; crushing: hourlyRate, hoursCrushing, fuelGallons,
 *     fuelCost, loadsToCrusher, tonsPerLoad, comments). The activity + location
 *     come from the job_id ("<activity>:<locationId>"); the row's hours are
 *     pinned to the entry's computed (work) hours. On success one row is
 *     appended to the fct_quarry_daily / fct_quarry_crushing blob (and mirrored
 *     to the normalized table), with its id prefixed "tsq-<entryId>-".
 *     For trucking daily entries the body MAY include a `trucking` object
 *     ({ haul_fee, division, unit }, all optional) — a Truck Tracking row is
 *     autofilled from the entry (driver ← employee, date, start/end, hours,
 *     customer ← job_label) and appended to the fct_truck_division blob (and
 *     mirrored to truck_division_entries), with its id prefixed "tst-<entryId>-".
 *     Haul fee and the division column come from payroll's modal; `unit` is
 *     pre-filled there from the entry, and a value sent back is written onto
 *     the entry's truck_unit as well as the row. Omitting `unit` (bulk approve)
 *     keeps the entry's own. Omitting `haul_fee` — bulk approve again, whose
 *     one box cannot price a card spanning customers — bills the haul at that
 *     customer's rate from the Trucking tab's Manage Lists; a fee sent blank is
 *     payroll's own answer and posts the row unpriced.
 *     A dust customer haul may send `dust` as { rows: [...] }, one element per
 *     haul the day was split into. Each carries `dest` — "dust" for the Dust
 *     Control Tracking grid (vehicle rates x hours + UB gallons) or "ob" for
 *     Other Billing (quantity x price per unit + trucking hours x rate) — and
 *     the leg's own columns for whichever it names. The array is the whole
 *     day's hauls in order, and its INDEX is the leg: both grids number from
 *     it, so a haul re-pointed at the other tab keeps its place and its
 *     Intercompany history moves with it instead of duplicating. Absent `dest`
 *     means the tracking grid, which is what bulk approve and every client
 *     predating the toggle send.
 *     For dust daily entries NO body is needed either — an "EES Other" row is
 *     autofilled from the entry (driver, date, start/end, hours, customer ←
 *     job_label, comments ← notes) and appended to the dust_ees_other_rows
 *     blob, with its id prefixed "tse-<entryId>-". Unit / location / name / job
 *     number / billing come from the timesheet's own EES fields; only the
 *     billing rate is left for the dust office. Approving also clears any
 *     Intercompany removal recorded against the row, so re-approving puts
 *     previously-deleted work back rather than being overruled by it.
 *
 *   POST   /api/timesheet-entries?action=precode&id=N   — PROPOSE a split
 *     Writes `split: [...]` (same body and same validation as approve) onto
 *     timesheet_entries.proposed_split and stamps coded_by_* / coded_at /
 *     coded_for_hours. Row must be 'submitted', daily, on a job, and in one of
 *     AUTO_INJECT_DIVISIONS. Injects NOTHING and does not touch status — the
 *     entry stays pending and the approve modal pre-fills from the column.
 *     Open to payroll:'level2' (a coder — see payrollAccess in lib/auth.js) as
 *     well as to payroll admins. A coder is additionally scoped to days on a
 *     job HE worked or that name him as supervisor, the same two paths
 *     ?scope=crew lists from. An optional `expectUpdatedAt` (the day's
 *     updated_at as the caller read it) is a compare: a day changed since is
 *     answered 409 and nothing is written. Left out, nothing is compared.
 *
 *   GET    /api/timesheet-entries?action=send_targets   — who a day can go to
 *     The Supervisor-list names whose accounts can approve payroll, less the
 *     caller: [{ id, name }]. Open to anyone who can code.
 *
 *   POST   /api/timesheet-entries?action=send&id=N      — hand a coded day on
 *     Body { to: <id from send_targets> }. Re-points the day's supervisor at
 *     that approver and stamps sent_at / sent_by_*, so it lands under their
 *     name in payroll's Pending Review. Approves and injects nothing. Needs
 *     codes that still add up. A coder may only send a day that names HIM as
 *     supervisor, and cannot re-code or re-send a day once it is sent.
 *
 *   POST   /api/timesheet-entries?action=resplit&id=N   — replace injected rows
 *     Payroll-admin only, row must already be 'approved'. Same body shape as
 *     approve. For turf/paving: deletes the prior injected daily_tracking rows
 *     then inserts the new split. For quarry: rewrites the injected blob row.
 *     Status stays 'approved'.
 *
 *   POST   /api/timesheet-entries?action=unapprove&id=N — approved → submitted
 *     Payroll-admin only. Deletes any injected daily_tracking rows (turf/paving),
 *     any injected fct_quarry_* blob rows (quarry), and any injected
 *     fct_truck_division rows (trucking), then reverts status. Used when an
 *     approval needs to be re-done from scratch. Removing a Truck Tracking row
 *     also pulls its Intercompany billing entry — see removeTruckingRows for
 *     why an un-approval does not otherwise stick.
 *
 *   GET    /api/timesheet-entries?action=split&id=N     — current injected rows
 *     Returns the existing split (one element per daily_tracking row linked to
 *     this entry) so the payroll modal can pre-fill when re-editing.
 *
 *   DELETE /api/timesheet-entries?id=N                  — delete own draft
 *     Field-user only, must own the row, row must be in 'draft'.
 *
 * The server is the source of truth for:
 *   - status transitions (clients cannot set status directly)
 *   - computed_hours (recomputed from start_time/end_time on every write)
 *   - user_id / username / company_code (taken from JWT, never the body)
 *
 * timesheet_entries is the payroll source of truth. Approval is the only bridge
 * out of it: turf/paving/quarry/trucking/dust daily entries inject cost-tracking
 * rows on approval (see the approve/unapprove actions below). Dust is the one
 * division that routes by job rather than by division alone — the two standing
 * EES activities go to the Dust division's "EES Other" tab, and customer work
 * is billed by the dust office off one of its own two grids. A dust entry with
 * no job stays isolated (status flip only).
 *
 * Safety Center entries (division 'safety', on one of the standing activities
 * in SAFETY_JOBS, api/lib/safety.js) inject nothing either: approval is the
 * same status flip, through the same Pending Review and the same buttons as
 * every other day. The Safety Center's Hours tab reads the approved ones
 * straight out of this table (api/safety-hours.js), so un-approving or
 * deleting one takes it off that tab with no row anywhere else to clean up.
 *
 * Dust customer work is also the one place the route is finer than the entry.
 * The same driver, truck and clock window is either UB on a well pad or a
 * delivery of material, and the dust office invoices those off two different
 * grids on two different bases — so the approving supervisor answers it PER
 * HAUL in the modal, and each haul posts its billing row in the grid its answer
 * names.
 *
 * That answer also decides whether the haul reaches Truck Tracking at all. UB
 * on a pad does not: the dust office records it, prices it off vehicle rates
 * times hours and invoices it, end to end, and a second copy of the same haul
 * in Truck Tracking was work nobody in that division did — undeletable from the
 * tab, and a standing invitation to bill it twice. A material delivery does:
 * Other Billing prices the material, and the hauling of it is the trucking
 * office's line. See postsHere in insertTruckingRows.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess, payrollAccess, accessFromRow, PAYROLL_CODER_LEVEL } = require('./lib/auth');
const { syncForKey } = require('./lib/sync-normalized');
const { readEquipmentRoster } = require('./lib/equipment');
// Kiewit's operator rate: in Pinetree and Mansio a row where the man ran a
// machine other than a pickup is posted at 75 (api/lib/operator-rate.js).
const operatorRate = require('./lib/operator-rate');
// Machines renamed from the equipment register: a timesheet, or a payroll
// split, naming one by its old name (a picker loaded before the rename) is
// saved under the new one (api/lib/equipment-rename.js).
const { renameEntry, renameSplitRows } = require('./lib/equipment-rename');
// Identity + lifecycle rules for the Truck Tracking rows this file injects.
// Shared with api/truck-division.js, which sweeps rows that outlived their
// entry on read — see the header of that module for why they live in one place.
const {
  TRUCK_DIVISION_BLOB,
  IC_SOURCE_TRUCKING,
  isEesJob,
  needsTruckTrackingRow,
  truckingRowIdPrefix,
  truckingRowId,
  truckRowLegIndex,
  removeIcBillingEntries,
  deleteTruckMirrorRows,
  TRUCK_TAB_FIELDS,
  MAX_INJECTED_LEGS,
  maxTaskNumber,
  formatTaskNumber,
  applyHaulFeeOverride,
  normalizeHaulFee,
} = require('./lib/truck-injected');
// The same rules for the Dust Control Tracking row a dust customer haul also
// injects. Shared with api/dust-rows.js, which sweeps rows that outlived their
// entry on read and refuses the dust tab's writes against a payroll row.
const {
  IC_SOURCE_DUST,
  DUST_TAB_FIELDS,
  DUST_NAME_SPACE,
  dustCustomerKey,
  MAX_DUST_ROWS,
  needsDustTrackingRow,
  dustRowIdPrefix,
  dustRowId,
  dustRowIndexFromId,
  deleteDustRows,
} = require('./lib/dust-injected');
// The same rules for the Dust "Other Billing" row a MATERIAL haul posts instead
// of the tracking one. Which of the two a haul lands in is answered per leg in
// the approve modal — see needsObRow — so both live behind the same entry-level
// gate and are written, pruned and swept together.
const {
  OB_BLOB_KEY,
  IC_SOURCE_OB,
  OB_TAB_FIELDS,
  MAX_OB_ROWS,
  obRowIdPrefix,
  obRowId,
  obRowIndexFromId,
  deleteObRows,
  applyObOverrides,
  obTruckingRateOverrideOutranked,
  OB_TRK_RATE_OVERRIDE,
} = require('./lib/dust-ob-injected');
// The tag EES Other rows carry in the shared Intercompany list. Named off the
// shared enum rather than spelled out at each use: the string appeared inline
// in three places, and a fourth destination billing under a typo of it would
// mirror into Intercompany as a division nothing rolls up.
const { IC_SOURCES } = require('./lib/ic-sources');
const IC_SOURCE_EES_OTHER = IC_SOURCES.DUST_EES_OTHER;
// The rows this file puts into the division tabs' lists are written through a
// compare-and-set and taken out by one locked statement each, with their
// tombstones, under one wait budget per request (lib/injected-stores.js).
const {
  injectBlob, removeFromBlob, stampInjected, droppedTombs, withWaitBudget, finishBudget, withTomb, currentTomb,
  waitTeardownFree, teardownBegun, KINDS: TOMB_KINDS, DUST_ROW_SCOPE,
} = require('./lib/injected-stores');
// The Safety Center's division key and its standing activities — the only jobs
// a safety day may be filed against. See safetyJobFor.
const { SAFETY_DIVISION, SAFETY_JOBS } = require('./lib/safety');

// 'safety' is the Safety Center — see the header. It posts no cost row, so it
// is deliberately absent from AUTO_INJECT_DIVISIONS and SPLIT_DEST_DIVISIONS
// below: there is nothing for a cost code to code and nowhere for a split row
// to be sent.
const VALID_DIVISIONS = ['turf', 'dust', 'paving', 'kiewit', 'mansio', 'trucking', 'quarry', 'safety'];
const VALID_TIME_OFF  = ['vacation', 'sick', 'jury_duty', 'bereavement', 'holiday'];

// Auto-inject into daily_tracking is only meaningful for divisions whose cost
// tracking lives there (rows per project). Turf, paving and the two Kiewit
// divisions (Pinetree, Mansio) qualify; the other divisions either store labor
// elsewhere or don't track per-project cost.
const AUTO_INJECT_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];

// Where a single split row is allowed to be SENT, overriding the division the
// driver picked on his timesheet.
//
// The driver names one division for the whole day, and everything downstream
// follows it. When he names the wrong one — a truck driver filing a customer
// haul against the turf job he happened to be hauling for, or the reverse —
// payroll used to have exactly two ways out: send the day back, or move the
// WHOLE entry with the Edit modal. Neither can say "six of these hours were
// turf and four were a haul for EAI", which is the day this override exists
// for. See splitDestOf and injectSplitDestinations.
//
// The daily_tracking divisions take a row whole — cost code, sub code,
// equipment, quantity and hours all mean the same thing on the other side. The
// three blob divisions are written by their own injectors from what a timesheet
// can actually tell them (the hours, the driver, and the job named here); the
// money each of those tabs prices its row from — a haul fee, gallons, a
// crusher's tons — stays theirs to fill in, exactly as it is on a day the
// driver files correctly.
const SPLIT_DEST_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio', 'trucking', 'dust', 'quarry'];

// Quarry auto-injects too, but into the quarry division's OWN cost tracking —
// the fct_quarry_daily / fct_quarry_crushing app_data blobs (mirrored to
// quarry_daily_entries / quarry_crushing_entries by sync-normalized.js), NOT
// daily_tracking. The activity (which tab) + location are encoded in the
// timesheet job_id as "<activity>:<locationId>" by timesheet-jobs.js.
const QUARRY_ACTIVITY_KEY = { daily: 'fct_quarry_daily', crushing: 'fct_quarry_crushing' };

// Split "tsq-<entryId>-<stamp>" back into its entry id, and let us find every
// quarry blob row injected from one timesheet entry. Encoded into the row `id`
// (not a side field) because quarry.html's normalizeDailyRow/normalizeCrushRow
// drop unknown keys but always preserve `id`.
function quarryRowIdPrefix(entryId) { return `tsq-${entryId}-`; }

// Trucking auto-injects too, but into the Trucking division's OWN "Truck
// Tracking" tab — the fct_truck_division app_data blob (mirrored to the
// truck_division_entries table by api/truck-division.js). Nearly every value is
// autofilled from the timesheet entry; payroll's modal supplies the haul fee and
// the division column, and can correct the unit the driver entered (or supply
// the one they left off) — see validateTruckingInjection. Injected rows are
// tagged by encoding the timesheet entry id into the row id (same scheme as
// quarry) so unapprove/delete can find and remove them again — see
// truckingRowId in lib/truck-injected.js for why that id must stay stable
// across a re-approval.
//
// Dust customer work lands here too — see needsTruckTrackingRow, imported above.

// Dust auto-injects into the Dust division's "EES Other" tab — the
// dust_ees_other_rows app_data blob. Like trucking there are NO payroll-entered
// fields: every value is autofilled from the timesheet entry, and the tab-owned
// columns (unit, location, name, job number, billing, rate) are filled in later
// by the dust office. Rows exist ONLY because a timesheet entry was approved —
// the tab never creates or deletes them, which is what makes the client's
// save-merge safe. Tagged by encoding the entry id into the row id, same scheme
// as quarry and trucking, so unapprove/delete can find them again.
const DUST_EES_OTHER_BLOB = 'dust_ees_other_rows';
function eesOtherRowIdPrefix(entryId) { return `tse-${entryId}-`; }

/**
 * The id for leg `index` (1-based) of an entry's EES Other rows.
 *
 * Two different kinds of row share this prefix, and they cannot collide because
 * they cannot come from the same entry: an entry on a standing EES activity
 * posts exactly one row for the day, while a dust CUSTOMER haul posts one per
 * leg billed off "Other Billing - Non Billable". Leg 1 keeps the historic "row"
 * suffix either way, so every row posted before a customer haul could land here
 * keeps the id its Intercompany history is filed under. Same scheme, and the
 * same reason, as dustRowId.
 */
function eesOtherRowId(entryId, index = 1) {
  const n = Number(index) || 1;
  return n <= 1 ? `${eesOtherRowIdPrefix(entryId)}row` : `${eesOtherRowIdPrefix(entryId)}${n}`;
}

// The 1-based leg an EES Other id names, or null when the id names no leg this
// file could have minted. Bounded rather than clamped, for the reason
// dustRowIndexFromId gives: what this returns is handed to the approve modal,
// and anything the modal shows, it saves.
function eesOtherRowIndexFromId(rowId) {
  const m = /^tse-\d+-(row|[1-9]\d*)$/.exec(String(rowId || ''));
  if (!m) return null;
  if (m[1] === 'row') return 1;
  const n = Number(m[1]);
  return (Number.isInteger(n) && n >= 2 && n <= MAX_DUST_ROWS) ? n : null;
}


// The two standing EES activities are encoded by api/timesheet-jobs.js and named
// in lib/truck-injected.js (isEesJob, imported above) — the dust EES gate and the
// Truck Tracking gate are two halves of one routing decision, so they read one
// list. Only a dust entry on one of these becomes an EES Other row; an ordinary
// dust customer entry routes to Truck Tracking, as it always has.

// The one column the EES Other tab owns rather than the timesheet: the hourly
// rate a Billable row bills at. Everything else on the row is timesheet-fed, so
// a re-injection must preserve this and overwrite the rest.
const EES_OTHER_TAB_FIELDS = ['rate'];

// The two values the tab's Billing column accepts, mirroring the select in
// timesheet.html. Intercompany only picks up rows marked Billable, so a typo
// arriving as a third value would silently un-bill the day — the validator
// below refuses it rather than writing it.
const EES_BILLING_VALUES = ['Non-Billable', 'Billable'];

/**
 * Validate the six EES columns a standing-EES day carries onto its row.
 *
 * Two doors open onto these columns — the driver's form (through
 * normalizeEntryBody) and payroll's Edit Row (through action=resplit) — so the
 * caps here are deliberately normalizeEntryBody's. Drift them and the same
 * value is accepted at one door and truncated at the other, which reads as the
 * office losing a job number it definitely typed.
 *
 * Blank comes back as null, not '': that is what the columns hold for "not
 * filled in", and insertEesOtherRow falls back to the job label for a customer
 * left empty. Billing alone defaults rather than nulls, because a row with no
 * billing state is one Intercompany would have to guess about.
 */
function validateEesInjection(raw) {
  const e = (raw && typeof raw === 'object') ? raw : {};
  const billing = safeStr(e.billing, 50) || 'Non-Billable';
  if (!EES_BILLING_VALUES.includes(billing)) {
    return { error: `billing must be one of: ${EES_BILLING_VALUES.join(', ')}` };
  }
  return { fields: {
    unit:       safeStr(e.unit, 100),
    customer:   safeStr(e.customer, 500),
    location:   safeStr(e.location, 500),
    name:       safeStr(e.name, 500),
    job_number: safeStr(e.job_number, 100),
    billing,
  } };
}

function safeDate(v) {
  if (!v) return null;
  // A DATE column comes back from the driver as a Date at LOCAL midnight, so
  // toISOString() — which converts to UTC — moves the day backwards anywhere
  // east of Greenwich. Read the local components instead: the value has no
  // time-of-day to lose, and the answer no longer depends on where the process
  // is running. (Vercel runs UTC, so this only ever bit dev and self-hosting.)
  if (v instanceof Date) {
    const y  = v.getFullYear();
    const mo = String(v.getMonth() + 1).padStart(2, '0');
    const d  = String(v.getDate()).padStart(2, '0');
    return `${y}-${mo}-${d}`;
  }
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function safeTime(v) {
  if (!v) return null;
  const s = String(v).trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
}

/**
 * Compute decimal hours between two "HH:MM" strings, handling overnight.
 * Returns null if either side is missing/invalid. Caps at 24h.
 */
function computeHours(start, end) {
  const s = safeTime(start);
  const e = safeTime(end);
  if (!s || !e) return null;
  const [sh, sm] = s.split(':').map(Number);
  const [eh, em] = e.split(':').map(Number);
  let mins = (eh * 60 + em) - (sh * 60 + sm);
  if (mins < 0) mins += 24 * 60; // overnight shift
  if (mins > 24 * 60) mins = 24 * 60;
  return Math.round((mins / 60) * 100) / 100;
}

function safeStr(v, max) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return max ? s.slice(0, max) : s;
}

function safeBool(v) {
  if (v === true || v === 'true' || v === 1 || v === '1') return true;
  if (v === false || v === 'false' || v === 0 || v === '0') return false;
  return null;
}

// The hauling answer, normalized to what the CHECK constraint admits.
// Anything the form did not ask — a non-driver, an older client, an entry that
// predates the question — comes back null, which every reader treats as
// ordinary work. An unrecognized string is null for the same reason: guessing
// between 'on site' and 'to and from' would silently move a man's hours
// between prevailing and standard, so an answer we cannot read is no answer.
const HAUL_TYPES = new Set(['on_site', 'off_site']);
function safeHaulType(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return HAUL_TYPES.has(s) ? s : null;
}

function safeInt(v) {
  if (v == null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

// Parse a decimal-hour leg (travel time). Anything non-numeric, negative,
// or beyond 24h is treated as "not provided" — null. Rounded to 0.01h so
// the value matches the NUMERIC(6,2) column without surprising truncation.
function safeHours(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 24) return null;
  return Math.round(n * 100) / 100;
}

// The machines a daily entry says it ran, normalized to what the column holds:
// an array of { name, hours }, or null for "none named".
//
// `hours` is how long the man was on that machine, and it is the point of the
// field: payroll's split modal codes a cost row per machine at that machine's
// hourly rate, and the figure it needs is the one the operator knows. null
// means he named the machine and not the time — the modal fills what it is
// given and leaves the rest to the approver, rather than inventing a figure the
// job gets billed for.
//
// Names are trimmed and a machine named twice is kept once, case-insensitively:
// "Excavator" and "excavator" are one piece of iron, and posted as two they
// would read on the cost side as two machines on the job. Where the repeat IS
// two stints on the same machine the hours add up, which is the reading that
// costs the job the right amount either way.
//
// A bare string is accepted as a name with no hours, so a client that has not
// been reloaded since this grew the hours box still files a usable day.
//
// Deliberately NOT validated against equipment_list. The names are picked from
// that list on the way in, but a piece renamed or retired afterwards must not
// make an already-filed day unsaveable — the same latitude truck_unit has.
const MAX_EQUIPMENT_USED = 6;
function safeEquipmentUsed(v) {
  if (!Array.isArray(v)) return null;
  const seen = new Map();
  const out  = [];
  for (const raw of v) {
    const piece = (raw && typeof raw === 'object') ? raw : { name: raw };
    const name  = safeStr(piece.name, 255);
    if (!name) continue;
    const hours = safeHours(piece.hours);
    const key   = name.toLowerCase();
    if (seen.has(key)) {
      const at = out[seen.get(key)];
      if (hours != null) at.hours = Math.min(24, Math.round(((at.hours || 0) + hours) * 100) / 100);
      continue;
    }
    seen.set(key, out.length);
    out.push({ name, hours: hours != null && hours > 0 ? hours : null });
    if (out.length >= MAX_EQUIPMENT_USED) break;
  }
  return out.length ? out : null;
}

// What is in the equipment_used column, in the one shape every reader expects.
function normalizeEquipmentUsedRow(v) {
  if (!Array.isArray(v)) return [];
  return v
    .map(x => (x && typeof x === 'object') ? x : { name: x })
    .map(x => ({
      name:  String((x && x.name) || '').trim(),
      hours: (x && x.hours != null && Number.isFinite(Number(x.hours))) ? Number(x.hours) : null,
    }))
    .filter(x => x.name);
}

function dbToEntry(r) {
  return {
    id:                  String(r.id),
    user_id:             r.user_id,
    username:            r.username,
    employee_id:         r.employee_id,
    entry_type:          r.entry_type,
    work_date:           safeDate(r.work_date) || '',
    status:              r.status,
    division:            r.division || '',
    job_id:              r.job_id || '',
    job_label:           r.job_label || '',
    start_time:          r.start_time || '',
    end_time:            r.end_time || '',
    computed_hours:        r.computed_hours != null ? Number(r.computed_hours) : null,
    travel_to_site_hours:  r.travel_to_site_hours != null ? Number(r.travel_to_site_hours) : null,
    travel_to_shop_hours:  r.travel_to_shop_hours != null ? Number(r.travel_to_shop_hours) : null,
    travel_hours:          r.travel_hours != null ? Number(r.travel_hours) : null,
    lunch_break:           r.lunch_break,
    operated_equipment:  r.operated_equipment,
    // Always an array of { name, hours }, so timesheet.html and payroll.html can
    // read it without each inventing its own "null means empty" rule, and a
    // bare string in the column — from a client that predates the hours box —
    // reads as a machine with no hours rather than as nothing at all. Entries
    // filed before the question existed simply come back [].
    equipment_used:      normalizeEquipmentUsedRow(r.equipment_used),
    haul_type:           r.haul_type || '',
    // Null is not zero here: it means the day was never split, so the whole of
    // it reads as the haul — the way every haul day behaved before the split
    // could say otherwise. See the column comment in neon-schema.sql.
    haul_hours:          r.haul_hours != null ? Number(r.haul_hours) : null,
    // How many of those hours were hauled to or from the site — the ones that
    // pay at the standard rate on a prevailing job. Null carries the same
    // "nobody has split this" meaning as the column above; see the column
    // comment in neon-schema.sql for how each reader is to take it.
    haul_off_site_hours: r.haul_off_site_hours != null ? Number(r.haul_off_site_hours) : null,
    supervisor_id:       r.supervisor_id,
    supervisor_name:     r.supervisor_name || '',
    notes:               r.notes || '',
    time_off_type:       r.time_off_type || '',
    // Null is not zero here: it means nobody said how long the day off was, and
    // every reader takes that as a FULL day — the eight hours it has always
    // paid. Zero is a different answer, an unpaid day, and survives as one.
    // See the column comment in neon-schema.sql.
    time_off_hours:      r.time_off_hours != null ? Number(r.time_off_hours) : null,
    truck_unit:          r.truck_unit || '',
    truck_description:   r.truck_description || '',
    ees_unit:            r.ees_unit || '',
    ees_customer:        r.ees_customer || '',
    ees_location:        r.ees_location || '',
    ees_name:            r.ees_name || '',
    ees_job_number:      r.ees_job_number || '',
    ees_billing:         r.ees_billing || '',
    // Split-day tag. Set only when this row was submitted as one job of a
    // multi-job day (see normalizeSplitTag); null on every ordinary entry.
    split_group_id:      r.split_group_id || '',
    split_index:         r.split_index != null ? Number(r.split_index) : null,
    split_count:         r.split_count != null ? Number(r.split_count) : null,
    submitted_at:        r.submitted_at,
    approved_at:         r.approved_at,
    approved_by_user_id: r.approved_by_user_id,
    approved_by_name:    r.approved_by_name || '',
    // The proposed split and who left it. NULL on every entry nobody
    // pre-coded, which is all of them before this existed and all of them on a
    // crew whose supervisor is on site — the approve modal opens blank and
    // behaves as it always has. After an approval these name the split that
    // was ACCEPTED and whoever accepted it; see the column comment in
    // neon-schema.sql for why the approver writes back over the proposal.
    proposed_split:      r.proposed_split || null,
    coded_by_user_id:    r.coded_by_user_id,
    coded_by_name:       r.coded_by_name || '',
    coded_at:            r.coded_at,
    coded_for_hours:     r.coded_for_hours != null ? Number(r.coded_for_hours) : null,
    // 'precode' = a coder proposed it and nobody has approved yet; 'approve' =
    // the approver's own accepted split, replayed so an un-approve cannot
    // resurrect the foreman's first draft over it. The two must never be shown
    // or acted on as the same thing — see the column comment in neon-schema.sql.
    coded_source:        r.coded_source || '',
    // What the CODER says the drive was. Null only where nobody pre-coded:
    // a proposal that agreed with the timesheet still stores the figure, so
    // payroll can tell "he agreed" from "nobody was asked". The entry's own
    // travel_hours above is untouched by pre-coding — see the column comment
    // in neon-schema.sql for how the two read together.
    proposed_travel_hours: r.proposed_travel_hours != null ? Number(r.proposed_travel_hours) : null,
    // Set when a coder handed the coded day on to the supervisor who approves
    // it (?action=send). supervisor_name above is then that approver.
    sent_at:             r.sent_at || null,
    sent_by_user_id:     r.sent_by_user_id != null ? r.sent_by_user_id : null,
    sent_by_name:        r.sent_by_name || '',
    created_at:          r.created_at,
    updated_at:          r.updated_at,
  };
}

// ── Prevailing-wage lookup ────────────────────────────────────────────────
// The prevailing-wage flag lives on the project blob in app_data, not on the
// timesheet row. Only the job divisions keep their projects there — keyed
// fct_project_<id> / fct_paving_project_<id> / fct_kiewit_project_<id> /
// fct_mansio_project_<id> — with a top-level
// `prevailing_wage` boolean; the other divisions' "jobs" are customers or
// locations with no such concept. Resolve it for a whole batch of entries
// with a single app_data read (same key = ANY(...) pattern timesheet-jobs.js
// uses) so the payroll list can show Yes/No per row.
const PW_PROJECT_PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };

// Roster blob (employees + equipment) per division. turf uses the shared
// fct_lists; paving, kiewit and mansio each keep their own roster blob. Any
// division not listed falls back to the turf roster — so a job division added
// later must be listed here (and in PW_PROJECT_PREFIX), or its days are priced
// off turf's list and turf's job records.
const DIVISION_LISTS_KEY = { turf: 'fct_lists', paving: 'fct_paving_lists', kiewit: 'fct_kiewit_lists', mansio: 'fct_mansio_lists' };

// Sets `prevailing_wage` on every entry (mutates in place):
//   true / false → resolved from the project blob (false when the blob is
//                  missing, matching how rate auto-fill treats a gone project)
//   null         → division has no prevailing-wage concept / no job attached
// and, on a day payroll split across jobs, which of its hours were prevailing
// by the job each part went to (split_pw_hours, split_pw_haul_hours). One copy
// of the rule for this list, the write responses and Mathis's payroll digest:
// api/lib/split-prevailing.js.
const { attachPrevailingWage } = require('./lib/split-prevailing');
// A Payroll tab of an older build is not read the time list: it would print
// and export it by rules since changed (api/lib/page-rev.js).
const { oldPayrollPage, refuseOldPayrollRead } = require('./lib/page-rev');

// Standard single-entry write response. Resolves prevailing_wage (the field
// attachPrevailingWage adds for the list view) so a client that splices the
// returned entry straight into its local cache — e.g. payroll's
// applyEntryUpdate after approve/edit/unapprove — keeps the Yes/No flag and
// the prevailing-hours report accurate without a full refetch, and stays
// correct even when an admin edit changed the job. `extra` merges in any
// additional top-level keys (e.g. removed_split_rows).
async function entryJson(sql, companyCode, row, extra) {
  const [entry] = await attachPrevailingWage(sql, companyCode, [dbToEntry(row)]);
  return Object.assign({ ok: true, entry }, extra || {});
}

// ── Split helpers (timesheet → daily_tracking auto-injection) ─────────────
// A "split" is the supervisor's breakdown of a single approved timesheet
// entry into one or more daily_tracking rows. The supervisor picks cost
// codes, sub codes, equipment and hours; each split row becomes a
// daily_tracking row tagged with the timesheet_entry_id.

// Round to 0.01 to match NUMERIC(14,4) without surprising precision drift.
function _r2(n) { return Math.round(Number(n) * 100) / 100; }

// ── Roster lookup ─────────────────────────────────────────────────────────
// The roster blob stores display names ("Zach Brewer"); the timesheet carries
// whatever the field employee signs in as, and companies build logins
// differently — "mowery" (surname), "zachbrewer" (first+last), "brewerzach"
// (last+first), "zbrewer" (initial+last). This used to try the name verbatim
// and then a " surname" suffix, which covers only the first of those; every
// other shape fell through and the injected row got no job class and a $0 rate.
//
// Forms are tried in descending confidence, and a stage only counts when
// exactly one roster entry matches it — an ambiguous crew must never silently
// inherit someone else's pay rate.
function _rosterKey(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, ''); }

// Doubled letters are where these two systems disagree in practice: the roster
// reads "Matt Shufstall" while the login is "shuffstallmatt", or "Kevin
// Cippolini" while the login is "cipollini". Collapsing runs of the same letter
// on BOTH sides bridges that. It is a normalization, not a fuzzy match — every
// stage below still has to hit exactly, and still has to hit exactly once, so
// this cannot start handing one person another's pay rate.
function _collapseDoubles(s) { return String(s).replace(/(.)\1+/g, '$1'); }

function matchRosterEmployee(blobEmps, employeeName) {
  const cand = (Array.isArray(blobEmps) ? blobEmps : [])
    .filter(e => e && typeof e === 'object' && String(e.name || '').trim());
  // Exact spellings first across every stage; only if nothing lands anywhere
  // do we retry the whole cascade with doubled letters collapsed.
  return _matchRoster(cand, employeeName, _rosterKey)
      || _matchRoster(cand, employeeName, s => _collapseDoubles(_rosterKey(s)));
}

function _matchRoster(cand, employeeName, key) {
  const login = key(employeeName);
  if (!login) return null;
  const wordsOf = e => String(e.name).trim().split(/\s+/).map(key).filter(Boolean);
  const only = list => (list.length === 1 ? list[0] : null);

  // 1. the roster name IS the login, punctuation and case aside
  const exact = cand.filter(e => key(e.name) === login);
  if (exact.length) return exact[0];

  // 2. the login is the name's words run together, either way round
  const joined = cand.filter(e => {
    const w = wordsOf(e);
    if (w.length < 2) return false;
    return w.join('') === login
        || [...w].reverse().join('') === login
        || (w[0] + w[w.length - 1]) === login
        || (w[w.length - 1] + w[0]) === login;
  });
  if (only(joined)) return joined[0];

  // 3. the login is the surname on its own
  const surname = cand.filter(e => {
    const w = wordsOf(e);
    return w.length > 1 && w[w.length - 1] === login;
  });
  if (only(surname)) return surname[0];

  // 4. first initial + surname, either way round
  const initial = cand.filter(e => {
    const w = wordsOf(e);
    if (w.length < 2 || !w[0]) return false;
    return (w[0][0] + w[w.length - 1]) === login
        || (w[w.length - 1] + w[0][0]) === login;
  });
  if (only(initial)) return initial[0];

  // 5. surname exact, first name shortened — "shuffstallmatt" against a roster
  // that spells him "Matthew Shuffstall". The surname has to match in full and
  // the leftover has to be the start of the first name, at least two letters of
  // it, so this cannot reach past the initial-only case above.
  const shortened = cand.filter(e => {
    const w = wordsOf(e);
    if (w.length < 2 || !w[0]) return false;
    const first = w[0], last = w[w.length - 1];
    if (login.startsWith(last)) {
      const rest = login.slice(last.length);
      return rest.length >= 2 && first.startsWith(rest);
    }
    if (login.endsWith(last)) {
      const rest = login.slice(0, login.length - last.length);
      return rest.length >= 2 && first.startsWith(rest);
    }
    return false;
  });
  return only(shortened);
}

/**
 * Normalize one split row's DESTINATION override. Returns { dest } — null when
 * the row stays on the entry's own division, which is every row of an ordinary
 * day — or { error }.
 *
 * The extras each destination needs are validated by that destination's OWN
 * validator rather than by a second copy here: a haul fee that is refused on a
 * trucking day has to be refused on a trucking-bound override too, or the
 * override becomes the way round the rule. See SPLIT_DEST_DIVISIONS.
 */
function normalizeSplitDest(raw, idx) {
  if (raw == null || raw === '') return { dest: null };
  if (typeof raw !== 'object') return { error: `split[${idx}].dest must be an object` };

  const division = (safeStr(raw.division, 40) || '').toLowerCase();
  // An override with no division named is not an override. The modal sends the
  // key on every row once any row carries one, so this is the ordinary case.
  if (!division) return { dest: null };
  if (!SPLIT_DEST_DIVISIONS.includes(division)) {
    return { error: `split[${idx}].dest.division must be one of ${SPLIT_DEST_DIVISIONS.join(', ')}` };
  }

  // The job is what the destination is: a project on the other division's
  // board, a trucking customer, a dust customer, a quarry activity+location.
  // Without it there is nothing to post the row against, and every injector
  // downstream reads it off the entry it is handed.
  const job_id = safeStr(raw.job_id, 200);
  if (!job_id) {
    return { error: `split[${idx}] is being sent to ${division} but names no job` };
  }
  const job_label = safeStr(raw.job_label, 500) || job_id;

  const dest = { division, job_id, job_label, extras: {} };

  if (division === 'quarry') {
    // Same demand the quarry approve path makes of an entry: the activity is
    // encoded in the job id, and a job that carries none has no tab to land in.
    const { activity } = parseQuarryJob(job_id);
    if (!activity) {
      return { error: `split[${idx}] names a quarry job with no Daily/Crushing activity on it` };
    }
    const { fields, error } = validateQuarryInjection(activity, raw.quarry);
    if (error) return { error: `split[${idx}]: ${error}` };
    // The quarry tab renders an injected row READ-ONLY (isTimesheetRow in
    // quarry.html), and injected-blob-guard.js gives it no columns of its own
    // on one. So unlike trucking, where the office owns the invoice columns and
    // an unpriced haul falls back to the customer's agreed rate, nothing
    // downstream can put a rate on this row later: a zero here is a $0 cost row
    // in the quarry's books that nobody is able to correct.
    //
    // Which field carries it depends on the tab. Both are hours x rate.
    const rate = activity === 'crushing' ? fields.hourlyRate : fields.rate;
    if (!(Number(rate) > 0)) {
      return { error: `split[${idx}] is being sent to the quarry, which cannot price a row after the fact — give this row an hourly rate` };
    }
    dest.activity = activity;
    dest.extras = fields;
  } else if (division === 'trucking') {
    const { fields, error } = validateTruckingLeg(raw.trucking);
    if (error) return { error: `split[${idx}]: ${error}` };
    // Both boundaries or neither. The window is optional here — the hours come
    // from the grid — but half of one is worse than none: insertTruckingRows
    // fills the missing end from the whole day, so a haul given 06:00 and no
    // end is stamped 06:00-16:30 against four hours. That contradiction is
    // exactly what the injector's own comments exist to prevent.
    if (!!fields.start_time !== !!fields.end_time) {
      return { error: `split[${idx}] has half a time window — give this haul both a start and an end, or neither` };
    }
    // The customer is the job the override names. A leg that carried its own
    // company as well could disagree with it, and then the row's customer and
    // the destination the approver picked would be two different answers.
    dest.extras = { ...fields, company: job_label };
    const unit = raw.unit == null ? null : (safeStr(raw.unit, 100) || '');
    if (unit != null) dest.unit = unit;
  } else if (division === 'dust') {
    const { fields, error } = validateDustLeg(raw.dust);
    if (error) return { error: `split[${idx}]: ${error}` };
    // Dust Control Tracking has no hours column: it bills vehicle rates across
    // the row's clock WINDOW, so the window is the money. Every other
    // destination takes the hours the grid allocated and prices from those.
    //
    // Left to fall back, a leg with no window of its own inherits the whole
    // day's — which invoices a customer for ten hours of a day they had four
    // of. So a row sent here has to say when, and it is refused rather than
    // guessed: there is nothing in a timesheet that says which four.
    if (!fields.start_time || !fields.end_time) {
      return { error: `split[${idx}] is being sent to Dust Control Tracking, which bills by the clock — give this row a start and end time` };
    }
    dest.extras = { ...fields, company: job_label };
  }

  return { dest };
}

/**
 * Normalize one split row from the request body. Returns { row, error }.
 * Each row contributes either labor_hours (>0) and/or equip_hours (>0).
 * is_travel is a UI-only marker that we forward to a flag column —
 * server-side it has no special validation beyond "you can mark it".
 *
 * is_haul is the approver's override of whether the truck bought this row's
 * labour, and it is deliberately THREE-STATE: true and false are answers, and
 * anything else — a caller that does not send the key at all — leaves it to
 * isHaulWorkRow, which reads the truck off the row. That is what keeps the
 * server's answer the same whether or not the client had an opinion.
 */
function normalizeSplitRow(raw, idx) {
  if (!raw || typeof raw !== 'object') {
    return { error: `split[${idx}] must be an object` };
  }
  const cost_code = safeStr(raw.cost_code, 255);
  const sub_code  = safeStr(raw.sub_code,  255);
  const equipment = safeStr(raw.equipment, 255);
  const labor_hours = raw.labor_hours == null || raw.labor_hours === '' ? 0 : Number(raw.labor_hours);
  const equip_hours = raw.equip_hours == null || raw.equip_hours === '' ? 0 : Number(raw.equip_hours);
  const quantity    = raw.quantity    == null || raw.quantity    === '' ? 0 : Number(raw.quantity);
  if (!Number.isFinite(labor_hours) || labor_hours < 0 || labor_hours > 24) {
    return { error: `split[${idx}].labor_hours must be between 0 and 24` };
  }
  if (!Number.isFinite(equip_hours) || equip_hours < 0 || equip_hours > 24) {
    return { error: `split[${idx}].equip_hours must be between 0 and 24` };
  }
  // Upper bound guards the NUMERIC(14,4) daily_tracking.quantity column (max
  // < 1e10). Without it a fat-fingered quantity overflows on INSERT, and since
  // insertSplitRows writes each row as its own autocommitted statement, an
  // overflow on a later row orphans the earlier ones. 1e9 is far above any real
  // bid quantity while staying clear of the column ceiling.
  if (!Number.isFinite(quantity) || quantity < 0 || quantity > 1e9) {
    return { error: `split[${idx}].quantity must be between 0 and 1,000,000,000` };
  }
  if (labor_hours <= 0 && equip_hours <= 0) {
    return { error: `split[${idx}] must have labor_hours or equip_hours greater than 0` };
  }
  const { dest, error: destError } = normalizeSplitDest(raw.dest, idx);
  if (destError) return { error: destError };
  // WHICH KIND of haul this row was. Unreadable is no answer at all, the same
  // rule safeHaulType applies to the day-level one, and for the same reason:
  // guessing between 'on site' and 'to and from' moves a man's hours between
  // prevailing and standard.
  const haul_type = safeHaulType(raw.haul_type);

  // Cost codes are a daily_tracking idea. The three blob tabs have no such
  // column — a Truck Tracking row is a customer, a window and a fee — so
  // demanding one of a row bound for them would make the override impossible
  // to satisfy. Rows that stay on a daily_tracking division still need it,
  // override or not: that is the column the cost lands under.
  const destDivision = dest ? dest.division : null;
  const wantsCostCode = destDivision == null || AUTO_INJECT_DIVISIONS.includes(destDivision);
  if (wantsCostCode && !cost_code && !sub_code) {
    return { error: `split[${idx}] needs at least a cost code or sub code` };
  }
  return {
    row: {
      cost_code,
      sub_code,
      equipment,
      labor_hours: _r2(labor_hours),
      equip_hours: _r2(equip_hours),
      quantity:    Math.round(quantity * 10000) / 10000,
      is_travel:   raw.is_travel === true,
      // Only a real answer survives; anything else stays undefined so the truck
      // on the row decides. Writing `raw.is_haul === true` here would turn
      // "no opinion" into "definitely not a haul" and quietly pay a driver's
      // wage on top of the truck that is right there on the row.
      ...(raw.is_haul === true || raw.is_haul === false ? { is_haul: raw.is_haul } : null),
      // WHICH KIND of haul this row was, asked per row because that is where
      // the question is now answered — a man who hauls to the job and then
      // hauls inside the fence did both in one day, and the two are not worth
      // the same money. Absent means "whatever the day says", which is every
      // row of every split saved before the question moved onto the row.
      ...(haul_type ? { haul_type } : null),
      dest,
    },
  };
}

/**
 * Validate the full split against the timesheet entry hours.
 * sum(labor_hours across all split rows) must equal computed_hours + travel_hours
 * exactly (to the cent). Returns { rows, error }.
 */
/**
 * The figure a split has to add up to: the day's work hours plus its travel.
 *
 * validateSplit balances against exactly this, and a PROPOSED split stores it
 * (timesheet_entries.coded_for_hours) so that a later edit to the entry's
 * hours can be recognised. A proposal written against 9.00 hours and read back
 * after payroll moved a lunch break is not merely inaccurate — it would fail
 * validateSplit at the last step, after the approver had already accepted it.
 * One definition, so the two can never drift apart.
 */
function splitExpectedHours(entry, travelOverride) {
  // `== null` and nothing cleverer. Number.isFinite(Number(x)) reads NULL as a
  // deliberate ZERO — Number(null) is 0, and 0 is finite — so a proposal that
  // named no drive would balance against the work hours alone and every day
  // with travel on it would come back as though its hours had moved. The same
  // test, spelled the same way, in requiredHours (coding.html) and
  // codedRequiredHours (payroll.html): three readers of one column, and the
  // one thing they must agree on is what "nobody said" means.
  const travel = travelOverride == null
    ? (Number(entry.travel_hours) || 0)
    : (Number(travelOverride) || 0);
  return _r2((Number(entry.computed_hours) || 0) + travel);
}

/**
 * `travelOverride` is the PRE-CODING path and nothing else.
 *
 * A foreman coding his crew knows the drive; the man's own entry often does
 * not, because the travel boxes on the timesheet are optional. So a proposal
 * may allocate against a different drive than the one on file — and it has to
 * balance against the figure IT names, or the arithmetic on his screen and the
 * arithmetic here disagree and the save is refused for reasons he cannot see.
 *
 * Nothing about the entry moves: the override is a number carried alongside
 * the proposal (see proposed_travel_hours). Every other caller passes nothing
 * and balances against the day exactly as filed.
 */
function validateSplit(rawSplit, entry, travelOverride) {
  if (!Array.isArray(rawSplit) || rawSplit.length === 0) {
    return { error: 'split must be a non-empty array of rows' };
  }
  if (rawSplit.length > 50) {
    return { error: 'split may not contain more than 50 rows' };
  }
  const rows = [];
  for (let i = 0; i < rawSplit.length; i++) {
    const { row, error } = normalizeSplitRow(rawSplit[i], i);
    if (error) return { error };
    rows.push(row);
  }
  const expected = splitExpectedHours(entry, travelOverride);
  const actual   = _r2(rows.reduce((s, r) => s + r.labor_hours, 0));
  if (Math.abs(actual - expected) > 0.001) {
    return {
      error: `split labor_hours total (${actual.toFixed(2)}) must equal computed_hours + travel_hours (${expected.toFixed(2)})`,
    };
  }
  // With a travel figure of its own, the split has to put those hours on the
  // TRAVEL rows. The total alone cannot tell the two apart: a proposal naming
  // two hours of drive and then booking all ten to a work code balances
  // perfectly and injects two hours of driving under the job's production
  // code — which is precisely the misallocation the travel row exists to stop.
  //
  // Only ever a body that NAMED a drive. The precode branch resolves its
  // override to the entry's own figure when the key is absent, so testing the
  // resolved number here would impose this rule on a caller that never opted
  // into it — and a split putting a filed drive on a work row, legal since this
  // endpoint existed, would start earning a 400 about a figure nobody sent.
  if (travelOverride != null) {
    const wantTravel = _r2(travelOverride);
    const gotTravel  = _r2(rows.reduce((s, r) => s + (r.is_travel ? r.labor_hours : 0), 0));
    if (Math.abs(gotTravel - wantTravel) > 0.001) {
      return {
        error: `the travel rows total ${gotTravel.toFixed(2)} hours but this day is being coded with ${wantTravel.toFixed(2)} hours of travel`,
      };
    }
  }
  // The blob tabs cap a day at MAX_INJECTED_LEGS rows, and validateTruckingInjection
  // and validateDustInjection enforce it on the paths those tabs own. A split
  // reaching them through the division override has to obey the same cap, and
  // not because the number is sacred: the leg index is encoded in the row id,
  // and the parsers that read it back give up past the cap — truckRowLegIndex
  // collapses every leg above six onto leg 1, where the read-time sweep then
  // treats them as duplicates of each other and deletes all but one, and
  // dustRowIndexFromId returns null, which marks the row stale outright. Rows
  // over the cap do not survive the next page load, so they are refused here
  // rather than written and lost.
  const perDivision = new Map();
  for (const r of rows) {
    if (!r.dest || AUTO_INJECT_DIVISIONS.includes(r.dest.division)) continue;
    const n = (perDivision.get(r.dest.division) || 0) + 1;
    perDivision.set(r.dest.division, n);
  }
  for (const [division, n] of perDivision) {
    if (division !== 'trucking' && division !== 'dust') continue;
    if (n > MAX_INJECTED_LEGS) {
      return {
        error: `a day can be split across at most ${MAX_INJECTED_LEGS} ${division === 'dust' ? 'dust' : 'Truck Tracking'} rows (this split has ${n})`,
      };
    }
  }
  return { rows };
}

// ── Cost sources ──────────────────────────────────────────────────────────
// Every money field on an injected row comes from the same two places: the
// division's list blob (pay rates, job classes, equipment prices) and the
// project blob (prevailing wage or not). Resolving them through one builder
// means the approval path and the backfill path can never drift apart — a fix
// to the name matching or the equipment fallback lands in both at once.
//
// The normalized employees/projects tables are NOT usable here:
// sync-normalized.js drops prevailing_wage on the way into projects, and the
// employees table holds pay rates only as a backup copy of the TURF list —
// paving's, kiewit's and mansio's lists never reach it, and the list stays the one
// source of truth. Equipment does keep its unit_cost, so the company-wide
// equipment union serves as the fallback the payroll dropdown needs.
const _eqKey = s => String(s == null ? '' : s).trim().toLowerCase();

async function buildCostResolver(sql, companyCode, division, equipmentNames) {
  const listsKey  = `${companyCode}:${DIVISION_LISTS_KEY[division] || 'fct_lists'}`;
  const listsRows = await sql`SELECT value FROM app_data WHERE key = ${listsKey}`;
  const listsBlob = listsRows.length ? listsRows[0].value : null;
  const blobEmps      = listsBlob && Array.isArray(listsBlob.employees) ? listsBlob.employees : [];
  const blobEquipment = listsBlob && Array.isArray(listsBlob.equipment) ? listsBlob.equipment : [];

  const eqCostByName = new Map();
  for (const eq of blobEquipment) {
    if (eq && typeof eq === 'object' && eq.name) {
      eqCostByName.set(_eqKey(eq.name), Number(eq.unit_cost) || 0);
    }
  }
  // Only pay for the extra read when something needs it: a name the blob does
  // not know, or one it knows only at zero.
  //
  // The fallback is the company-wide union, not the equipment_list table on its
  // own. The table holds turf's machines and nothing else (only `fct_lists` is
  // routed to sync-normalized.js), and the Timesheet picker now offers every
  // division's — so a turf day that names the paver a man actually ran would
  // otherwise price at zero here, which is how a machine ends up costing the
  // job nothing. See api/lib/equipment.js.
  const wanted = [...new Set((equipmentNames || []).filter(Boolean).map(_eqKey))];
  if (wanted.some(k => !(eqCostByName.get(k) > 0))) {
    try {
      const eqRows = await readEquipmentRoster(sql, companyCode);
      for (const eq of eqRows) {
        // A real price beats a missing one and beats a zero — equipment priced
        // at 0 in one list and properly in the other is a gap in that list, not
        // a machine that runs for free.
        const k = _eqKey(eq.name);
        const cost = Number(eq.unit_cost) || 0;
        if (cost > 0 && !(eqCostByName.get(k) > 0)) eqCostByName.set(k, cost);
      }
    } catch (err) {
      console.warn('[timesheet-entries] equipment cost lookup failed:', err.message);
    }
  }

  return {
    employeeFor: username => matchRosterEmployee(blobEmps, username),
    // The names this division's list actually holds, so a "no match" can say
    // whether the person is absent or just spelled differently.
    rosterNames: () => blobEmps
      .map(e => (e && typeof e === 'object' ? String(e.name || '').trim() : ''))
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b)),
    equipCostFor: name => (name ? (eqCostByName.get(_eqKey(name)) || 0) : 0),
    rateFor: (emp, isPrevailingWage) => (emp
      ? (Number(isPrevailingWage ? emp.prevailing_rate : emp.non_prevailing_rate) || 0)
      : 0),
  };
}

// Prevailing-wage flag for a set of jobs in one division, in a single read.
// Paving projects live under fct_paving_project_<id>, turf under
// fct_project_<id> — the division-aware prefix is what makes a paving
// prevailing-wage job resolve its flag, and thus its rate, correctly.
async function prevailingWageByJob(sql, companyCode, division, jobIds) {
  const prefix = PW_PROJECT_PREFIX[division] || 'fct_project_';
  const ids = [...new Set((jobIds || []).filter(Boolean).map(String))];
  const flags = new Map();
  if (!ids.length) return flags;
  const rows = await sql`
    SELECT key, value FROM app_data
    WHERE key = ANY(${ids.map(id => `${companyCode}:${prefix}${id}`)})
  `;
  const byKey = new Map(rows.map(r => [r.key, r.value]));
  for (const id of ids) {
    const blob = byKey.get(`${companyCode}:${prefix}${id}`);
    flags.set(id, !!(blob && blob.prevailing_wage === true));
  }
  return flags;
}

// Is this split row travel time? Two things say so and either is enough: the
// Travel checkbox on the payroll splitting screen, and the code the hours are
// booked to — paving books travel under sub codes like "19mm - Travel", and
// those hours are travel whether or not anyone remembered to tick the box.
// Deciding it here rather than at each call site means the approval and the
// rate refresh can never disagree about what a row is.
//
// Matched on a word boundary, not as a substring: "Form Traveler" is a
// structure, not a drive, and paying it at the standard rate on a prevailing
// job would quietly underpay it. "19mm - Travel" and "Travel Time" still match.
const TRAVEL_CODE_RE = /\btravel\b/i;

function isTravelSplitRow(row) {
  if (!row) return false;
  return row.is_travel === true
    || TRAVEL_CODE_RE.test(String(row.sub_code  || ''))
    || TRAVEL_CODE_RE.test(String(row.cost_code || ''));
}

// ── Hauling ───────────────────────────────────────────────────────────────
// The field_type an injected row is stamped with when the driver answered the
// hauling question on this entry's job block. Two things read the stamp: a
// human scanning the cost tab, who otherwise sees an hours row priced at zero
// with nothing saying why, and the production-rate roll-ups, which must not
// count a driver's hours as men on the site.
//
// Prefixed "Haul — " on purpose: HAUL_FIELD_TYPE_RE below matches the prefix,
// so a third category can be added here without touching anything that reads it.
const HAUL_FIELD_TYPE = {
  on_site:  'Haul — On Site',
  off_site: 'Haul — To/From Site',
};
// Anchored on the SEPARATOR, not just the word. `/^haul\b/` matched any field
// type an office had already invented that merely starts with "Haul" — a
// paving company using "Haul Off" for spoil removal would have had every such
// row silently priced at $0 and dropped out of its own production rates on the
// first deploy. Nothing reserves the word, and field_types is a free-form
// company-managed list. Matching "Haul — …" keeps the category open for a third
// stamp later while claiming only a shape no one types by accident.
// Any of em dash, en dash or hyphen, so the rule does not hinge on which
// character survived a copy-paste.
const HAUL_FIELD_TYPE_RE = /^haul\s*[—–-]\s/i;

// A driver's labour is already inside the truck's hourly rate — the Triaxle at
// $121/h is the truck AND the man in it. Pricing his hours again on the same
// row bills the job twice for one driver, which is what this suppresses.
//
// HOURS ARE NOT SUPPRESSED, only the money: the row still carries what he
// worked, so payroll balances against it and the cost tab reads honestly.
//
// Both answers zero the rate. Where they differ is prevailing wage, and that is
// decided on the payroll side (api/lib/payroll-metrics.js), not here — the two
// questions are genuinely separate. "Is this labour already paid for by the
// equipment line?" is about the COST of the row; "did the man work the covered
// site?" is about the RATE HE IS OWED. A haul on the site is both: free to the
// cost code, and still prevailing in his cheque.
function haulTypeOf(entry) {
  const t = entry && entry.haul_type;
  return (t === 'on_site' || t === 'off_site') ? t : null;
}

// Which kind of haul THIS row was.
//
// The question is asked per row in payroll's split modal, because one day can
// hold both answers: a driver who runs to the site and then hauls inside the
// fence is off-site for one leg and on-site for the other, and only the
// off-site hours lose the prevailing premium. A row that does not say falls
// back to the day — which is every row approved before the question moved onto
// the row, and every path that has no split to ask.
function rowHaulType(row, entry) {
  const t = row && row.haul_type;
  return (t === 'on_site' || t === 'off_site') ? t : haulTypeOf(entry);
}

// Is the truck actually ON this row?
//
// A named unit is not a priced one: every split row starts at equip_hours 0, so
// "Triaxle Dump" with no hours costs the job exactly as nothing as naming no
// truck at all. Both halves are required — the same pair the modal's unpriced
// warning has always tested.
//
// And it has to be THE TRUCK, not merely a machine. "Any equipment counts" put
// the original bug straight back one machine over: a driver who hauls in the
// triaxle for 6.50 h and then spends 2.50 h on the site running a roller has a
// second row with a unit and hours on it, and reading that as the haul zeroed
// his roller time exactly as marking the whole day did. The driver names the
// truck he hauled with on his own timesheet (timesheet_entries.truck_unit) and
// it is the same equipment list the row is coded from, so the two compare
// directly. Where he named nothing there is nothing better to go on and any
// machine still counts — the Haul tick is the answer in that case, and being
// wrong there costs the job his wage rather than costing him his wage.
function truckOnRow(row, entry) {
  if (!pricedMachineOnRow(row)) return false;
  const said = String((entry && entry.truck_unit) || '').trim();
  if (!said) return true;
  return String(row.equipment).trim().toLowerCase() === said.toLowerCase();
}

// Does this row bill the job for a machine at all?
//
// A DIFFERENT question from truckOnRow, and conflating the two got the warning
// wrong: "is this the truck he hauled with" decides whether to ASSUME the row
// is a haul, while "is any machine priced here" decides whether the row costs
// the job anything. A ticked haul row carrying the lowboy on a day the driver
// named the triaxle is not the named truck — and is still perfectly well
// priced, so telling the approver it "will cost the job nothing at all" is
// false, and the remedy it names is already satisfied.
function pricedMachineOnRow(row) {
  return !!String((row && row.equipment) || '').trim()
    && (Number(row && row.equip_hours) || 0) > 0;
}

// The answer stored on an injected row, in the three states the rule uses.
//
// daily_tracking.is_haul holds it outright — true, false, or null for "nobody
// said". A row approved BEFORE that column existed has nothing in it and only
// its 'Haul — …' stamp to go on, so the stamp is read as the legacy true. It is
// a fallback, not a second source of truth: without it every historic haul row
// would come back "nobody said" and be re-derived from a truck many of them
// never named, silently re-pricing approved work.
//
// Returns an object to spread onto a row, or null for "nobody said".
function storedHaulAnswer(row) {
  if (row && row.is_haul === true)  return { is_haul: true };
  if (row && row.is_haul === false) return { is_haul: false };
  if (HAUL_FIELD_TYPE_RE.test(String((row && row.field_type) || ''))) return { is_haul: true };
  return null;
}

// WHICH KIND of haul an injected row was approved as, read back off the stamp.
//
// daily_tracking has no haul_type column and needs none: the row is stamped
// 'Haul — On Site' or 'Haul — To/From Site' at injection, from the row's own
// answer, so field_type already IS the per-row record. Reading it back here is
// what lets Edit Split reopen a day holding both kinds of haul showing each
// leg as it was approved, rather than flattening both onto the day's answer.
//
// Dashes are normalized on the way in for the same reason HAUL_FIELD_TYPE_RE
// accepts all three: nothing stops a copy-pasted field type arriving with an
// en dash or a hyphen where this file writes an em dash.
function storedRowHaulType(row) {
  const norm = v => String(v == null ? '' : v)
    .replace(/[—–-]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
  const want = norm(row && row.field_type);
  if (!want) return null;
  for (const type of Object.keys(HAUL_FIELD_TYPE)) {
    if (norm(HAUL_FIELD_TYPE[type]) === want) return type;
  }
  return null;
}

// Was THIS row bought by the truck?
//
// The day-level answer used to settle it for every row at once, and that is the
// bug: a driver who hauls to the site and then gets out and works it has both
// kinds of hour in one day. Marking the whole day a haul priced his site labour
// at $0 — the job got his work for nothing and he dropped out of its crew-size
// and units-per-man-hour denominators, because a haul stamp takes those hours
// out of both.
//
// So the row decides, on the only fact that means anything here: whether the
// truck is on it. His labour is inside the truck's hourly rate exactly when he
// is inside the truck.
//
//   is_haul true/false → the approver said so outright, and outranks everything.
//   no answer          → the truck decides (truckOnRow). A day where nobody
//                        named a truck at all bills the man's labour rather
//                        than billing the job nothing whatsoever, and the tick
//                        is there to put it back to $0 when the truck really is
//                        billed on another row or another job.
//
// Travel still outranks all of it — the commute is not the truck's time — and
// that is the caller's job, as it always was.
function isHaulWorkRow(row, haulType, entry) {
  if (!haulType) return false;
  if (row && row.is_haul === true)  return true;
  if (row && row.is_haul === false) return false;
  return truckOnRow(row, entry);
}

// The work hours of a split that the truck bought — what lands in
// timesheet_entries.haul_hours. Travel rows are left out on purpose: travel is
// already standard-rate on its own rule, and counting it here as well would let
// prevailing + standard stop adding up to the hours the man is owed.
function haulWorkHoursOf(entry, rows) {
  const haulType = haulTypeOf(entry);
  if (!haulType) return null;
  const total = (Array.isArray(rows) ? rows : []).reduce((sum, r) => (
    (!isTravelSplitRow(r) && isHaulWorkRow(r, haulType, entry))
      ? sum + (Number(r.labor_hours) || 0)
      : sum
  ), 0);
  return _r2(total);
}

// Of those hours, the ones hauled TO OR FROM the site — what lands in
// timesheet_entries.haul_off_site_hours.
//
// A DIFFERENT question from the one above, and the two are deliberately not one
// function. That one asks what he was doing; this one asks which of those hours
// lose the prevailing premium, and an on-site haul loses nothing — he is on the
// covered site. They differ only on a day holding both kinds, which is exactly
// the day the per-row question exists to describe, and the entry carries one
// haul_type so the column cannot be inferred from it.
//
// Each row is read through its OWN answer, falling back to the day's for a row
// that does not say — which is every row of every split saved before the
// question moved onto the row, and on those the two figures come out equal, as
// they always were.
//
// null on a day that was not a haul at all, matching haulWorkHoursOf: there is
// nothing to say, and null is what un-approve puts back.
function offSiteHaulHoursOf(entry, rows) {
  const haulType = haulTypeOf(entry);
  if (!haulType) return null;
  const total = (Array.isArray(rows) ? rows : []).reduce((sum, r) => (
    (!isTravelSplitRow(r) && isHaulWorkRow(r, haulType, entry)
      && rowHaulType(r, entry) === 'off_site')
      ? sum + (Number(r.labor_hours) || 0)
      : sum
  ), 0);
  return _r2(total);
}

/**
 * Insert split rows into daily_tracking. The caller is responsible for first
 * deleting any prior injected rows for this entry (resplit case) — this
 * function only inserts. row_id is generated server-side (UUID-ish) so
 * the daily_tracking unique constraint never collides.
 */
async function insertSplitRows(sql, splitRows, entry, division, companyCode, employeeName, opts = {}) {
  // Pull the row_id naming pattern used by the existing daily-rows.js layer
  // (timestamp + random tail). This is a TEXT column with a UNIQUE constraint;
  // never collides because we mint a fresh value per call.
  const baseStamp = Date.now();
  // entry.work_date from a SELECT * is a JS Date in neon-serverless; coerce
  // to YYYY-MM-DD so the date column always receives a normalized string.
  const workDate = safeDate(entry.work_date)
    || (entry.work_date instanceof Date ? entry.work_date.toISOString().slice(0, 10) : null);

  // Auto-fill from the same source the cost tracking page reads when a user
  // picks an employee or equipment by hand. Lookups are best-effort — a
  // missing blob or a name that doesn't resolve leaves the value at its
  // default (null/0) rather than failing the approval.
  const pwFlags = await prevailingWageByJob(sql, companyCode, division, [entry.job_id]);
  const isPrevailingWage = !!pwFlags.get(String(entry.job_id));

  const resolver = await buildCostResolver(
    sql, companyCode, division, splitRows.map(r => r.equipment),
  );
  let emp = resolver.employeeFor(employeeName);
  // A row SENT to another division is priced off the man, not off where the
  // cost lands. Each division keeps its own roster, and a turf hand lent to a
  // paving job for four hours is not on paving's — so pricing him from the
  // destination alone posts a $0 labour row and reads, on the other tab, as a
  // rate lookup that failed. His own division holds his rate; fall back to it.
  //
  // Only ever a fallback: a man on BOTH rosters is priced by the destination's,
  // because that is the figure the office running that job agreed to.
  const homeDivision = safeStr(opts.homeDivision, 40) || '';
  let homeResolver = null;
  if (!emp && homeDivision && homeDivision !== division) {
    homeResolver = await buildCostResolver(
      sql, companyCode, homeDivision, splitRows.map(r => r.equipment),
    );
    emp = homeResolver.employeeFor(employeeName);
  }
  // Rates come from whichever roster actually found him.
  const rateSource = (homeResolver && emp) ? homeResolver : resolver;
  const jobClass = (emp && emp.job_class) || null;
  // Travel is not paid at the prevailing rate, even when the job itself is
  // prevailing wage — the premium is for time on the work, not for driving to
  // it. So each row is priced by what it is rather than by the job alone:
  // work at the job's rate, travel always at the employee's standard rate.
  const workRate   = rateSource.rateFor(emp, isPrevailingWage);
  const travelRate = rateSource.rateFor(emp, false);
  // Did the driver call this block a haul? If so his labour is already bought
  // by the truck on the row, and pricing it again double-bills the job.
  const haulType = haulTypeOf(entry);
  // Prefer the roster's own spelling so the injected row carries the name the
  // cost tracking tab shows everywhere else, not the raw login.
  const employeeLabel = (emp && emp.name) || employeeName;

  // One approval can now call this more than once — once per daily_tracking
  // division a row was sent to. The index is what keeps the ids apart, so it
  // has to keep counting across those calls rather than restarting at 0 in
  // each: two calls landing in the same millisecond would otherwise mint the
  // same "ts<id>-<stamp>-0-…" twice and the second row would be swallowed
  // whole by the ON CONFLICT DO NOTHING below.
  const seqOffset = Number(opts.seqOffset) || 0;

  for (let i = 0; i < splitRows.length; i++) {
    const r = splitRows[i];
    const rowId = `ts${entry.id}-${baseStamp}-${seqOffset + i}-${Math.floor(Math.random() * 1e6)}`;
    const eqUnitCost = resolver.equipCostFor(r.equipment);
    // Stamp the marker from the same rule the rate below is priced by, so the
    // row's stored classification and its rate can never disagree. A row booked
    // to a travel code but never ticked used to land with no marker at all: it
    // read as ordinary work in cost tracking and came back unticked in the
    // resplit modal.
    //
    // This has to sit OUT here. A `//` line inside a sql`` template is not a
    // comment — the tag only sees text, and it is shipped to Postgres, which
    // has no `//` comment syntax. Written inside the statement it made every
    // turf/paving/kiewit approval fail to parse.
    const isTravel  = isTravelSplitRow(r);
    // Travel outranks the haul stamp, and keeps its own rate. A travel row is
    // the drive between shop and job — the commute — and the truck is not on
    // the clock for it, so that labour is real and unpaid-for elsewhere.
    // The haul only covers the WORK rows of the block — and of those, only the
    // ones the truck was actually on. See isHaulWorkRow: a driver out of the
    // truck and working the site is owed that labour, and the job owes it.
    const isHaulRow = !isTravel && isHaulWorkRow(r, haulType, entry);
    // Stamped from the ROW's own answer, not the day's. The two differ only on
    // a day that holds both kinds of haul, and on that day the stamp is the
    // only record of which leg was which — it is what the cost tab shows and
    // what storedHaulAnswer reads the classification back out of when the
    // split is reopened. Falls back to the day's answer for every row that
    // does not say, which is every split saved before the question moved onto
    // the row.
    const fieldType = isTravel ? 'Travel'
      : (isHaulRow ? HAUL_FIELD_TYPE[rowHaulType(r, entry) || haulType] : null);
    // Kiewit's operator rate (api/lib/operator-rate.js): a work row in
    // Pinetree or Mansio where he ran a machine other than a pickup is posted
    // at 75, not his own rate. Travel and a haul keep theirs (above).
    const opRate = operatorRate.rateFor({
      employee: employeeLabel, equipment: r.equipment, labor_hours: r.labor_hours,
      sub_code: r.sub_code, cost_code: r.cost_code, field_type: fieldType,
    }, division);
    const rowRate = isHaulRow ? 0 : (isTravel ? travelRate : (opRate != null ? opRate : workRate));
    await sql`
      INSERT INTO daily_tracking (
        row_id, project_id, company_code, division,
        date, field_type, employee, cost_code, sub_code, job_class,
        rate, labor_hours, equipment, equip_unit_cost, equip_hours,
        material, supplier, po_num, units_purchased, unit_cost,
        material_cost, quantity, timesheet_entry_id, is_haul
      ) VALUES (
        ${rowId},
        ${entry.job_id},
        ${companyCode},
        ${division},
        ${workDate},
        ${fieldType},
        ${employeeLabel},
        ${r.cost_code || null},
        ${r.sub_code || null},
        ${jobClass},
        ${rowRate},
        ${r.labor_hours},
        ${r.equipment || null},
        ${eqUnitCost},
        ${r.equip_hours},
        ${null}, ${null}, ${null}, ${0}, ${0},
        ${0}, ${r.quantity || 0},
        ${entry.id},
        ${r.is_haul === true || r.is_haul === false ? r.is_haul : null}
      )
      ON CONFLICT (row_id) DO NOTHING
    `;
  }
}

// Every daily_tracking row this entry ever injected: the ones still carrying
// timesheet_entry_id, plus any that lost it.
//
// A division tab open during an un-approve still holds the deleted rows in
// memory, and used to be able to put one back through the plain row API — which
// carries no timesheet_entry_id, so the row returned unlinked and the next
// un-approve could no longer see it. api/daily-rows.js now refuses those
// writes, but rows resurrected before that guard existed are still out there.
// The row_id encodes the entry id either way ("ts<entryId>-…" from
// insertSplitRows), so matching on both makes removal self-healing.
// The trailing dash keeps entry 42 from matching entry 421's rows.
//
// With `tomb` ({ reason, via, by }: an un-approve, a resplit, an entry
// delete), each row removed is tombstoned in the statement that removes it
// (record_tombstones, kind daily_row, scope the row's own division: "Deleted
// stays deleted" in api/daily-rows.js), so a job page still holding it cannot
// put it back and anyone reading what changed learns it went. Without — the
// approve's rollback of rows the same call just wrote — none, and the two
// statements are as they always were. Answers how many rows there were.
async function removeSplitRows(sql, companyCode, entryId, tomb) {
  const like = `ts${entryId}-%`;
  const [{ cnt }] = await sql`
    SELECT COUNT(*)::int AS cnt FROM daily_tracking
    WHERE company_code = ${companyCode}
      AND (timesheet_entry_id = ${entryId} OR row_id LIKE ${like})
  `;
  if (tomb) {
    try {
      await sql`
        WITH d AS (
          DELETE FROM daily_tracking
          WHERE company_code = ${companyCode}
            AND (timesheet_entry_id = ${entryId} OR row_id LIKE ${like})
          RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
        ), t AS (
          INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                         po_number, snapshot, deleted_by, via)
          SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, ${tomb.reason || 'deleted'}::text,
                 d.po_num, d.snap, ${tomb.by || null}::text, ${tomb.via || null}::text
          FROM d
          WHERE d.row_id IS NOT NULL
          ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
            deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
            po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
            deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
          RETURNING record_tombstones.record_id
        )
        SELECT row_id FROM d
      `;
      return cnt;
    } catch (err) {
      // The tombstone table not there yet: the plain delete below. Anything
      // else removed nothing, and fails the caller as a failed delete did.
      const msg = String((err && err.message) || '');
      if (!(err && (err.code === '42P01' || /relation "record_tombstone/i.test(msg)))) throw err;
    }
  }
  await sql`
    DELETE FROM daily_tracking
    WHERE company_code = ${companyCode}
      AND (timesheet_entry_id = ${entryId} OR row_id LIKE ${like})
  `;
  return cnt;
}

// ── Split destinations (the division override) ─────────────────────────────
// One approved day can now land in more than one division's cost tracking. The
// hours are still the entry's — payroll balances the split against them to the
// cent, and this changes none of that — but WHERE each row's cost goes is the
// approver's to say. See SPLIT_DEST_DIVISIONS for why.

/**
 * The destination a split row is bound for: its own override, or the entry's
 * division and job when it carries none. `home` marks the rows that go where
 * they always went, so an ordinary day takes exactly the path it did before.
 */
function splitDestOf(entry, row) {
  const homeJob = String(entry.job_id == null ? '' : entry.job_id);
  const d = row && row.dest;
  if (!d) {
    return {
      division: entry.division, job_id: homeJob,
      job_label: entry.job_label || '', extras: {}, home: true,
    };
  }
  // An "override" naming the entry's own division AND job is not one. Saying so
  // here rather than in the modal means a client that stamps every row with the
  // current division — which is the obvious way to write that UI — still gets
  // the plain single-division path, not a fan-out to one destination.
  const home = d.division === entry.division && String(d.job_id) === homeJob;
  return { ...d, home };
}

/**
 * The hours one split row represents, for a tab that bills by them.
 *
 * Labour hours, except on a row that has none — validateSplit accepts a row
 * carrying equipment hours alone (it needs one or the other, and only the
 * labour column has to add up to the day). Read as zero, such a row posts a
 * Truck Tracking haul billing nothing against a real fee, and a quarry row
 * showing no time for a machine that ran all day. The truck was there for
 * those hours whether or not a man was on the clock for them.
 */
function splitRowHours(r) {
  const labor = Number(r && r.labor_hours) || 0;
  if (labor > 0) return _r2(labor);
  return _r2(Number(r && r.equip_hours) || 0);
}

/** Sum of the hours a group of split rows carries. */
function splitHoursOf(rows) {
  return _r2(rows.reduce((s, r) => s + splitRowHours(r), 0));
}

/**
 * The audit line per destination: which division, which job, how many rows and
 * how many hours. Grouped even though the rows are injected one by one, because
 * "four hours went to EAI" is what somebody reading the log wants, not a row
 * count that happens to match the grid.
 */
function destSummary(bound) {
  const by = new Map();
  for (const { row, dest } of bound) {
    const key = `${dest.division}::${dest.job_id}`;
    if (!by.has(key)) by.set(key, { division: dest.division, job_id: dest.job_id, rows: 0, hours: 0 });
    const acc = by.get(key);
    acc.rows  += 1;
    acc.hours = _r2(acc.hours + splitRowHours(row));
  }
  return [...by.values()];
}

/**
 * The rows this split sent to a division whose cost tracking is a JSON blob.
 *
 * These are the only rows Edit Split cannot read back off the cost itself. A
 * Truck Tracking row is a customer, a window and a fee; it has no column for
 * the cost code, the sub code or the quantity the split grid carries, so
 * reopening the modal from the blob would hand back a row that is not the one
 * that was saved — and saving that would quietly rewrite it. Rows that landed
 * in daily_tracking are deliberately NOT here: they can be read back exactly,
 * and a supervisor may have re-coded them in the destination tab since, which
 * the modal must show.
 *
 * See timesheet_entries.split_destinations in neon-schema.sql.
 */
function blobBoundSplitRows(entry, rows) {
  return rows
    .map(r => ({ row: r, dest: splitDestOf(entry, r) }))
    .filter(({ dest }) => !dest.home && !AUTO_INJECT_DIVISIONS.includes(dest.division))
    .map(({ row, dest }) => ({
      cost_code:   row.cost_code || '',
      sub_code:    row.sub_code || '',
      equipment:   row.equipment || '',
      labor_hours: row.labor_hours,
      equip_hours: row.equip_hours,
      quantity:    row.quantity,
      is_travel:   row.is_travel === true,
      // Only a real answer is stored, on the same three-state reasoning as
      // normalizeSplitRow: a row reopened from the blob with no key left on it
      // goes back to letting the truck decide, rather than coming back as a
      // deliberate "not a haul" nobody ever said.
      ...(row.is_haul === true || row.is_haul === false ? { is_haul: row.is_haul } : null),
      // And which kind of haul it was. daily_tracking carries this in its
      // field_type stamp; a blob tab has no such column, so the split row
      // itself is the only place it can be kept for the reopen.
      ...(row.haul_type ? { haul_type: row.haul_type } : null),
      dest: {
        division:  dest.division,
        job_id:    dest.job_id,
        job_label: dest.job_label,
        ...(dest.activity ? { activity: dest.activity } : null),
        ...(dest.unit != null ? { unit: dest.unit } : null),
        extras:    dest.extras || {},
      },
    }));
}

/**
 * Write one approved day's split into every division it was routed to.
 *
 * Grouping is by destination, not by row, because the injectors on the other
 * side are day-shaped: Truck Tracking rewrites every row it owns for an entry
 * in one pass, and calling it once per haul would have each call delete the
 * one before it. So each destination family gets exactly one call carrying all
 * of its rows.
 *
 * Returns a summary of what went where, for the audit record.
 */
async function injectSplitDestinations(sql, companyCode, entry, rows, flags = {}) {
  const groups = new Map();
  for (const r of rows) {
    const dest = splitDestOf(entry, r);
    const key  = `${dest.division}::${dest.job_id}`;
    if (!groups.has(key)) groups.set(key, { dest, rows: [] });
    groups.get(key).rows.push(r);
  }

  const summary = [];
  const all = [...groups.values()];
  // The rows bound for a blob tab, in the order the approver wrote them.
  //
  // Grouped by destination for the daily_tracking divisions above — one call
  // each — but NOT here. A Truck Tracking row is a haul and a dust row is a
  // pad: two rows naming the same customer are two hauls, on their own clocks,
  // each invoiced. Folding them into one leg because they share a customer
  // billed the first row's window for both, and on the dust side, where the
  // window IS the money, the second row's hours were never billed at all.
  const blobBound = rows
    .map(r => ({ row: r, dest: splitDestOf(entry, r) }))
    .filter(({ dest }) => !dest.home && !AUTO_INJECT_DIVISIONS.includes(dest.division));

  // ── daily_tracking destinations: turf, paving, kiewit, mansio ───────────
  // One call per destination, each priced from that division's own lists and
  // that job's own prevailing-wage flag. seqOffset keeps the row ids apart
  // across the calls — see insertSplitRows.
  let seqOffset = 0;
  for (const g of all) {
    if (!AUTO_INJECT_DIVISIONS.includes(g.dest.division)) continue;
    // The entry the injector prices from. A routed group is handed a copy
    // carrying the destination's job, because project_id, the cost-code lookup
    // and the prevailing-wage flag all come off it — the real entry is left
    // alone so nothing else in this request sees a job it does not have.
    const destEntry = g.dest.home
      ? entry
      : { ...entry, division: g.dest.division, job_id: g.dest.job_id, job_label: g.dest.job_label };
    await insertSplitRows(
      sql, g.rows, destEntry, g.dest.division, companyCode, entry.username,
      { seqOffset, homeDivision: entry.division },
    );
    seqOffset += g.rows.length;
    if (!g.dest.home) {
      summary.push({ division: g.dest.division, job_id: g.dest.job_id, rows: g.rows.length, hours: splitHoursOf(g.rows) });
    }
  }

  // ── Truck Tracking ───────────────────────────────────────────────────────
  const truckBound = blobBound.filter(b => b.dest.division === 'trucking');
  if (truckBound.length) {
    // One leg per ROW, each billing the hours the grid gave it. `company` is
    // the customer the override named; the fee is left to that customer's
    // agreed rate unless payroll typed one, exactly as on a day the driver
    // filed under Trucking himself.
    const legs = truckBound.map(b => ({ ...b.dest.extras, hours: splitRowHours(b.row) }));
    const unitAnswer = truckBound.map(b => b.dest.unit).find(u => u != null);
    const truckEntry = {
      ...entry,
      division:       'trucking',
      job_id:         truckBound[0].dest.job_id,
      job_label:      truckBound[0].dest.job_label,
      // The hours this destination got, not the day's — a single-leg override
      // prices off these directly.
      computed_hours: splitHoursOf(truckBound.map(b => b.row)),
      travel_hours:   0,
    };
    const fields = { rows: legs, division: '' };
    if (unitAnswer != null) fields.unit = unitAnswer;
    await insertTruckingRows(sql, companyCode, truckEntry, fields, { clearSuppression: true });
    summary.push(...destSummary(truckBound));
  }

  // ── Dust: tracking / Other Billing / EES Other ──────────────────────────
  // All three writers take the whole day's legs and each keeps only the ones
  // its own grid bills, so a day routed across them posts one row per haul in
  // whichever grid claims it — the same contract the dust approve path uses.
  const dustBound = blobBound.filter(b => b.dest.division === 'dust');
  if (dustBound.length) {
    // One leg per row here too, and for a sharper reason than trucking: a dust
    // row carries no hours column at all, so its window is the whole of what it
    // bills. Two pads folded into one leg lose the second window outright.
    const legs = dustBound.map(b => ({ ...b.dest.extras }));
    const dustEntry = {
      ...entry,
      division:       'dust',
      job_id:         dustBound[0].dest.job_id,
      job_label:      dustBound[0].dest.job_label,
      computed_hours: splitHoursOf(dustBound.map(b => b.row)),
      travel_hours:   0,
    };
    await insertDustTrackingRows(sql, companyCode, dustEntry, legs, { clearSuppression: true });
    await insertObRows(sql, companyCode, dustEntry, legs, { clearSuppression: true });
    await insertEesOtherRows(sql, companyCode, dustEntry, legs, { clearSuppression: true });
    summary.push(...destSummary(dustBound));
  }

  // ── Quarry ───────────────────────────────────────────────────────────────
  const quarryBound = blobBound.filter(b => b.dest.division === 'quarry');
  if (quarryBound.length) {
    // And one quarry row per split row, on the same reasoning: each carries its
    // own hours and its own rate, and merging two would have to throw one of
    // the two rates away.
    await insertQuarryRowsForDests(sql, companyCode, entry, quarryBound.map(b => ({
      activity:  b.dest.activity,
      job_id:    b.dest.job_id,
      job_label: b.dest.job_label,
      fields:    b.dest.extras,
      hours:     splitRowHours(b.row),
    })));
    summary.push(...destSummary(quarryBound));
  }

  return summary;
}

/**
 * Record — or clear — the blob-bound rows of an entry's split, so Edit Split
 * can reopen on them. Writing null when there are none keeps the column from
 * describing cost that is no longer posted.
 */
async function saveBlobBoundSplitRows(sql, companyCode, entry, rows) {
  const stored = rows ? blobBoundSplitRows(entry, rows) : [];
  const value  = stored.length ? JSON.stringify(stored) : null;
  await sql`
    UPDATE timesheet_entries SET split_destinations = ${value}, updated_at = NOW()
    WHERE id = ${entry.id} AND company_code = ${companyCode}
  `;
}

/**
 * Take back every cost row a DIVISION OVERRIDE posted outside daily_tracking.
 *
 * Each of these removers finds its rows by the entry id encoded in the row id
 * and nothing else — not the entry's division, not its job — so running all of
 * them against any entry is safe, and against an entry that never used the
 * override it is a handful of blob reads that find nothing.
 *
 * That is the whole reason the override can be trusted: un-approving a day has
 * to be able to undo it without knowing where it went. Anything that tried to
 * remember the destinations instead would strand rows the moment the record and
 * the blobs disagreed.
 *
 * `opts.keep` is for the one caller that is not tearing down: a re-split, which
 * sweeps and then re-injects. Each injector already rewrites and prunes every
 * row it owns for the entry, and it carries the DESTINATION OFFICE's own
 * columns across while it does — the QB invoice number, the sent and paid
 * dates, the dust company-man approval, the task number. Deleting the row first
 * throws all of that away and hands the injector nothing to carry: an approver
 * fixing a cost code on an unrelated row would silently blank an invoice the
 * trucking office had already sent and mint a new task number for it. So a
 * destination the split still posts to is left for its injector to rewrite;
 * only the ones it no longer posts to are swept here.
 *
 * `opts.tomb` ({ reason, via, by }: an un-approve, a resplit, an entry delete)
 * goes to every remover, so each row removed is tombstoned in the statement
 * that removes it; without it (the approve's rollback) none is.
 */
async function removeSplitDestinationRows(sql, companyCode, entry, opts = {}) {
  // Destinations the caller is about to re-inject, which must NOT be swept
  // first — see the note above.
  const keep = opts.keep instanceof Set ? opts.keep : new Set();
  // opts.tomb is the reason every row taken out below is tombstoned under:
  // each remover's default inside this run (lib/injected-stores.js withTomb).
  return withTomb(opts.tomb, async () => {
    let removed = 0;
    if (!keep.has('quarry'))   removed += await removeQuarryRows(sql, companyCode, entry);
    if (!keep.has('trucking')) removed += await removeTruckingRows(sql, companyCode, entry);
    if (!keep.has('dust')) {
      removed += await removeDustTrackingRows(sql, companyCode, entry);
      removed += await removeObRows(sql, companyCode, entry);
      removed += await removeEesOtherRows(sql, companyCode, entry);
    }
    return removed;
  });
}

/**
 * The ids an entry's rows carry in the division tabs' lists (and their
 * Intercompany billing entries' source rows): what waitTeardownFree looks for
 * before a teardown changes anything.
 */
function teardownPrefixes(entry) {
  return [quarryRowIdPrefix(entry.id), truckingRowIdPrefix(entry.id), obRowIdPrefix(entry.id),
    eesOtherRowIdPrefix(entry.id), dustRowIdPrefix(entry.id)];
}

/**
 * What payroll is told when a tab's list stayed busy (another writer held it
 * for the whole wait): before the teardown began, nothing changed; after, some
 * rows may already be out, and doing it again finishes (every remover is
 * keyed on the entry and does nothing twice).
 */
function busyAnswer(req, begun) {
  const why = 'someone was saving one of the tabs this day posted to';
  if (!begun) return `Nothing was changed: ${why}. Try again in a moment.`;
  if (req.method === 'DELETE') return `Delete is not finished: ${why}, so some of its rows may still be in the tabs. The entry was not deleted. Delete it again to finish.`;
  if (req.query && req.query.action === 'unapprove') return `Un-approve is not finished: ${why}, so some of its rows may still be in the tabs. The entry is still approved. Un-approve it again to finish.`;
  return `The edit is not finished: ${why}, so some of its rows may not be up to date. Save the edit again to finish.`;
}

/** The blob divisions a validated split is about to post to. */
function splitDestinationDivisions(entry, rows) {
  const out = new Set();
  for (const r of rows || []) {
    const dest = splitDestOf(entry, r);
    if (!dest.home && !AUTO_INJECT_DIVISIONS.includes(dest.division)) out.add(dest.division);
  }
  return out;
}

// ── Quarry split helpers (timesheet → fct_quarry_daily/crushing blob) ──────
// Quarry's cost tracking is a JSON blob per activity, not a table. So the
// injection is a read-modify-write on the app_data blob (append a row, write
// it back, and mirror it into the normalized table via syncForKey — exactly
// what api/data/[key].js does on a normal PUT). Injected rows are tagged by
// encoding the timesheet entry id into the row id so unapprove/delete/resplit
// can find and remove them again.

// Parse a quarry job_id ("<activity>:<locationId>") into its parts. activity is
// null when the id has no recognized activity prefix (legacy location-only ids).
function parseQuarryJob(jobId) {
  const s = String(jobId || '');
  const i = s.indexOf(':');
  if (i < 0) return { activity: null, locationId: s };
  const activity = s.slice(0, i).toLowerCase();
  const locationId = s.slice(i + 1);
  return { activity: QUARRY_ACTIVITY_KEY[activity] ? activity : null, locationId };
}

// Parse+round a non-negative decimal from the modal. Returns null on invalid.
// '' / null → 0 (the field was left blank).
function quarryNum(v, max = 1e12) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) return null;
  return Math.round(n * 10000) / 10000;
}

/**
 * Validate the payroll modal payload (req.body.quarry) for one activity.
 * Returns { fields } (the validated, activity-specific value fields) or
 * { error }. Hours are NOT taken from the body — the server pins them to the
 * timesheet's own computed (work) hours so the two can't drift.
 */
// Per-field caps. These are far above any real quarry value but low enough
// that neither a field NOR any derived product (labor_cost = hours*rate,
// estimated_tons = loads*tonsPerLoad, etc.) can overflow the NUMERIC(14,4)
// mirror columns (max ≈ 1e10) inside syncForKey — which would otherwise throw
// AFTER the blob was already written and leave blob/mirror inconsistent.
// ppg (Daily) and fuelCost (Crushing) are PRICES PER GALLON — the tracker and
// quarry-metrics both cost fuel as fuelGallons × the rate.
// At $1,000/gal the cap admitted any day's fuel bill typed in by mistake, and
// the row then priced the whole day off it. A pump price ceiling rejects that
// instead; see PER_GALLON_MSG for what the caller is told.
const Q_MAX = {
  rate: 1e4, hourlyRate: 1e4, ppg: 25, fuelCost: 25,
  fuelGallons: 1e5, loadsToCrusher: 1e4, tonsPerLoad: 1e3, hoursCrushing: 24,
};
const PER_GALLON_FIELDS = new Set(['ppg', 'fuelCost']);
const PER_GALLON_MSG = "is a price per gallon, not a total — enter the pump price (e.g. 4.50) and the fuel cost is computed as gallons × that";
// "ppg must be between 0 and 25" reads like a bug to whoever just typed 855.
// Say which number the field wants.
function quarryRangeError(field, raw) {
  if (PER_GALLON_FIELDS.has(field) && Number(raw) > Q_MAX[field]) {
    return `${field} ${PER_GALLON_MSG}`;
  }
  return `${field} must be between 0 and ${Q_MAX[field]}`;
}

function validateQuarryInjection(activity, raw) {
  const q = (raw && typeof raw === 'object') ? raw : {};
  if (activity === 'daily') {
    const rate        = quarryNum(q.rate,        Q_MAX.rate);
    const fuelGallons = quarryNum(q.fuelGallons, Q_MAX.fuelGallons);
    const ppg         = quarryNum(q.ppg,         Q_MAX.ppg);
    if (rate == null)        return { error: quarryRangeError('rate', q.rate) };
    if (fuelGallons == null) return { error: quarryRangeError('fuelGallons', q.fuelGallons) };
    if (ppg == null)         return { error: quarryRangeError('ppg', q.ppg) };
    return { fields: {
      equipmentId:   safeStr(q.equipmentId, 200) || '',
      equipmentName: safeStr(q.equipmentName, 255) || '',
      taskId:        safeStr(q.taskId, 200) || '',
      taskName:      safeStr(q.taskName, 255) || '',
      rate, fuelGallons, ppg,
    } };
  }
  if (activity === 'crushing') {
    const vals = {
      hourlyRate:     quarryNum(q.hourlyRate,     Q_MAX.hourlyRate),
      hoursCrushing:  quarryNum(q.hoursCrushing,  Q_MAX.hoursCrushing),
      fuelGallons:    quarryNum(q.fuelGallons,    Q_MAX.fuelGallons),
      fuelCost:       quarryNum(q.fuelCost,       Q_MAX.fuelCost),
      loadsToCrusher: quarryNum(q.loadsToCrusher, Q_MAX.loadsToCrusher),
      tonsPerLoad:    quarryNum(q.tonsPerLoad,    Q_MAX.tonsPerLoad),
    };
    for (const [k, v] of Object.entries(vals)) {
      if (v == null) return { error: quarryRangeError(k, q[k]) };
    }
    // What the plant was making. Deliberately assembled AFTER the loop above and
    // not inside `vals`: a product put through quarryNum comes back null on any
    // real name, and the loop would then reject every crushing approval in the
    // company with "productName must be between 0 and undefined". Carried as the
    // id/name PAIR the crushing grid stores (quarry.html normalizeCrushRow), so
    // tons group by the product itself and survive a later rename; the name
    // alone is what the grid's Product column prints.
    const productId   = safeStr(q.productId, 200) || '';
    const productName = safeStr(q.productName, 255) || '';
    // REQUIRED, and checked here because here is the only place every path
    // goes through — the approve modal, bulk approve, and a division override
    // pointed at a crushing job all land on this function. An untagged row is
    // tons with no material on them, and the quarry tab renders an injected row
    // read-only, so it is not a gap anyone downstream can close afterwards.
    //
    // Last, after the range loop, so a day with both a bad number and no
    // product is still told about the number it can see on screen.
    if (!productName) {
      return { error: 'Pick the product this day was crushing — the quarry tab shows payroll rows read-only, so it cannot be tagged later' };
    }
    return { fields: {
      ...vals,
      productId,
      productName,
      comments:    safeStr(q.comments, 2000) || '',
    } };
  }
  return { error: 'Unknown quarry activity' };
}

async function readBlobArray(sql, companyCode, blobKey) {
  const scoped = `${companyCode}:${blobKey}`;
  const rows = await sql`SELECT value FROM app_data WHERE key = ${scoped}`;
  const v = rows.length ? rows[0].value : null;
  return Array.isArray(v) ? v : [];
}

// The blobs are no longer written back whole from a copy read earlier: each
// injector's change is redone on every fresh read inside injectBlob, and each
// remover is one statement (removeFromBlob), so an office save that lands in
// between is kept (lib/injected-stores.js).

// Resolve the human location name for a quarry job. Prefer the canonical
// quarry_locations row; fall back to the trailing text of the job_label
// ("Daily — Homer City" → "Homer City") when the id doesn't resolve.
async function quarryLocationName(sql, companyCode, locationId, jobLabel) {
  if (locationId) {
    const rows = await sql`
      SELECT name FROM quarry_locations
      WHERE company_code = ${companyCode} AND id = ${locationId}
    `;
    if (rows.length && rows[0].name) return rows[0].name;
  }
  // Fall back to the location text after the activity prefix in the job label
  // ("Daily — Homer City" → "Homer City"). Tolerate any dash (em/en/hyphen) so
  // a label not built with the canonical em dash still resolves the location.
  const m = String(jobLabel || '').match(/[—–-]\s*(.+)$/);
  return m ? m[1].trim() : String(jobLabel || '').trim();
}

// Best-effort match of the timesheet employee to the quarry roster so the
// injected row carries a real employee_id (used by the tab's filters). Login
// names are often a last name; try exact then unambiguous suffix, else keep
// the free-text name with an empty id.
async function matchQuarryEmployee(sql, companyCode, name) {
  const n = (name || '').trim().toLowerCase();
  if (!n) return { id: '', name: name || '' };
  const rows = await sql`SELECT id, name FROM quarry_employees WHERE company_code = ${companyCode}`;
  const exact = rows.find(r => String(r.name || '').trim().toLowerCase() === n);
  if (exact) return { id: exact.id || '', name: exact.name };
  const suffix = rows.filter(r => String(r.name || '').trim().toLowerCase().endsWith(' ' + n));
  if (suffix.length === 1) return { id: suffix[0].id || '', name: suffix[0].name };
  return { id: '', name: name || '' };
}

/**
 * Build + inject a single quarry blob row for an approved entry. Deletes any
 * prior injected rows for this entry first (idempotent — covers resplit and a
 * retried approve), appends the new row, writes the blob, and mirrors it into
 * the normalized table via syncForKey. Returns the row that was written.
 */
/**
 * Build the quarry blob row for one activity. Shared by the ordinary quarry
 * approval (one row for the whole entry) and by a division override sending
 * part of a turf/paving/kiewit/mansio day here — the two must produce the same shape
 * of row or the tab reads one of them as foreign.
 *
 * `jobId`/`jobLabel` are passed rather than read off the entry so an override
 * can name a quarry activity+location the entry itself does not carry. `hours`
 * likewise: an override allocates part of a day, and the grid already decided
 * how much.  `seq` keeps two rows minted in the same millisecond apart.
 */
async function buildQuarryRow(sql, companyCode, entry, activity, fields, opts = {}) {
  const jobId    = opts.jobId != null ? opts.jobId : entry.job_id;
  const jobLabel = opts.jobLabel != null ? opts.jobLabel : entry.job_label;
  const { locationId } = parseQuarryJob(jobId);
  const locationName = await quarryLocationName(sql, companyCode, locationId, jobLabel);
  const emp = await matchQuarryEmployee(sql, companyCode, entry.username);
  const workDate = safeDate(entry.work_date) || '';
  // Work hours only — travel time is intentionally not carried into the
  // quarry cost row (product decision).
  const hours = _r2(opts.hours != null ? Number(opts.hours) || 0 : Number(entry.computed_hours) || 0);
  const seq = Number(opts.seq) || 0;

  const base = {
    id: `${quarryRowIdPrefix(entry.id)}${Date.now()}${seq ? `-${seq}` : ''}`,
    date: workDate,
    locationId: locationId || '',
    locationName: locationName || '',
    employeeId: emp.id || '',
    employeeName: emp.name || entry.username || '',
  };

  const row = activity === 'daily'
    ? {
        ...base,
        equipmentId:   fields.equipmentId,
        equipmentName: fields.equipmentName,
        taskId:        fields.taskId,
        taskName:      fields.taskName,
        hours,
        rate:          fields.rate,
        fuelGallons:   fields.fuelGallons,
        ppg:           fields.ppg,
      }
    : {
        ...base,
        comments:       fields.comments,
        productId:      fields.productId,
        productName:    fields.productName,
        hourlyRate:     fields.hourlyRate,
        hours,
        hoursCrushing:  fields.hoursCrushing,
        fuelGallons:    fields.fuelGallons,
        fuelCost:       fields.fuelCost,
        loadsToCrusher: fields.loadsToCrusher,
        tonsPerLoad:    fields.tonsPerLoad,
      };

  return row;
}

/**
 * The ordinary quarry approval: one entry, one activity, one row. Unchanged in
 * behaviour — it clears whatever this entry posted before and writes the one
 * row that replaces it.
 */
async function insertQuarryRow(sql, companyCode, entry, activity, fields) {
  const blobKey = QUARRY_ACTIVITY_KEY[activity];
  const row = await buildQuarryRow(sql, companyCode, entry, activity, fields);
  const prefix = quarryRowIdPrefix(entry.id);
  const done = await injectBlob(sql, companyCode, blobKey, arr => {
    const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);
    const next = arr.filter(r => !isMine(r));
    next.push(stampInjected(row));
    // A re-edit replaces the row: the one it takes out is tombstoned under the
    // resplit that wrote this (none on an approve).
    return { value: next, lifts: [row.id], tombs: droppedTombs(arr.filter(r => isMine(r) && String(r.id) !== String(row.id))) };
  });
  await syncForKey(sql, companyCode, blobKey, done.value, done.version);
  return row;
}

/**
 * Quarry rows written by a DIVISION OVERRIDE: a day filed against turf, paving,
 * kiewit or mansio, part of which was really quarry work.
 *
 * Both activity blobs are swept before anything is written, and each is written
 * at most once. Going through insertQuarryRow per destination instead would
 * have each call clear the rows the call before it had just added — the sweep
 * is keyed on the entry, which every one of these rows shares.
 */
async function insertQuarryRowsForDests(sql, companyCode, entry, dests) {
  const prefix = quarryRowIdPrefix(entry.id);
  const built  = new Map();   // blobKey → rows to add
  for (let i = 0; i < dests.length; i++) {
    const d = dests[i];
    const blobKey = QUARRY_ACTIVITY_KEY[d.activity];
    if (!blobKey) continue;
    const row = await buildQuarryRow(sql, companyCode, entry, d.activity, d.fields, {
      jobId: d.job_id, jobLabel: d.job_label, hours: d.hours, seq: i + 1,
    });
    if (!built.has(blobKey)) built.set(blobKey, []);
    built.get(blobKey).push(row);
  }
  const written = [];
  // Every activity blob is touched, not only the ones being written to: a
  // re-split that moved the day off Crushing and onto Daily has to take the
  // Crushing row back, and the only way to know it is there is to look.
  for (const blobKey of Object.values(QUARRY_ACTIVITY_KEY)) {
    const add = built.get(blobKey) || [];
    const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);
    let goneIds = [];
    const done = await injectBlob(sql, companyCode, blobKey, arr => {
      const kept = arr.filter(r => !isMine(r));
      // Nothing of ours there and nothing of ours to add: leave the blob alone
      // rather than racing the quarry tab's own save for a no-op write.
      if (!add.length && kept.length === arr.length) return { write: false };
      const gone = arr.filter(isMine).filter(r => !add.some(a => String(a.id) === String(r.id)));
      goneIds = gone.map(r => String(r.id));
      // The rows a resplit no longer writes here are tombstoned with it.
      return { value: kept.concat(add.map(stampInjected)), lifts: add.map(r => r.id), tombs: droppedTombs(gone) };
    });
    if (!done.landed) continue;
    await syncForKey(sql, companyCode, blobKey, done.value, done.version);
    // syncForKey will not delete the LAST mirror row (it short-circuits on an
    // empty array), and it has no way to know about a row that left the blob
    // while others stayed. Same explicit cleanup, same reason, as
    // removeQuarryRows — and only for an id the blob as stored now no longer
    // holds.
    if (goneIds.length) await deleteQuarryMirrorRows(sql, companyCode, blobKey, goneIds);
    written.push(...add);
  }
  return written;
}

/**
 * Delete quarry mirror rows that left the blob, but only those the blob as
 * stored at this moment no longer holds: a re-injection that put one back
 * since keeps its mirror row.
 */
async function deleteQuarryMirrorRows(sql, companyCode, blobKey, ids) {
  const scoped = `${companyCode}:${blobKey}`;
  if (blobKey === QUARRY_ACTIVITY_KEY.daily) {
    await sql`
      DELETE FROM quarry_daily_entries
       WHERE company_code = ${companyCode} AND id = ANY(${ids})
         AND NOT EXISTS (SELECT 1 FROM app_data a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS t
                          WHERE a.key = ${scoped} AND t->>'id' = quarry_daily_entries.id)`;
  } else {
    await sql`
      DELETE FROM quarry_crushing_entries
       WHERE company_code = ${companyCode} AND id = ANY(${ids})
         AND NOT EXISTS (SELECT 1 FROM app_data a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS t
                          WHERE a.key = ${scoped} AND t->>'id' = quarry_crushing_entries.id)`;
  }
}

/**
 * True when this entry still has a quarry blob row, in EITHER activity blob.
 *
 * quarrySplitForEntry cannot answer this: it resolves the blob from the
 * activity encoded in the entry's OWN job, so it reads a turf day that sent
 * hours to the crusher as having no quarry row at all. This asks the blobs
 * instead, keyed on the entry id like every other teardown.
 */
async function quarryHasInjectedRow(sql, companyCode, entry) {
  const prefix = quarryRowIdPrefix(entry.id);
  for (const blobKey of Object.values(QUARRY_ACTIVITY_KEY)) {
    const arr = await readBlobArray(sql, companyCode, blobKey);
    if (arr.some(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix))) return true;
  }
  return false;
}

/**
 * Remove every quarry blob row injected from this entry, across both activity
 * blobs (the job's activity may have changed since approval). Returns the count
 * removed. Because syncForKey short-circuits on an empty array (it will not
 * delete the last mirror row), the removed ids are also deleted from the
 * normalized table explicitly.
 */
async function removeQuarryRows(sql, companyCode, entry, tomb = currentTomb()) {
  const prefix = quarryRowIdPrefix(entry.id);
  let removedTotal = 0;
  for (const blobKey of Object.values(QUARRY_ACTIVITY_KEY)) {
    // One statement: the rows are found in, and taken out of, the blob as it
    // is locked — with a tombstone each when the caller names a reason.
    const { removed, version, value } = await removeFromBlob(sql, companyCode, blobKey, { prefix, tomb });
    if (!removed.length) continue;
    const remaining = Array.isArray(value) ? value : [];
    const removedIds = removed.map(r => String(r.id));
    await deleteQuarryMirrorRows(sql, companyCode, blobKey, removedIds);
    if (remaining.length) await syncForKey(sql, companyCode, blobKey, remaining, version);
    removedTotal += removed.length;
  }
  return removedTotal;
}

// The injected quarry row(s) for an entry, shaped for the payroll modal to
// pre-fill when re-editing an approved entry (mirrors the GET action=split
// contract for turf/paving).
async function quarrySplitForEntry(sql, companyCode, entry) {
  const { activity } = parseQuarryJob(entry.job_id);
  const blobKey = QUARRY_ACTIVITY_KEY[activity];
  if (!blobKey) return { activity: null, row: null };
  const prefix = quarryRowIdPrefix(entry.id);
  const arr = await readBlobArray(sql, companyCode, blobKey);
  const row = arr.find(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix)) || null;
  return { activity, row };
}

// ── Trucking split helpers (timesheet → fct_truck_division blob) ───────────
// Trucking's cost tracking is a single JSON blob (fct_truck_division), an array
// of truck-tracking rows. Injection is a read-modify-write on that blob (drop
// any prior injected rows for this entry, append the new one, write it back)
// plus a direct mirror into the truck_division_entries table — syncForKey does
// NOT know this key (only api/truck-division.js syncs it), so we mirror the one
// row ourselves to keep the table honest.

// Non-negative decimal or null (for the NUMERIC(10,4) mirror columns). Blank
// stays blank so haul_fee round-trips as "not set yet".
function truckNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// A DB DATE/TEXT date → "YYYY-MM-DD" or null (reuses safeDate's contract).
function truckDate(v) { return safeDate(v); }

// Validate the payroll modal payload (req.body.trucking) for a trucking
// injection. Three fields are entered on the payroll side — the haul fee
// (billing rate per hour), the division column, and the unit; everything else
// autofills from the timesheet entry. All are optional (blank is allowed) so
// payroll can approve now and fill the fee in later via Edit Row. Returns
// { fields } or { error }.
// The approve modal's fee and the tab's backup fee go through the same gate, in
// lib/truck-injected.js beside the row rules — two readings of "is this a price"
// is two answers to whether a haul is unpriced, and the guard has to agree with
// the injector about which it is (HAUL_FEE_MAX is its ceiling).
const truckFee = normalizeHaulFee;

/* ── What the office bills this customer ──────────────────────────────────
   A haul's fee is a fact about the company it hauled for: set once, beside its
   name in the Trucking tab's Manage Lists, and read from there by everything
   that prices a haul. The tab drops it onto a row the moment you name a
   customer on one; payroll's approve modal pre-fills the Haul Fee box from it.

   This is the same rate, read on the server, for the hauls nobody priced by
   hand. Bulk approve is why it has to exist: ONE fee box prices a whole card,
   so a card holding days for three customers cannot be filled in at all, and
   every row it approved used to post with no fee — reading as $0/hr in the
   trucking office's tab for work that had an agreed rate all along.

   Rates have no normalized table (dropdown_lists stores a customer as a bare
   name), so the lists blob is the only place they exist. Read exactly as
   api/truck-division.js's ?lists=1 route reads them — the company's own key
   only, never the bare one saved before companies were separated (another
   company's prices; lib/own-records.js) — and normalized the same way: a rate
   that is blank or non-numeric is not a price, and a fee filled in from one
   would read as a figure somebody is being charged. */
async function truckCustomerRates(sql, companyCode) {
  const { readOwn } = require('./lib/own-records');
  // The main workspace on a preview is shown the old record (readThrough):
  // its own prices, used as on production.
  const scopedRows = await readOwn(sql, companyCode, 'fct_truck_division_lists');
  const asObj = v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;
  const lists = asObj(scopedRows[0]?.value);
  const raw   = asObj(lists && lists.rates) || {};
  const rates = {};
  for (const key of Object.keys(raw)) {
    const name = String(key).trim();
    const val  = String(raw[key] == null ? '' : raw[key]).trim();
    if (name && val && !isNaN(parseFloat(val))) rates[name] = val;
  }
  return rates;
}

// Matched on case as well as space, exactly as trucking.html and payroll.html
// match it: the LIST is a set of spellings ("kovalchick" and "Kovalchick" are
// two entries there because each was typed onto a row), while a rate is a fact
// about the COMPANY — a haul typed in lower case bills the same customer at the
// same price.
const _truckRateKey = v => String(v == null ? '' : v).trim().toLowerCase();
function truckRateFor(rates, name) {
  const k = _truckRateKey(name);
  if (!k || !rates) return '';
  const hit = Object.keys(rates).find(n => _truckRateKey(n) === k);
  return hit ? String(rates[hit]) : '';
}

/**
 * Validate ONE leg of a split day's Truck Tracking payload. Returns { fields }
 * or { error }.
 *
 * A leg carries only what differs between hauls: who it billed, when it ran, and
 * what it billed at. The unit, the division column and the description are the
 * driver's day, not the haul, so they stay on the parent payload and every row
 * gets the same answer. Absent keys fall back to the day: a leg with no window
 * bills the whole day's hours, and a leg with no fee bills the day's fee.
 */
function validateTruckingLeg(raw) {
  const t = (raw && typeof raw === 'object') ? raw : {};
  const has = k => Object.prototype.hasOwnProperty.call(t, k) && t[k] != null;
  const fields = {};
  if (has('company')) fields.company = safeStr(t.company, 500) || '';
  if (has('haul_fee')) {
    const { value, error } = truckFee(t.haul_fee);
    if (error) return { error };
    fields.haul_fee = value;
  }
  for (const key of ['start_time', 'end_time']) {
    if (!has(key)) continue;
    const given = String(t[key] || '').trim();
    if (!given) { fields[key] = ''; continue; }
    const v = safeTime(given);
    if (!v) return { error: `${key} must be HH:MM` };
    fields[key] = v;
  }
  return { fields };
}

function validateTruckingInjection(raw) {
  const t = (raw && typeof raw === 'object') ? raw : {};
  const fee = truckFee(t.haul_fee);
  if (fee.error) return { error: fee.error };
  // An ABSENT fee is not a blank one, on the same terms as the unit below. The
  // approve modal sends whatever its box holds, '' included, because that box
  // was pre-filled from the customer's rate — so a blank one is payroll saying
  // this haul bills nothing. What it does NOT send is a box it never filled in
  // and nobody typed in: BULK approve leaves the key off whenever its one fee
  // box is empty, since a card can span customers and one number cannot price
  // them, and the single modal leaves it off for a box that is blank because
  // the rates had not landed yet rather than because anyone emptied it. That
  // absence means "price it the way the office prices it", and insertTruckingRows
  // fills it from the customer's agreed rate — a row that used to post at no fee
  // at all and read as $0/hr in the trucking tab.
  const feeGiven = t.haul_fee !== undefined && t.haul_fee !== null;
  const division = safeStr(t.division, 100) || '';
  // Unit is the one autofilled column payroll can also type: the driver may
  // have left it off (every dust haul submitted before the Unit field existed
  // did), and the trucking office needs it on the row. An ABSENT key is not the
  // same as a blank one — the bulk card deliberately sends no unit, since one
  // unit shared across a group of drivers would be wrong, and that has to mean
  // "keep each entry's own unit" rather than "blank every one of them". Absent
  // → null (leave the timesheet's value alone); present → the string typed,
  // '' included (clear it).
  //
  // `== null` catches an explicit JSON null as well as a missing key: a caller
  // that spells "no opinion" as null must not silently wipe the unit. Clearing
  // is spelled '' — which is what the modal sends when payroll empties the box.
  const unit = t.unit == null ? null : (safeStr(t.unit, 100) || '');
  const fields = { division, unit };
  if (feeGiven) fields.haul_fee = fee.value;

  // A split day sends one leg per haul. The approve modal sends this for every
  // entry that posts Truck Tracking rows, one element when the day was not
  // split; absent — which is what bulk approve and any older client send —
  // means the day posts one row, as it always has.
  if (t.rows != null) {
    if (!Array.isArray(t.rows)) return { error: 'trucking.rows must be an array' };
    if (!t.rows.length) return { error: 'Truck Tracking needs at least one row' };
    if (t.rows.length > MAX_INJECTED_LEGS) {
      return { error: `A day can be split across at most ${MAX_INJECTED_LEGS} Truck Tracking rows` };
    }
    const legs = [];
    for (const leg of t.rows) {
      const { fields: legFields, error } = validateTruckingLeg(leg);
      if (error) return { error };
      legs.push(legFields);
    }
    fields.rows = legs;
  }
  return { fields };
}

// Best-effort match of the timesheet employee to the trucking driver roster so
// the injected row's driver reads as a real driver name where possible. The
// roster lives in dropdown_lists (list_name='truck_drivers').
//
// Matching is the same cascade the split path uses (see matchRosterEmployee):
// exact, the name's words run together either way round, surname alone,
// initial+surname, then a shortened first name — each retried with doubled
// letters collapsed, and each having to hit exactly one roster entry.
//
// This function used to try the login verbatim and then a " surname" suffix,
// which is the same pair the roster lookup was cut back from, and it left every
// concatenated login unmatched: "barrmike" against a roster reading "Mike Barr"
// fell through to the raw login, so the driver column showed the login instead
// of the driver. An unmatched name is still kept verbatim rather than blanked —
// the Truck Tracking driver cell is a free-text combobox.
async function matchTruckingDriver(sql, companyCode, name) {
  const n = (name || '').trim();
  if (!n) return name || '';
  // Roster source of truth is the fct_truck_division_lists blob (the
  // dropdown_lists mirror can lag in serverless — same reason api/timesheet-jobs
  // reads the blob for the customer picker). Read the company's own blob first
  // (never the bare key saved before companies were separated:
  // lib/own-records.js), fall back to the mirror for older data.
  const { readOwn } = require('./lib/own-records');
  // The main workspace on a preview is shown the old record (readThrough):
  // its own roster, used as on production.
  const scopedRows = await readOwn(sql, companyCode, 'fct_truck_division_lists');
  const scoped = (scopedRows[0]?.value && typeof scopedRows[0].value === 'object') ? scopedRows[0].value : null;
  const lists  = scoped || null;
  let names = (lists && Array.isArray(lists.drivers))
    ? lists.drivers.map(v => String(v || '')).filter(Boolean)
    : null;
  if (!names) {
    const rows = await sql`
      SELECT value FROM dropdown_lists
      WHERE company_code = ${companyCode} AND list_name = 'truck_drivers'
    `;
    names = rows.map(r => String(r.value || '')).filter(Boolean);
  }
  // matchRosterEmployee takes the roster as {name} objects (it is shared with
  // the employee blob, whose entries carry a rate alongside the name); the
  // driver roster is a flat list of names, so wrap and unwrap.
  const hit = matchRosterEmployee(names.map(v => ({ name: v })), name);
  return hit ? hit.name : (name || '');
}

// Upsert one injected row into the truck_division_entries mirror table. Mirrors
// the column set + coercions used by api/truck-division.js's _syncEntries so the
// two writers stay compatible (a later full-list PUT from trucking.html will
// re-upsert this same row cleanly).
//
// Written only while the blob as stored at this moment holds the row: an
// un-approve that took it out since must not have its mirror row put back.
// With `version` (the write that put the row there), only while the row is
// still that write's (its `_t`): a later re-approval of the same day that
// landed first upserts its own fields, and these older ones must not follow.
async function upsertTruckDivisionEntry(sql, companyCode, e, version = null) {
  const scoped = `${companyCode}:${TRUCK_DIVISION_BLOB}`;
  await sql`
    INSERT INTO truck_division_entries (
      id, company_code, task_number, actual_date, driver, unit,
      actual_start, actual_end, total_hours, haul_fee,
      haul_fee_override, haul_fee_payroll, customer,
      description, division, notes, qb_invoice, invoiced_date,
      invoice_sent_date, invoice_status, date_paid, updated_at
    ) SELECT
      ${e.id}, ${companyCode},
      ${e.task_number || null},
      ${truckDate(e.actual_date)},
      ${e.driver || null},
      ${e.unit || null},
      ${e.actual_start || null},
      ${e.actual_end || null},
      ${truckNum(e.total_hours)},
      ${truckNum(e.haul_fee)},
      ${truckNum(e.haul_fee_override)},
      ${truckNum(e.haul_fee_payroll)},
      ${e.customer || null},
      ${e.description || null},
      ${e.division || null},
      ${e.notes || null},
      ${e.qb_invoice || null},
      ${truckDate(e.invoiced_date)},
      ${truckDate(e.invoice_sent_date)},
      ${e.invoice_status || 'Unpaid'},
      ${truckDate(e.date_paid)},
      NOW()
     WHERE EXISTS (SELECT 1 FROM app_data a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS t
                    WHERE a.key = ${scoped} AND t->>'id' = ${String(e.id)}
                      AND (${version}::text IS NULL OR t->>'_t' = ${version}::text))
    ON CONFLICT (id) DO UPDATE SET
      task_number       = EXCLUDED.task_number,
      actual_date       = EXCLUDED.actual_date,
      driver            = EXCLUDED.driver,
      unit              = EXCLUDED.unit,
      actual_start      = EXCLUDED.actual_start,
      actual_end        = EXCLUDED.actual_end,
      total_hours       = EXCLUDED.total_hours,
      haul_fee          = EXCLUDED.haul_fee,
      -- Written, not left alone: this row was just re-derived, so an override
      -- that has been cleared or a figure payroll has since changed has to move
      -- here too, or the mirror keeps describing a fee the blob no longer bills.
      haul_fee_override = EXCLUDED.haul_fee_override,
      haul_fee_payroll  = EXCLUDED.haul_fee_payroll,
      customer          = EXCLUDED.customer,
      description       = EXCLUDED.description,
      division          = EXCLUDED.division,
      notes             = EXCLUDED.notes,
      qb_invoice        = EXCLUDED.qb_invoice,
      invoiced_date     = EXCLUDED.invoiced_date,
      invoice_sent_date = EXCLUDED.invoice_sent_date,
      invoice_status    = EXCLUDED.invoice_status,
      date_paid         = EXCLUDED.date_paid,
      updated_at        = NOW()
    -- Ids are one key across companies: another company's row is never written.
    WHERE truck_division_entries.company_code = EXCLUDED.company_code
  `;
}

/**
 * Build + inject the Truck Tracking rows for an approved entry — either a
 * trucking entry or a dust customer haul (see needsTruckTrackingRow).
 *
 * Takes the WHOLE day and writes only the hauls this tab is the record of,
 * exactly as the two dust writers do. A trucking day posts every leg. A dust
 * day posts only the legs billed off Other Billing — see postsHere below, and
 * `flags.dustLegs`, which is how the day's destinations get here. So this
 * returns one row per leg for a trucking day, and anywhere from all of them to
 * none for a dust one.
 *
 * The pruning matters as much as the writing: a haul re-pointed from material
 * to UB, or a day corrected from three hauls to two, would otherwise leave a
 * row here billing work the timesheet no longer describes. Nothing else would
 * remove it — the tab refuses to delete payroll's rows.
 *
 * Idempotent on the stable row ids (covers a retried approve), written into the
 * fct_truck_division blob in a single pass and mirrored into
 * truck_division_entries. Returns the rows written, in leg order.
 *
 * Autofill: driver ← employee, actual_date ← work_date, actual_start/end ←
 * start/end, total_hours ← the (lunch-deducted) work hours PLUS travel hours,
 * customer ← job_label, unit ← truck_unit, description ← truck_description.
 * The haul fee and division column come from the payroll modal (fields arg);
 * everything else is derived from the timesheet entry so the Truck Tracking row
 * is fully owned by payroll and locked in the Trucking division. invoice fields
 * default to Unpaid/blank (the trucking office manages invoicing).
 *
 * On a split day the three columns that describe the HAUL rather than the day —
 * customer, the clock window and the haul fee — come from the leg instead, so
 * the tab reads one line per customer the driver actually hauled for, matching
 * the Dust Control Tracking rows the same approval posts. The unit, the
 * description, the division column and the driver are the day, and every row
 * carries the same answer.
 *
 * Hours split with the window, and two adjustments keep the day whole:
 *   - the lunch deduction (the gap between the clock window and the entry's
 *     lunch-deducted computed_hours) comes off the FIRST leg, and
 *   - travel hours, which are logged outside the window entirely, go on the
 *     first leg too.
 * So the legs still sum to exactly what the single row billed before the split —
 * an unsplit day computes to computed_hours + travel_hours, unchanged — and
 * neither figure has to be guessed at per haul.
 *
 * Both adjustments stay on the day's first leg whether or not that leg posts
 * here, which is why the arithmetic runs over every leg and the filtering
 * happens after. A haul bills its own window; what the haul before it billed
 * off is not its business. The visible consequence is that a dust day whose
 * first haul is UB bills its travel nowhere in Truck Tracking — the dust grid
 * has no travel column, and inventing one by moving the hours onto the next
 * customer's row would bill them for a drive they did not order. The approve
 * modal says so on the haul (see the truckOut line in payroll.html).
 *
 * Unit straddles the two: it autofills from the timesheet like the rest, but
 * the modal also lets payroll type it (fields.unit) for the entries that came
 * in without one. The approve/resplit handlers write that value back onto the
 * entry's truck_unit before calling this, so the two agree — fields.unit wins
 * here only so the row is right even if that write is skipped.
 *
 * A dust-sourced row differs in one way: the Division column defaults to "Dust"
 * rather than blank — that column exists to tell the trucking office whose work
 * a row represents, and the answer is already known here, though payroll can
 * still override it in the modal. Unit and description come off the timesheet
 * exactly as they do for trucking; the driver is asked for them whenever the
 * entry is headed for this tab (see needsTruckTrackingRow).
 */
async function insertTruckingRows(sql, companyCode, entry, fields = {}, flags = {}) {
  const legs     = (Array.isArray(fields.rows) && fields.rows.length) ? fields.rows : [{}];
  // The day's hauls as the DUST side sees them, or null when this entry has no
  // dust side at all (a trucking entry, whose every leg posts here).
  //
  // Absent legs on a dust haul read as one leg bound for the tracking grid —
  // the same `|| [{}]` the two dust writers apply, and the same default legDest
  // gives an unanswered leg. That is what bulk approve sends, and it means a
  // caller that forgets to pass the day's hauls posts NOTHING here rather than
  // silently falling back to posting everything.
  const dustLegs = needsDustTrackingRow(entry)
    ? ((Array.isArray(flags.dustLegs) && flags.dustLegs.length) ? flags.dustLegs : [{}])
    : null;
  const workDate = safeDate(entry.work_date) || '';
  const dayCustomer = safeStr(entry.job_label, 500) || safeStr(entry.job_id, 500) || '';
  const hhmm     = v => String(v || '').slice(0, 5);
  // Payroll-entered fields (validated by validateTruckingInjection). Blank is
  // allowed — payroll can approve now and set the fee later via Edit Row.
  const dayFee   = (fields.haul_fee === '' || fields.haul_fee == null) ? '' : fields.haul_fee;
  // Whether the day's fee is an ANSWER. Blank is one — payroll cleared a box
  // that was pre-filled with the customer's rate — while absent is nobody
  // having said, which is what bulk approve sends for a card spanning
  // customers. See the rate fill below, and validateTruckingInjection.
  const dayFeeGiven = fields.haul_fee !== undefined && fields.haul_fee !== null;
  const division = safeStr(fields.division, 100)
    || (entry.division === 'dust' ? 'Dust' : '');
  // null/undefined = the modal sent no unit (bulk approve, or an older client)
  // → keep the timesheet's. A string, '' included, is payroll's answer.
  const unit = fields.unit == null
    ? (safeStr(entry.truck_unit, 100) || '')
    : (safeStr(fields.unit, 100) || '');

  /**
   * Whether leg `i` of the day posts a row into Truck Tracking.
   *
   * A trucking entry posts every leg — its rows ARE the trucking office's
   * record of the day, and nothing else keeps one.
   *
   * A dust customer haul posts only the legs billed off Other Billing. A haul
   * billed off Dust Control Tracking is recorded, priced and invoiced entirely
   * by the dust office — vehicle rates times hours, on its own grid — so a
   * second row of it here was a copy of somebody else's work that the trucking
   * office could not delete, could not correct, and had to remember not to bill
   * against. Other Billing is different: that grid prices the material, and the
   * hauling of it is trucking's line, so those legs still come here.
   *
   * The index is the leg's place in the WHOLE day, never its place among the
   * legs that land here — truckingRowId is keyed off it, and Intercompany keys
   * its billing entry off that id. So a day whose middle haul was material
   * posts tst-<id>-2 beside tsd-<id>-row and tsd-<id>-3, and re-pointing that
   * haul at UB is a plain delete-one on a stable id rather than a renumbering
   * of everything after it. Same rule, same reason, as obRowId.
   */
  const postsHere = i => !dustLegs || legDest(dustLegs[i] || {}) === 'ob';

  const prefix = truckingRowIdPrefix(entry.id);
  const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);
  const sameHaul  = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  // The driver is looked up once, on the first attempt that needs it; the
  // rows are built again from each fresh read of the blob (injectBlob), so an
  // office save that landed in between is kept and the task numbers count its
  // rows.
  let driver;
  let priorById = new Map();
  let posted = [];
  const done = await injectBlob(sql, companyCode, TRUCK_DIVISION_BLOB, async arr => {
    priorById = new Map(arr.filter(isMine).map(r => [String(r.id), r]));

    // Nothing here now and nothing here before: every haul of an all-UB dust day,
    // which is the common case. It must not rewrite the blob — that would race
    // the trucking tab's own save for no reason at all. Same guard, same reason,
    // as insertObRows.
    if (!legs.some((_, i) => postsHere(i)) && !priorById.size) return { write: false };

    if (driver === undefined) driver = await matchTruckingDriver(sql, companyCode, entry.username);

    // What the day's hours have to add up to, and the two pieces that do not come
    // from a leg's own window — the lunch break and the travel, which both land on
    // the first leg.
    const work      = Number(entry.computed_hours) || 0;
    const travel    = Number(entry.travel_hours) || 0;
    const daySpan   = computeHours(hhmm(entry.start_time), hhmm(entry.end_time));
    // Only ever a deduction, never a top-up: an entry whose computed_hours exceeds
    // its own clock window is telling us something we cannot allocate to a haul,
    // and inventing hours on leg 1 to make the arithmetic close would bill for
    // them. Whether the legs cover the day is the approver's business, and the
    // modal's tally is where they are told.
    const deduction = daySpan == null ? 0 : Math.max(0, _r2(daySpan - work));
    // An unsplit day keeps billing its own stated hours, verbatim — no window
    // arithmetic at all. One leg is not a split: it is how the approve modal
    // spells "the whole day", so it lands here alongside bulk approve's
    // no-legs-at-all, and both bill the figure payroll was shown on the card.
    const split = legs.length > 1;
    // What is left of the lunch break to take off, as the legs are walked in
    // order. Only ever a deduction, so it starts at the day's and runs down.
    let owed = deduction;

    // Built for EVERY leg of the day and filtered afterwards, never filtered
    // first: the lunch deduction runs down across the legs in order, so a haul's
    // hours would otherwise change depending on whether the haul BEFORE it
    // happened to bill off the other grid. A leg bills what it bills.
    const allRows = legs.map((leg, i) => {
      // An unsplit day is the day, window and all. Its row bills computed_hours +
      // travel_hours whatever the modal sent, so taking the times from the leg
      // would stamp a row "11:15–15:30" against nine hours — which is what a
      // supervisor gets by splitting a day, then removing the first haul. Either
      // both come from the leg or neither does.
      // A leg that states its own hours (see givenHours below) is not the whole
      // day either, so its window is its own when it has one — the "both or
      // neither" rule above is about a day being carved up BY its windows, and
      // these were carved up by hours instead. Without this a four-hour haul sent
      // over from a turf day would be stamped with the driver's full 06:00–16:30.
      const ownWindow = split || leg.hours != null;
      const start = (ownWindow && leg.start_time !== undefined) ? leg.start_time : hhmm(entry.start_time);
      const end   = (ownWindow && leg.end_time   !== undefined) ? leg.end_time   : hhmm(entry.end_time);
      const span  = computeHours(start, end);
      // Hours stated outright, which is what a row SENT here from another
      // division's split grid carries. That grid balances against the entry's own
      // hours to the cent before anything is written, so the figure it allocated
      // to this haul is already the answer — deriving it a second time from a
      // clock window would let the two disagree, and the window is the half
      // nobody typed. Server-set only: validateTruckingLeg drops the key, so no
      // client can put an hour figure on a leg that a window should have priced.
      //
      // The lunch walk below is deliberately skipped for these. `owed` exists to
      // take the break off a day being carved into windows; a leg that states its
      // hours has already had it taken off upstream.
      const givenHours = leg.hours == null ? null : _r2(Number(leg.hours) || 0);
      let hours;
      if (givenHours != null) {
        hours = givenHours;
      } else if (!split) {
        hours = _r2(work + travel);
      } else {
        // A leg of a split day bills its own window and nothing else. Cleared
        // times leave it at zero rather than falling back to the day, which on a
        // split would bill the whole day again on one haul; the modal refuses to
        // save a haul with no hours, so this is the belt to that brace.
        //
        // The lunch break comes off the first haul, and anything the first haul
        // is too short to absorb comes off the next one, and the one after that.
        // Clamping it at the first leg instead meant a day split 05:00–05:30 /
        // 05:30–17:30 against an hour of lunch billed 12 hours for 11.5 approved
        // — half an hour of unpaid break invoiced at the haul fee, with nothing
        // on screen saying the day had stopped adding up.
        const span0 = span == null ? 0 : span;
        const take  = Math.min(span0, owed);
        owed = _r2(owed - take);
        const base  = span == null ? 0 : Math.max(0, _r2(span0 - take));
        hours = i === 0 ? _r2(base + travel) : base;
      }
      return {
        // Stable per entry and leg, not stamped with Date.now() — see
        // truckingRowId. A fresh id on every re-injection orphaned the row's
        // Intercompany billing entry, which then got read back as a lost row and
        // rebuilt as a duplicate of the work payroll had just corrected.
        id:                truckingRowId(entry.id, i + 1),
        task_number:       '',
        actual_date:       workDate,
        driver,
        unit,
        actual_start:      hhmm(start),
        actual_end:        hhmm(end),
        total_hours:       hours,
        haul_fee:          leg.haul_fee !== undefined ? leg.haul_fee : dayFee,
        customer:          leg.company !== undefined && leg.company !== ''
          ? safeStr(leg.company, 500) || dayCustomer
          : dayCustomer,
        description:       safeStr(entry.truck_description, 2000) || '',
        division,                     // entered on the payroll side
        notes:             entry.notes || '',
        qb_invoice:        '',
        invoiced_date:     '',
        invoice_sent_date: '',
        invoice_status:    'Unpaid',
        date_paid:         '',
      };
    });

    // The legs this tab actually bills. The ones dropped here are pruned below
    // like any other leg the day no longer has — same list, same Intercompany
    // cleanup — which is what makes flipping a haul from material to UB a move
    // rather than a duplicate.
    const rows = allRows.filter((_, i) => postsHere(i));

    // The hauls nobody priced: no fee on the leg, and none on the day either.
    // Kept as ids rather than positions, because `rows` is `allRows` minus the
    // legs the dust office bills off its own grid — an index into one is not an
    // index into the other.
    const unpricedIds = new Set(
      allRows.filter((_, i) => (legs[i] || {}).haul_fee === undefined && !dayFeeGiven)
             .map(r => r.id));

    // Carry over the invoice columns the trucking office owns on each row. Every
    // cost field is payroll's and is rewritten from the entry, but the office
    // fills in the QB number and the invoiced/paid dates on the locked row — and
    // correcting an entry's hours must not wipe the billing history off a row
    // that has already been invoiced. Same rule as EES_OTHER_TAB_FIELDS.
    //
    // Matched by id AND by customer, because a leg id is positional: remove the
    // first haul of a two-haul day and the second one is rewritten under the id
    // the first used. Carrying on id alone then moved the first customer's QB
    // number, invoiced date and "Paid" status onto the second customer's row —
    // work they had never been invoiced for, marked as already settled, with the
    // real invoiced row deleted in the same save. A slot whose occupant changed
    // starts its invoice sub-row clean; the office fills it in as they would for
    // any other new haul.
    for (const row of rows) {
      const prev = priorById.get(row.id);
      if (!prev || !sameHaul(prev.customer, row.customer)) continue;
      for (const f of TRUCK_TAB_FIELDS) {
        if (prev[f] !== undefined && prev[f] !== null && prev[f] !== '') row[f] = prev[f];
      }
    }

    // ── A haul nobody priced bills its customer's agreed rate ──────────────
    // The last stop for a fee, after the approve modal's own pre-fill and before
    // the row is written. It fires only where the payload asked no fee question of
    // anybody — bulk approve pricing a card that spans customers, or a client too
    // old to send one — so a fee typed in the modal, a blank one deliberately
    // cleared there, and a leg priced on its own all stand exactly as sent.
    //
    // Read FORWARD ONLY, onto a haul still unpriced, which is the rule the tab and
    // the modal both apply: re-pricing a customer in Manage Lists must never
    // silently restate a haul that has already gone out the door. A customer with
    // no rate set is left blank, exactly as before — there is nothing to fill it
    // from — and the fee is filled in from Edit Row, or a rate is set beside that
    // customer's name and the next approval carries it.
    const unpriced = rows.filter(r => unpricedIds.has(r.id) && r.haul_fee === '' && r.customer);
    if (unpriced.length) {
      const rates = await truckCustomerRates(sql, companyCode);
      for (const row of unpriced) {
        // Through the same gate a typed fee goes through, and only written when
        // it comes back a number. The Manage Lists normalizer keeps a rate on
        // parseFloat, which "121/hr" passes and Number() does not — and a rate
        // this cannot read is not one to invent a figure from. The row stays
        // blank, exactly as it would with no rate set at all.
        const { value, error } = truckFee(truckRateFor(rates, row.customer));
        if (!error && value !== '') row.haul_fee = value;
      }
    }

    // ── The office's backup fee has the last word ─────────────────────────
    // Every cost column above was rewritten from the entry, this one included.
    // But haul_fee is the one an office edit can be standing against: the tab
    // lets an unpriced haul be priced where it is billed (TRUCK_TAB_FIELDS
    // carries haul_fee_override across a re-approval, the same way it carries the
    // QB number), and a correction to the day's hours must not quietly restate a
    // fee somebody has already invoiced under.
    //
    // Payroll's own figure is still recorded — it goes to haul_fee_payroll, so
    // the tab can show what the override is disagreeing with and hand the row
    // back with one click — and an override that agrees with it is dropped. See
    // "The backup haul fee" in lib/truck-injected.js.
    for (const row of rows) applyHaulFeeOverride(row);

    // Number each row out of the tab's own TR-#### series, so a haul that came
    // from a timesheet is identifiable in the Task Number column — and on the
    // invoice and in Intercompany billing — exactly like one the office typed.
    // Until this, an injected row carried a blank there.
    //
    // Minted here rather than in the page because injected-blob-guard takes every
    // column but TRUCK_TAB_FIELDS from the server's copy of the row, so a number
    // written by the tab would not survive its next save. Rows already in the
    // blob, manual ones included, set the high-water mark: one series covers the
    // division.
    //
    // Carried across a re-approval on the same terms as the invoice columns —
    // same id AND same customer. Correcting a day's hours leaves the number
    // alone, so a haul keeps the number it was invoiced under. A leg whose
    // occupant changed (remove the first haul of a two-haul day and the second is
    // rewritten under the first one's id) is different work and takes a fresh
    // number, rather than inheriting one the office has already billed another
    // customer under.
    let nextTask = maxTaskNumber(arr);
    for (const row of rows) {
      const prev    = priorById.get(row.id);
      const carried = (prev && sameHaul(prev.customer, row.customer))
        ? String(prev.task_number || '').trim()
        : '';
      row.task_number = carried || formatTaskNumber(++nextTask);
    }

    const next = arr.filter(r => !isMine(r));
    next.push(...rows.map(stampInjected));
    posted = rows;
    // A haul a resplit dropped (two corrected to one) is tombstoned in the
    // same write that drops it (none on an approve).
    const written = new Set(rows.map(r => String(r.id)));
    return { value: next, lifts: rows.map(r => r.id), tombs: droppedTombs(arr.filter(r => isMine(r) && !written.has(String(r.id)))) };
  });
  if (!done.landed) return [];
  const rows = posted;

  // Rows under an id we did NOT just write: legs a re-edit dropped (three
  // customers corrected down to two), plus leftovers from the era of
  // Date.now()-stamped ids. Both have to take their Intercompany billing entry
  // with them, or the tab keeps invoicing a haul the timesheet no longer has.
  // The rows we are (re)writing are deliberately excluded — deleting and
  // re-inserting one would reset created_at and move it in the tab's ordering,
  // and would drop the billing entry that legitimately still describes it.
  const kept     = new Set(rows.map(r => r.id));
  const staleIds = [...priorById.keys()].filter(id => id && !kept.has(id));
  if (staleIds.length) {
    await deleteTruckMirrorRows(sql, companyCode, staleIds);
    // Non-fatal: leaving a billing entry behind bills for a row that no longer
    // exists, but failing here would roll back an otherwise-good approval.
    try {
      await removeIcBillingEntries(sql, companyCode, IC_SOURCE_TRUCKING, staleIds, currentTomb());
    } catch (err) {
      console.error('[timesheet-entries] clearing stale IC billing failed:', err.message);
    }
  }
  for (const row of rows) await upsertTruckDivisionEntry(sql, companyCode, row, done.version);

  // APPROVING is a deliberate statement that this work counts, so it undoes an
  // earlier Intercompany removal rather than being silently overruled by it —
  // the same rule EES applies, and it only became reachable here once the row
  // id stopped changing on every re-approval.
  //
  // Editing the row is not that statement, and for a dust haul the difference
  // now carries money. Such a haul posts a row in BOTH tabs, billing on two
  // different bases, so whoever reconciles Intercompany suppresses one of the
  // pair — and it may well be this one. Clearing that on a routine haul-fee
  // correction would quietly bill the customer twice. The dust half of the pair
  // (insertDustTrackingRows) is gated the same way, so whichever half is chosen
  // survives an Edit Row.
  //
  // A slot whose OCCUPANT changed is the third case, and it is not an editing
  // decision at all. Remove the first haul of a two-haul day and the second is
  // rewritten under the first one's id — so a removal somebody recorded in
  // Intercompany against the first customer's haul would go on suppressing the
  // second customer's, which has never been billed and now never would be, with
  // nothing on screen to say why. The suppression described the haul that left.
  const reoccupied = rows
    .filter(row => {
      const prev = priorById.get(row.id);
      return prev && !sameHaul(prev.customer, row.customer);
    })
    .map(row => row.id);
  for (const id of new Set([...(flags.clearSuppression ? rows.map(r => r.id) : []), ...reoccupied])) {
    try {
      await clearIcSuppression(sql, companyCode, IC_SOURCE_TRUCKING, id);
    } catch (err) {
      console.error('[timesheet-entries] clearing IC suppression failed:', err.message);
    }
  }
  return rows;
}

/**
 * Write this entry's Truck Tracking half as exactly ONE row for the whole day,
 * and take back every other haul it had. As with the dust half, this is not a
 * way to rewrite one row of a split day and leave the rest alone.
 *
 * Kept because an unsplit day is the common case — every trucking entry and
 * every bulk approval — and reads better as one call. Returns that row.
 */
async function insertTruckingRow(sql, companyCode, entry, fields = {}, flags = {}) {
  const [row] = await insertTruckingRows(sql, companyCode, entry, fields, flags);
  return row;
}

/**
 * Build + inject a single "EES Other" row for an approved dust entry.
 *
 * Deletes any prior injected row for this entry first (idempotent — covers a
 * retried approve or a payroll edit), then appends the new one. Blob-only:
 * dust_ees_other_rows has no normalized mirror, same as the dust Other Billing
 * grid it sits beside.
 *
 * Autofill mirrors the timesheet entry exactly: driver ← employee, actual_date
 * ← work_date, actual_start/end ← start/end, actual_hours ← the (lunch-deducted)
 * computed hours, customer ← job_label, comments ← notes. Unit / location /
 * name / job number / billing / rate are left for the dust office and preserved
 * across re-injection. Billing defaults to Non-Billable so a row never bills
 * anybody by accident — Intercompany only picks up rows marked Billable.
 */
async function insertEesOtherRow(sql, companyCode, entry) {
  const hhmm     = v => String(v || '').slice(0, 5);
  const workDate = safeDate(entry.work_date) || '';
  const customer = safeStr(entry.job_label, 500) || safeStr(entry.job_id, 500) || '';

  const prefix = eesOtherRowIdPrefix(entry.id);
  const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);
  // Built again from each fresh read of the blob (injectBlob), so the dust
  // office's rate is carried from the row as it is stored at the write.
  const build = arr => {
    const prev   = arr.find(isMine) || null;

    const row = {
      // Stable, not stamped with Date.now(): there is only ever one row per
      // entry, and Intercompany keys its billing entry off this id. A fresh id on
      // every re-injection would orphan that entry — the reconciler would drop it
      // (losing its sent_at and any Intercompany-side invoice/payment dates) and
      // mint a replacement. Re-injecting is now genuinely idempotent.
      id:            `${prefix}row`,
      actual_date:   workDate,
      actual_start:  hhmm(entry.start_time),
      actual_end:    hhmm(entry.end_time),
      actual_hours:  _r2(Number(entry.computed_hours) || 0),
      driver:        entry.username || '',
      unit:          safeStr(entry.ees_unit, 100)      || '',
      customer:      safeStr(entry.ees_customer, 500)  || customer,
      location:      safeStr(entry.ees_location, 500)  || '',
      name:          safeStr(entry.ees_name, 500)      || '',
      job_number:    safeStr(entry.ees_job_number, 100) || '',
      billing:       safeStr(entry.ees_billing, 50)    || 'Non-Billable',
      activity:      entry.job_id === 'ees:washing' ? 'Washing' : 'Pre Loading',
      rate:          '',
      comments:      entry.notes || '',
    };
    // Carry over anything the dust office already filled in on the prior row.
    if (prev) {
      for (const f of EES_OTHER_TAB_FIELDS) {
        if (prev[f] !== undefined && prev[f] !== null && prev[f] !== '') row[f] = prev[f];
      }
    }
    return row;
  };

  let row;
  await injectBlob(sql, companyCode, DUST_EES_OTHER_BLOB, arr => {
    row = build(arr);
    const next = arr.filter(r => !isMine(r));
    next.push(stampInjected(row));
    return { value: next, lifts: [row.id], tombs: droppedTombs(arr.filter(r => isMine(r) && String(r.id) !== String(row.id))) };
  });

  // Non-fatal: a failure here leaves the row suppressed, which the tab shows
  // as "Removed in IC" rather than hiding — whereas throwing would roll back
  // an otherwise-good approval over a secondary concern.
  try {
    await clearIcSuppression(sql, companyCode, IC_SOURCE_EES_OTHER, row.id);
  } catch (err) {
    console.error('[timesheet-entries] clearing IC suppression failed:', err.message);
  }
  return row;
}

/**
 * Build one EES Other row for a leg of a dust CUSTOMER haul — the third thing a
 * haul can bill off, which is nothing at all.
 *
 * Not every haul is invoiced. A driver sent to a customer's pad to move a tank,
 * wait on a frac, or clean up after somebody else did the work is real hours
 * against a real customer that the dust office tracks and bills to nobody, and
 * the EES Other tab is where it has always kept that. Until now it could only
 * get there from one of the two standing EES activities — so a non-billable
 * customer haul had nowhere to go, and was either invoiced by accident off one
 * of the two billing grids or left off the books entirely.
 *
 * The row shape is the tab's, filled from the leg rather than from the entry's
 * ees_* fields (a customer job has none — normalizeEntryBody forces them null):
 *
 *   date / driver / comments   the day, off the timesheet
 *   start, end, hours          the LEG's own window
 *   customer, location, unit   the leg's, from the approve modal
 *   name, job number           blank — nothing on a customer haul names them
 *   billing                    always Non-Billable; that IS this destination
 *   rate                       the tab's own column, and moot while Non-Billable
 *
 * Hours come from the leg's window, like every other per-leg dust row, rather
 * than from the entry's lunch-deducted computed_hours the way the EES-activity
 * row does. A split day's legs have to sum to the day they came out of, and the
 * window is the only figure that can do that per haul.
 */
function buildEesHaulRow(entry, fields, index, driver) {
  const hhmm  = v => String(v || '').slice(0, 5);
  const start = fields.start_time !== undefined ? hhmm(fields.start_time) : hhmm(entry.start_time);
  const end   = fields.end_time   !== undefined ? hhmm(fields.end_time)   : hhmm(entry.end_time);
  return {
    id:           eesOtherRowId(entry.id, index),
    actual_date:  safeDate(entry.work_date) || '',
    actual_start: start,
    actual_end:   end,
    actual_hours: legHours(start, end),
    driver,
    // The unit the haul ran, same fallback the dust grid's Vehicle 1 uses: the
    // leg's answer, or the one the driver put on the timesheet.
    unit:       safeStr(fields.vehicle1, 200) || safeStr(entry.truck_unit, 100) || '',
    customer:   safeStr(fields.company, 500)
                  || safeStr(entry.job_label, 500) || safeStr(entry.job_id, 500) || '',
    location:   safeStr(fields.location, 500) || '',
    // Left blank rather than guessed. Both are read-only in the tab, so an
    // invented value could never be corrected there — and neither a customer
    // haul nor its timesheet names a crew or a job number.
    name:       '',
    job_number: '',
    // The whole point of this destination, and rewritten on every re-injection
    // rather than carried: pointing a haul here IS saying it bills nobody, so
    // the answer cannot be edited out from under that.
    billing:    'Non-Billable',
    // Neither of the two standing EES activities. Left blank so the tab's
    // "From an approved timesheet entry" tooltip does not name one this haul
    // was not.
    activity:   '',
    rate:       '',
    comments:   entry.notes || '',
  };
}

/**
 * Write every leg of an approved customer haul that is headed for EES Other,
 * and take back the legs it no longer has. Returns the rows written, in leg
 * order.
 *
 * Takes the WHOLE day's legs, like insertDustTrackingRows and insertObRows, and
 * writes only the ones this grid claims — the index is the leg's place in the
 * day, so the three halves can be written independently and still describe one
 * split.
 *
 * The pruning matters as much as the writing: a haul re-pointed off this grid,
 * or a day corrected from three hauls to two, would otherwise leave a row here
 * describing work the timesheet no longer has. Nothing else would ever remove
 * it — the tab creates and deletes nothing, by design.
 *
 * Distinct from insertEesOtherRow, which posts the single row an entry on a
 * standing EES ACTIVITY gets. The two never run for the same entry: that gate
 * is isEesJob, this one is a customer haul, and they are disjoint by
 * construction. Sharing the "tse-" prefix is what lets un-approve, delete and
 * the edit guard keep asking one question about both.
 */
async function insertEesOtherRows(sql, companyCode, entry, legs, flags = {}) {
  const list = (Array.isArray(legs) && legs.length) ? legs : [{}];
  const mine = [];
  for (let i = 0; i < list.length; i++) {
    if (legDest(list[i] || {}) === 'ees') mine.push({ index: i + 1, fields: list[i] || {} });
  }

  const prefix = eesOtherRowIdPrefix(entry.id);
  const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);
  // Built again from each fresh read of the blob (injectBlob); the roster is
  // looked up once.
  let driver;
  let prior = new Map();
  let rows = [];
  const done = await injectBlob(sql, companyCode, DUST_EES_OTHER_BLOB, async arr => {
    prior = new Map(arr.filter(isMine).map(r => [String(r.id), r]));

    // Nothing here now and nothing here before: every haul of an ordinary billed
    // day, which is the common case. It must not rewrite the blob — that would
    // race the dust tab's own save for no reason at all. Same guard, same reason,
    // as insertObRows.
    if (!mine.length && !prior.size) return { write: false };

    rows = [];
    if (mine.length) {
      // The dust office's own roster, so the Driver column reads as a driver the
      // tab recognises rather than a login. Same call insertObRows makes.
      if (driver === undefined) driver = await matchDustEmployee(sql, companyCode, entry.username);
      for (const { index, fields } of mine) {
        const row  = buildEesHaulRow(entry, fields, index, driver);
        // Carry over the one column the dust office owns — but only while the
        // slot still holds the same haul. A leg id is positional, so removing the
        // first haul of a two-haul day rewrites the second under the first one's
        // id, and carrying on id alone would move one customer's rate onto
        // another's row. Same rule, same reason, as the other two grids.
        const prev = prior.get(row.id);
        const same = prev
          && String(prev.customer || '').trim().toLowerCase() === String(row.customer || '').trim().toLowerCase();
        if (prev && same) {
          for (const f of EES_OTHER_TAB_FIELDS) {
            if (prev[f] !== undefined && prev[f] !== null && prev[f] !== '') row[f] = prev[f];
          }
        }
        rows.push(row);
      }
    }

    // One pass: everything that is not ours stays exactly where it was, and ours
    // are appended in leg order.
    const next = arr.filter(r => !isMine(r)).concat(rows.map(stampInjected));
    // A leg a resplit dropped is tombstoned in the same write (none on an approve).
    const written = new Set(rows.map(r => String(r.id)));
    return { value: next, lifts: rows.map(r => r.id), tombs: droppedTombs(arr.filter(r => isMine(r) && !written.has(String(r.id)))) };
  });
  if (!done.landed) return [];
  const keep = new Set(rows.map(r => r.id));

  // Rows this entry used to have and no longer does — a leg removed, or one
  // re-pointed at a grid that does bill. The blob write above has dropped them;
  // this pulls any Intercompany billing entry that outlived them.
  //
  // Not a formality even though these rows are always Non-Billable: the dust
  // tab's reconciler gates on HOURS rather than money (see _reconcileEesBilling
  // in dust.html), so a non-billable haul does reach Intercompany — at $0, so
  // the work is visible over there rather than missing. An entry left behind
  // would go on reporting hours the timesheet no longer describes.
  const dropped = [...prior.keys()].filter(id => !keep.has(id));
  if (dropped.length) {
    try {
      await removeIcBillingEntries(sql, companyCode, IC_SOURCE_EES_OTHER, dropped, currentTomb());
    } catch (err) {
      console.error('[timesheet-entries] removing EES IC billing entries failed:', err.message);
    }
  }

  // Approving is a deliberate statement that this work counts, so it undoes an
  // Intercompany removal recorded against the row rather than being silently
  // overruled by it — the same rule the other two grids follow, and reachable
  // for the same reason: the id is stable across re-approval.
  if (flags.clearSuppression) {
    for (const row of rows) {
      try {
        await clearIcSuppression(sql, companyCode, IC_SOURCE_EES_OTHER, row.id);
      } catch (err) {
        console.error('[timesheet-entries] clearing EES IC suppression failed:', err.message);
      }
    }
  }
  return rows;
}

// Removals recorded by an intercompany user (see _suppressIcEntry in
// intercompany.html). A suppressed row is not recreated by the division that
// owns it, which is what makes a deletion over there stick.
const IC_REMOVED_BLOB = 'fct_intercompany_removed_entries';

/**
 * Drop any intercompany removal recorded against one row. Returns the count.
 *
 * Approving is a deliberate statement that this work counts, so it undoes an
 * earlier removal rather than being silently overruled by it. This matters
 * here and nowhere else because the EES row id is stable across re-approval:
 * without this the row would stay suppressed forever, never bill again, and
 * leave the tab showing "Removed in IC" with no way back.
 */
async function clearIcSuppression(sql, companyCode, source, sourceId) {
  // One statement, deliberately. Reading the list and writing it back would
  // race the intercompany page recording a removal: it reads [A], the page
  // writes [A,B], it writes [] — and B is silently gone, so that row quietly
  // comes back. jsonb_agg rebuilds the array inside the UPDATE, so there is no
  // window. The EXISTS guard keeps it from touching the row (or updated_at)
  // when there was nothing to clear.
  //
  // The same statement lifts the billing entry's own tombstone (ic_billing,
  // keyed "<source>:<source_id>", written when an un-approve or a sweep took
  // the entry away) on every call — an un-approve records nothing in the
  // removed list, so the usual un-approve and re-approve writes nothing above
  // and the lift must not wait on it.
  const scoped = `${companyCode}:${IC_REMOVED_BLOB}`;
  const rows = await sql`
    WITH lift AS (
      DELETE FROM record_tombstones
       WHERE company_code = ${companyCode} AND kind = ${TOMB_KINDS.icBilling}
         AND scope = 'fct_intercompany_billing_entries' AND record_id = ${`${source}:${sourceId}`}
      RETURNING 1
    )
    UPDATE app_data
       SET value = COALESCE((
             SELECT jsonb_agg(t)
               FROM jsonb_array_elements(value) AS t
              WHERE NOT (t->>'source' = ${source} AND t->>'source_id' = ${sourceId})
           ), '[]'::jsonb),
           updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', app_data.updated_at) + interval '1 millisecond')
     WHERE key = ${scoped}
       AND jsonb_typeof(value) = 'array'
       AND EXISTS (
             SELECT 1
               FROM jsonb_array_elements(value) AS t
              WHERE t->>'source' = ${source} AND t->>'source_id' = ${sourceId}
           )
    RETURNING 1 AS cleared
  `;
  // At most one removal exists per (source, source_id) — the writer dedups —
  // so this is 1 when one was cleared and 0 when there was nothing to clear.
  return rows.length;
}

/**
 * Remove every EES Other row injected from this entry. Returns the count.
 */
async function removeEesOtherRows(sql, companyCode, entry, tomb = currentTomb()) {
  const prefix    = eesOtherRowIdPrefix(entry.id);
  // One statement, with a tombstone per row when the caller names a reason.
  const { removed } = await removeFromBlob(sql, companyCode, DUST_EES_OTHER_BLOB, { prefix, tomb });
  return removed.length;
}

/**
 * Remove every Truck Tracking row injected from this entry — from the
 * fct_truck_division blob, the truck_division_entries mirror, and the shared
 * Intercompany billing list. Returns the count removed.
 *
 * The Intercompany sweep is what makes an un-approval stick. Without it the
 * billing entry outlived the row: Intercompany went on invoicing hours payroll
 * had just taken back, and trucking.html — which reads a billing entry with no
 * matching row as a row lost to a blob overwrite — rebuilt the row from it on
 * the next page load. The rebuilt row carried the original id, which the tab
 * refuses to delete and which a later re-approval no longer owned, so it sat
 * there permanently alongside the corrected one. Any Intercompany-side invoice
 * or payment dates on the entry go with it; that is the intended trade, since
 * the work it billed for is no longer approved.
 */
async function removeTruckingRows(sql, companyCode, entry, tomb = currentTomb()) {
  const prefix    = truckingRowIdPrefix(entry.id);
  // One statement, with a tombstone per row when the caller names a reason.
  const { removed } = await removeFromBlob(sql, companyCode, TRUCK_DIVISION_BLOB, { prefix, tomb });
  if (!removed.length) return 0;
  const removedIds = removed.map(r => String(r.id)).filter(Boolean);
  if (removedIds.length) {
    await deleteTruckMirrorRows(sql, companyCode, removedIds);
    // Non-fatal. Throwing would fail the un-approve after the row is already
    // gone, and the retry would find nothing to remove and return early — so
    // the billing entry would be stranded by the very error meant to protect
    // it. Reported instead; the read-time sweep and the trucking page's own
    // reconciler both prune a billing entry whose row no longer exists.
    try {
      await removeIcBillingEntries(sql, companyCode, IC_SOURCE_TRUCKING, removedIds, tomb);
    } catch (err) {
      console.error('[timesheet-entries] removing IC billing entries failed:', err.message);
    }
  }
  return removed.length;
}

// True when an approved dust entry still has its injected EES Other row. Used by
// the PUT guard so an approved entry can't be edited out from under the tab.
async function eesOtherHasInjectedRow(sql, companyCode, entry) {
  const prefix = eesOtherRowIdPrefix(entry.id);
  const arr    = await readBlobArray(sql, companyCode, DUST_EES_OTHER_BLOB);
  return arr.some(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix));
}

// True when an approved trucking entry still has an injected Truck Tracking row.
// Used by the PUT guard to force un-approve-before-edit (same rule as quarry).
async function truckingHasInjectedRow(sql, companyCode, entry) {
  const prefix = truckingRowIdPrefix(entry.id);
  const arr    = await readBlobArray(sql, companyCode, TRUCK_DIVISION_BLOB);
  return arr.some(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix));
}

// The injected Truck Tracking rows for an entry, in leg order, so the payroll
// modal can pre-fill the haul fee + division when re-editing an approved entry
// (mirrors the GET action=split contract quarry uses). `row` is the first leg,
// which is the whole answer for a day that was never split — and is what a
// payroll page cached from before splitting existed still reads.
async function truckingSplitForEntry(sql, companyCode, entry) {
  const prefix = truckingRowIdPrefix(entry.id);
  const arr    = await readBlobArray(sql, companyCode, TRUCK_DIVISION_BLOB);
  const rows   = arr
    .filter(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix))
    // By leg, not by id text: "tst-9-row" and "tst-9-2" don't sort into leg
    // order as strings, and the modal fills its hauls in the order given.
    .map(r => ({ r, leg: truckRowLegIndex(r.id) }))
    .sort((a, b) => a.leg - b.leg)
    // The leg of the DAY each row describes, carried on the row itself.
    //
    // A dust day no longer posts one here per haul — only the hauls billed off
    // Other Billing — so position in this list stopped being position in the
    // day, exactly as it did on the dust side when a haul could first be billed
    // as material. Without the leg, a day whose SECOND haul was material
    // re-opened with that haul's fee filled into the first haul's box, and
    // saving wrote it back that way.
    //
    // Additive: a payroll page cached from before this ignores the key and
    // reads the list positionally, which is still right for every trucking day
    // — there every leg posts, so position IS the leg.
    .map(({ r, leg }) => ({ ...r, leg }));
  return { rows, row: rows[0] || null };
}

// ── Dust Control Tracking helpers (timesheet → dust_control_entries) ───────
// A dust customer haul injects a SECOND row alongside the Truck Tracking one:
// the Dust Control Tracking row the dust office bills from. See the header of
// lib/dust-injected.js for why both exist and what each one carries.
//
// Unlike trucking's blob this tab is a normalized table, so injection is a plain
// upsert keyed on the stable row id — no read-modify-write, and no mirror to
// keep in step.

// A dust row's money columns are NUMERIC(10,4). Blank stays blank so a rate the
// approver hasn't set yet round-trips as "not set" rather than as a real zero,
// which would bill the customer nothing and look deliberate.
// The widest value the columns can actually hold. v1_rate, v2_rate and
// gallons_ub are all NUMERIC(10,4) — ten significant digits with four after the
// point, so six integer digits. A ceiling any wider than this does not reject a
// fat-fingered figure, it accepts one Postgres then refuses with a 22003
// overflow, which surfaces as a 500 that rolls the whole approval back: the
// supervisor is told the approval failed rather than that the gallons are wrong.
const DUST_NUMERIC_MAX = 999999.9999;
const DUST_RATE_MAX    = DUST_NUMERIC_MAX;
const DUST_GALLONS_MAX = DUST_NUMERIC_MAX;
function dustNum(v, max, label) {
  // Trimmed first, for the same reason as truckFee: Number(' ') is 0, and a
  // rate or a gallons figure stored as a real zero bills the customer nothing
  // and looks deliberate.
  if (v == null || String(v).trim() === '') return { value: '' };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) {
    return { error: `${label} must be a number between 0 and ${max}` };
  }
  return { value: Math.round(n * 10000) / 10000 };
}

/**
 * Validate ONE leg of the payroll modal payload for a Dust Control Tracking
 * injection. Returns { fields } or { error }.
 *
 * Every field is optional, and ABSENT is not the same as BLANK — the same
 * distinction validateTruckingInjection draws for the unit, and for the same
 * reason. The approve modal sends every key because it shows every box, so
 * whatever is in them is the approver's answer, '' included: clearing the escort
 * vehicle has to stick. Bulk approve sends none of them, because one company man
 * or one gallons figure cannot speak for a week of hauls, and that has to mean
 * "derive what you can from the customer" rather than "blank it".
 *
 * Absent → undefined here, and insertDustTrackingRows fills it from the customer
 * (or, for the times, from the timesheet).
 */
function validateDustLeg(raw) {
  const t = (raw && typeof raw === 'object') ? raw : {};
  const has = k => Object.prototype.hasOwnProperty.call(t, k) && t[k] != null;
  const fields = {};

  if (has('company_man')) fields.company_man = safeStr(t.company_man, 200) || '';
  if (has('location'))    fields.location    = safeStr(t.location, 500)    || '';
  if (has('state'))       fields.state       = safeStr(t.state, 50)        || '';
  if (has('vehicle1'))    fields.vehicle1    = safeStr(t.vehicle1, 200)    || '';
  if (has('vehicle2'))    fields.vehicle2    = safeStr(t.vehicle2, 200)    || '';
  if (has('v1_unit'))     fields.v1_unit     = safeStr(t.v1_unit, 100)     || '';
  if (has('v2_unit'))     fields.v2_unit     = safeStr(t.v2_unit, 100)     || '';
  // Which customer this leg was hauled for. Absent (and blank) means the one the
  // driver picked on the timesheet — only a split day names anyone else, and a
  // leg that names nobody must not post a row with no company on it.
  if (has('company'))     fields.company     = safeStr(t.company, 200)     || '';

  // Which of the dust office's three grids this haul posts into. The same
  // driver, truck and clock window is UB on a well pad, a delivery of material,
  // or work that is tracked and billed to nobody — and the office records those
  // on different grids on different bases — so the destination belongs to the
  // HAUL, not to the entry.
  //
  // Absent means 'dust', which is what every client that predates the toggle
  // sends and what bulk approve sends. Anything else is refused rather than
  // coerced: a typo silently billing UB rates against a material delivery is
  // the one mistake this field can make, and it is invisible afterwards.
  if (has('dest')) {
    const d = safeStr(t.dest, 20) || '';
    if (d && !LEG_DESTS.includes(d)) {
      return { error: `dest must be one of ${LEG_DESTS.map(x => `"${x}"`).join(', ')} (got "${d}")` };
    }
    fields.dest = d || 'dust';
  }

  // The Other Billing columns. Only read when the leg is headed there — a dust
  // leg that carries them (the modal keeps a leg's answers when the toggle is
  // flipped back and forth) simply posts a tracking row that has no such
  // columns, and vice versa. Validated either way so a bad number is a 400
  // before anything is written rather than after the tracking half already is.
  if (has('trailer_number')) fields.trailer_number = safeStr(t.trailer_number, 100) || '';
  if (has('material'))       fields.material       = safeStr(t.material, 200)       || '';
  if (has('mu'))             fields.mu             = safeStr(t.mu, 100)             || '';

  // The leg's own slice of the driver's day. The dust tab bills rate x (end -
  // start), so these ARE the leg's hours: a day split 5/5 has to arrive as two
  // windows, not as one window billed twice.
  for (const key of ['start_time', 'end_time']) {
    if (!has(key)) continue;
    const given = String(t[key] || '').trim();
    if (!given) { fields[key] = ''; continue; }
    const v = safeTime(given);
    if (!v) return { error: `${key} must be HH:MM` };
    fields[key] = v;
  }

  for (const [key, max, label] of [
    ['v1_rate',        DUST_RATE_MAX,    'v1_rate'],
    ['v2_rate',        DUST_RATE_MAX,    'v2_rate'],
    ['gallons_ub',     DUST_GALLONS_MAX, 'gallons_ub'],
    // Other Billing's money, on the same limits: the two tabs bill the same
    // hauls and a figure one accepted and the other refused would post half a
    // day.
    ['gallons_bags',   DUST_GALLONS_MAX, 'gallons_bags'],
    ['price_per_unit', DUST_RATE_MAX,    'price_per_unit'],
    ['trucking_rate',  DUST_RATE_MAX,    'trucking_rate'],
    // Not a column: the trucking rate Edit Row's box showed when it opened,
    // which tells re-injection whether the approver changed it. Read by
    // insertObRows only; buildObRow never stores it.
    ['trucking_rate_shown', DUST_RATE_MAX, 'trucking_rate_shown'],
  ]) {
    if (!has(key)) continue;
    const { value, error } = dustNum(t[key], max, label);
    if (error) return { error };
    fields[key] = value;
  }
  return { fields };
}

/**
 * Validate the whole payload (req.body.dust). Returns { rows } — one entry per
 * leg, in the order they were sent — or { error }.
 *
 * Three shapes are accepted, because three callers send it:
 *   absent            → [{}]           bulk approve: derive everything
 *   a flat object     → [{ ...one }]   the modal before the day could be split,
 *                                      and any client still sending that shape
 *   { rows: [...] }   → [{ ...each }]  the split-aware modal
 *
 * An empty rows array is an error rather than "no rows": a dust customer haul
 * always bills somewhere, and silently posting nothing would leave the office
 * looking for an invoice line that no longer exists.
 */
function validateDustInjection(raw) {
  let legs;
  if (raw == null) legs = [{}];
  else if (Array.isArray(raw)) legs = raw;
  else if (typeof raw === 'object' && Array.isArray(raw.rows)) legs = raw.rows;
  else if (typeof raw === 'object') legs = [raw];
  else legs = [{}];

  if (!legs.length) return { error: 'Dust Control Tracking needs at least one row' };
  if (legs.length > MAX_DUST_ROWS) {
    return { error: `A day can be split across at most ${MAX_DUST_ROWS} Dust Control Tracking rows` };
  }

  const rows = [];
  for (const leg of legs) {
    const { fields, error } = validateDustLeg(leg);
    if (error) return { error };
    rows.push(fields);
  }
  return { rows };
}

/**
 * Everything the approve modal (and the injection itself) needs to fill a Dust
 * Control Tracking row in for one customer: the company's men and locations, its
 * default vehicle rates, the division's equipment list, and the escort vehicle
 * this customer usually gets.
 *
 * The customer is resolved by dust_companies.id — that is what the timesheet
 * stores in job_id (see dustJobs in api/timesheet-jobs.js) — and only falls back
 * to matching job_label by name, so a customer renamed since the driver
 * submitted still resolves. `companyName` overrides both: a split leg can name
 * another customer entirely (one pad for CNX, the next for Antero on the same
 * ten hours), and that leg's rates, men and pads have to come from the customer
 * it actually billed rather than from the one at the top of the timesheet.
 *
 * `usualVehicle2` is learned rather than configured: there is no per-customer
 * default vehicle in dust_companies, only a default RATE, and the escort a
 * customer gets has been the same vehicle on every row for as long as the tab
 * has existed. So the most recent non-blank vehicle2 on that customer's own rows
 * is the answer, and it is offered only when the customer has a V2 default rate
 * set — a customer billed no escort rate is not sent an escort.
 */
async function dustOptionsForEntry(sql, companyCode, entry, companyName, opts = {}) {
  // An overriding name is the leg's whole answer: it is resolved by name only,
  // never by the entry's job_id, or a leg moved to another customer would keep
  // reading the timesheet customer's rates.
  const override = safeStr(companyName, 200) || '';
  const jobId = override ? '' : (safeStr(entry && entry.job_id, 200) || '');
  const label = override || (safeStr(entry && entry.job_label, 500) || '');

  const [byId] = jobId ? await sql`
    SELECT id, name, v1_rate, v2_rate FROM dust_companies
    WHERE company_code = ${companyCode} AND id = ${jobId}
  ` : [];
  const [byName] = (!byId && label) ? await sql`
    SELECT id, name, v1_rate, v2_rate FROM dust_companies
    WHERE company_code = ${companyCode} AND name = ${label}
  ` : [];
  const co = byId || byName || null;

  const [men, locations, equipment] = co ? await Promise.all([
    sql`SELECT name FROM dust_company_personnel WHERE dust_company_id = ${co.id} ORDER BY sort_order, name`,
    sql`SELECT name, state FROM dust_company_locations WHERE dust_company_id = ${co.id} ORDER BY sort_order, name`,
    sql`SELECT name, unit_number, vehicle_rate FROM dust_equipment WHERE company_code = ${companyCode} ORDER BY sort_order, name`,
  ]) : [[], [], await sql`
    SELECT name, unit_number, vehicle_rate FROM dust_equipment
    WHERE company_code = ${companyCode} ORDER BY sort_order, name
  `];

  // The Material and MU lists the Other Billing grid's own dropdowns are built
  // from. Offered in the approve modal for the same reason the men and the pads
  // are: a haul billed under a material spelled its own way is a material the
  // office's filters and totals never group with the rest.
  //
  // Fetched ONLY for the modal (?action=split), never for an injection. Each
  // call is three queries, dustRosterNames is asked twice, and this function
  // runs once per distinct customer in EACH of the two injection paths — so a
  // two-customer approve was issuing up to 24 round trips inside the request
  // that also has to roll the approval back if anything throws, for lists
  // neither injection reads (buildObRow takes material and mu straight off the
  // validated leg).
  const [materials, mu] = opts.withLists
    ? await Promise.all([
        dustRosterNames(sql, companyCode, 'dust_materials', 'materials'),
        dustRosterNames(sql, companyCode, 'dust_mu',        'mu'),
      ])
    : [[], []];

  const v2Rate = co && co.v2_rate != null ? Number(co.v2_rate) : null;
  let usualVehicle2 = '';
  if (co && v2Rate != null) {
    // Newest first by the same ordering the tab lists rows in. LIMIT 1 rather
    // than a mode/most-common query: when a customer's escort changes, the new
    // one is the right answer from the next haul on, not once it outnumbers the
    // old one.
    const [recent] = await sql`
      SELECT vehicle2 FROM dust_control_entries
      WHERE company_code = ${companyCode}
        AND company      = ${co.name}
        AND COALESCE(vehicle2, '') <> ''
        -- Never learn from the rows we are about to overwrite. Re-approving
        -- would otherwise read its own previous output back as "what this
        -- customer usually gets", so an escort picked once could never be
        -- un-picked by clearing it and re-approving. Every leg of the day is
        -- excluded, not just the one being written: on a split day leg 2 would
        -- otherwise learn its escort from leg 1's un-rewritten copy.
        AND id NOT LIKE ${dustRowIdPrefix(entry.id) + '%'}
      -- NULLS LAST because DESC puts them FIRST in Postgres: one undated row
      -- would otherwise be every customer's "most recent" escort forever.
      ORDER BY date DESC NULLS LAST, created_at DESC
      LIMIT 1
    `;
    usualVehicle2 = (recent && recent.vehicle2) || '';
  }

  return {
    company:   co ? co.name : label,
    known:     !!co,
    v1_rate:   co && co.v1_rate != null ? Number(co.v1_rate) : null,
    v2_rate:   v2Rate,
    men:       men.map(m => m.name).filter(Boolean),
    locations: locations.map(l => ({ name: l.name, state: l.state || '' })).filter(l => l.name),
    equipment: equipment.map(e => ({
      name:         e.name,
      unit_number:  e.unit_number || '',
      vehicle_rate: e.vehicle_rate != null ? Number(e.vehicle_rate) : null,
    })).filter(e => e.name),
    materials,
    mu,
    usual_vehicle2: usualVehicle2,
  };
}

/**
 * Resolve one vehicle slot the way dust.html's setVehicle does, so a row
 * injected here and a row typed into the tab by hand agree.
 *
 * Unit number comes from the equipment list. The rate prefers the CUSTOMER's
 * default for the slot — company wins over equipment, which is the rule the tab
 * applies — and only falls back to the equipment's own rate when the customer
 * has none set. An explicit value from the approve modal beats both: the box was
 * shown pre-filled with exactly this cascade, so anything different in it is a
 * deliberate correction.
 */
function resolveDustVehicle(name, given, opts, coRate) {
  const vehicle = safeStr(name, 200) || '';
  const eq = vehicle
    ? (opts.equipment || []).find(e => String(e.name).toLowerCase() === vehicle.toLowerCase())
    : null;
  // An empty slot bills nothing, and that outranks anything the modal sent.
  // The tab multiplies rate x hours without ever looking at the vehicle NAME,
  // so a rate left behind after the vehicle was cleared is a real charge for a
  // truck that never rolled — the same invented charge materializeCompanyVehicleRates
  // refuses to create in dust.html. Clearing the vehicle clears the slot.
  if (!vehicle) return { vehicle: '', unit: '', rate: '' };
  const unit = given.unit !== undefined
    ? (safeStr(given.unit, 100) || '')
    : ((eq && eq.unit_number) || '');
  let rate;
  if (given.rate !== undefined) rate = given.rate;
  else if (coRate != null)      rate = coRate;
  else if (eq && eq.vehicle_rate != null) rate = eq.vehicle_rate;
  else rate = '';
  return { vehicle, unit, rate };
}

// What "which customer is this leg" resolves to. Five queries answer "what
// does this customer imply" — the company, its men, its pads, the division's
// equipment list and the escort it usually gets — and a six-haul day asked all
// five six times over, serially, inside the request that also rolls the
// approval back if anything throws. Legs on the same customer get the same
// answer, so it is fetched once per distinct customer.
async function dustLegOptions(sql, companyCode, entry, fields, cache) {
  const key = String((fields && fields.company) || '').trim().toLowerCase();
  if (cache && cache.has(key)) return cache.get(key);
  const opts = await dustOptionsForEntry(sql, companyCode, entry, fields && fields.company);
  if (cache) cache.set(key, opts);
  return opts;
}

// The dust office's own columns off a stored row, dates as YYYY-MM-DD.
function dustOfficeFieldsOf(stored) {
  const out = {};
  for (const f of DUST_TAB_FIELDS) {
    const v = (f === 'inv_sent' || f === 'inv_received') ? safeDate(stored[f]) : stored[f];
    out[f] = (v === undefined || v === null) ? '' : v;
  }
  return out;
}

/**
 * The Dust customers a day's split card routed hauls to, as { job_label,
 * job_id } pairs off its stored split_destinations (blobBoundSplitRows): the
 * name and id payroll's card filed each Dust haul under. Anything that is not
 * such a row is left out.
 */
function dustSplitDestsOf(stored) {
  let list = stored;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = null; }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map(r => r && r.dest)
    .filter(d => d && typeof d === 'object' && d.division === 'dust')
    .map(d => ({ job_label: d.job_label, job_id: d.job_id }));
}

/**
 * Which stored customer names on this day are a customer's OLD name. Answers
 * old name → new name, both as dustCustomerKey gives them.
 *
 * Renaming a customer in the Dust tab's Manage Lists keeps its id and changes
 * its name, and nothing renames the Tracking rows already stored. So a
 * re-approval that reads the customer by its new name (by the timesheet's job
 * id, or because payroll picked it again) sees another name on the slot. Taken
 * as another customer, the slot's material and invoice were blanked: the
 * office's details for the very haul they describe.
 *
 * Rows carry no customer id, so a rename is accepted only on id evidence, and
 * only on evidence payroll approved. An old name is one that no arriving leg
 * names (that customer is not on the day any more) and that is no customer's
 * name on the list now. It is a customer's old name when everything filed
 * under it names one customer id, and that id is still on the list: the slot
 * is then that customer's haul, under its name now. What counts as filed:
 *   - an approved Dust timesheet's job (job_label, job_id). A draft or a
 *     submitted timesheet says only what its writer typed: any Timesheet login
 *     can file one under any name and id, so it neither proves a rename nor
 *     stops one;
 *   - a Dust haul an approved day's split card routed (split_destinations:
 *     the card's job_label and job_id), the only filing a customer reached
 *     from a Turf or Paving day has;
 *   - this entry's own job and split card, off the entry as the request read
 *     it. Saving a split card rewrites the stored copy before its rows are
 *     written (saveBlobBoundSplitRows), so the read below already sees the new
 *     card, under the new name; the entry still holds the card it replaced;
 *   - on an approved entry, the split payroll last accepted (proposed_split,
 *     where coded_source says the approver wrote it; a coder's proposal is
 *     no proof). Edit Split writes it only after its rows are in, so when a
 *     first try failed after saving its card, the retry still finds the old
 *     name there though the stored card already names the new one.
 *
 * Approved means payroll approved the day. A day's name and id are what its
 * filer sent, and payroll's screen shows the name only, so a hand-made pair
 * payroll approves counts like any other.
 *
 * Anything else is a move, even where a rename would fit: a customer deleted
 * from the list, a free-typed name, a name filed under more than one id, or a
 * customer never filed under its old name. A move starts the arriving customer
 * blank and puts what the slot held into the audit log. A rename taken on a
 * guess would hand one customer's invoice to another with no trace, which is
 * what this guards against.
 *
 * A name is read by the one rule (dustCustomerKey; DUST_NAME_SPACE in SQL).
 * If either read fails it throws, before any leg is written (dustSlotPlan).
 */
async function dustRenamedCustomers(sql, companyCode, entry, earlier, arriving) {
  const renamed = new Map();
  const arrivingKeys = new Set(arriving.map(a => a.key));
  const absent = [...new Set([...earlier.values()].map(r => dustCustomerKey(r.company)))]
    .filter(k => k && !arrivingKeys.has(k));
  if (!absent.length) return renamed;
  // The same read as the customer directory (dustCompanyDirectory).
  const listed = await sql`SELECT id, name, v1_rate, v2_rate FROM dust_companies
        WHERE company_code = ${companyCode} ORDER BY name`;
  const nameOf = new Map((listed || []).map(c => [String(c.id), dustCustomerKey(c.name)]));
  const onList = new Set(nameOf.values());
  const gone = absent.filter(k => !onList.has(k));
  if (!gone.length) return renamed;
  const filed = await sql`
    SELECT DISTINCT job_label, job_id FROM timesheet_entries
     WHERE company_code = ${companyCode} AND division = 'dust' AND status = 'approved'
       AND lower(btrim(coalesce(job_label, ''), ${DUST_NAME_SPACE})) = ANY(${gone})
  `;
  const routed = await sql`
    SELECT DISTINCT s.item -> 'dest' ->> 'job_label' AS job_label, s.item -> 'dest' ->> 'job_id' AS job_id
      FROM timesheet_entries t
     CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(t.split_destinations) = 'array' THEN t.split_destinations ELSE '[]'::jsonb END
           ) AS s(item)
     WHERE t.company_code = ${companyCode} AND t.status = 'approved'
       AND t.split_destinations IS NOT NULL
       AND s.item -> 'dest' ->> 'division' = 'dust'
       AND lower(btrim(coalesce(s.item -> 'dest' ->> 'job_label', ''), ${DUST_NAME_SPACE})) = ANY(${gone})
  `;
  const own = [{ job_label: entry && entry.job_label, job_id: entry && entry.job_id },
    ...dustSplitDestsOf(entry && entry.split_destinations),
    // The split payroll last accepted on this day: approve and Edit Split
    // write it (coded_source 'approve'), Edit Split only once its rows are in,
    // so an Edit Split that failed after saving its card leaves it as it was.
    // Anything else in this column is a coder's proposal, and is no proof.
    ...(entry && entry.status === 'approved' && entry.coded_source === 'approve'
      ? dustSplitDestsOf(entry.proposed_split) : [])];
  // Old name → what each id it was filed under is called now ('' for an id no
  // longer on the list, or none).
  const under = new Map();
  for (const f of [...(filed || []), ...(routed || []), ...own]) {
    const old = dustCustomerKey(f.job_label);
    if (!gone.includes(old)) continue;
    if (!under.has(old)) under.set(old, new Set());
    under.get(old).add(nameOf.get(String(f.job_id == null ? '' : f.job_id)) || '');
  }
  // An answer naming a customer that is not on the day matches no slot, and
  // the day's slots under that old name are then moves, as they should be.
  for (const [old, now] of under) {
    const [to] = now;
    if (now.size === 1 && to) renamed.set(old, to);
  }
  return renamed;
}

/**
 * What each of this day's slots does with the office's details (material and
 * the invoice sub-row), decided off the day's rows read ONCE, before any leg is
 * written: a slot is overwritten as the loop reaches it, so a later leg looking
 * for its own earlier haul would otherwise find the leg before it. Answers leg
 * index → { carry, renamedFrom }:
 *   - renamedFrom: the slot's stored name, when it is the arriving customer's
 *     old name (dustRenamedCustomers). The slot is still that customer's haul,
 *     so its details stay where they are;
 *   - carry: what a slot whose customer changed starts with.
 *
 * A leg id is positional, so removing the first haul of a two-haul day moves
 * the second customer into the first slot. That customer's material and
 * invoice live on the row of the slot it left, which the prune then deletes.
 * They follow it only when one earlier haul of that customer meets one new
 * haul of it: a customer that held several earlier hauls, or that now needs
 * details on several new ones, starts blank, because which invoice goes with
 * which haul would be a guess. The hauls' times are not matched up: a corrected
 * day moves them, which is why it was corrected. An earlier haul whose slot
 * stays with its customer is already accounted for (the upsert leaves that
 * row's details alone) and is never copied to a second slot, so a haul split
 * in two keeps its invoice number on one row only. A haul with no customer
 * name is no one's, and never carries.
 *
 * If an Edit Row stops partway through (a dropped connection) and is saved
 * again, a customer whose old slot was already rewritten has no earlier haul
 * left to bring: it starts blank, and its details are in the Dust tab's audit
 * log, where the first try put them.
 */
async function dustSlotPlan(sql, companyCode, entry, mine, cache) {
  const out = new Map();
  if (!mine.length) return out;
  const prior = await sql`
    SELECT * FROM dust_control_entries
    WHERE company_code = ${companyCode} AND id LIKE ${dustRowIdPrefix(entry.id) + '%'}
  `;
  const earlier = new Map();
  for (const r of prior || []) {
    // A stray id names no haul (dustSplitForEntry leaves it out too).
    const leg = dustRowIndexFromId(r.id);
    if (leg != null) earlier.set(leg, r);
  }
  if (!earlier.size) return out;
  const arriving = [];
  for (const { leg, index } of mine) {
    const opts = await dustLegOptions(sql, companyCode, entry, leg, cache);
    arriving.push({ index, key: dustCustomerKey(opts.company) });
  }
  const renamed = await dustRenamedCustomers(sql, companyCode, entry, earlier, arriving);
  const customerOf = name => { const k = dustCustomerKey(name); return renamed.get(k) || k; };

  // The slots that stay with their customer, under whichever name it had.
  const stays = new Set();
  for (const a of arriving) {
    const was = earlier.get(a.index);
    if (!was || customerOf(was.company) !== a.key) continue;
    stays.add(a.index);
    if (dustCustomerKey(was.company) !== a.key) out.set(a.index, { carry: null, renamedFrom: was.company });
  }
  // The rest, by customer: one earlier haul to one new haul, or blank.
  const wanting = new Map();
  for (const a of arriving) {
    if (stays.has(a.index) || !a.key) continue;
    if (!wanting.has(a.key)) wanting.set(a.key, []);
    wanting.get(a.key).push(a.index);
  }
  for (const [key, slots] of wanting) {
    const theirs = [...earlier.entries()].filter(([i, r]) => !stays.has(i) && customerOf(r.company) === key);
    if (slots.length !== 1 || theirs.length !== 1) continue;
    out.set(slots[0], { carry: dustOfficeFieldsOf(theirs[0][1]), renamedFrom: null });
  }
  return out;
}

/**
 * Build + upsert ONE leg's Dust Control Tracking row for an approved dust
 * customer haul. Idempotent on the stable row id, so a retried approve, an Edit
 * Row and an un-approve/re-approve cycle all land on the same row. Returns the
 * row.
 *
 * Autofill, column by column, matching what the tab's own columns are:
 *   date                        ← the timesheet entry, verbatim
 *   start_time, end_time        ← the entry's clock window, or the leg's own
 *                                 slice of it on a split day
 *   company                     ← the customer the driver picked (job_label),
 *                                 or the customer this leg names
 *   company_man, location       ← the approving supervisor, in the modal
 *   state                       ← the location's state, as picking a location
 *                                 does in the tab
 *   vehicle1                    ← the unit off the timesheet, correctable
 *   v1_unit, v1_rate            ← the equipment list / the customer's V1 default
 *   vehicle2                    ← the escort this customer usually gets
 *   v2_unit, v2_rate            ← the equipment list / the customer's V2 default
 *   gallons_ub                  ← the approving supervisor, in the modal
 *
 * Hours are NOT stored: the tab derives Total Time from start and end, so a
 * stored figure would be a second source of truth for the same number. That is
 * also why splitting a day means splitting its clock window — the leg's times
 * are the only place its hours can live. It does mean travel hours logged
 * outside the clock window don't reach this row's vehicle totals; the Truck
 * Tracking row, which bills on hours, is where they land.
 *
 * The office's columns (DUST_TAB_FIELDS: material and the invoice sub-row)
 * belong to the dust office. They stay with the CUSTOMER's haul across
 * re-injection, so correcting an entry can't wipe the invoice number or paid
 * date off a row that was already billed, and moving a slot to another
 * customer can't hand that customer someone else's. `plan` is this slot's
 * line of dustSlotPlan: `carry` is what a slot whose customer changed starts
 * with (that customer's own details off its one earlier haul this day, or
 * nothing, which is blank), and `renamedFrom` is the slot's stored name when
 * that is the arriving customer's old name, so the slot is still its haul.
 */
async function insertDustTrackingLeg(sql, companyCode, entry, fields = {}, flags = {}, index = 1, cache = null, plan = null) {
  const { carry = null, renamedFrom = null } = plan || {};
  const id   = dustRowId(entry.id, index);
  const hhmm = v => String(v || '').slice(0, 5);
  const opts = await dustLegOptions(sql, companyCode, entry, fields, cache);

  // Location is resolved first because the state follows from it, exactly as
  // picking a location in the tab fills the state in. Nobody but the approver
  // knows the pad, so there is nothing to derive it from — absent means blank.
  // An explicit state still wins over the location's, so a one-off job across a
  // state line can be corrected.
  const location = fields.location || '';
  const locHit = location
    ? (opts.locations || []).find(l => String(l.name).toLowerCase() === String(location).toLowerCase())
    : null;
  const state = fields.state !== undefined
    ? fields.state
    : ((locHit && locHit.state) || '');

  // Vehicle 1 is the truck the driver logged on the timesheet. Payroll can
  // correct it in the modal — the Unit box on the driver's form is free text
  // against the TRUCKING office's roster, and dust names its vehicles its own
  // way ("Distributor Truck 4000"), so the two don't always agree.
  const v1 = resolveDustVehicle(
    fields.vehicle1 !== undefined ? fields.vehicle1 : (entry.truck_unit || ''),
    { unit: fields.v1_unit, rate: fields.v1_rate },
    opts, opts.v1_rate,
  );
  // Vehicle 2 is the escort. Nobody enters it on the timesheet — it follows from
  // the customer, which is why it can be filled in without asking.
  const v2 = resolveDustVehicle(
    fields.vehicle2 !== undefined ? fields.vehicle2 : opts.usual_vehicle2,
    { unit: fields.v2_unit, rate: fields.v2_rate },
    opts, opts.v2_rate,
  );

  // A leg's own window, falling back to the whole day's — which is what a single
  // unsplit haul, and every bulk approval, sends. A leg that clears a time keeps
  // it clear: the tab reads a missing end as "no hours yet" rather than as the
  // driver's clock-out, and that is a state a supervisor can deliberately leave
  // a row in while they check what the pad actually took.
  const startTime = fields.start_time !== undefined ? fields.start_time : hhmm(entry.start_time);
  const endTime   = fields.end_time   !== undefined ? fields.end_time   : hhmm(entry.end_time);

  const row = {
    id,
    date:        safeDate(entry.work_date) || '',
    start_time:  startTime,
    end_time:    endTime,
    company:     opts.company || '',
    material:    '',   // the dust office picks it in the tab (DUST_TAB_FIELDS)
    company_man: fields.company_man !== undefined ? fields.company_man : '',
    location,
    state,
    vehicle1:    v1.vehicle, v1_unit: v1.unit, v1_rate: v1.rate,
    vehicle2:    v2.vehicle, v2_unit: v2.unit, v2_rate: v2.rate,
    gallons_ub:  fields.gallons_ub !== undefined ? fields.gallons_ub : '',
    inv_number: '', inv_sent: '', inv_received: '', inv_status: '',
    cm_approval: '', inv_location: '',
  };

  // Carry over whatever the dust office already put on the prior row — but only
  // while it is the same haul. A leg id is positional, so removing the first
  // haul of a two-haul day rewrites the second under the first one's id, and
  // carrying on id alone moved one customer's invoice number, sent/received
  // dates and company-man approval onto another customer's row while deleting
  // the row they actually described. A slot whose customer changed takes that
  // customer's own details instead (`carry`), or starts them clean. A customer
  // renamed in the list since the slot was written is the same customer.
  const [prev] = await sql`
    SELECT * FROM dust_control_entries
    WHERE company_code = ${companyCode} AND id = ${id}
  `;
  const sameCompany = !!prev
    && (dustCustomerKey(prev.company) === dustCustomerKey(row.company)
      || (renamedFrom != null && dustCustomerKey(prev.company) === dustCustomerKey(renamedFrom)));
  const office = (prev && sameCompany) ? dustOfficeFieldsOf(prev) : (carry || null);
  if (office) {
    for (const f of DUST_TAB_FIELDS) {
      const v = office[f];
      if (v !== undefined && v !== null && v !== '') row[f] = v;
    }
  }

  // dust_control_entries' key is the row id alone, across companies. Another
  // company's row under this entry's id is not this company's to write over:
  // the approve fails loudly (its caller rolls the approval back, and payroll
  // can try again) rather than putting this haul into that company's tab and
  // reporting it posted. Checked before the statement below, which also lifts
  // this company's tombstone of the row; the statement's own WHERE covers a
  // row landing in between.
  const heldElsewhere = async () => {
    const held = await sql`
      SELECT 1 FROM dust_control_entries WHERE id = ${id} AND company_code <> ${companyCode} LIMIT 1
    `;
    return Array.isArray(held) && held.length > 0;
  };
  const notPosted = () => new Error(`dust row ${id} is held by another company's Dust Control Tracking, so this haul was not posted`);
  if (await heldElsewhere()) throw notPosted();

  // The insert lifts the row's dust_row tombstone (an un-approve or a sweep
  // wrote it), in the same statement, so a re-approval puts the row back for
  // good (lib/injected-stores.js).
  const written = await sql`
    WITH lift AS (
      DELETE FROM record_tombstones
       WHERE company_code = ${companyCode} AND kind = ${TOMB_KINDS.dustRow}
         AND scope = ${DUST_ROW_SCOPE} AND record_id = ${row.id}
      RETURNING 1
    )
    INSERT INTO dust_control_entries (
      id, company_code,
      date, start_time, end_time,
      company, company_man, location, state,
      vehicle1, v1_unit, v1_rate,
      vehicle2, v2_unit, v2_rate,
      gallons_ub,
      inv_number, inv_sent, inv_received, inv_status,
      cm_approval, inv_location, material,
      updated_at
    ) VALUES (
      ${row.id}, ${companyCode},
      ${safeDate(row.date)}, ${row.start_time || null}, ${row.end_time || null},
      ${row.company || null}, ${row.company_man || null}, ${row.location || null}, ${row.state || null},
      ${row.vehicle1 || null}, ${row.v1_unit || null}, ${truckNum(row.v1_rate)},
      ${row.vehicle2 || null}, ${row.v2_unit || null}, ${truckNum(row.v2_rate)},
      ${truckNum(row.gallons_ub)},
      ${row.inv_number || null}, ${safeDate(row.inv_sent)}, ${safeDate(row.inv_received)}, ${row.inv_status || null},
      ${row.cm_approval || null}, ${row.inv_location || null}, ${row.material || null},
      NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      date         = EXCLUDED.date,
      start_time   = EXCLUDED.start_time,
      end_time     = EXCLUDED.end_time,
      company      = EXCLUDED.company,
      company_man  = EXCLUDED.company_man,
      location     = EXCLUDED.location,
      state        = EXCLUDED.state,
      vehicle1     = EXCLUDED.vehicle1,
      v1_unit      = EXCLUDED.v1_unit,
      v1_rate      = EXCLUDED.v1_rate,
      vehicle2     = EXCLUDED.vehicle2,
      v2_unit      = EXCLUDED.v2_unit,
      v2_rate      = EXCLUDED.v2_rate,
      gallons_ub   = EXCLUDED.gallons_ub,
      -- The material and the six invoice columns belong to the dust office.
      -- While the slot is the same customer's haul an UPDATE has nothing to say
      -- about them, and only the office's own saves change them: writing them
      -- meant re-reading them a moment earlier and echoing them back, and with
      -- no transaction on Neon an invoice number the office typed between that
      -- read and this write was echoed away again. When the slot's CUSTOMER
      -- changed, the stored ones are the customer who left's, so the slot takes
      -- the arriving customer's own (carried from its earlier haul) or blanks.
      -- The test is made here, on the stored row, so it cannot disagree with
      -- what the row held at the moment of the write. Every expression in a
      -- SET reads the row as it was, so "company" above is not yet changed.
      -- A stored name that is the arriving customer's old name (renamed in the
      -- list since; dustSlotPlan) is the same customer: renamedFrom, or NULL,
      -- which nothing equals. A name is read as dustCustomerKey reads it, by
      -- the whitespace String.trim() takes (DUST_NAME_SPACE), not plain btrim.
      material     = CASE WHEN lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(coalesce(EXCLUDED.company, ''), ${DUST_NAME_SPACE}))
                           AND lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(${renamedFrom}::text, ${DUST_NAME_SPACE}))
                          THEN EXCLUDED.material     ELSE dust_control_entries.material     END,
      inv_number   = CASE WHEN lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(coalesce(EXCLUDED.company, ''), ${DUST_NAME_SPACE}))
                           AND lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(${renamedFrom}::text, ${DUST_NAME_SPACE}))
                          THEN EXCLUDED.inv_number   ELSE dust_control_entries.inv_number   END,
      inv_sent     = CASE WHEN lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(coalesce(EXCLUDED.company, ''), ${DUST_NAME_SPACE}))
                           AND lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(${renamedFrom}::text, ${DUST_NAME_SPACE}))
                          THEN EXCLUDED.inv_sent     ELSE dust_control_entries.inv_sent     END,
      inv_received = CASE WHEN lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(coalesce(EXCLUDED.company, ''), ${DUST_NAME_SPACE}))
                           AND lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(${renamedFrom}::text, ${DUST_NAME_SPACE}))
                          THEN EXCLUDED.inv_received ELSE dust_control_entries.inv_received END,
      inv_status   = CASE WHEN lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(coalesce(EXCLUDED.company, ''), ${DUST_NAME_SPACE}))
                           AND lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(${renamedFrom}::text, ${DUST_NAME_SPACE}))
                          THEN EXCLUDED.inv_status   ELSE dust_control_entries.inv_status   END,
      cm_approval  = CASE WHEN lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(coalesce(EXCLUDED.company, ''), ${DUST_NAME_SPACE}))
                           AND lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(${renamedFrom}::text, ${DUST_NAME_SPACE}))
                          THEN EXCLUDED.cm_approval  ELSE dust_control_entries.cm_approval  END,
      inv_location = CASE WHEN lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(coalesce(EXCLUDED.company, ''), ${DUST_NAME_SPACE}))
                           AND lower(btrim(coalesce(dust_control_entries.company, ''), ${DUST_NAME_SPACE})) IS DISTINCT FROM lower(btrim(${renamedFrom}::text, ${DUST_NAME_SPACE}))
                          THEN EXCLUDED.inv_location ELSE dust_control_entries.inv_location END,
      updated_at   = NOW()
    WHERE dust_control_entries.company_code = EXCLUDED.company_code
    RETURNING id
  `;
  if (Array.isArray(written) && !written.length && await heldElsewhere()) throw notPosted();

  // APPROVING is a deliberate statement that this work counts, so it undoes an
  // earlier Intercompany removal rather than being silently overruled by it —
  // the same rule the trucking and EES rows apply, and reachable here for the
  // same reason: the row id is stable across a re-approval.
  //
  // Editing the row is NOT that statement. Nothing was deleted and nothing
  // needs recovering; the row has been billing (or deliberately not) all along.
  // Clearing the suppression here meant that correcting a gallons figure
  // silently un-deleted an entry somebody had removed in Intercompany, and the
  // only sign of it was the money reappearing.
  //
  // A slot whose OCCUPANT changed is the third case, and it is not an editing
  // decision either: removing the first haul of a two-haul day rewrites the
  // second under the first one's id, and a removal recorded in Intercompany
  // against the customer who left would go on suppressing the customer who
  // arrived — work that has never been billed and now never would be.
  if (flags.clearSuppression || (prev && !sameCompany)) {
    try {
      await clearIcSuppression(sql, companyCode, IC_SOURCE_DUST, id);
    } catch (err) {
      console.error('[timesheet-entries] clearing dust IC suppression failed:', err.message);
    }
  }

  // A slot that moved to another customer has just had the customer who left's
  // material and invoice written over. They go into the audit log as an
  // ordinary change (the tab shows "Invoice #: INV-1 → INV-2"), so an invoice
  // already sent for a haul payroll took out is still on record somewhere the
  // office looks. A slot whose stored name was the arriving customer's old name
  // keeps its details, and the change of name is logged all the same, so the
  // office can see which customer the row was written under.
  let changes = null;
  if (prev && dustCustomerKey(prev.company) !== dustCustomerKey(row.company)) {
    const fields = sameCompany ? ['company'] : ['company', ...DUST_TAB_FIELDS];
    const before = { company: prev.company, ...dustOfficeFieldsOf(prev) };
    const after  = { company: row.company };
    for (const f of DUST_TAB_FIELDS) after[f] = row[f];
    changes = {};
    for (const f of fields) {
      const from = String(before[f] == null ? '' : before[f]);
      const to   = String(after[f]  == null ? '' : after[f]);
      if (from !== to) changes[f] = { from, to };
    }
  }

  // Payroll's write shows up in the dust tab's own audit log, tagged like any
  // other tracking edit, so the office can see where a row came from. Non-fatal:
  // the audit table is created lazily by api/dust-rows.js and may not exist yet
  // on a company that has never opened the tab.
  try {
    await sql`
      INSERT INTO dust_control_audit_log
        (company_code, row_id, action, user_id, username, changes, snapshot, source)
      VALUES
        (${companyCode}, ${id}, ${prev ? 'UPDATE' : 'INSERT'},
         null, ${'payroll approval'}, ${changes ? JSON.stringify(changes) : null}::jsonb,
         ${JSON.stringify({ timesheet_entry_id: entry.id, employee: entry.username || '', leg: index })}::jsonb,
         'tracking')
    `;
  } catch (err) {
    console.error('[timesheet-entries] dust audit write failed (non-fatal):', err.message);
  }

  return row;
}

/**
 * Write every leg of an approved dust haul, and take back the legs it no longer
 * has. Returns the rows written, in leg order.
 *
 * The pruning is the half that is easy to miss: a day first approved as three
 * customers and then corrected to two leaves leg 3's row — and leg 3's
 * Intercompany billing entry — behind, invoicing a customer for hauling that,
 * according to the timesheet, never happened. Nothing else would ever remove it:
 * the dust tab refuses to delete payroll's rows, and the read-time sweep only
 * asks whether the ENTRY still routes here, which it does.
 *
 * Legs are written in order and pruned after, so a mid-loop failure leaves the
 * earlier legs in place for the caller's rollback to scrub rather than deleting
 * rows it is about to rewrite.
 */
async function insertDustTrackingRows(sql, companyCode, entry, legs, flags = {}) {
  const list = (Array.isArray(legs) && legs.length) ? legs : [{}];
  const optsCache = new Map();
  const mine = [];
  for (let i = 0; i < list.length; i++) {
    const leg = list[i] || {};
    // The day's legs arrive whole and in order, whichever tab each is headed
    // for, and the index IS the leg's position in the DAY. Both halves number
    // from it, so a haul re-pointed from one tab to the other keeps its place
    // rather than renumbering everything after it. A leg headed for Other
    // Billing or EES Other is skipped here and written by that grid's own
    // injector; the prune below then takes back the tracking row it used to
    // have, along with that row's Intercompany billing entry — otherwise
    // flipping a haul to material would leave the UB invoice line standing
    // beside the new one.
    //
    // Tested POSITIVELY. Skipping only `=== 'ob'` meant this grid claimed every
    // destination that did not exist yet, so adding EES Other would have posted
    // a UB row beside every EES row.
    if (legDest(leg) !== 'dust') continue;
    mine.push({ leg, index: i + 1 });
  }
  // Read before the first write: see dustSlotPlan.
  const plan = await dustSlotPlan(sql, companyCode, entry, mine, optsCache);
  const rows = [];
  for (const { leg, index } of mine) {
    rows.push(await insertDustTrackingLeg(sql, companyCode, entry, leg, flags, index, optsCache, plan.get(index) || null));
  }
  const keep = new Set(rows.map(r => r.id));
  const prior = await sql`
    SELECT id FROM dust_control_entries
    WHERE company_code = ${companyCode} AND id LIKE ${dustRowIdPrefix(entry.id) + '%'}
  `;
  const drop = prior.map(r => String(r.id)).filter(id => id && !keep.has(id));
  // Tombstoned under a resplit that dropped the leg (none on an approve).
  if (drop.length) await deleteDustRows(sql, companyCode, drop, currentTomb());
  return rows;
}

/**
 * Write this entry's dust half as exactly ONE haul, and take back every other
 * haul it had. The name says "row" because it returns one; it is not a way to
 * rewrite one row of a split day and leave the rest alone — there is no such
 * thing, since the legs it does not write are legs the day no longer has.
 *
 * Kept because an unsplit haul is the common case and reads better as one call.
 */
async function insertDustTrackingRow(sql, companyCode, entry, fields = {}, flags = {}) {
  const [row] = await insertDustTrackingRows(sql, companyCode, entry, [fields], flags);
  return row;
}

// ── Dust "Other Billing" injection ────────────────────────────────────────
// The second of the dust office's two billing tabs. Same hauls, same approval,
// different invoice: Dust Control Tracking bills vehicle rates times hours plus
// UB gallons, Other Billing bills quantity times price per unit plus trucking
// hours times a trucking rate. See api/lib/dust-ob-injected.js for why the
// choice belongs to the haul rather than to the entry.

// The three grids a dust haul can post its billing row into:
//
//   'dust'  Dust Control Tracking — UB on a pad, vehicle rates times hours
//   'ob'    Other Billing         — material delivered, qty times price
//   'ees'   EES Other             — the same work, not billed to anybody
//
// Anything else — including absent — means the tracking tab. That is what every
// client predating the toggle sends, and what bulk approve sends, and it is the
// behaviour those callers already had.
//
// Read POSITIVELY by every writer (`=== 'dust'`, `=== 'ob'`, `=== 'ees'`), never
// by excluding the other one: a writer that skipped `=== 'ob'` and wrote
// everything else claimed each new destination as it was added, so the day would
// post an EES row AND the UB row it was moved off.
const LEG_DESTS = ['dust', 'ob', 'ees'];
function legDest(leg) {
  const d = leg && leg.dest;
  return LEG_DESTS.includes(d) ? d : 'dust';
}

// A leg's own hours, from its own clock window. Other Billing STORES trucking
// hours (the tracking tab derives them from start and end instead), so this is
// where the two tabs could disagree about the same haul — it deliberately uses
// the wrap-at-midnight rule dust.html's own calc() applies, so a night haul
// bills the same figure on either grid.
function legHours(start, end) {
  const mins = v => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v || ''));
    if (!m) return null;
    const h = Number(m[1]), mi = Number(m[2]);
    return (h > 23 || mi > 59) ? null : h * 60 + mi;
  };
  const s = mins(start), e = mins(end);
  if (s == null || e == null) return '';
  let d = e - s;
  if (d < 0) d += 1440;              // ran past midnight
  return _r2(d / 60);
}

/**
 * The dust office's own employee roster, for putting a real name on the Driver
 * column of an injected Other Billing row.
 *
 * The tab's Driver cell is a dropdown off this list, so a login name posted
 * verbatim would sit in it as an out-of-list value — selectable, but never
 * matching a filter or a roster the office actually recognises. Same problem,
 * and the same fix, as matchTruckingDriver on the Truck Tracking side.
 *
 * Read the way api/dust-config.js resolves the list: the normalized dropdown
 * rows unioned with the dust_lists blob's copy, because the blob is rewritten
 * whole on every save and holds names a past concurrent-write race dropped from
 * the table. The company's own blob only, never the bare key saved before
 * companies were separated (lib/own-records.js). An unmatched name is returned
 * as it came — a driver missing from the roster is an answer for Manage Lists,
 * not grounds to post a blank.
 */
async function dustRosterNames(sql, companyCode, listName, blobField) {
  const { readOwn } = require('./lib/own-records');
  const [rows, scoped] = await Promise.all([
    sql`SELECT value FROM dropdown_lists
        WHERE company_code = ${companyCode} AND list_name = ${listName}
        ORDER BY sort_order, value`,
    readOwn(sql, companyCode, 'dust_lists'),
  ]);
  // The main workspace on a preview is shown the old record (readThrough):
  // its own roster, used as on production.
  const blob = (scoped[0]?.value && typeof scoped[0].value === 'object') ? scoped[0].value
             : null;
  const out  = rows.map(r => String(r.value || '')).filter(Boolean);
  const seen = new Set(out);
  const extra = (blob && Array.isArray(blob[blobField])) ? blob[blobField] : [];
  for (const v of extra) {
    const name = String(v == null ? '' : v);
    if (name && !seen.has(name)) { seen.add(name); out.push(name); }
  }
  return out;
}

async function matchDustEmployee(sql, companyCode, name) {
  const n = (name || '').trim();
  if (!n) return name || '';
  const names = await dustRosterNames(sql, companyCode, 'dust_employees', 'employees');
  const hit = matchRosterEmployee(names.map(v => ({ name: v })), name);
  return hit ? hit.name : (name || '');
}

/**
 * Build ONE leg's Other Billing row. Pure apart from the customer lookup it is
 * handed — the blob write is done once for the whole day by insertObRows.
 *
 * Autofill, column by column, against what the tab's own columns are:
 *   date                  ← the timesheet entry, verbatim
 *   driver                ← the employee, matched to the dust roster
 *   truck_number          ← the unit off the timesheet, resolved to the
 *                           equipment list's unit NUMBER (which is what the
 *                           tab's Truck # dropdown holds), correctable in the
 *                           modal like the tracking row's vehicle
 *   trailer_number        ← the approving supervisor, in the modal
 *   customer              ← the customer the driver picked, or the one this leg
 *                           names
 *   destination           ← the approving supervisor (the tab calls the pad a
 *                           destination; the tracking tab calls it a location)
 *   state                 ← the destination's state, as picking one does in the
 *                           tab
 *   material, gallons_bags, mu, price_per_unit, trucking_rate
 *                         ← the approving supervisor, in the modal
 *   trucking_hrs          ← the leg's own clock window
 *   comments              ← the driver's notes, then the office's
 *
 * start_time / end_time are stored alongside, though the grid has no such
 * columns and never shows them: they are the only record of the window this
 * leg billed, and without them re-opening Edit Row could not put a material
 * haul back on screen as the haul it was. The tab renders by column name and
 * the audit diffs a fixed field list, so both ignore them.
 *
 * truck_name is kept the same way and for the same reason: it is the truck as
 * the approver named it, before it was resolved to a unit number, so Edit Row
 * re-opens on exactly that answer — a truck cleared on purpose included. The
 * unit number alone cannot say which: a blank truck_number is a deliberate
 * clear on a row that carries truck_name, and on one that predates it may be
 * the blank this function used to post for a truck with no unit number (see
 * obSplitForEntry).
 */
function buildObRow(entry, fields, index, opts, driver) {
  const hhmm = v => String(v || '').slice(0, 5);
  const startTime = fields.start_time !== undefined ? fields.start_time : hhmm(entry.start_time);
  const endTime   = fields.end_time   !== undefined ? fields.end_time   : hhmm(entry.end_time);

  // The destination carries the state with it, exactly as picking one in the
  // tab does. An explicit state still wins, so a one-off across a state line
  // can be corrected.
  const destination = fields.location || '';
  const locHit = destination
    ? (opts.locations || []).find(l => String(l.name).toLowerCase() === String(destination).toLowerCase())
    : null;
  const state = fields.state !== undefined ? fields.state : ((locHit && locHit.state) || '');

  // The truck. Named the way dust names its vehicles in the modal, stored the
  // way the tab's dropdown holds it — by unit number — with the typed value
  // kept when there is no number to store, so the truck always reads back.
  //
  // "No number" includes a name that IS on the equipment list but has no unit
  // number filled in. The tab's own import adds vehicles that way (a name off
  // an imported row, unit left blank), and resolving to that blank posted every
  // haul in the truck with an empty Truck # — the approver named the truck and
  // the grid showed "—". A truck with a name and no number is still a truck.
  const truckName = fields.vehicle1 !== undefined ? fields.vehicle1 : (entry.truck_unit || '');
  const eq = truckName
    ? (opts.equipment || []).find(e => String(e.name).toLowerCase() === String(truckName).toLowerCase())
    : null;
  const eqUnit = eq ? (safeStr(eq.unit_number, 100) || '') : '';
  const truckNumber = eqUnit || (safeStr(truckName, 100) || '');

  const pick = (key) => fields[key] !== undefined ? fields[key] : '';

  return {
    id:             obRowId(entry.id, index),
    date:           safeDate(entry.work_date) || '',
    inv_number:     '',
    driver:         driver || '',
    truck_number:   truckNumber,
    trailer_number: pick('trailer_number'),
    customer:       opts.company || '',
    destination,
    state,
    material:       pick('material'),
    gallons_bags:   pick('gallons_bags'),
    mu:             pick('mu'),
    price_per_unit: pick('price_per_unit'),
    trucking_hrs:   legHours(startTime, endTime),
    trucking_rate:  pick('trucking_rate'),
    comments:       entry.notes || '',
    start_time:     startTime,
    end_time:       endTime,
    truck_name:     safeStr(truckName, 200) || '',
  };
}

/**
 * Write every leg of an approved haul that is headed for Other Billing, and
 * take back the legs it no longer has. Returns the rows written, in leg order.
 *
 * Takes the WHOLE day's legs, like insertDustTrackingRows, and skips the ones
 * bound for the tracking tab — the index is the leg's place in the day, so the
 * two halves can be written independently and still describe one split.
 *
 * The pruning matters as much as the writing: a haul re-pointed from material
 * back to UB, or a day corrected from three deliveries to two, would otherwise
 * leave a row here invoicing work the timesheet no longer describes. Nothing
 * else would ever remove it — the tab refuses to delete payroll's rows, and the
 * read-time sweep only asks whether the ENTRY still routes here, which it does.
 *
 * One blob read-modify-write for the whole day rather than one per leg, and the
 * rows this entry already had are dropped in the same write that appends their
 * replacements, so a six-leg day cannot leave a half-written list behind.
 */
async function insertObRows(sql, companyCode, entry, legs, flags = {}) {
  const list = (Array.isArray(legs) && legs.length) ? legs : [{}];
  const mine = [];
  for (let i = 0; i < list.length; i++) {
    if (legDest(list[i] || {}) === 'ob') mine.push({ index: i + 1, fields: list[i] || {} });
  }

  const prefix = obRowIdPrefix(entry.id);
  const isMine = r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix);
  // Built again from each fresh read of the blob (injectBlob), so an office
  // save that landed in between is kept and the office's columns are carried
  // from the rows as stored at the write; the roster and the customer lookups
  // are asked once.
  const optsCache = new Map();
  let driver;
  let prior = new Map();
  let rows = [];
  const done = await injectBlob(sql, companyCode, OB_BLOB_KEY, async arr => {
    prior = new Map(arr.filter(isMine).map(r => [String(r.id), r]));

    // Nothing here now and nothing here before: the common case for a UB-only
    // day, and it must not rewrite the blob (that would race the tab's own save
    // for no reason at all).
    if (!mine.length && !prior.size) return { write: false };

    rows = [];
    if (mine.length) {
      // Legs on the same customer get the same answer, so the five queries behind
      // "what does this customer imply" are asked once per distinct customer
      // rather than once per leg — the same cache insertDustTrackingRows keeps.
      if (driver === undefined) driver = await matchDustEmployee(sql, companyCode, entry.username);
      for (const { index, fields } of mine) {
        const key = String(fields.company || '').trim().toLowerCase();
        let opts;
        if (optsCache.has(key)) opts = optsCache.get(key);
        else {
          opts = await dustOptionsForEntry(sql, companyCode, entry, fields.company);
          optsCache.set(key, opts);
        }
        const row = buildObRow(entry, fields, index, opts, driver);
        // Carry over what the dust office already put on the prior row — but only
        // while it is the same haul. A leg id is positional, so removing the
        // first delivery of a two-delivery day rewrites the second under the
        // first one's id, and carrying on id alone would move one customer's
        // invoice number and note onto another customer's row. A slot whose
        // customer changed starts clean. Same rule, same reason, as the tracking
        // side's sameCompany test.
        const prev = prior.get(row.id);
        const same = prev
          && String(prev.customer || '').trim().toLowerCase() === String(row.customer || '').trim().toLowerCase();
        if (prev && same) {
          for (const f of OB_TAB_FIELDS) {
            if (prev[f] !== undefined && prev[f] !== null && prev[f] !== '') row[f] = prev[f];
          }
          // Payroll stays the primary source of the trucking rate: an override the
          // office typed in the tab stands only until payroll changes the rate.
          // Edit Row sends the rate its box showed, so a box the approver changed
          // — to anything, payroll's own original figure included — outranks the
          // office's. See "The manual trucking rate override" in
          // api/lib/dust-ob-injected.js.
          if (obTruckingRateOverrideOutranked(prev, row.trucking_rate, fields.trucking_rate_shown)) {
            delete row[OB_TRK_RATE_OVERRIDE];
          }
        }
        // The backup price and trucking rate the office typed in the tab are
        // among those carried fields, so settle price_per_unit and trucking_rate
        // from them before the row is stored — the second of the two writers named
        // in "The manual price override" (api/lib/dust-ob-injected.js). Without
        // this a re-approval would write payroll's figure into the columns
        // everything prices a delivery off while the override sat beside them
        // doing nothing, and a delivery the office had already invoiced would
        // silently change price because an unrelated correction was made
        // upstream. Run on every row, not just the carried ones: it is idempotent,
        // and it is what drops an override the approver has now adopted.
        applyObOverrides(row);
        rows.push(row);
      }
    }

    // Rewrite this entry's rows in one pass: everything that is not ours is kept
    // exactly where it was, and ours are appended in leg order.
    const next = arr.filter(r => !isMine(r)).concat(rows.map(stampInjected));
    // A leg a resplit dropped is tombstoned in the same write (none on an approve).
    const written = new Set(rows.map(r => String(r.id)));
    return { value: next, lifts: rows.map(r => r.id), tombs: droppedTombs(arr.filter(r => isMine(r) && !written.has(String(r.id)))) };
  });
  if (!done.landed) return [];
  const keep = new Set(rows.map(r => r.id));

  // Rows this entry used to have and no longer does — a leg removed, or one
  // re-pointed at the tracking tab. The blob write above has already dropped
  // them; this is what pulls the Intercompany billing entry that outlived each,
  // which is the half that makes the removal stick.
  const dropped = [...prior.keys()].filter(id => !keep.has(id));
  if (dropped.length) {
    try {
      await removeIcBillingEntries(sql, companyCode, IC_SOURCE_OB, dropped, currentTomb());
    } catch (err) {
      console.error('[timesheet-entries] removing OB IC billing entries failed:', err.message);
    }
  }

  // Approving is a deliberate statement that this work counts, so it undoes an
  // Intercompany removal recorded against the row rather than being silently
  // overruled by it — the same thing the EES injection does, and for the same
  // reason: the id is stable across re-approval, so without this a row removed
  // once in Intercompany would stay suppressed forever.
  if (flags.clearSuppression) {
    for (const row of rows) {
      try {
        await clearIcSuppression(sql, companyCode, IC_SOURCE_OB, row.id);
      } catch (err) {
        console.error('[timesheet-entries] clearing OB IC suppression failed:', err.message);
      }
    }
  }
  return rows;
}

/**
 * Remove every Other Billing row injected from this entry, along with the
 * Intercompany billing entries they created. Returns the count removed.
 */
async function removeObRows(sql, companyCode, entry, tomb = currentTomb()) {
  const prefix = obRowIdPrefix(entry.id);
  const arr    = await readBlobArray(sql, companyCode, OB_BLOB_KEY);
  const ids    = arr
    .filter(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix))
    .map(r => String(r.id));
  if (!ids.length) return 0;
  await deleteObRows(sql, companyCode, ids, tomb);
  return ids.length;
}

// True when an approved dust entry still has an injected Other Billing row.
// Used by the PUT guard to force un-approve-before-edit, the same rule quarry,
// trucking, EES and dust tracking apply — the row shows the entry's date, its
// customer and the hours off its clock window, so editing the entry underneath
// it would leave the invoice disagreeing with the timesheet.
async function obHasInjectedRow(sql, companyCode, entry) {
  const prefix = obRowIdPrefix(entry.id);
  const arr    = await readBlobArray(sql, companyCode, OB_BLOB_KEY);
  return arr.some(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix));
}

/**
 * Every injected Other Billing row for an entry, tagged with the leg of the day
 * it describes, so the payroll modal can put a material haul back on screen as
 * the haul it was.
 *
 * `leg` is what makes the two halves reassemble: a day whose middle haul was
 * material answers with legs 1 and 3 from dustSplitForEntry and leg 2 from
 * here, and the modal slots each into its own place. Without it the modal would
 * pack them tight and re-save the day with its hauls in the wrong order — under
 * the wrong customers, at the wrong rates.
 */
async function obSplitForEntry(sql, companyCode, entry) {
  const prefix = obRowIdPrefix(entry.id);
  const arr    = await readBlobArray(sql, companyCode, OB_BLOB_KEY);
  const n = v => (v == null || v === '' || !Number.isFinite(Number(v))) ? '' : String(Number(v));
  const hhmm = v => String(v || '').slice(0, 5);
  const rows = arr
    .filter(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix))
    .map(r => ({ r, leg: obRowIndexFromId(r.id) }))
    // An id carrying our prefix but naming no leg is not a haul this day has.
    // Handing it to the modal would open the day with a haul the timesheet
    // never described, and saving would then mint it as a real invoice line.
    .filter(x => x.leg != null)
    .sort((a, b) => a.leg - b.leg)
    .map(({ r, leg }) => ({
      leg,
      id:             r.id,
      dest:           'ob',
      company:        r.customer       || '',
      location:       r.destination    || '',
      state:          r.state          || '',
      start_time:     hhmm(r.start_time),
      end_time:       hhmm(r.end_time),
      // The truck as the approver named it (truck_name, see buildObRow), so a
      // truck cleared on purpose re-opens cleared rather than being suggested
      // back at them — the rule haulLegFromDustRow in payroll.html states for
      // every posted answer.
      //
      // A row that predates truck_name has only the unit number. When that is
      // blank too it re-opens on the timesheet's truck, so saving Edit Row
      // repairs it: buildObRow used to post a blank Truck # for a truck whose
      // equipment entry had no unit number, and those rows would otherwise
      // re-open blank and save blank again. Such a row cannot be told from a
      // truck cleared on purpose before truck_name existed; the repair wins,
      // and the box shows the truck before anything is saved.
      vehicle1: Object.prototype.hasOwnProperty.call(r, 'truck_name')
        ? String(r.truck_name == null ? '' : r.truck_name)
        : (r.truck_number || (entry && entry.truck_unit) || ''),
      trailer_number: r.trailer_number || '',
      material:       r.material       || '',
      gallons_bags:   n(r.gallons_bags),
      mu:             r.mu             || '',
      price_per_unit: n(r.price_per_unit),
      trucking_rate:  n(r.trucking_rate),
    }));
  return { rows };
}

/**
 * Every injected EES Other row for a CUSTOMER haul, tagged with the leg of the
 * day it describes, so the payroll modal can put a non-billable haul back on
 * screen as the haul it was.
 *
 * The third answer to the same question dustSplitForEntry and obSplitForEntry
 * answer, and reassembled by `leg` for the same reason: a day whose middle haul
 * billed nobody answers with legs 1 and 3 from the grids that do bill and leg 2
 * from here, and the modal slots each into its own place. Without it the modal
 * would pack them tight and re-save the day with its hauls in the wrong order.
 *
 * Only ever called for an entry that is a dust customer haul, so every "tse-"
 * row it can see is one of these — an entry on a standing EES activity is a
 * different gate and never reaches the modal this feeds.
 */
async function eesSplitForEntry(sql, companyCode, entry) {
  const prefix = eesOtherRowIdPrefix(entry.id);
  const arr    = await readBlobArray(sql, companyCode, DUST_EES_OTHER_BLOB);
  const hhmm   = v => String(v || '').slice(0, 5);
  const rows = arr
    .filter(r => r && typeof r === 'object' && String(r.id || '').startsWith(prefix))
    .map(r => ({ r, leg: eesOtherRowIndexFromId(r.id) }))
    // An id carrying our prefix but naming no leg is not a haul this day has —
    // same rule as the other two grids, and the same reason: the modal saves
    // whatever it is shown.
    .filter(x => x.leg != null)
    .sort((a, b) => a.leg - b.leg)
    .map(({ r, leg }) => ({
      leg,
      id:         r.id,
      dest:       'ees',
      company:    r.customer || '',
      location:   r.location || '',
      start_time: hhmm(r.actual_start),
      end_time:   hhmm(r.actual_end),
      vehicle1:   r.unit     || '',
    }));
  return { rows };
}

/**
 * Remove every Dust Control Tracking row injected from this entry, along with
 * the Intercompany billing entries they created. Returns the count removed.
 */
async function removeDustTrackingRows(sql, companyCode, entry, tomb = currentTomb()) {
  const prefix = dustRowIdPrefix(entry.id);
  const rows = await sql`
    SELECT id FROM dust_control_entries
    WHERE company_code = ${companyCode} AND id LIKE ${prefix + '%'}
  `;
  const ids = rows.map(r => String(r.id)).filter(Boolean);
  if (!ids.length) return 0;
  await deleteDustRows(sql, companyCode, ids, tomb);
  return ids.length;
}

// True when an approved dust entry still has its injected Dust Control Tracking
// row. Used by the PUT guard to force un-approve-before-edit, the same rule
// quarry, trucking and EES apply.
async function dustHasInjectedRow(sql, companyCode, entry) {
  const prefix = dustRowIdPrefix(entry.id);
  const [hit] = await sql`
    SELECT 1 AS found FROM dust_control_entries
    WHERE company_code = ${companyCode} AND id LIKE ${prefix + '%'}
    LIMIT 1
  `;
  return !!hit;
}

// Every injected Dust Control Tracking row for an entry, in leg order, so the
// payroll modal can pre-fill every box of every leg when re-editing an approved
// haul (mirrors the GET action=split contract quarry and trucking use).
//
// `row` is the first leg, kept alongside `rows` so a payroll page still cached
// from before days could be split pre-fills its single set of boxes instead of
// opening blank — and blank, on a re-edit, saves as a wipe.
async function dustSplitForEntry(sql, companyCode, entry) {
  const found = await sql`
    SELECT * FROM dust_control_entries
    WHERE company_code = ${companyCode} AND id LIKE ${dustRowIdPrefix(entry.id) + '%'}
  `;
  // NUMERIC(10,4) comes back from the driver as "130.0000". The modal puts these
  // straight into number inputs, where the trailing zeros are what the approver
  // sees and then re-saves, so trim them back to the figure that was entered.
  const n = v => (v == null || v === '' || !Number.isFinite(Number(v))) ? '' : String(Number(v));
  const hhmm = v => String(v || '').slice(0, 5);
  const rows = found
    // By leg, not by id text: "tsd-9-row" and "tsd-9-2" don't sort into leg
    // order as strings, and the tab shows them in the order they are given.
    .map(r => ({ r, leg: dustRowIndexFromId(r.id) }))
    // An id that names no leg is not a haul this day has: a Date.now()-stamped
    // leftover, or a row a failed prune left behind. Handing it to the modal
    // would open the day with a haul the timesheet never described, and saving
    // would then mint it as a real invoice line. Left out, it is pruned by the
    // next save like any other row this split no longer has.
    .filter(x => x.leg != null)
    .sort((a, b) => a.leg - b.leg)
    .map(({ r, leg }) => ({
      // The leg of the DAY this row describes, and the tab it describes it in.
      // A day can now split across both dust tabs, so position in this list is
      // no longer position in the day: a middle haul billed as material answers
      // from obSplitForEntry instead, and the modal reassembles the two by leg.
      // Additive — a payroll page cached from before the toggle ignores both
      // and reads the list positionally, which is still right for every day it
      // could itself have created.
      leg,
      dest:        'dust',
      id:          r.id,
      company:     r.company     || '',
      company_man: r.company_man || '',
      location:    r.location    || '',
      state:       r.state       || '',
      start_time:  hhmm(r.start_time),
      end_time:    hhmm(r.end_time),
      vehicle1:    r.vehicle1    || '',
      v1_unit:     r.v1_unit     || '',
      v1_rate:     n(r.v1_rate),
      vehicle2:    r.vehicle2    || '',
      v2_unit:     r.v2_unit     || '',
      v2_rate:     n(r.v2_rate),
      gallons_ub:  n(r.gallons_ub),
    }));
  return { rows, row: rows[0] || null };
}

// ── The split, as the man who filed the day reads it back ─────────────────
// timesheet.html shows a day the way it was filed: one card, the job he
// picked, his clock, his hours. Payroll can then split that day at approval —
// across hauls and customers, across the dust office's three grids, or partly
// onto another division's job — and none of that reached the card. A driver
// whose afternoon was billed to another customer's Other Billing had no way to
// see it, and his card read as if nothing had moved.
//
// So the card is told, off the rows the approval actually posted: the same rows
// Edit Row reopens on (dustSplitForEntry, obSplitForEntry, eesSplitForEntry,
// truckingSplitForEntry), so the card and payroll's modal cannot describe one
// day two ways. A turf / paving / Kiewit day reads its accepted split instead —
// proposed_split once coded_source says the approver wrote it, which approve
// and resplit both do. Its hours and destinations are what the posted
// daily_tracking rows carry, and they stay that way: the tracker may re-code
// those rows but refuses to move their hours (see daily-rows.js).
//
// Deliberately thin: who or what the hours went to, which grid, the clock
// window, the hours. No rate, no haul fee, no price, no gallons and no cost
// code — ?action=split is payroll-only because those rows carry the customer's
// money, and the list strips cost codes from anyone who cannot code. This goes
// to the employee, so it is built from labels, clocks and hours alone.

// The entry a timesheet-injected row came from: "tsd-901-row", "tso-901-2",
// "tse-901-row" and "tst-901-3" all came from 901.
function injectedRowEntryId(rowId) {
  const m = /^ts[deot]-(\d+)-/.exec(String(rowId || ''));
  return m ? m[1] : null;
}

/**
 * The rows of one blob grid injected from any of `entryIds`, filtered in the
 * database. The blob is the whole company's grid and one employee's page needs
 * a handful of its rows, so this never pulls the array across to sift it here.
 * `tag` is the four-character id prefix the grid's injector stamps.
 */
async function injectedBlobRowsFor(sql, companyCode, blobKey, tag, entryIds) {
  if (!entryIds.length) return [];
  const rows = await sql`
    SELECT elem AS row
      FROM app_data,
           jsonb_array_elements(CASE WHEN jsonb_typeof(value) = 'array'
                                     THEN value ELSE '[]'::jsonb END) AS elem
     WHERE key = ${`${companyCode}:${blobKey}`}
       AND jsonb_typeof(elem) = 'object'
       AND left(elem->>'id', 4) = ${tag}
       AND split_part(elem->>'id', '-', 2) = ANY(${entryIds})
  `;
  return rows.map(r => r && r.row).filter(r => r && typeof r === 'object');
}

function rowsByInjectedEntry(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const id = injectedRowEntryId(r && r.id);
    if (id == null) continue;
    if (!by.has(id)) by.set(id, []);
    by.get(id).push(r);
  }
  return by;
}

const _splitHhmm = v => String(v == null ? '' : v).slice(0, 5);
const _splitHours = v =>
  (v == null || String(v).trim() === '' || !Number.isFinite(Number(v))) ? null : _r2(Number(v));
const _sameName = (a, b) =>
  String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();

/**
 * A dust customer haul's pieces, one per haul in the day's order, from the
 * three grids a haul can post to. Hours are the haul's own clock window, which
 * is what each of those grids bills (see legHours) — so on a split day they add
 * up to the clock, not to the lunch-deducted figure on the card.
 */
function dustHaulPieces(dustRows, obRows, eesRows) {
  const legs = [];
  const add = (grid, leg, label, start, end) => {
    // An id carrying the prefix but naming no leg is no haul of this day — the
    // rule Edit Row's readers apply, and for the same reason.
    if (leg == null) return;
    legs.push({ leg, grid, label, start, end });
  };
  for (const r of dustRows || []) add('dust', dustRowIndexFromId(r.id), r.company, _splitHhmm(r.start_time), _splitHhmm(r.end_time));
  for (const r of obRows || [])   add('ob', obRowIndexFromId(r.id), r.customer, _splitHhmm(r.start_time), _splitHhmm(r.end_time));
  for (const r of eesRows || [])  add('ees', eesOtherRowIndexFromId(r.id), r.customer, _splitHhmm(r.actual_start), _splitHhmm(r.actual_end));
  legs.sort((a, b) => (a.leg - b.leg) || (LEG_DESTS.indexOf(a.grid) - LEG_DESTS.indexOf(b.grid)));
  return legs.map(l => ({
    division: 'dust',
    grid:     l.grid,
    label:    String(l.label == null ? '' : l.label),
    start:    l.start,
    end:      l.end,
    hours:    _splitHours(legHours(l.start, l.end)),
  }));
}

/**
 * A trucking day's pieces, one per Truck Tracking row in leg order. Hours are
 * the row's own total_hours: on a split day the lunch comes off the hauls and
 * the travel rides on the first (see insertTruckingRows), so these are the
 * figures that add up to his day.
 */
function truckHaulPieces(rows) {
  return (rows || [])
    .map(r => ({ r, leg: truckRowLegIndex(r.id) }))
    .sort((a, b) => a.leg - b.leg)
    .map(({ r }) => ({
      division: 'trucking',
      label:    String(r.customer == null ? '' : r.customer),
      start:    _splitHhmm(r.actual_start),
      end:      _splitHhmm(r.actual_end),
      hours:    _splitHours(r.total_hours),
    }));
}

/**
 * A turf / paving / Kiewit day's pieces, from the split the approver accepted:
 * his labour hours per job, cost codes folded away. Rows on the same job sum to
 * one piece; a row sent to a blob tab — a haul, a pad, a quarry row — is its own
 * piece, exactly as it posted. Null when no accepted split is on the entry.
 */
function jobSplitPieces(entry) {
  if (!entry || entry.coded_source !== 'approve' || !Array.isArray(entry.proposed_split)) return null;
  const pieces = [];
  const byJob  = new Map();
  for (const row of entry.proposed_split) {
    if (!row || typeof row !== 'object') continue;
    // Labour only. A row carrying equipment hours alone is the machine's time,
    // not his, and the labour column is the one validateSplit makes add up to
    // the day he is paid for.
    const hours = _r2(Number(row.labor_hours) || 0);
    if (!(hours > 0)) continue;
    const dest = splitDestOf(entry, row);
    if (dest.home || AUTO_INJECT_DIVISIONS.includes(dest.division)) {
      const key = `${dest.division}::${dest.job_id}`;
      let p = byJob.get(key);
      if (!p) {
        p = { division: dest.division, label: String(dest.job_label == null ? '' : dest.job_label), hours: 0 };
        byJob.set(key, p);
        pieces.push(p);
      }
      p.hours = _r2(p.hours + hours);
    } else {
      const x = (dest.extras && typeof dest.extras === 'object') ? dest.extras : {};
      pieces.push({
        division: dest.division,
        ...(dest.division === 'dust' ? { grid: legDest(x) } : null),
        label:    String(dest.job_label == null ? '' : dest.job_label),
        start:    _splitHhmm(x.start_time),
        end:      _splitHhmm(x.end_time),
        hours,
      });
    }
  }
  return pieces;
}

/**
 * Put `payroll_split` on each of `entries` that payroll split: an array of
 * { division, grid?, label, start?, end?, hours } pieces in the day's order.
 * Left off a day that posted exactly as it was filed — one piece, on the job or
 * customer he picked — because that card already tells the truth.
 *
 * Every read is batched across the list: one query per grid, however many days
 * are on the page.
 */
async function attachPayrollSplit(sql, companyCode, entries) {
  const approved = (entries || []).filter(e => e && e.status === 'approved' && e.entry_type === 'daily');
  if (!approved.length) return entries;
  const dustIds  = approved.filter(e => needsDustTrackingRow(e)).map(e => String(e.id));
  const truckIds = approved.filter(e => e.division === 'trucking').map(e => String(e.id));

  const [dustRows, obRows, eesRows, truckRows] = await Promise.all([
    dustIds.length ? sql`
      SELECT id, company, start_time, end_time FROM dust_control_entries
       WHERE company_code = ${companyCode}
         AND left(id, 4) = 'tsd-'
         AND split_part(id, '-', 2) = ANY(${dustIds})
    ` : [],
    injectedBlobRowsFor(sql, companyCode, OB_BLOB_KEY, 'tso-', dustIds),
    injectedBlobRowsFor(sql, companyCode, DUST_EES_OTHER_BLOB, 'tse-', dustIds),
    injectedBlobRowsFor(sql, companyCode, TRUCK_DIVISION_BLOB, 'tst-', truckIds),
  ]);
  const dustBy  = rowsByInjectedEntry(dustRows);
  const obBy    = rowsByInjectedEntry(obRows);
  const eesBy   = rowsByInjectedEntry(eesRows);
  const truckBy = rowsByInjectedEntry(truckRows);

  const found = [];
  for (const e of approved) {
    const id = String(e.id);
    let pieces = null;
    if (needsDustTrackingRow(e))                         pieces = dustHaulPieces(dustBy.get(id), obBy.get(id), eesBy.get(id));
    else if (e.division === 'trucking')                  pieces = truckHaulPieces(truckBy.get(id));
    else if (AUTO_INJECT_DIVISIONS.includes(e.division)) pieces = jobSplitPieces(e);
    if (pieces && pieces.length) found.push({ e, pieces });
  }

  // A dust row names its customer as dust_companies spells it when the row is
  // posted (dustOptionsForEntry), not as the timesheet did when he filed. So a
  // customer renamed in between would make an untouched day read as one payroll
  // moved. Asked only about the one-haul days whose names disagree — almost
  // never — so the ordinary page costs no extra query.
  const renamed = found.filter(({ e, pieces }) =>
    needsDustTrackingRow(e) && pieces.length === 1 && !_sameName(pieces[0].label, e.job_label));
  const nowCalled = new Map();
  if (renamed.length) {
    const ids = [...new Set(renamed.map(({ e }) => String(e.job_id)))];
    const rows = await sql`
      SELECT id, name FROM dust_companies
       WHERE company_code = ${companyCode} AND id = ANY(${ids})
    `;
    for (const r of rows) nowCalled.set(String(r.id), r.name);
  }

  for (const { e, pieces } of found) {
    // One piece, on his own division, under the customer or job he filed — by
    // its name then or its name now — is the day as filed. The card says so.
    const asFiled = pieces.length === 1 && pieces[0].division === e.division
      && (_sameName(pieces[0].label, e.job_label)
          || (nowCalled.has(String(e.job_id)) && _sameName(pieces[0].label, nowCalled.get(String(e.job_id)))));
    if (asFiled) continue;
    e.payroll_split = pieces;
  }
  return entries;
}

/**
 * The dust customers a split leg can be pointed at, each with the men, pads and
 * default rates that customer's own rows are filled from.
 *
 * Sent whole, once, with the modal's pre-fill: a supervisor splitting a day is
 * choosing between customers, and a round trip per pick would leave the pad and
 * rate boxes empty for as long as it took to answer. Three queries rather than
 * three per customer — the personnel and location tables are small and are
 * grouped here.
 */
async function dustCompanyDirectory(sql, companyCode) {
  const [companies, men, locations] = await Promise.all([
    sql`SELECT id, name, v1_rate, v2_rate FROM dust_companies
        WHERE company_code = ${companyCode} ORDER BY name`,
    sql`SELECT p.dust_company_id, p.name FROM dust_company_personnel p
        JOIN dust_companies c ON c.id = p.dust_company_id
        WHERE c.company_code = ${companyCode} ORDER BY p.sort_order, p.name`,
    sql`SELECT l.dust_company_id, l.name, l.state FROM dust_company_locations l
        JOIN dust_companies c ON c.id = l.dust_company_id
        WHERE c.company_code = ${companyCode} ORDER BY l.sort_order, l.name`,
  ]);
  const byId = new Map(companies.map(c => [String(c.id), {
    id:        String(c.id),
    name:      c.name || '',
    v1_rate:   c.v1_rate != null ? Number(c.v1_rate) : null,
    v2_rate:   c.v2_rate != null ? Number(c.v2_rate) : null,
    men:       [],
    locations: [],
  }]));
  for (const m of men) {
    const co = byId.get(String(m.dust_company_id));
    if (co && m.name) co.men.push(m.name);
  }
  for (const l of locations) {
    const co = byId.get(String(l.dust_company_id));
    if (co && l.name) co.locations.push({ name: l.name, state: l.state || '' });
  }
  return [...byId.values()].filter(c => c.name);
}

/**
 * How many cost-tracking rows an approved entry has already posted.
 *
 * Approval injects rows derived from the entry's hours — the daily_tracking
 * split, a Truck Tracking row, a quarry row, a dust EES row — and every one of
 * them stores an ABSOLUTE figure copied at approval time. Change the entry's
 * hours underneath them and the tabs keep charging the old number, with nothing
 * on screen saying the two disagree.
 *
 * Asked of every approved entry, not only of the division that normally posts
 * to each tab: the division override means a turf day's cost can have been sent
 * anywhere. The cheap count runs first and the five prefixed lookups only when
 * it finds nothing, which is the common case — awaited unconditionally they
 * were five needless round-trips on the way to a 409 the first count had
 * already decided.
 */
async function injectedRowCount(sql, companyCode, entry) {
  const [{ cnt }] = await sql`
    SELECT COUNT(*)::int AS cnt FROM daily_tracking
    WHERE timesheet_entry_id = ${entry.id} AND company_code = ${companyCode}
  `;
  if (cnt > 0) return cnt;
  const elsewhere = await Promise.all([
    quarryHasInjectedRow(sql, companyCode, entry),
    truckingHasInjectedRow(sql, companyCode, entry),
    dustHasInjectedRow(sql, companyCode, entry),
    obHasInjectedRow(sql, companyCode, entry),
    eesOtherHasInjectedRow(sql, companyCode, entry),
  ]);
  return elsewhere.filter(Boolean).length;
}

/**
 * One break, one row.
 *
 * A split day's lunch is deducted once, from whichever job the break fell in,
 * and the form picks that job. Nothing here ever enforced it. While the rule
 * was "always the first block" that did not matter — the client could only
 * ever set the flag in one place — but the block is now chosen from the day's
 * clocks, and a stale form, a retried save or an approver correcting one row
 * of a group can all put the flag on a second row. Two rows each half an hour
 * short is an hour off a man's day, with every row looking individually
 * plausible and nothing on screen saying the day stopped adding up.
 *
 * So the last write wins and the rest are put back: whenever a daily entry in
 * a split group is stored carrying the break, every sibling still claiming it
 * gives it up and has its hours recomputed from its own punches.
 *
 * Recomputed rather than incremented — adding 0.5 back to a stored figure
 * trusts that the figure was deducted exactly once, which is the very thing
 * this exists because it cannot assume. The punches are the record.
 *
 * Returns the siblings it corrected, each { row, was: its updated_at before },
 * so the write that moved the break can tell the page which of the day's other
 * rows it changed (releasedOf): a form that sends expectUpdatedAt keeps
 * saving those rows after its own write touched them.
 */
async function releaseSiblingLunch(sql, companyCode, payload, holder, canApprove) {
  if (!holder || holder.entry_type !== 'daily') return [];
  if (!holder.split_group_id || holder.lunch_break !== true) return [];

  const others = await sql`
    SELECT * FROM timesheet_entries
     WHERE company_code   = ${companyCode}
       AND split_group_id = ${holder.split_group_id}
       AND entry_type     = 'daily'
       -- A split group is ONE worker's day broken across jobs, so this costs
       -- nothing to require — and without it the group id is an unguarded
       -- key to somebody else's hours. The id is minted client-side and is
       -- now handed out by ?scope=crew, so a caller who can create a draft
       -- could carry another employee's group id on it and have this sweep
       -- rewrite lunch_break and computed_hours on that person's submitted
       -- day. Half an hour, on a row nobody is looking at.
       AND user_id        = ${holder.user_id}
       AND id <> ${holder.id}
       AND lunch_break IS TRUE
       -- A worker may only move the break between his own DRAFTS. Once a day
       -- is filed it is payroll's, and every other path says so: the PUT
       -- refuses a submitted row that is not payroll's, and lunch_holder
       -- demands the whole day still be his own draft. This sweep did not,
       -- and it is reachable from an ordinary create — so a throwaway draft
       -- carrying his own filed day's group id, ticked for lunch, released
       -- the break on that filed day and handed back the half hour on a row
       -- he is otherwise forbidden to touch. An approver still sweeps
       -- everything, which is the behaviour payroll has always had.
       AND (${!!canApprove}::boolean OR status = 'draft')
  `;
  if (!others.length) return [];

  const hhmm = v => String(v || '').slice(0, 5);
  const freed = [];
  for (const other of others) {
    // An approved sibling that has already posted cost rows is left alone. Its
    // hours are copied into those rows as absolute figures, so releasing the
    // break here would leave the cost tabs charging a number the entry no
    // longer carries — the very desync the 409 on the edit paths exists to
    // prevent. Better a day that visibly holds the break twice, which payroll
    // can see and correct, than one that silently disagrees with the money.
    if (other.status === 'approved' && await injectedRowCount(sql, companyCode, other) > 0) {
      continue;
    }
    // A row whose punches no longer compute keeps the hours it has. Better a
    // figure that is half an hour light than one invented from nothing, and
    // the entry is visible in payroll either way.
    const gross = computeHours(hhmm(other.start_time), hhmm(other.end_time));
    const [row] = await sql`
      UPDATE timesheet_entries
         SET lunch_break    = false,
             computed_hours = COALESCE(${gross}, computed_hours),
             updated_at     = NOW()
       WHERE id = ${other.id} AND company_code = ${companyCode}
      RETURNING *
    `;
    if (!row) continue;
    await writeAudit(
      sql, companyCode, payload, row.id, 'UPDATE',
      {
        reason: 'lunch_break moved to another job of this split day',
        lunch_break:    { from: true, to: false },
        computed_hours: { from: Number(other.computed_hours), to: Number(row.computed_hours) },
        moved_to:       holder.id,
      },
      dbToEntry(row)
    );
    freed.push({ row, was: other.updated_at });
  }
  return freed;
}
/** The response's note of the rows releaseSiblingLunch changed: none, no key. */
function releasedOf(freed) {
  return freed && freed.length
    ? { released: freed.map(f => ({ id: String(f.row.id), was: f.was, updated_at: f.row.updated_at })) }
    : undefined;
}

async function writeAudit(sql, companyCode, payload, entryId, action, changes, snapshot) {
  try {
    await sql`
      INSERT INTO timesheet_audit_log
        (company_code, entry_id, action, user_id, username, changes, snapshot)
      VALUES
        (${companyCode}, ${entryId}, ${action},
         ${payload?.userId || null}, ${payload?.username || null},
         ${changes ? JSON.stringify(changes) : null}::jsonb,
         ${snapshot ? JSON.stringify(snapshot) : null}::jsonb)
    `;
  } catch (err) {
    console.error('[timesheet-entries] audit write failed (non-fatal):', err.message);
  }
}

// ── A coder's crew: the ONE copy of the scope ─────────────────────────────
// Every pending, codeable day a coder can reach, each carrying WHICH path
// reached it:
//
//   reach_same_job  — he filed a day (submitted or approved) on the same job
//                     and date
//   reach_names_me  — the man who filed it named him as supervisor
//
// plus the days he has already SENT on and that are still waiting, which reach
// him by neither flag and are shown read-only.
//
// ?scope=crew lists from this, and precode and send ask it about one day by
// `id`. It is a single query on purpose: the list, the write that codes and
// the write that sends must agree about whose day is whose, and three copies of
// the predicate would have to be kept in step by hand — a missed one shows a
// coder days he cannot save, or lets him save days he was never shown.
//
// `userId` must already be a safeInt: a null here matches nothing, which is
// the direction to fail in.
async function readCrewDays(sql, { companyCode, userId, from, to, division, id }) {
  const fromF = from || '1900-01-01';
  const toF   = to   || '9999-12-31';
  const divF  = division || '';
  const idF   = id == null ? null : safeInt(id);
  return sql`
    SELECT * FROM (
      SELECT e.*,
        -- 1. He filed a day on this job, this date.
        EXISTS (
          SELECT 1 FROM timesheet_entries mine
           WHERE mine.company_code = e.company_code
             AND mine.user_id      = ${userId}
             AND mine.entry_type   = 'daily'
             -- A DRAFT confers nothing. A draft is self-asserted, costs
             -- nothing to create, is never seen by anybody, and can name any
             -- job and any date — so without this a coder could hand himself
             -- the crew of any job in the company by filing a draft against it
             -- and deleting it afterwards. Scope has to rest on a day he
             -- actually filed and put his name to.
             AND mine.status IN ('submitted','approved')
             AND mine.work_date    = e.work_date
             AND mine.division     = e.division
             AND mine.job_id       = e.job_id
        ) AS reach_same_job,
        -- 2. The man who filed it named him as its supervisor.
        --
        -- Matched the way the timesheet's Supervisor picker builds its list
        -- (api/timesheet-supervisors.js): the option's value is an
        -- employees.id and its label is the user's login, joined on the name
        -- case-insensitively. Either half counts, so a row whose id has since
        -- gone stale still reaches the man it names.
        --
        -- The login is read off the account, not the token, which is a
        -- thirty-day snapshot — a renamed account must not keep finding days
        -- that name whoever holds its old name now. An empty login matches
        -- nothing, rather than every row with no name on it.
        EXISTS (
          SELECT 1 FROM users me
           WHERE me.id = ${userId}
             AND TRIM(me.username) <> ''
             AND (
               LOWER(TRIM(e.supervisor_name)) = LOWER(TRIM(me.username))
               OR e.supervisor_id IN (
                 SELECT emp.id FROM employees emp
                  WHERE emp.company_code = e.company_code
                    AND LOWER(TRIM(emp.name)) = LOWER(TRIM(me.username))
               )
             )
        ) AS reach_names_me
      FROM timesheet_entries e
      WHERE e.company_code = ${companyCode}
        AND e.status       = 'submitted'
        AND e.entry_type   = 'daily'
        AND e.division     = ANY(${AUTO_INJECT_DIVISIONS})
        AND e.job_id IS NOT NULL
        AND e.job_id <> ''
        AND e.work_date >= ${fromF}::date
        AND e.work_date <= ${toF}::date
        AND (${divF} = '' OR e.division = ${divF})
        AND (${idF}::int IS NULL OR e.id = ${idF}::int)
    ) x
    -- 3. ...or he has already sent it on, and it is still waiting.
    WHERE x.reach_same_job OR x.reach_names_me OR x.sent_by_user_id = ${userId}
    ORDER BY x.work_date DESC, x.created_at DESC
  `;
}

// ── Who a coded day can be SENT to ────────────────────────────────────────
// The people on the timesheet's Supervisor list (the same list, built the same
// way, as api/timesheet-supervisors.js) whose account can APPROVE payroll —
// never the caller himself.
//
// Both halves matter. The day is re-pointed at the person picked, so they must
// be somebody the Supervisor picker could have named: payroll's Pending Review
// filters by that name, and a day sent to a name nobody filters by is a day
// nobody finds. And they must be able to approve it, or the day sits under a
// supervisor who cannot move it — a foreman sent to another foreman is a day
// with no way out.
//
// Approval is read off each account as it stands now, through the same
// accessFromRow + payrollAccess the server applies to every request, so this
// list and the approve button can never disagree about who is an approver.
async function readSendTargets(sql, companyCode, selfUserId, onlyId) {
  // `onlyId` narrows the read to one supervisor — a send checks the one it
  // was handed rather than rebuilding the whole list for every day it sends.
  const idF = onlyId == null ? null : safeInt(onlyId);
  const rows = await sql`
    SELECT e.id, u.username AS name, u.id AS user_id,
           u.division_roles, u.divisions, u.role, u.is_platform_admin,
           c.allowed_divisions
      FROM employees e
      JOIN users u
        ON LOWER(u.username) = LOWER(e.name)
       AND u.company_code   = e.company_code
      JOIN companies c ON c.code = u.company_code
     WHERE e.company_code  = ${companyCode}
       AND e.is_supervisor = TRUE
       AND (e.active = TRUE OR e.active IS NULL)
       AND (${idF}::int IS NULL OR e.id = ${idF}::int)
     ORDER BY u.username ASC
  `;
  return rows
    .filter(r => Number(r.user_id) !== Number(selfUserId))
    .filter(r => payrollAccess(accessFromRow(r)).canApprove)
    .map(r => ({ id: r.id, name: r.name }));
}

// ── Which pending days are still with a foreman ───────────────────────────
// Sets `waiting_on_coder` on each entry: the login of the coder the crew named
// as supervisor, while the day is still his — pending, codeable, and not yet
// sent on — and null otherwise.
//
// For payroll's review grid. A crew who pick their foreman as supervisor put
// his name in the Supervisor column, and from the approver's side that name
// looks like any other: nothing says it belongs to somebody who cannot approve
// and is still working on the day. This does, so an approver can see the day
// has come in and who it is waiting on, rather than wondering why a foreman's
// name is sitting in his queue — or coding it over the top of him.
//
// Matched exactly as ?scope=crew's second path matches (the Supervisor
// picker's employees.id, or its login label, case-insensitively), so a day
// flagged as waiting on Ted is precisely a day on Ted's Code Time page.
// Coders are read through accessFromRow + payrollAccess, the same test every
// request is held to.
async function attachWaitingOnCoder(sql, companyCode, entries) {
  for (const e of entries) e.waiting_on_coder = null;
  const open = entries.filter(e => e.status === 'submitted' && e.entry_type === 'daily'
    && AUTO_INJECT_DIVISIONS.includes(e.division) && e.job_id && !e.sent_at);
  if (!open.length) return entries;

  // Two small reads, side by side. Only accounts holding payroll at the
  // coder level can be coders at all, so the SQL narrows to those and
  // payrollAccess then says which really are; and only the supervisor ids on
  // the open days themselves need resolving to a login.
  const supIds = [...new Set(open.map(e => safeInt(e.supervisor_id)).filter(v => v != null))];
  const [users, emps] = await Promise.all([
    sql`
      SELECT u.id, u.username, u.division_roles, u.divisions, u.role, u.is_platform_admin,
             c.allowed_divisions
        FROM users u
        JOIN companies c ON c.code = u.company_code
       WHERE u.company_code = ${companyCode}
         AND u.division_roles->>'payroll' = ${PAYROLL_CODER_LEVEL}
    `,
    supIds.length
      ? sql`SELECT id, name FROM employees WHERE company_code = ${companyCode} AND id = ANY(${supIds})`
      : Promise.resolve([]),
  ]);
  const byLogin = new Map();
  for (const u of users) {
    const login = String(u.username || '').trim();
    if (login && payrollAccess(accessFromRow(u)).isCoder) byLogin.set(login.toLowerCase(), login);
  }
  if (!byLogin.size) return entries;

  const byEmpId = new Map();
  for (const emp of emps) {
    const login = byLogin.get(String(emp.name || '').trim().toLowerCase());
    if (login) byEmpId.set(Number(emp.id), login);
  }

  for (const e of open) {
    e.waiting_on_coder = byLogin.get(String(e.supervisor_name || '').trim().toLowerCase())
      || (e.supervisor_id != null ? byEmpId.get(Number(e.supervisor_id)) : null)
      || null;
  }
  return entries;
}

// ── Split-day tag ─────────────────────────────────────────────────────────
// One day spent on two jobs is submitted from timesheet.html as one form and
// arrives here as two ordinary POSTs, each carrying the same split_group_id and
// its own 1-based split_index. Nothing in this file branches on the tag — a
// split row approves, injects, edits and deletes exactly like any other entry.
// It exists so both clients can print "Split 1/2" instead of showing two
// unrelated-looking entries for the same person on the same day.
//
// Kept out of normalizeEntryBody deliberately, because the two callers need
// different behavior when the body says nothing about the tag: a POST is
// creating a row so "absent" means "not a split", while a PUT is editing one
// and "absent" must mean "leave it alone". payroll.html's admin edit form sends
// no split fields at all, and if that silently cleared the tag, correcting a
// typo on one half of a split would break its pairing with the other half.
//
// Returns null when the body carries no split keys (caller decides), or the
// resolved triple otherwise. Anything malformed, out of range, or describing a
// group of one resolves to all-nulls rather than an error: the tag is a display
// aid, and a bad one is never worth refusing a day's work over.
const SPLIT_GROUP_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SPLIT_COUNT = 20;

function normalizeSplitTag(body) {
  const b = (body && typeof body === 'object') ? body : {};
  const has = k => Object.prototype.hasOwnProperty.call(b, k);
  if (!has('split_group_id') && !has('split_index') && !has('split_count')) return null;

  const none = { split_group_id: null, split_index: null, split_count: null };
  const gid = safeStr(b.split_group_id, 64);
  if (!gid || !SPLIT_GROUP_RE.test(gid)) return none;
  const count = safeInt(b.split_count);
  const index = safeInt(b.split_index);
  if (count == null || index == null) return none;
  if (count < 2 || count > MAX_SPLIT_COUNT) return none;
  if (index < 1 || index > count) return none;
  return { split_group_id: gid, split_index: index, split_count: count };
}

/**
 * The job a Safety Center day may be filed against, and the label it is filed
 * under. Returns { job_label } or { error }.
 *
 * Every other division's job is a project, a customer or a location that lives
 * in that division's own data, and approval fails loudly on one that does not
 * exist. A safety "job" is one of the standing activities in SAFETY_JOBS, and
 * the Safety Center's Hours tab totals by it — so a day filed against anything
 * else would be approved without complaint and turn up as an activity of its
 * own, splitting the very totals the tab is for. Only the Timesheet's picker
 * used to stop that, and a stale page or a hand-made request goes round it.
 *
 * The label is the list's, not the caller's: it is what payroll's grid shows
 * for the day, and the id alone decides which activity the hours count under.
 *
 * An EDIT may keep the id the entry already carries even once it is no longer
 * offered — an activity retired after a day was filed against it must not make
 * that day impossible to correct. The label it was filed with goes with it.
 */
function safetyJobFor(job_id, job_label, existing) {
  const known = SAFETY_JOBS.find(j => j.id === job_id);
  if (known) return { job_label: known.label };
  if (existing && existing.division === SAFETY_DIVISION && existing.entry_type === 'daily'
      && String(existing.job_id || '') === job_id) {
    return { job_label: existing.job_label || job_label };
  }
  return { error: 'Pick one of the Safety Center activities for a Safety Center day.' };
}

/**
 * Normalize an entry body for a create or an edit.
 *
 * `existing` is the row being edited, when there is one. Only the Safety
 * Center reads it, to let a day keep an activity that has since been retired
 * (see safetyJobFor).
 */
function normalizeEntryBody(body, existing) {
  const entry_type = body.entry_type === 'time_off' ? 'time_off' : 'daily';

  const work_date = safeDate(body.work_date);
  if (!work_date) return { error: 'work_date (YYYY-MM-DD) is required' };

  if (entry_type === 'time_off') {
    const time_off_type = VALID_TIME_OFF.includes(body.time_off_type) ? body.time_off_type : null;
    if (!time_off_type) return { error: 'time_off_type is required (vacation, sick, jury_duty, bereavement, holiday)' };
    // Time off is tied to a supervisor too (same roster as daily entries) so
    // payroll can attribute/route it and the Scheduler knows whose crew is out.
    const supervisor_id   = safeInt(body.supervisor_id);
    const supervisor_name = safeStr(body.supervisor_name, 200);
    if (!supervisor_name) return { error: 'supervisor_name is required' };
    // HOW LONG THE DAY OFF WAS. Absent is fine and means a full day — that is
    // what every entry filed before the question existed means, and it is what
    // the column's NULL reads as everywhere downstream.
    //
    // Present and unusable is NOT fine, and deliberately does not go through
    // safeHours the way the travel legs do. safeHours turns anything it cannot
    // use into null, which here is not "no answer" but a specific answer — a
    // full paid day. A worker who fat-fingers 88 into the box would be told
    // nothing and paid eight hours for it. This is the figure the day is paid
    // from, so an answer nobody can read is an error, not a default.
    //
    // Zero is allowed, and is not the same as absent: it is an UNPAID day off,
    // which is a real thing the office records.
    //
    // Trimmed before the emptiness test, and that is not tidiness: Number('  ')
    // is 0, which is finite and in range, so a box holding nothing but spaces
    // would have been stored as an UNPAID day off — the one conversion this
    // whole branch exists to prevent, turning "nobody said" into "paid
    // nothing". safeHours has the same hole and it costs nothing there; here it
    // costs a man a day's pay.
    const rawOffHours = body.time_off_hours == null ? '' : String(body.time_off_hours).trim();
    let time_off_hours = null;
    if (rawOffHours !== '') {
      const n = Number(rawOffHours);
      if (!Number.isFinite(n) || n < 0 || n > 24) {
        return { error: 'time_off_hours must be a number between 0 and 24' };
      }
      // Rounded to match the NUMERIC(6,2) column, as safeHours does.
      time_off_hours = Math.round(n * 100) / 100;
    }
    return {
      data: {
        entry_type,
        work_date,
        division:             null,
        job_id:               null,
        job_label:            null,
        start_time:           null,
        end_time:             null,
        computed_hours:       null,
        travel_to_site_hours: null,
        travel_to_shop_hours: null,
        travel_hours:         null,
        lunch_break:          null,
        operated_equipment:   null,
        equipment_used:       null,
        haul_type:            null,
        supervisor_id,
        supervisor_name,
        notes:                safeStr(body.notes, 2000),
        time_off_type,
        time_off_hours,
        truck_unit:           null,
        truck_description:    null,
        ees_unit:             null,
        ees_customer:         null,
        ees_location:         null,
        ees_name:             null,
        ees_job_number:       null,
        ees_billing:          null,
      },
    };
  }

  // Daily entry
  const division = VALID_DIVISIONS.includes(body.division) ? body.division : null;
  if (!division) return { error: 'division must be one of: ' + VALID_DIVISIONS.join(', ') };

  const job_id    = safeStr(body.job_id, 200);
  let   job_label = safeStr(body.job_label, 500);
  if (!job_id || !job_label) return { error: 'job_id and job_label are required for a daily entry' };
  if (division === SAFETY_DIVISION) {
    const safetyJob = safetyJobFor(job_id, job_label, existing);
    if (safetyJob.error) return { error: safetyJob.error };
    job_label = safetyJob.job_label;
  }

  const start_time = safeTime(body.start_time);
  const end_time   = safeTime(body.end_time);
  if (!start_time || !end_time) return { error: 'start_time and end_time (HH:MM) are required' };

  const lunch_break = safeBool(body.lunch_break);

  // Lunch deduction: when the worker checked "Yes" for lunch, subtract a
  // 30-minute unpaid break from the gross start→end span. Clamp at 0 so a
  // sub-30-minute span with lunch=yes doesn't produce a negative.
  let computed_hours = computeHours(start_time, end_time);
  if (computed_hours == null || computed_hours <= 0) {
    return { error: 'start_time/end_time produced 0 hours — check the values' };
  }
  if (lunch_break === true) {
    computed_hours = Math.max(0, Math.round((computed_hours - 0.5) * 100) / 100);
  }

  const supervisor_id   = safeInt(body.supervisor_id);
  const supervisor_name = safeStr(body.supervisor_name, 200);
  if (!supervisor_name) return { error: 'supervisor_name is required' };

  // Travel time is captured as two optional decimal-hour legs: time spent
  // driving to the site, and time spent driving back to the shop. Either
  // leg may be omitted (worker drove home from the site, day started at the
  // shop with no return trip yet, etc.). travel_hours is the sum and is
  // computed server-side so the client can't disagree with itself. Travel
  // hours are NOT lunch-deducted — the 30-minute break only applies to the
  // on-site work span.
  const travel_to_site_hours = safeHours(body.travel_to_site_hours);
  const travel_to_shop_hours = safeHours(body.travel_to_shop_hours);
  const travel_hours = (travel_to_site_hours == null && travel_to_shop_hours == null)
    ? null
    : Math.round(((travel_to_site_hours || 0) + (travel_to_shop_hours || 0)) * 100) / 100;

  // Truck Unit + per-haul Description. Captured for exactly the entries whose
  // approval injects a Truck Tracking row — trucking, and dust customer hauls —
  // because that is where the two columns land. Gated on the same predicate the
  // injection uses rather than a division test of its own, so a dust job can
  // never collect a unit the approval would then discard, or vice versa. Forced
  // to null everywhere else so a stray value can't leak across divisions.
  const isTruckRow = needsTruckTrackingRow({ entry_type: 'daily', division, job_id });
  // A haul on a division that posts a cost row names its truck in this same
  // column — it is the same fact, and the two are disjoint by construction
  // (needsTruckTrackingRow covers only trucking and dust customers, neither of
  // which auto-injects a cost row). Without this the unit the driver picked
  // would be nulled on the way in and the approver would be back to typing it.
  //
  // The DESCRIPTION stays trucking-only: it belongs to the Truck Tracking row,
  // and a cost row has nowhere to show it.
  //
  // A Safety Center day is never a haul. A driver is not asked on one, and an
  // answer that arrives anyway (a mis-tap on an older page, a block moved to
  // the Safety Center after it was answered) would have payrollMetrics count a
  // classroom day as hours behind the wheel — so it is not kept.
  const haulType   = division === SAFETY_DIVISION ? null : safeHaulType(body.haul_type);
  const isHaulUnit = !!haulType && AUTO_INJECT_DIVISIONS.includes(division);
  const truck_unit        = (isTruckRow || isHaulUnit) ? safeStr(body.truck_unit, 100) : null;
  const truck_description = isTruckRow ? safeStr(body.truck_description, 2000) : null;

  // EES-only extras, captured only for a dust entry on one of the two standing
  // EES jobs. Forced to null everywhere else so a stray value can't leak across
  // divisions (same rule the trucking extras follow).
  const isEes = division === 'dust' && isEesJob(job_id);
  const ees_unit       = isEes ? safeStr(body.ees_unit, 100)       : null;
  const ees_customer   = isEes ? safeStr(body.ees_customer, 500)   : null;
  const ees_location   = isEes ? safeStr(body.ees_location, 500)   : null;
  const ees_name       = isEes ? safeStr(body.ees_name, 500)       : null;
  const ees_job_number = isEes ? safeStr(body.ees_job_number, 100) : null;
  const ees_billing    = isEes ? (safeStr(body.ees_billing, 50) || 'Non-Billable') : null;

  // The machines behind "operated equipment: yes". Forced to null on any other
  // answer so a stray list can't survive a correction back to No — the same
  // rule the trucking and EES extras follow above, and the reason this is not
  // simply passed through: the two fields are one answer, and a row saying "no
  // equipment" while naming an excavator is a row nobody can price.
  const operated_equipment = safeBool(body.operated_equipment);
  const equipment_used = operated_equipment === true ? safeEquipmentUsed(body.equipment_used) : null;

  return {
    data: {
      entry_type,
      work_date,
      division,
      job_id,
      job_label,
      start_time,
      end_time,
      computed_hours,
      travel_to_site_hours,
      travel_to_shop_hours,
      travel_hours,
      lunch_break,
      operated_equipment,
      equipment_used,
      haul_type:          haulType,
      supervisor_id,
      supervisor_name,
      notes:              safeStr(body.notes, 2000),
      time_off_type:      null,
      // A day worked is not a day off. Nulled explicitly, like time_off_type
      // beside it, so switching an entry from time off to daily clears it.
      time_off_hours:     null,
      truck_unit,
      truck_description,
      ees_unit,
      ees_customer,
      ees_location,
      ees_name,
      ees_job_number,
      ees_billing,
    },
  };
}

const handlePayroll = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;
  // Below Payroll level 3, an entry in any answer here carries no price on a
  // split row it sent to Trucking or Dust Control (api/lib/dust-haul-pay.js),
  // and no pay rate on one it sent to the quarry (api/lib/quarry-pay.js).
  {
    const DH = require('./lib/dust-haul-pay');
    const QP = require('./lib/quarry-pay');
    if (!DH.seesHaulPrices(payload) || !QP.seesPayrollPay(payload)) {
      const json = res.json.bind(res);
      res.json = body => json(QP.entryAnswerForCaller(DH.entryAnswerForCaller(body, payload), payload));
    }
  }

  const { companyCode, userId, username } = payload;
  const canSubmit  = hasDivisionAccess(payload, 'timesheet');

  // Payroll's grant is TWO answers, not one — see payrollAccess in lib/auth.js.
  //
  //   canCode    — may propose cost codes on a submitted entry (?action=precode)
  //   canApprove — may approve, resplit, un-approve, move a lunch break, edit,
  //                delete, refresh rates, read an injected split. Everything
  //                that moves money or state.
  //
  // canAdmin is deliberately kept as an ALIAS of canApprove rather than being
  // deleted. Sixteen gates below read it, and every one of them guards an act
  // a coder must not reach — including ?action=lunch_holder, which rewrites
  // computed_hours on a whole day and is far less obviously an approval than
  // its neighbours. Aliasing makes the narrow grant default-deny: a gate has
  // to be moved to canCode deliberately, and anything overlooked stays shut.
  // Only two places below open to a coder — this guard, and the list scope.
  //
  // The payload is the account as it stands now — requireAuth reads it on
  // every request — so taking approve away from somebody, or handing a foreman
  // the coder grant, takes effect on their next request rather than after
  // they next sign in.
  const { canCode, canApprove, isCoder } = payrollAccess(payload);
  const canAdmin = canApprove;

  if (!canSubmit && !canCode) {
    return res.status(403).json({ error: 'You do not have access to Timesheet or Payroll' });
  }

  const sql = neon(process.env.DATABASE_URL);

  // Quarry pay rates are level 3 and admin only (api/lib/quarry-pay.js): an
  // approver below Payroll level 3 is not sent the quarry list's rates, so
  // the quarry rows its approval or re-split writes are priced from that list
  // here, whatever its modal sent. Nothing is approved when it cannot be read.
  // The same for a window that was opened there (its body says moneyHidden: a
  // login promoted since), which showed no rate box for a row it split to the
  // quarry and sent no rate for it.
  if (req.method === 'POST' && (req.query.action === 'approve' || req.query.action === 'resplit') && canAdmin) {
    const QP = require('./lib/quarry-pay');
    if (!QP.seesPayrollPay(payload) || (req.body && req.body.moneyHidden === true)) {
      try { await QP.priceApprovalFromList(sql, companyCode, safeInt(req.query.id), req.body); }
      catch (err) {
        console.error('[timesheet-entries] quarry list rate unread:', err.message);
        return res.status(503).json({ error: 'Unavailable', detail: 'The quarry rates could not be read, so nothing was approved. Try again in a moment.' });
      }
    }
  }
  // Haul prices on the same terms (api/lib/dust-haul-pay.js): below Payroll
  // level 3 — or from a window that was opened there — every haul fee,
  // vehicle rate and Other Billing price in an approval or re-split is set
  // here, from the posted hauls and the lists, whatever was sent.
  if (req.method === 'POST' && (req.query.action === 'approve' || req.query.action === 'resplit') && canAdmin) {
    const DH = require('./lib/dust-haul-pay');
    if (!DH.seesHaulPrices(payload) || (req.body && req.body.moneyHidden === true)) {
      try {
        await DH.priceBodyForCaller(sql, companyCode, safeInt(req.query.id), req.body, {
          needsTruckTrackingRow, needsDustTrackingRow, legDest,
          truckingSplitForEntry, dustSplitForEntry, obSplitForEntry, dustOptionsForEntry,
        });
      } catch (err) {
        console.error('[timesheet-entries] haul prices unread:', err.message);
        return res.status(503).json({ error: 'Unavailable', detail: 'The haul prices could not be read, so nothing was approved. Try again in a moment.' });
      }
    }
  }

  try {
    // ── GET ?action=pending_span — where the unapproved time actually is ──
    // The review grid loads one date range, and its default is the week in
    // progress. Time submitted for an earlier week is then off-screen with
    // nothing on the page to say so: "Awaiting Review 0" is true of the range
    // and false of the company, and a week that nobody approved can sit there
    // until someone thinks to go looking for it.
    //
    // This answers the question the range cannot: across ALL dates, how much
    // submitted time is there, when is the oldest of it, and how much of it
    // falls outside the range the screen is showing? Counts and two dates —
    // no rows — so the page can widen its default range on first load and
    // flag anything still hidden without paying for a second entry list.
    if (req.method === 'GET' && req.query.action === 'pending_span') {
      // Scoped exactly like the list branch, down to ?user_id beating
      // ?scope=all: the caller's own submitted time by default, one named
      // user or the whole company only on an explicit admin opt-in. A
      // non-admin asking for either is quietly scoped to themselves rather
      // than 403'd — there is nothing to reveal, so there is nothing to
      // refuse. Counts over a wider set than the grid they annotate is the
      // one way this endpoint can mislead, so the two must not drift.
      const q     = req.query || {};
      const fromF = safeDate(q.from) || '1900-01-01';
      const toF   = safeDate(q.to)   || '9999-12-31';
      const divF  = canAdmin && VALID_DIVISIONS.includes(q.division) ? q.division : '';
      // The floor the caller is willing to reach back to. `oldest` is the
      // oldest submitted day there IS; `oldest_since` is the oldest one at or
      // after this date. A caller that will only widen its range so far needs
      // the second: widening to a straggler it has already decided not to
      // display costs the whole fetch and shows nothing.
      const sinceF = safeDate(q.since) || '1900-01-01';
      const askedUser   = safeInt(q.user_id);
      const companyWide = canAdmin && askedUser == null && q.scope === 'all';
      const userF = companyWide
        ? null
        : (canAdmin && askedUser != null ? askedUser : safeInt(userId));
      if (!companyWide && userF == null) {
        return res.status(401).json({ error: 'Unauthorized — please log in' });
      }

      // Two spellings rather than one with a nullable user filter, matching
      // the list branch above: a JS null bound into a comparison is the kind
      // of thing that silently widens a scope.
      const rows = userF != null
        ? await sql`
            SELECT COUNT(*)::int AS total,
                   MIN(work_date) AS oldest,
                   MAX(work_date) AS newest,
                   MIN(work_date) FILTER (WHERE work_date >= ${sinceF}::date) AS oldest_since,
                   COUNT(*) FILTER (WHERE work_date < ${fromF}::date)::int AS before_range,
                   COUNT(*) FILTER (WHERE work_date > ${toF}::date)::int   AS after_range
            FROM timesheet_entries
            WHERE company_code = ${companyCode}
              AND user_id      = ${userF}
              AND status       = 'submitted'
              AND (${divF} = '' OR division = ${divF})
          `
        : await sql`
            SELECT COUNT(*)::int AS total,
                   MIN(work_date) AS oldest,
                   MAX(work_date) AS newest,
                   MIN(work_date) FILTER (WHERE work_date >= ${sinceF}::date) AS oldest_since,
                   COUNT(*) FILTER (WHERE work_date < ${fromF}::date)::int AS before_range,
                   COUNT(*) FILTER (WHERE work_date > ${toF}::date)::int   AS after_range
            FROM timesheet_entries
            WHERE company_code = ${companyCode}
              AND status       = 'submitted'
              AND (${divF} = '' OR division = ${divF})
          `;
      const r = rows[0] || {};
      return res.json({
        total:  Number(r.total)        || 0,
        before: Number(r.before_range) || 0,
        after:  Number(r.after_range)  || 0,
        oldest: safeDate(r.oldest),
        newest: safeDate(r.newest),
        oldest_since: safeDate(r.oldest_since),
      });
    }

    // ── GET (list) ─────────────────────────────────────────────────────────
    // Guarded on `!action` so the action-specific GETs further down (?action=
    // split) are reachable — this branch would otherwise swallow them and hand
    // back an entry list the caller never asked for.
    if (req.method === 'GET' && !req.query.action) {
      const q = req.query || {};
      // Not to a Payroll tab of an older build (api/lib/page-rev.js), unless
      // it reads one worker's days (?user_id: its refetch of a day before
      // Approve & Inject), which feeds no report or export.
      if (!q.user_id && oldPayrollPage(req)) return refuseOldPayrollRead(res, req, payload);
      // Status filter accepts a single value, the combined sentinel
      // "submitted_approved" (payroll's default view), or '' for all.
      // Unrolled into two discrete slots so the SQL can use plain equality
      // instead of ANY(array) — some neon-serverless code paths mis-bind
      // a JS array parameter for ANY(), making the query hang.
      let s1 = '__none__', s2 = '__none__', matchAll = true;
      if (q.status === 'submitted_approved')                    { s1 = 'submitted'; s2 = 'approved'; matchAll = false; }
      else if (['draft','submitted','approved'].includes(q.status)) { s1 = q.status; matchAll = false; }

      const fromF = safeDate(q.from) || '1900-01-01';
      const toF   = safeDate(q.to)   || '9999-12-31';

      // Whose rows come back. The default is ALWAYS the caller's own — a
      // company-wide read is an explicit opt-in, never something a request
      // falls into by omission. That default used to be inverted for anyone
      // holding payroll access, so a supervisor who also submits their own
      // time saw the whole company's entries under "My Recent Entries" on
      // timesheet.html (which sends no user_id and renders no employee name,
      // so other people's days looked indistinguishable from their own).
      //   ?user_id=N   one named user   (admin only)
      //   ?scope=all   the whole company (admin only — payroll.html's review grid)
      // A non-admin asking for either is quietly scoped to themselves rather
      // than 403'd: there is nothing to reveal, so there is nothing to refuse.
      const askedUser   = safeInt(q.user_id);
      const companyWide = canAdmin && askedUser == null && q.scope === 'all';

      // ?scope=crew — a CODER's queue. A submitted day is his to code when
      // EITHER of two records ties it to him:
      //
      //   1. HIS OWN filed day on the same job and date. A site lead's own
      //      timesheet already says which job he was on and when, so every
      //      submitted day sharing that job and that date is his crew's. There
      //      is no crew roster to maintain as men move around — and a man
      //      loaned to his site for a single day, who today is coded by
      //      whoever guesses hardest, falls into scope automatically because
      //      he worked the job the lead was standing on.
      //
      //   2. The man who filed the day NAMED HIM as its supervisor. That is
      //      the crew's own answer to "who is responsible for this day", and it
      //      does not wait on the lead: without it his queue stayed empty until
      //      he had sent his own day in, so a foreman who files at the end of
      //      the week could not code a crew who had filed days before him.
      //
      // Neither is something the coder can hand himself. The first rests on a
      // day he filed and put his name to (a draft confers nothing — see
      // below). The second is written by somebody else on somebody else's row:
      // only the employee filing the day, payroll editing it, or the coder
      // SENDING it on (which only ever points it away from him) sets the
      // supervisor on it.
      //
      // And a third, which widens nothing: a day he has already SENT to its
      // approver (?action=send) stays on his page until it is approved. Sending
      // re-points the supervisor away from him, so without this a day would
      // vanish the moment he handed it on and "did that go through?" would
      // have no answer on his screen. It is shown read-only — precode refuses
      // a coder once the day is sent — and it can only ever be a day one of
      // the first two paths brought him.
      //
      // Narrowed three further ways, each of which costs nothing:
      //   • status 'submitted' only. He codes pending work; he has no reason
      //     to browse approved history or anyone's running totals.
      //   • daily entries only. Vacation, sick, jury duty and bereavement
      //     carry no cost code, so a coder never needs them — and they are the
      //     most personal rows in the table.
      //   • AUTO_INJECT_DIVISIONS only. Those are the divisions where coding
      //     means choosing a cost code for work already done. Quarry, trucking
      //     and dust ask for rates, haul fees and billing destinations at
      //     approval instead — pricing decisions, which stay with the
      //     approver. A coder pointed at one of them gets an empty queue by
      //     construction rather than by convention.
      //
      // Note this is scope=crew, NOT scope=all: a coder asking for scope=all
      // fails the canAdmin test above and is quietly scoped to his own rows,
      // exactly as any other non-admin is.
      // canCode, not isCoder: an approver may use the same screen to code
      // ahead of himself, and for him this only ever NARROWS — he can already
      // read the whole company through ?scope=all. Keeping the two grants on
      // one code path also means the coding page behaves identically for
      // whoever opens it, rather than quietly showing a supervisor his own
      // timesheet and nobody else's.
      const crewDay = canCode && askedUser == null && q.scope === 'crew';
      if (crewDay && safeInt(userId) == null) {
        // Same fail-closed rule as below: a token owning no rows must not be
        // allowed to fall through into an unfiltered read.
        return res.status(401).json({ error: 'Unauthorized — please log in' });
      }

      let userF = null;
      if (!companyWide && !crewDay) {
        userF = canAdmin && askedUser != null ? askedUser : safeInt(userId);
        // A token carrying no user id owns no rows, and letting a null filter
        // fall through here would hand back the company — the exact shape of
        // the bug above. Fail closed and make them sign in again.
        if (userF == null) return res.status(401).json({ error: 'Unauthorized — please log in' });
      }

      // Only ever narrows, so a coder may use it too.
      const divF  = (canAdmin || isCoder) && VALID_DIVISIONS.includes(q.division) ? q.division : '';

      let rows;
      if (crewDay) {
        rows = await readCrewDays(sql, {
          companyCode, userId: safeInt(userId), from: fromF, to: toF, division: divF,
        });
      } else if (userF != null) {
        rows = await sql`
          SELECT * FROM timesheet_entries
          WHERE company_code = ${companyCode}
            AND user_id      = ${userF}
            AND (${matchAll}::boolean OR status = ${s1} OR status = ${s2})
            AND work_date >= ${fromF}::date
            AND work_date <= ${toF}::date
            AND (${divF} = '' OR division = ${divF})
          ORDER BY work_date DESC, created_at DESC
        `;
      } else {
        rows = await sql`
          SELECT * FROM timesheet_entries
          WHERE company_code = ${companyCode}
            AND (${matchAll}::boolean OR status = ${s1} OR status = ${s2})
            AND work_date >= ${fromF}::date
            AND work_date <= ${toF}::date
            AND (${divF} = '' OR division = ${divF})
          ORDER BY work_date DESC, created_at DESC
        `;
      }

      // names_me rides along on the coder's queue only: it is what tells his
      // page which days are his to SEND, as distinct from days he may code
      // because he worked the job but whose crew already named an approver.
      const entries = await attachPrevailingWage(sql, companyCode, rows.map(r => crewDay
        ? Object.assign(dbToEntry(r), { names_me: r.reach_names_me === true })
        : dbToEntry(r)));
      // Approvers only — it is the review grid's annotation, and the Approve
      // modal's refetch comes back through here too. Best effort: the grid is
      // worth showing without it, and a failure here must not take it down.
      if (canAdmin) {
        try {
          await attachWaitingOnCoder(sql, companyCode, entries);
        } catch (err) {
          console.error('[timesheet-entries] waiting_on_coder failed (non-fatal):', err.message);
        }
      }
      // How payroll split each of his approved days — see attachPayrollSplit.
      // Asked for by timesheet.html, and read only when every row on the page
      // is the caller's own: it is his day he is reading back, and payroll's
      // and the coders' screens have Edit Row and the grids for everyone else's.
      // Before the strip below, because a turf / paving day's pieces are read
      // off the accepted split that strip removes. Best effort, like the
      // annotation above: the list is worth showing without it.
      if (q.include === 'payroll_split' && userF != null && Number(userF) === Number(safeInt(userId))) {
        try {
          await attachPayrollSplit(sql, companyCode, entries);
        } catch (err) {
          console.error('[timesheet-entries] payroll_split failed (non-fatal):', err.message);
        }
      }
      // Nobody who cannot code is handed a cost code. timesheet.html renders
      // none, and the payload behind it should not carry one either — a field
      // user reading his own day back gets exactly what he always got.
      if (!canCode) {
        for (const e of entries) {
          e.proposed_split = null;
          // And no drive somebody else proposed for his day. It is a claim
          // about his paid hours that nobody has accepted yet, and reading it
          // back off his own timesheet would show him hours he is not owed.
          e.proposed_travel_hours = null;
          // Nor the figure it can be subtracted out of. coded_for_hours is
          // computed_hours + the proposed drive by construction, so leaving it
          // hands back the same claim one subtraction later.
          e.coded_for_hours = null;
        }
      }
      return res.json({ entries });
    }

    // ── POST (create draft) — field-user only ─────────────────────────────
    if (req.method === 'POST' && !req.query.action) {
      if (!canSubmit) {
        return res.status(403).json({ error: 'Timesheet access is required to create entries' });
      }

      const { data, error } = normalizeEntryBody(req.body || {});
      if (error) return res.status(400).json({ error });
      await renameEntry(sql, companyCode, data);

      // Absent split keys on a create mean "not a split". Time off is never
      // split — there is no job to split it across.
      const split = (data.entry_type === 'time_off')
        ? { split_group_id: null, split_index: null, split_count: null }
        : (normalizeSplitTag(req.body) || { split_group_id: null, split_index: null, split_count: null });

      const inserted = await sql`
        INSERT INTO timesheet_entries (
          company_code, user_id, username, entry_type, work_date, status,
          division, job_id, job_label,
          start_time, end_time, computed_hours,
          travel_to_site_hours, travel_to_shop_hours, travel_hours,
          lunch_break, operated_equipment, equipment_used, haul_type,
          supervisor_id, supervisor_name,
          notes, time_off_type, time_off_hours,
          truck_unit, truck_description,
          ees_unit, ees_customer, ees_location, ees_name, ees_job_number, ees_billing,
          split_group_id, split_index, split_count
        ) VALUES (
          ${companyCode}, ${userId}, ${username}, ${data.entry_type}, ${data.work_date}, 'draft',
          ${data.division}, ${data.job_id}, ${data.job_label},
          ${data.start_time}, ${data.end_time}, ${data.computed_hours},
          ${data.travel_to_site_hours}, ${data.travel_to_shop_hours}, ${data.travel_hours},
          ${data.lunch_break}, ${data.operated_equipment},
          ${data.equipment_used ? JSON.stringify(data.equipment_used) : null}, ${data.haul_type},
          ${data.supervisor_id}, ${data.supervisor_name},
          ${data.notes}, ${data.time_off_type}, ${data.time_off_hours},
          ${data.truck_unit}, ${data.truck_description},
          ${data.ees_unit}, ${data.ees_customer}, ${data.ees_location},
          ${data.ees_name}, ${data.ees_job_number}, ${data.ees_billing},
          ${split.split_group_id}, ${split.split_index}, ${split.split_count}
        )
        RETURNING *
      `;
      const row = inserted[0];
      await writeAudit(sql, companyCode, payload, row.id, 'INSERT', null, dbToEntry(row));
      // A split day's blocks arrive one row at a time, so the group can hold
      // the break twice between the first write and the last. Settled here,
      // on every write, rather than trusted to arrive correct.
      const released = await releaseSiblingLunch(sql, companyCode, payload, row, canApprove);
      return res.json(await entryJson(sql, companyCode, row, releasedOf(released)));
    }

    // ── POST ?action=submit — draft → submitted (field-user, own row) ─────
    // ── POST ?action=lunch_holder — move the day's break to another job ──
    // The form picks the job from the day's clocks, which is a reckoning, not
    // a record: the office often knows where the crew actually stopped. This
    // moves the one deduction across a split day in a single call, so the day
    // is never momentarily carrying two or none — which is exactly what two
    // ordinary PUTs from the browser would leave behind if the second failed.
    //
    // Takes any entry of the day and the id that should carry the break, or
    // null for "no break today". Every row of the group is rewritten from its
    // own punches, so the hours land right whichever way the flag moves.
    if (req.method === 'POST' && req.query.action === 'lunch_holder') {
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });
      const holderId = safeInt(req.body && req.body.holder_id);

      const [anchorRow] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!anchorRow) return res.status(404).json({ error: 'Entry not found' });
      if (anchorRow.entry_type !== 'daily') {
        return res.status(400).json({ error: 'Only a daily entry has a lunch break' });
      }
      // Same gate as an edit: payroll, or the worker's own unsubmitted draft.
      const ownDraft = anchorRow.user_id === userId && anchorRow.status === 'draft';
      if (!ownDraft && !canAdmin) {
        return res.status(403).json({ error: 'You do not have permission to edit this entry' });
      }

      const group = anchorRow.split_group_id
        ? await sql`
            SELECT * FROM timesheet_entries
             WHERE company_code   = ${companyCode}
               AND split_group_id = ${anchorRow.split_group_id}
               AND entry_type     = 'daily'
             ORDER BY split_index ASC NULLS LAST, id ASC
          `
        : [anchorRow];

      // The gate above asks about the row that was opened; the rewrite below
      // touches EVERY row of the day. A worker who submitted job 1 and left
      // job 2 a draft would have passed on the draft and then had the break —
      // and the hours — moved on the submitted one, which he may not edit.
      // So for anyone but payroll, the whole day has to be his own and still
      // a draft.
      if (!canAdmin && !group.every(g => g.user_id === userId && g.status === 'draft')) {
        return res.status(403).json({
          error: 'This day has jobs you cannot edit — the whole day must still be your own draft.',
        });
      }

      if (holderId && !group.some(g => Number(g.id) === Number(holderId))) {
        return res.status(400).json({ error: 'That job is not part of this day' });
      }

      const hhmm = v => String(v || '').slice(0, 5);

      // The chosen job has to be able to absorb the whole break. The deduction
      // clamps at zero, so hanging 30 minutes on a 20-minute job takes only 20
      // and the DAY quietly comes out ten minutes long — the worker paid for
      // time he did not work. The form's own rule already refuses such a block;
      // this is the same refusal on the path an approver drives by hand, where
      // the block is picked rather than reckoned.
      if (holderId != null) {
        const pick = group.find(g => Number(g.id) === Number(holderId));
        const span = pick ? computeHours(hhmm(pick.start_time), hhmm(pick.end_time)) : null;
        if (span != null && span < 0.5) {
          return res.status(400).json({
            error: `That job is only ${span.toFixed(2)} h long and cannot carry a 30-minute break — `
                 + `the day would come out longer than it was worked. Put it on a job of at least half an hour.`,
          });
        }
      }

      // What this call would actually rewrite, worked out before anything is
      // written and before anything is refused.
      const plan = [];
      for (const row of group) {
        const holds = holderId != null && Number(row.id) === Number(holderId);
        const gross = computeHours(hhmm(row.start_time), hhmm(row.end_time));
        // A row with unusable punches keeps the hours it has rather than being
        // given an invented figure; its flag still settles, so the day cannot
        // come out of this holding the break twice.
        const hours = gross == null
          ? Number(row.computed_hours)
          : (holds ? Math.max(0, Math.round((gross - 0.5) * 100) / 100) : gross);
        if (row.lunch_break === holds && Number(row.computed_hours) === hours) continue;
        plan.push({ row, holds, hours });
      }

      // Moving the break rewrites the hours on two rows of the day, so this
      // path owes the same debt an ordinary edit does: an approved entry has
      // already posted cost rows derived from its hours, and every one of them
      // stores an absolute figure. Rewrite the entry underneath them and the
      // cost tabs keep charging the old number — and the split's own balance
      // check then refuses every later correction to that day, because the
      // allocation no longer sums to the entry.
      //
      // Asked of each approved job the PLAN would rewrite, not of every
      // approved job of the day. Asked of the day, this refused calls that
      // change nothing — and payroll.html sends one after every edit to a
      // split day, so an approver correcting the TRAVEL HOURS on a day whose
      // other half was already approved got a 409 about a lunch break they
      // had not touched and which was not moving. The entry had saved by
      // then; only this second call failed, so the error arrived over a
      // change that had gone through, and the modal stayed open on it.
      //
      // There is nothing to protect when nothing is being rewritten. What the
      // guard is for — an approved row's hours changing underneath the cost
      // rows derived from them — is exactly what being in the plan means.
      const approved = plan.filter(p => p.row.status === 'approved').map(p => p.row);
      if (approved.length) {
        const counts = await Promise.all(
          approved.map(g => injectedRowCount(sql, companyCode, g)));
        const injected = counts.reduce((a, b) => a + b, 0);
        if (injected > 0) {
          return res.status(409).json({
            error: 'This day has cost tracking rows injected from approval. '
                 + 'Un-approve it first, move the lunch break, then re-approve with a fresh split.',
            injected_row_count: injected,
          });
        }
      }

      const changed = [];
      for (const { row, holds, hours } of plan) {
        const [saved] = await sql`
          UPDATE timesheet_entries
             SET lunch_break    = ${holds},
                 computed_hours = ${hours},
                 updated_at     = NOW()
           WHERE id = ${row.id} AND company_code = ${companyCode}
          RETURNING *
        `;
        if (!saved) continue;
        await writeAudit(
          sql, companyCode, payload, saved.id, canAdmin ? 'ADMIN_EDIT' : 'UPDATE',
          {
            reason: holds
              ? "lunch break moved onto this job"
              : (holderId ? 'lunch break moved to another job of this day'
                          : "lunch break cleared for this day"),
            lunch_break:    { from: row.lunch_break, to: holds },
            computed_hours: { from: Number(row.computed_hours), to: hours },
          },
          dbToEntry(saved)
        );
        changed.push(saved);
      }

      return res.json({
        ok: true,
        holder_id: holderId || null,
        changed: changed.map(r => Number(r.id)),
      });
    }

    if (req.method === 'POST' && req.query.action === 'submit') {
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });
      if (existing.user_id !== userId) {
        return res.status(403).json({ error: 'You can only submit your own entries' });
      }
      if (existing.status !== 'draft') {
        return res.status(409).json({ error: `Cannot submit an entry that is already ${existing.status}` });
      }
      if (!canSubmit) {
        return res.status(403).json({ error: 'Timesheet access is required' });
      }

      // Submit is the gate into payroll, so it is where a double-submit has to
      // stop. A retry that lost track of its draft posts a second row instead
      // of reusing the first, and once both are submitted nothing on the card
      // tells them apart — same day, same job, same clock, twice. There is no
      // reading of that other than one day of work counted twice, so refuse it
      // here and point at the row that already covers it.
      //
      // Matched entirely in SQL against the row being submitted (no values
      // round-tripped through JS) so a DATE never crosses a timezone on its way
      // out and back. A split shift is not caught by this — different clock —
      // and neither are two jobs on one day, which is the point.
      const [dupe] = await sql`
        SELECT b.id, b.status FROM timesheet_entries a
        JOIN timesheet_entries b
          ON  b.company_code = a.company_code
          AND b.user_id      = a.user_id
          AND b.entry_type   = a.entry_type
          AND b.work_date    = a.work_date
          AND b.id          <> a.id
          AND (b.status = 'submitted' OR b.status = 'approved')
          AND (
                (a.entry_type = 'daily'
                  AND b.division   IS NOT DISTINCT FROM a.division
                  AND b.job_id     IS NOT DISTINCT FROM a.job_id
                  AND b.start_time IS NOT DISTINCT FROM a.start_time
                  AND b.end_time   IS NOT DISTINCT FROM a.end_time)
             -- Matched on the TYPE alone, deliberately not on time_off_hours:
             -- one day off of one kind per day is the whole rule, and a man who
             -- meant to change four hours to eight edits the entry he has. Two
             -- half-day vacation rows on one date is the double submission this
             -- check exists to stop, not a shape to make room for.
             OR (a.entry_type = 'time_off'
                  AND b.time_off_type IS NOT DISTINCT FROM a.time_off_type)
          )
        WHERE a.id = ${id} AND a.company_code = ${companyCode}
        LIMIT 1
      `;
      if (dupe) {
        return res.status(409).json({
          error: existing.entry_type === 'time_off'
            ? `You already have a ${dupe.status} time-off entry for this day. Delete this draft instead of submitting it again.`
            : `You already have a ${dupe.status} entry for this day, job and times. Delete this draft instead of submitting it again.`,
          duplicate_of: String(dupe.id),
        });
      }

      const [updated] = await sql`
        UPDATE timesheet_entries
        SET status = 'submitted', submitted_at = NOW(), updated_at = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
        RETURNING *
      `;
      await writeAudit(sql, companyCode, payload, id, 'SUBMIT', null, dbToEntry(updated));
      return res.json(await entryJson(sql, companyCode, updated));
    }

    // ── POST ?action=approve — submitted → approved (payroll admin) ───────
    // For turf/paving daily entries, the body MUST include a `split` array
    // that breaks the entry's hours into one or more daily_tracking rows.
    // The split is validated (sum(labor_hours) must equal work+travel hours)
    // before any DB write happens; once validated the entry transitions to
    // 'approved' AND the daily_tracking rows are inserted in the same code
    // path. For quarry daily entries the body MUST include a `quarry` object;
    // one row is appended to the fct_quarry_daily/crushing blob instead. If the
    // injection fails the approval is rolled back manually (status flipped back
    // to 'submitted') so payroll sees the pending row again rather than an
    // approved-but-uninjected entry.
    //
    // Trucking daily entries — and dust customer hauls, which are the same
    // work under a different division (see needsTruckTrackingRow) — inject one
    // Truck Tracking row instead. Dust entries on a standing EES activity
    // inject an "EES Other" row. Everything else flips status only.
    if (req.method === 'POST' && req.query.action === 'approve') {
      if (!canAdmin) {
        return res.status(403).json({ error: 'Payroll admin access is required' });
      }
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });
      if (existing.status !== 'submitted') {
        return res.status(409).json({ error: `Cannot approve an entry that is ${existing.status}` });
      }

      // Set when the approver's answer actually changes the stored one, so the
      // rollback below can put it back and the audit record can say what moved.
      let priorHaulType   = null;
      let haulTypeChanged = false;

      const needsSplit =
        existing.entry_type === 'daily' &&
        AUTO_INJECT_DIVISIONS.includes(existing.division);
      const needsQuarry =
        existing.entry_type === 'daily' &&
        existing.division === 'quarry';
      // Trucking (and dust customer work) injects an autofilled Truck Tracking
      // row; payroll supplies the haul fee + division column in the body (both
      // optional).
      const needsTrucking = needsTruckTrackingRow(existing);
      // Dust on a standing EES activity injects an autofilled "EES Other" row.
      // Nothing is entered on the payroll side — every value comes from the
      // timesheet entry itself. (Dust customer work routes to Truck Tracking
      // above; the two are disjoint, so this stays an if/else.)
      const needsEesOther =
        existing.entry_type === 'daily' &&
        existing.division === 'dust' &&
        isEesJob(existing.job_id);

      let splitRows = null;
      // What the split actually posted OUTSIDE this entry's own division, for
      // the audit record. Empty on the ordinary day, which is most of them.
      let splitDests = [];
      if (needsSplit) {
        if (!existing.job_id) {
          return res.status(400).json({ error: 'Cannot inject: entry has no job_id (project)' });
        }
        const { rows, error } = validateSplit((req.body && req.body.split) || [], existing);
        if (error) return res.status(400).json({ error });
        splitRows = await renameSplitRows(sql, companyCode, rows, existing.division, existing.job_id);

        // The approver's answer to the hauling question, when they gave one.
        //
        // The driver answers on the timesheet, but only a driver the office has
        // flagged is even asked — and a day already submitted cannot be
        // answered retrospectively by anyone but payroll. Without this the
        // classification could not be applied to a single entry already sitting
        // in the queue, and a driver who forgot could only be fixed by sending
        // the day back.
        //
        // Absent means keep whatever the entry carries, exactly as the PUT does:
        // approving an ordinary day must never clear a driver's own answer.
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'haul_type')) {
          const nextHaul = safeHaulType(req.body.haul_type);
          if (nextHaul !== (existing.haul_type || null)) {
            priorHaulType = existing.haul_type || null;
            haulTypeChanged = true;
            await sql`
              UPDATE timesheet_entries SET haul_type = ${nextHaul}, updated_at = NOW()
              WHERE id = ${id} AND company_code = ${companyCode}
            `;
          }
          // Keeps this in-memory copy honest for anything below that reads it.
          // It is NOT what the split is priced from — insertSplitRows is handed
          // `updated`, the RETURNING * row from the status flip, which is read
          // back after the write above and already carries the new answer.
          existing.haul_type = nextHaul;
        }
      }

      let quarryInject = null;
      if (needsQuarry) {
        const { activity } = parseQuarryJob(existing.job_id);
        if (!activity) {
          return res.status(400).json({
            error: 'This quarry entry is missing a Daily/Crushing activity on its job. Edit the entry and re-pick the job, then approve.',
          });
        }
        const { fields, error } = validateQuarryInjection(activity, req.body && req.body.quarry);
        if (error) return res.status(400).json({ error });
        quarryInject = { activity, fields };
      }

      let truckingInject = null;
      if (needsTrucking) {
        const { fields, error } = validateTruckingInjection(req.body && req.body.trucking);
        if (error) return res.status(400).json({ error });
        truckingInject = fields;
      }

      // A dust customer haul writes a SECOND row: the Dust Control Tracking row
      // the dust office bills from. Same work, same approval, different tab —
      // the trucking row records who drove where, this one carries the customer
      // detail and the vehicle/UB money. Payroll supplies the company man, the
      // location and the gallons here; the rest follows from the customer.
      // A split day sends one leg per customer/pad — see validateDustInjection.
      const needsDust = needsDustTrackingRow(existing);
      let dustInject = null;
      if (needsDust) {
        const { rows, error } = validateDustInjection(req.body && req.body.dust);
        if (error) return res.status(400).json({ error });
        dustInject = rows;
      }

      // The unit payroll typed in the approve modal lands on the ENTRY, not just
      // the injected row: the entry is what every later re-injection reads, so a
      // unit that lived only on the row would vanish the next time the row was
      // rewritten (un-approve → re-approve, or Edit Row). Absent — which is what
      // bulk approve sends, and what an older client sends — leaves each entry's
      // own unit alone; a blank string clears it.
      //
      // Written AFTER the injection succeeds, not folded into the status flip:
      // the flip below is rolled back when injection fails, and a truck_unit
      // written alongside it would not be, leaving the entry disagreeing with a
      // Truck Tracking row that was never written. insertTruckingRow takes the
      // unit from `fields`, not from the entry, so nothing downstream needs this
      // write to have happened first.
      const unitGiven = !!(truckingInject && truckingInject.unit != null);
      const unitValue = unitGiven ? (truckingInject.unit || null) : null;

      // How much of the day the truck actually bought, read off the split that
      // is about to be written. Written WITH the status flip rather than after
      // it: the flip is what makes the day payroll's, and this is what decides
      // which of its hours are prevailing — the two disagreeing for even one
      // read would show an approved driver's day paid at the wrong rate.
      //
      // Null on the paths with no split to read (quarry, trucking, dust, EES):
      // nothing there refines the day-level answer, so it keeps meaning the
      // whole day, exactly as it always has.
      const haulHours = splitRows ? haulWorkHoursOf(existing, splitRows) : null;
      // And how many of those hours were hauled TO OR FROM the site, which is a
      // different question and the one his cheque turns on. Written together
      // and from the same rows, so the two can never describe different splits.
      const haulOffHours = splitRows ? offSiteHaulHoursOf(existing, splitRows) : null;

      // ── The approver's answer, written back OVER the proposal ────────────
      // What was accepted, not what was suggested.
      //
      // Without this the approver's answer would survive only as
      // daily_tracking rows — and un-approve deletes exactly those
      // (removeSplitRows) while leaving proposed_split untouched. Re-approving
      // would then pre-fill the FOREMAN's original codes again, silently
      // undoing a correction the supervisor had already made, on precisely the
      // entries somebody un-approved because something about them was wrong.
      // A regression that cannot happen today, so it must not be introduced.
      //
      // NULL on an approval carrying no split — time off, and the divisions
      // that price rather than code. Those never hold a proposal either, so
      // clearing is a no-op on them rather than a loss.
      const acceptedSplit = splitRows ? JSON.stringify(splitRows) : null;
      const acceptedHours = splitRows ? splitExpectedHours(existing) : null;

      const [updated] = await sql`
        UPDATE timesheet_entries
        SET status              = 'approved',
            approved_at         = NOW(),
            approved_by_user_id = ${userId},
            approved_by_name    = ${username},
            haul_hours          = ${haulHours},
            haul_off_site_hours = ${haulOffHours},
            proposed_split      = ${acceptedSplit}::jsonb,
            coded_by_user_id    = ${splitRows ? userId : null},
            coded_by_name       = ${splitRows ? username : null},
            coded_at            = CASE WHEN ${acceptedSplit}::jsonb IS NULL
                                       THEN NULL ELSE NOW() END,
            coded_for_hours     = ${acceptedHours},
            -- The coder's drive figure, answered. Whatever he asked for, the
            -- approver has now settled the day one way or the other — applying
            -- it first, or approving the hours as filed — so the question is
            -- closed and leaving it set would have payroll go on flagging a
            -- decision nobody still owes. Cleared unconditionally, because the
            -- write-back beside it replaces the proposal it belonged to.
            proposed_travel_hours = NULL,
            coded_source        = CASE WHEN ${acceptedSplit}::jsonb IS NULL
                                       THEN NULL ELSE 'approve' END,
            updated_at          = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
        RETURNING *
      `;

      if (splitRows || quarryInject || needsTrucking || needsDust || needsEesOther) {
        try {
          if (splitRows) {
            // First, a cost row of this day left from an earlier approval that
            // lost its link to the day (put back by a job page before the guard
            // on put-back rows: api/daily-rows.js isInjectedRowId) and so
            // outlived its un-approve. Un-approve finds such a row by its row
            // id, and so does this, before the new rows go in: left, it would
            // be counted beside them, in the job's cost and in the worker's
            // prevailing hours (api/lib/split-prevailing.js). Tombstoned as
            // un-approve's are. A day with none (all but a few) costs one count.
            const left = await sql`
              SELECT COUNT(*)::int AS n FROM daily_tracking
              WHERE company_code = ${companyCode}
                AND (timesheet_entry_id = ${id} OR row_id LIKE ${`ts${id}-%`})
            `;
            if (left && left[0] && Number(left[0].n) > 0) {
              await removeSplitRows(sql, companyCode, id, { reason: 'reapproved', via: 'payroll-approve', by: payload && payload.username });
            }
            // Not insertSplitRows directly: a row may have been routed to
            // another division entirely, and the fan-out is what knows which
            // injector each destination needs. A day with no overrides on it
            // takes exactly the same single call it always did.
            // Recorded BEFORE the rows are written, not after.
            //
            // This record is what tells the destination tabs' read-time sweeps
            // that a turf entry legitimately owns a row in their blob. Written
            // afterwards, anyone opening Truck Tracking in the gap between the
            // two statements sweeps the haul away as an orphan and takes its
            // Intercompany billing entry with it. Written first, the worst case
            // is a record naming rows that do not exist yet, which makes the
            // sweep more cautious rather than less — and the rollback below
            // clears it.
            await saveBlobBoundSplitRows(sql, companyCode, updated, splitRows);
            splitDests = await injectSplitDestinations(sql, companyCode, updated, splitRows);
          } else if (quarryInject) {
            await insertQuarryRow(
              sql, companyCode, updated, quarryInject.activity, quarryInject.fields,
            );
          } else if (needsTrucking || needsDust) {
            // Not an if/else pair: a dust customer haul is BOTH, and the two
            // rows are the same day's work seen from the two offices that need
            // it. A trucking entry only ever takes the first branch.
            // `dustLegs` is the whole day's hauls, destinations and all. The
            // Truck Tracking write reads it to skip the legs the dust office
            // bills off its own tracking grid — it takes the day and writes
            // only the hauls this tab is the record of, exactly as the two
            // dust writers below do.
            if (needsTrucking) await insertTruckingRows(sql, companyCode, updated, truckingInject || {}, { clearSuppression: true, dustLegs: dustInject });
            // Both dust halves take the WHOLE day's legs and each writes only
            // the ones its own tab claims, so a day split across UB and
            // material posts one row per haul in whichever grid bills it. Each
            // also prunes the legs it no longer owns, which is what makes
            // flipping a haul's destination on a re-edit a move rather than a
            // duplicate.
            if (needsDust) {
              await insertDustTrackingRows(sql, companyCode, updated, dustInject || [{}], { clearSuppression: true });
              await insertObRows(sql, companyCode, updated, dustInject || [{}], { clearSuppression: true });
              // The third grid: hauls the office tracks and bills to nobody.
              await insertEesOtherRows(sql, companyCode, updated, dustInject || [{}], { clearSuppression: true });
            }
          } else {
            await insertEesOtherRow(sql, companyCode, updated);
          }
        } catch (injErr) {
          // Rollback the approval so payroll sees the row as pending again
          // and can retry. Without this we'd have an approved entry with
          // zero injected rows — invisible to the cost tracking tab.
          console.error('[timesheet-entries] injection failed, rolling back approval:', injErr.message);
          // An approve that spent its wait on a busy list still has time to
          // take back what it wrote (lib/injected-stores.js finishBudget).
          finishBudget();
          // insertSplitRows inserts each daily_tracking row as its own
          // autocommitted statement (neon-serverless has no multi-statement
          // transaction), so a mid-loop failure can leave earlier rows behind.
          // Scrub every injected row for this entry so a partial split can't
          // linger as phantom cost in the division tab (invisible to un-approve,
          // undeletable from the tab) and a retried approve can't double-inject.
          if (splitRows) {
            try { await removeSplitRows(sql, companyCode, id); }
            catch (cleanupErr) { console.error('[timesheet-entries] split rollback cleanup failed:', cleanupErr.message); }
            // A split can now have written into the trucking, dust and quarry
            // blobs as well — one destination landing and the next one throwing
            // is exactly the partial state this rollback exists for, and the
            // guards below are keyed on what the ENTRY needed, so none of them
            // covers a row the override sent somewhere else.
            try { await removeSplitDestinationRows(sql, companyCode, updated); }
            catch (cleanupErr) { console.error('[timesheet-entries] split destination rollback cleanup failed:', cleanupErr.message); }
          }
          // Quarry/trucking write the blob before mirroring; if the mirror sync
          // threw, scrub any half-written blob row so it can't linger as a
          // phantom row in the division's tracking tab while the entry is pending.
          if (quarryInject) {
            try { await removeQuarryRows(sql, companyCode, updated); }
            catch (cleanupErr) { console.error('[timesheet-entries] quarry rollback cleanup failed:', cleanupErr.message); }
          }
          if (needsTrucking) {
            try { await removeTruckingRows(sql, companyCode, updated); }
            catch (cleanupErr) { console.error('[timesheet-entries] trucking rollback cleanup failed:', cleanupErr.message); }
          }
          // The dust row is written after the trucking one, so a failure can
          // leave the first of the pair behind — and the sweep above only takes
          // back the trucking half. Scrub this side too, or an approval that
          // rolled back leaves the dust office billing for a pending entry.
          if (needsDust) {
            try { await removeDustTrackingRows(sql, companyCode, updated); }
            catch (cleanupErr) { console.error('[timesheet-entries] dust rollback cleanup failed:', cleanupErr.message); }
            // The Other Billing half is written last, so it is the likeliest to
            // have thrown — but it can also have landed before the tracking
            // half did not. Either way a rolled-back approval must leave the
            // dust office billing nothing, in either grid.
            try { await removeObRows(sql, companyCode, updated); }
            catch (cleanupErr) { console.error('[timesheet-entries] dust OB rollback cleanup failed:', cleanupErr.message); }
            // And the third grid, on the same terms: a haul billed to nobody is
            // still a row in a tab that cannot delete its own.
            try { await removeEesOtherRows(sql, companyCode, updated); }
            catch (cleanupErr) { console.error('[timesheet-entries] dust EES rollback cleanup failed:', cleanupErr.message); }
          }
          if (needsEesOther) {
            try { await removeEesOtherRows(sql, companyCode, updated); }
            catch (cleanupErr) { console.error('[timesheet-entries] EES Other rollback cleanup failed:', cleanupErr.message); }
          }
          // The hauling answer was written BEFORE the injection, so it has to
          // come back too. It is not cosmetic: left behind, the entry reads as
          // pending while its hours have already moved out of prevailing in the
          // Hours Report and the Excel export — for an approval that never
          // happened.
          if (haulTypeChanged) {
            try {
              await sql`
                UPDATE timesheet_entries SET haul_type = ${priorHaulType}, updated_at = NOW()
                WHERE id = ${id} AND company_code = ${companyCode}
              `;
            } catch (cleanupErr) {
              console.error('[timesheet-entries] haul_type rollback failed:', cleanupErr.message);
            }
          }
          await sql`
            UPDATE timesheet_entries
            SET status              = 'submitted',
                approved_at         = NULL,
                approved_by_user_id = NULL,
                approved_by_name    = NULL,
                split_destinations  = NULL,
                haul_hours          = NULL,
                haul_off_site_hours = NULL,
                updated_at          = NOW()
            WHERE id = ${id} AND company_code = ${companyCode}
          `;
          return res.status(500).json({
            error: 'Approval rolled back: failed to write cost tracking rows',
            detail: injErr.message,
          });
        }
      }

      // Injection landed (or there was none to do) — now the entry can safely
      // record the unit payroll typed. See the note by unitGiven above.
      let approvedRow = updated;
      if (unitGiven) {
        const [withUnit] = await sql`
          UPDATE timesheet_entries
          SET truck_unit = ${unitValue}, updated_at = NOW()
          WHERE id = ${id} AND company_code = ${companyCode}
          RETURNING *
        `;
        if (withUnit) approvedRow = withUnit;
      }

      // Reclassifying a day's haul answer moves the driver's hours between
      // prevailing and standard — real money on his cheque — so it goes on the
      // record with who did it and what it was before. The same handler already
      // logs the truck unit and the dust row counts; this is the one field that
      // changes what somebody is paid.
      const haulAudit = haulTypeChanged
        ? { haul_type_from: priorHaulType, haul_type_to: (existing.haul_type || null) }
        : null;
      await writeAudit(
        sql, companyCode, payload, id, 'APPROVE',
        splitRows ? Object.assign({ split_row_count: splitRows.length },
          // Which divisions this day's cost was sent to, when it went anywhere
          // but its own. Cost landing on another division's board is exactly
          // the kind of thing whoever finds it there needs to be able to trace.
          splitDests.length ? { split_destinations: splitDests } : null,
          haulAudit)
          : quarryInject ? Object.assign({ quarry_activity: quarryInject.activity },
              // insertQuarryRow deletes and re-pushes the row on every edit, so
              // the row itself remembers nothing. Which material this day was
              // credited to is a figure the quarry office reports on — name it
              // here, where it survives.
              quarryInject.fields && quarryInject.fields.productName
                ? { quarry_product: quarryInject.fields.productName } : null)
          : (needsTrucking || needsDust)
            ? {
                trucking_injected: needsTrucking,
                dust_tracking_injected: needsDust,
                // How many customers/pads the day was split across, so an audit
                // of a two-row haul doesn't read as a double-post. Both tabs get
                // one row per haul, and the two counts are reported separately
                // because only one of them is a split when a trucking entry goes
                // through this path.
                dust_row_count: needsDust
                  ? (dustInject || [{}]).filter(l => legDest(l) === 'dust').length : undefined,
                // Told apart from the tracking count because they are different
                // grids: an audit that folded them together would read a
                // three-haul day as three UB rows when one of them billed
                // material and one billed nobody.
                dust_ob_row_count: needsDust
                  ? (dustInject || [{}]).filter(l => legDest(l) === 'ob').length : undefined,
                dust_ees_row_count: needsDust
                  ? (dustInject || [{}]).filter(l => legDest(l) === 'ees').length : undefined,
                truck_row_count: needsTrucking
                  ? ((truckingInject && truckingInject.rows) || [{}]).length : undefined,
              }
          : needsEesOther ? { ees_other_injected: true } : null,
        dbToEntry(approvedRow),
      );
      return res.json(await entryJson(sql, companyCode, approvedRow));
    }

    // ── POST ?action=precode — PROPOSE a split, approving nothing ─────────
    // The coder's only write, and the mirror image of resplit below: resplit
    // re-authors a breakdown after approval, this one authors it before.
    // Neither touches status.
    //
    // What it deliberately does NOT do is the whole of its safety. It never
    // calls insertSplitRows or injectSplitDestinations, so no daily_tracking
    // row, no blob row and no cost of any kind can come out of it. It never
    // writes status, so it cannot move a day out of pending. It writes one
    // JSONB column and four stamps, and the only thing that ever reads them is
    // the approve modal's pre-fill. A coder holding this endpoint and nothing
    // else can suggest an answer and can do nothing whatever with it.
    //
    // Approval therefore remains the single bridge into job cost by
    // construction — not by a check someone could later delete.
    if (req.method === 'POST' && req.query.action === 'precode') {
      if (!canCode) {
        return res.status(403).json({ error: 'Payroll access is required' });
      }
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      // The day's updated_at as the caller read it, when it sends one: the
      // Coding page's sheet sends the time of the copy it opened, and Mathis's
      // pre-code card the time of the copy it was built on, so codes typed
      // over a day that changed since (re-coded from a card, its hours edited
      // by payroll) never replace that change. Without it (an older open copy
      // of the page) this writes exactly as it always has. Compared to the
      // millisecond, as the entry PUT does.
      const rawPreExpect = req.body && req.body.expectUpdatedAt;
      let preExpectAt = null;
      if (rawPreExpect != null && rawPreExpect !== '') {
        const t = Date.parse(String(rawPreExpect));
        if (!Number.isFinite(t)) return res.status(400).json({ error: 'expectUpdatedAt must be a timestamp' });
        preExpectAt = new Date(t).toISOString();
      }
      const PRE_CHANGED = 'This day changed since you opened it — it was coded again or its hours were changed. Your codes were not saved: close it and open it again.';

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });

      // Only a day still waiting on its supervisor can be pre-coded. An
      // approved entry's breakdown is resplit's business and payroll's alone;
      // a draft has not been filed yet and its hours can still move underneath
      // the proposal.
      if (existing.status !== 'submitted') {
        return res.status(409).json({
          error: existing.status === 'approved'
            ? 'This entry is already approved — its breakdown is edited from payroll.'
            : 'This entry has not been submitted yet.',
        });
      }
      if (existing.entry_type !== 'daily') {
        return res.status(400).json({ error: 'Only a daily entry carries cost codes' });
      }
      // Quarry, trucking and dust ask for rates, haul fees and billing
      // destinations at approval rather than cost codes. Those are pricing
      // decisions and they stay with the approver, so there is nothing here
      // for a coder to propose.
      if (!AUTO_INJECT_DIVISIONS.includes(existing.division)) {
        return res.status(400).json({
          error: `Cost codes are only entered for ${AUTO_INJECT_DIVISIONS.join(', ')} days`,
        });
      }
      if (!existing.job_id) {
        return res.status(400).json({ error: 'This entry has no job to code against' });
      }

      // SCOPE. A coder may only touch a day on a job he himself worked, or a
      // day whose employee named him as its supervisor — the same two paths
      // ?scope=crew lists from, enforced again on the write so that neither
      // half can be the only guard. Somebody who can approve is not narrowed:
      // payroll coding a day early is just payroll working ahead.
      //
      // Asked of readCrewDays, the list's own query, so the two cannot drift:
      // a copy that did would show a coder days he cannot save or save days he
      // was never shown.
      if (isCoder) {
        // Once he has sent it, the day is the approver's. Re-coding it now
        // would change the codes under somebody who may already be reading
        // them, with nothing on his screen to say they moved — and whatever
        // is wrong with them, the approver can change it himself. Asked
        // before scope, because sending points the day away from him: past
        // that point the scope test would refuse him as a stranger to a day
        // he coded himself, which is true of nothing and helps nobody.
        if (existing.sent_at && Number(existing.sent_by_user_id) === Number(userId)) {
          return res.status(409).json({
            error: `You already sent this day to ${existing.supervisor_name || 'its supervisor'} — they can change the codes when they approve it.`,
          });
        }
        const [mine] = await readCrewDays(sql, { companyCode, userId: safeInt(userId), id });
        if (!mine || !(mine.reach_same_job || mine.reach_names_me)) {
          return res.status(403).json({
            error: 'You can only code a day that names you as its supervisor, or a day on a job you worked yourself.',
          });
        }
        // Sent by somebody else — another foreman on the same job. It is the
        // approver's now for the same reason.
        if (existing.sent_at) {
          return res.status(409).json({
            error: `This day was already sent to ${existing.supervisor_name || 'its supervisor'} — they can change the codes when they approve it.`,
          });
        }
      }
      if (preExpectAt && new Date(existing.updated_at).getTime() !== new Date(preExpectAt).getTime()) {
        return res.status(409).json({ error: PRE_CHANGED });
      }

      // ── What a proposal may carry ────────────────────────────────────
      // CLASSIFICATION, and the API — not merely the screen — is what holds it
      // to that. Three fields belong to the approval rather than to the
      // question "what phase was this work?":
      //
      //   dest        routes this row's cost into another division's ledger
      //   is_haul     says the truck bought this labour, pricing it at $0
      //   haul_type   decides whether the hours keep the prevailing premium
      //
      // Stripped for EVERY proposer, not only a coder: an approver may precode
      // a day too, and a proposal of his carrying these would flow through the
      // bulk panel verbatim with no modal open and no review warning.
      //
      // `equipment` is NOT among them, and that is a deliberate reversal. It
      // was stripped on the reasoning that a machine on a row prices at that
      // machine's hourly rate, so naming it is a money decision — but the
      // decision it actually settles is WHICH IRON WAS ON THE JOB, and the man
      // coding the day is the one who watched it run. The rate is not his to
      // give: it comes from the equipment list at approval, exactly as it does
      // for a machine the approver types himself. What was really being
      // protected was the approver's chance to look, and he still has it —
      // nothing here injects a cost row, and his modal opens on these names
      // with the same "check them, change anything wrong" banner the codes get.
      // Stripping it only meant the machine was reconstructed days later from a
      // schedule by somebody who was not there, which is the failure the
      // equipment question exists to remove.
      //
      // Stripped off the RAW BODY, before validateSplit, so the row is checked
      // in the shape it will actually be stored in. Doing it afterwards let a
      // row through in one shape and kept it in another: normalizeSplitRow
      // waives the cost-code requirement for a row bound for trucking, dust or
      // quarry, so a body naming one of those as its dest passed validation
      // with no code at all — and then had its dest removed, leaving a stored
      // proposal that no approval could ever accept.
      const rawSplit = Array.isArray(req.body && req.body.split) ? req.body.split : [];
      const cleanSplit = rawSplit.map(r => {
        if (!r || typeof r !== 'object') return r;
        const out = Object.assign({}, r);
        delete out.dest; delete out.is_haul; delete out.haul_type;
        return out;
      });

      // ── The drive, as the man on the job counts it ───────────────────
      // Optional, and absent means "the timesheet's figure stands", which is
      // every proposal written before this existed. Present, it is what the
      // split below is balanced against — and it changes NOTHING about the
      // entry: travel_to_site_hours, travel_to_shop_hours and travel_hours are
      // not written here and are not writable by a coder anywhere. It is a
      // number sitting beside the proposal for the approver to accept or
      // ignore, and until he does, the day still pays exactly what was filed.
      // null until the body names one, so validateSplit can tell "he said the
      // drive was two hours" from "he said nothing and the entry's figure
      // stands" — the second must not be held to the travel-row rule below.
      let namedTravel = null;
      if (req.body && req.body.travel_hours != null && req.body.travel_hours !== '') {
        const t = Number(req.body.travel_hours);
        if (!Number.isFinite(t) || t < 0 || t > 24) {
          return res.status(400).json({ error: 'travel_hours must be between 0 and 24' });
        }
        namedTravel = _r2(t);
      }
      // What gets STORED is always a figure, agreed or not, so payroll can tell
      // "he agreed with the timesheet" from "nobody was asked".
      const proposedTravel = namedTravel == null ? _r2(existing.travel_hours) : namedTravel;

      // The same validation the approver's own split gets, including the
      // balance — against computed_hours plus the drive THIS proposal names,
      // rather than the one on the entry. A proposal that does not add up is
      // refused here rather than waiting to fail under the approver's hand at
      // the last step.
      const { rows: proposedRows, error: preErr } = validateSplit(cleanSplit, existing, namedTravel);
      if (preErr) return res.status(400).json({ error: preErr });
      const proposed = await renameSplitRows(sql, companyCode, proposedRows, existing.division, existing.job_id);

      // ── A SUB CODE ON EVERY ROW ──────────────────────────────────────
      // normalizeSplitRow asks for a cost code OR a sub code, because that is
      // all an approver's own split has ever needed: he is looking at the row
      // as he writes it, and a job whose bid items carry no sub codes is his to
      // judge. A proposal is read days later by somebody who was not on the
      // job, and "101" with the sub code left blank is the one shape he cannot
      // check — it looks complete and says nothing about which part of 101 the
      // hours belong to. The sub code is where the production rate lives, so a
      // blank one is a cost row that can never be measured against a bid.
      //
      // Free text with suggestions on the screen, so no job's missing bid items
      // can strand a coder: where the list offers nothing he types what the
      // work was. This applies to every precode, an approver's included — a
      // proposal is read the same way whoever wrote it.
      for (let i = 0; i < proposed.length; i++) {
        if (!String(proposed[i].cost_code || '').trim()) {
          return res.status(400).json({ error: `split[${i}] needs a cost code` });
        }
        if (!String(proposed[i].sub_code || '').trim()) {
          return res.status(400).json({
            error: `split[${i}] needs a sub code — every row coded here has to say which part of the cost code it belongs to`,
          });
        }
      }

      // status = 'submitted' in the WHERE is a compare-and-swap, not
      // decoration: the supervisor may approve this very entry between the
      // read above and this write, and without it a late proposal would
      // overwrite the split he just accepted — and the cost rows already
      // injected from it would no longer match the column that claims to
      // describe them.
      const [preUpdated] = await sql`
        UPDATE timesheet_entries
        SET proposed_split   = ${JSON.stringify(proposed)}::jsonb,
            coded_by_user_id = ${userId},
            coded_by_name    = ${username},
            coded_at         = NOW(),
            -- The total this proposal ALLOCATES, which is the day's work hours
            -- plus the drive it names — not the drive on the entry. Where the
            -- two agree this is the same figure it has always been. Where they
            -- do not, the mismatch against the entry is the signal payroll
            -- reads as "somebody is asking for a different drive"; see
            -- proposed_travel_hours in neon-schema.sql.
            coded_for_hours  = ${splitExpectedHours(existing, proposedTravel)},
            proposed_travel_hours = ${proposedTravel},
            coded_source     = 'precode',
            updated_at       = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
          AND status     = 'submitted'
          -- The four columns that say WHICH day this is. Status alone is not
          -- enough: payroll may move a submitted entry to another job, date or
          -- division while this proposal is being written, and the PUT that
          -- moves it clears the coding columns precisely because a proposal
          -- describes one day. A write landing just after that move would put
          -- the old job's codes back on the new one, past the guard meant to
          -- stop exactly that.
          AND entry_type = ${existing.entry_type}
          AND division   = ${existing.division}
          AND job_id     = ${existing.job_id}
          AND work_date  = ${safeDate(existing.work_date)}::date
          -- And, for a coder, not sent on meanwhile. The check above read the
          -- row before this write; a send landing in between would otherwise
          -- have its codes replaced under the approver it was just handed to.
          AND (${!isCoder}::boolean OR sent_at IS NULL)
          -- And the caller's own compare, when it sent one (preExpectAt above):
          -- a write landing between the read and this statement is not
          -- coded over.
          AND (${preExpectAt}::timestamptz IS NULL
               OR date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', ${preExpectAt}::timestamptz))
        RETURNING *
      `;
      if (!preUpdated) {
        return res.status(409).json({
          error: preExpectAt ? PRE_CHANGED
            : 'This day changed while you were coding it — it was approved, sent on, or payroll moved it to another job or date. Your codes were not saved.',
        });
      }

      await writeAudit(
        sql, companyCode, payload, id, 'PRECODE',
        {
          proposed_row_count: proposed.length,
          coded_for_hours:    splitExpectedHours(existing, proposedTravel),
          // Both figures, always — the one he gave and the one the day was
          // filed with. A drive that was changed and a drive that was agreed
          // with read identically from the proposal alone, and only one of
          // them is a claim about somebody else's paid hours.
          proposed_travel_hours: proposedTravel,
          filed_travel_hours:    Number(existing.travel_hours) || 0,
          // WHICH day, and whose. One of a coder's two ways into a crew is a
          // day he filed himself, and that is a record he writes — he cannot
          // reach a crew that way without naming their job on his own
          // timesheet, which is a permanent entry in his name claiming he was
          // there, but it is still his assertion. Naming the day here is what
          // makes a coder working a job he was never on visible to anyone
          // reading the log.
          employee:      existing.username,
          division:      existing.division,
          job_id:        existing.job_id,
          job_label:     existing.job_label,
          work_date:     safeDate(existing.work_date),
          by_coder:      isCoder,
          // Both names, on every proposal. The point of separating coding from
          // approving is that the record can say who answered what — today the
          // same fact is a phone call nobody wrote down.
          cost_codes: proposed.map(r => ({
            cost_code: r.cost_code, sub_code: r.sub_code, labor_hours: r.labor_hours,
            // The machine and its hours, logged with the codes rather than
            // beside them. A proposal may now name iron, and a machine on a
            // row is what the job is billed an hourly rate for — so the log
            // has to say which one somebody put there and for how long.
            equipment: r.equipment, equip_hours: r.equip_hours,
          })),
        },
        dbToEntry(preUpdated),
      );

      return res.json(await entryJson(sql, companyCode, preUpdated));
    }

    // ── GET ?action=send_targets — who a coded day can be sent to ─────────
    // See readSendTargets. Open to anyone who can code, since sending is the
    // coder's last step; the list is names only.
    if (req.method === 'GET' && req.query.action === 'send_targets') {
      if (!canCode) {
        return res.status(403).json({ error: 'Payroll access is required' });
      }
      return res.json({ targets: await readSendTargets(sql, companyCode, userId) });
    }

    // ── POST ?action=send — hand a coded day to the supervisor who approves it
    // Body: { to: <employees.id from send_targets> }
    //
    // The crew picks their foreman as supervisor so their day reaches his
    // queue; he codes it; this hands it on. It re-points supervisor_id and
    // supervisor_name at the approver he picked, so the day turns up under
    // that name in payroll's Pending Review exactly as if the crew had picked
    // the approver themselves — nothing on the approving side changes. It
    // approves nothing, injects nothing and leaves status alone: the approver
    // still opens it, sees the codes pre-filled, and can change any of them.
    //
    // Refused until the day carries codes that still add up. "Send" is the
    // foreman saying he is done; a day he has not coded is not done, and a
    // proposal whose hours have moved underneath it would open on the
    // approver's screen as a blank form with a warning.
    if (req.method === 'POST' && req.query.action === 'send') {
      if (!canCode) {
        return res.status(403).json({ error: 'Payroll access is required' });
      }
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });
      const to = safeInt(req.body && req.body.to);
      if (!to) return res.status(400).json({ error: 'Pick the supervisor to send it to' });

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });
      if (existing.status !== 'submitted') {
        return res.status(409).json({
          error: existing.status === 'approved'
            ? 'This day is already approved.'
            : 'This entry has not been submitted yet.',
        });
      }
      if (existing.entry_type !== 'daily' || !AUTO_INJECT_DIVISIONS.includes(existing.division)
          || !existing.job_id) {
        return res.status(400).json({ error: 'Only a coded turf, paving, kiewit or mansio day can be sent' });
      }

      // SCOPE — narrower than coding. A coder may CODE any day on a job he
      // worked, but he may only SEND a day whose employee named him. Sending
      // re-points who approves the day, and a day whose crew named an approver
      // is already on its way to the person they chose: his codes will be on
      // it when they open it, and re-pointing it at somebody else would pull
      // it out of their queue over the crew's own answer. So sending only ever
      // moves a day AWAY from him, never between two other people.
      if (isCoder) {
        // Before scope: once sent, the day no longer names him, and the scope
        // test would refuse him as a stranger to a day he coded himself.
        if (existing.sent_at && Number(existing.sent_by_user_id) === Number(userId)) {
          return res.status(409).json({
            error: `You already sent this day to ${existing.supervisor_name || 'its supervisor'}.`,
          });
        }
        const [mine] = await readCrewDays(sql, { companyCode, userId: safeInt(userId), id });
        if (!mine || !mine.reach_names_me) {
          return res.status(mine && mine.reach_same_job ? 409 : 403).json({
            error: mine && mine.reach_same_job
              ? `${existing.username || 'This employee'} named ${existing.supervisor_name || 'another supervisor'} as supervisor, so the day already goes to them — your codes will be on it when they approve it.`
              : 'You can only send a day that names you as its supervisor.',
          });
        }
        if (existing.sent_at) {
          return res.status(409).json({
            error: `This day was already sent to ${existing.supervisor_name || 'its supervisor'}.`,
          });
        }
      }

      // Coded, and still describing this day — the same test coding.html's
      // proposalStale and payroll's pre-fill apply, so a day that would open
      // on the approver's screen as "codes no longer add up" cannot be sent.
      const split = Array.isArray(existing.proposed_split) ? existing.proposed_split : [];
      if (!split.length) {
        return res.status(409).json({ error: 'Code this day before you send it.' });
      }
      if (existing.coded_for_hours != null
          && Math.abs(Number(existing.coded_for_hours)
                      - splitExpectedHours(existing, existing.proposed_travel_hours)) > 0.001) {
        return res.status(409).json({
          error: "This day's hours changed after it was coded — redo the codes, then send it.",
        });
      }

      const [target] = await readSendTargets(sql, companyCode, userId, to);
      if (!target) {
        return res.status(400).json({
          error: 'Send it to a supervisor who approves payroll — pick one from the list.',
        });
      }

      // Compare-and-swap on everything checked above: still pending, still
      // the same day, and still carrying the very codes that were checked. An
      // approval, a move to another job, or a re-code landing between the read
      // and this write must not be sent on the strength of the old row.
      const [sent] = await sql`
        UPDATE timesheet_entries
           SET supervisor_id   = ${target.id},
               supervisor_name = ${target.name},
               sent_at         = NOW(),
               sent_by_user_id = ${userId},
               sent_by_name    = ${username},
               updated_at      = NOW()
         WHERE id = ${id} AND company_code = ${companyCode}
           AND status     = 'submitted'
           AND entry_type = ${existing.entry_type}
           AND division   = ${existing.division}
           AND job_id     = ${existing.job_id}
           AND work_date  = ${safeDate(existing.work_date)}::date
           -- The codes themselves, not coded_at: a timestamp read into JS
           -- loses its microseconds, and would never compare equal again.
           AND proposed_split = ${JSON.stringify(split)}::jsonb
           AND coded_for_hours       IS NOT DISTINCT FROM ${existing.coded_for_hours}::numeric
           AND proposed_travel_hours IS NOT DISTINCT FROM ${existing.proposed_travel_hours}::numeric
           -- And still addressed where it was when scope was checked: payroll
           -- re-pointing the day, or another send, in between must not be
           -- overwritten by this one.
           AND supervisor_id   IS NOT DISTINCT FROM ${existing.supervisor_id}::int
           AND supervisor_name IS NOT DISTINCT FROM ${existing.supervisor_name}::text
         RETURNING *
      `;
      if (!sent) {
        return res.status(409).json({
          error: 'This day changed while you were sending it — it was approved, moved, re-coded or re-addressed. Nothing was sent.',
        });
      }

      await writeAudit(
        sql, companyCode, payload, id, 'SEND',
        {
          employee:        existing.username,
          division:        existing.division,
          job_id:          existing.job_id,
          job_label:       existing.job_label,
          work_date:       safeDate(existing.work_date),
          // Who the crew had named, and who it went to. The row itself only
          // keeps the second, so this is where the crew's own answer lives on.
          from_supervisor: existing.supervisor_name || null,
          to_supervisor:   target.name,
          coded_by:        existing.coded_by_name || null,
          by_coder:        isCoder,
        },
        dbToEntry(sent),
      );

      return res.json(await entryJson(sql, companyCode, sent));
    }

    // ── POST ?action=resplit — re-author the split on an approved entry ──
    // Payroll's "edit the cost-tracking breakdown" path for an already
    // approved entry. Deletes the prior injected rows for this entry, then
    // inserts the new split. Same validation as approve. Status stays
    // 'approved' — this is purely the breakdown, not the approval state.
    if (req.method === 'POST' && req.query.action === 'resplit') {
      if (!canAdmin) {
        return res.status(403).json({ error: 'Payroll admin access is required' });
      }
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });
      if (existing.status !== 'approved') {
        return res.status(409).json({ error: 'Resplit is only allowed on approved entries' });
      }
      // A leg this edit drops from a tab it still posts to is tombstoned like
      // a destination it no longer posts to (the injectors' droppedTombs, the
      // removers' tomb), and the edit waits for the tabs' lists to be free
      // before it changes anything, so a busy tab refuses it whole.
      const rsTomb = { reason: 'resplit', via: 'payroll-resplit', by: payload && payload.username };
      await waitTeardownFree(sql, companyCode, teardownPrefixes(existing));

      // Quarry re-edit: rewrite the injected quarry blob row. insertQuarryRow
      // deletes the prior injected row(s) for this entry before appending, so
      // there's no separate delete step here.
      if (existing.entry_type === 'daily' && existing.division === 'quarry') {
        const { activity } = parseQuarryJob(existing.job_id);
        if (!activity) {
          return res.status(400).json({
            error: 'This quarry entry is missing a Daily/Crushing activity on its job.',
          });
        }
        const { fields, error } = validateQuarryInjection(activity, req.body && req.body.quarry);
        if (error) return res.status(400).json({ error });
        try {
          await withTomb(rsTomb, () => insertQuarryRow(sql, companyCode, existing, activity, fields));
        } catch (injErr) {
          console.error('[timesheet-entries] quarry resplit failed:', injErr.message);
          return res.status(500).json({
            error: 'Edit failed: could not rewrite the quarry tracking row. Retry.',
            detail: injErr.message,
          });
        }
        await writeAudit(
          sql, companyCode, payload, id, 'ADMIN_EDIT',
          { resplit: true, quarry_activity: activity },
          dbToEntry(existing),
        );
        return res.json(await entryJson(sql, companyCode, existing));
      }

      // Dust EES re-edit: the standing-activity day (Pre Loading / Washing),
      // whose approval posts one row to the division's EES Other tab. Disjoint
      // from both gates below by construction — needsTruckTrackingRow and
      // needsDustTrackingRow each exclude an EES job, because that work is not a
      // customer haul — so the order of these branches carries no meaning.
      //
      // Everything the tab shows is timesheet-fed except the office's own rate,
      // and these six columns are the part payroll can correct. So the edit
      // writes them back onto the entry FIRST and re-injects from it: the row is
      // rebuilt from the entry on every later re-injection, and writing only the
      // row would be reverted by the next un-approve/re-approve.
      // insertEesOtherRow rewrites this entry's row in place and carries the
      // rate across (EES_OTHER_TAB_FIELDS), so correcting a job number cannot
      // cost the dust office the figure it bills at.
      // The INJECTION gate, deliberately narrow. The teardowns ask nothing at
      // all — they sweep every entry, because a customer haul's per-leg rows
      // and anything the division override sent here have to be found too.
      // Editing one of those is the haul modal's job, below. This branch owns
      // only the standing-activity row, so it asks the same question
      // insertEesOtherRow's writer does.
      if (existing.entry_type === 'daily'
          && existing.division === 'dust' && isEesJob(existing.job_id)) {
        const { fields, error } = validateEesInjection(req.body && req.body.ees);
        if (error) return res.status(400).json({ error });
        const [reEes] = await sql`
          UPDATE timesheet_entries SET
            ees_unit       = ${fields.unit},
            ees_customer   = ${fields.customer},
            ees_location   = ${fields.location},
            ees_name       = ${fields.name},
            ees_job_number = ${fields.job_number},
            ees_billing    = ${fields.billing},
            updated_at     = NOW()
          WHERE id = ${id} AND company_code = ${companyCode}
          RETURNING *
        `;
        const eesEntry = reEes || existing;
        try {
          await withTomb(rsTomb, () => insertEesOtherRow(sql, companyCode, eesEntry));
        } catch (injErr) {
          console.error('[timesheet-entries] EES resplit failed:', injErr.message);
          // The columns landed and the row did not, so the two disagree until a
          // retry — say which half held, or payroll re-types an edit that is
          // already on the entry and wonders why the tab never moved.
          return res.status(500).json({
            error: 'Edit failed: the entry was updated but the EES Other row could not be rewritten. Retry.',
            detail: injErr.message,
          });
        }
        await writeAudit(
          sql, companyCode, payload, id, 'ADMIN_EDIT',
          { resplit: true, ees_other: true, ees_billing: fields.billing },
          dbToEntry(existing),
        );
        return res.json(await entryJson(sql, companyCode, eesEntry));
      }

      // Trucking re-edit: rewrite the injected Truck Tracking row with the new
      // haul fee / division / unit. insertTruckingRow removes the prior injected
      // row for this entry before appending, so there's no separate delete step.
      //
      // A dust customer haul answers BOTH gates and rewrites both of its rows in
      // one edit — the modal shows the two tabs' fields together, so saving it
      // has to land in both places or they drift apart.
      const reTruck = needsTruckTrackingRow(existing);
      const reDust  = needsDustTrackingRow(existing);
      if (reTruck || reDust) {
        const { fields, error } = validateTruckingInjection(req.body && req.body.trucking);
        if (error) return res.status(400).json({ error });
        // Validated before either write, so a bad gallons figure is a 400 that
        // changed nothing rather than a half-applied edit. On a dust haul this
        // is the whole day's breakdown: legs the edit dropped are taken back by
        // insertDustTrackingRows, so re-editing three customers down to two
        // leaves no third invoice line behind.
        const dustParsed = validateDustInjection(req.body && req.body.dust);
        if (dustParsed.error) return res.status(400).json({ error: dustParsed.error });

        // A save that names ONE haul rewrites the day as one haul, and every
        // other haul's row — and its Intercompany billing entry — goes with it.
        // That is right when the approver removed those hauls in the modal, and
        // wrong when the client simply predates splitting: a payroll page cached
        // from before it sends no `rows` key at all, which parses as a single
        // derive-everything leg and would silently un-bill the rest of the day.
        //
        // The read side is deliberately old-client-safe (?action=split still
        // answers with `row` beside `rows`), so the write side refuses rather
        // than letting a stale tab destroy what it cannot see. Reloading payroll
        // is the whole fix, and the message says so.
        const askedTruck = !!(req.body && req.body.trucking && Array.isArray(req.body.trucking.rows));
        const askedDust  = !!(req.body && req.body.dust && Array.isArray(req.body.dust.rows));
        // How many hauls this day was actually approved as. On the dust side
        // that is the HIGHEST leg posted across ALL THREE grids, not the count
        // in any one: a day whose middle haul billed material has one tracking
        // row at leg 1, one at leg 3 and one Other Billing row at leg 2, and
        // counting a single grid would call a three-haul day a two-haul one —
        // letting exactly the stale single-leg save this guard exists to refuse
        // straight through. Every grid a haul can reach has to be asked, or the
        // day is undercounted the moment one is left out.
        const dustLegs = reDust
          ? await Promise.all([
              dustSplitForEntry(sql, companyCode, existing),
              obSplitForEntry(sql, companyCode, existing),
              eesSplitForEntry(sql, companyCode, existing),
            ])
          : null;
        const dustPosted = dustLegs
          ? dustLegs.flatMap(x => x.rows).reduce((n, r) => Math.max(n, Number(r.leg) || 0), 0)
          : 0;
        // The HIGHEST leg posted here, not the count — same reason the dust
        // side takes a maximum. A dust day posts a Truck Tracking row only for
        // the hauls billed off Other Billing, so a three-haul day can hold one
        // row at leg 3 and counting the rows would call it a one-haul day,
        // letting exactly the stale single-leg save this guard exists to refuse
        // straight through.
        const truckPosted = reTruck
          ? (await truckingSplitForEntry(sql, companyCode, existing)).rows
              .reduce((n, r) => Math.max(n, Number(r.leg) || 0), 0)
          : 0;
        const posted = Math.max(truckPosted, dustPosted);
        if (posted > 1 && ((reTruck && !askedTruck) || (reDust && !askedDust))) {
          return res.status(409).json({
            error: `This day was approved as ${posted} hauls, and this edit only describes one. `
                 + 'Reload Payroll and open Edit Row again — an out-of-date page cannot edit a split day.',
            posted_haul_count: posted,
          });
        }
        try {
          if (reTruck) {
            // The whole day's hauls, so the write can skip the legs the dust
            // office bills off its tracking grid — and prune the row off a leg
            // this edit just re-pointed from material to UB, which is the one
            // path that ever takes a Truck Tracking row back without the entry
            // itself changing.
            await withTomb(rsTomb, () => insertTruckingRows(sql, companyCode, existing, fields, { dustLegs: dustParsed.rows }));
          }
        } catch (injErr) {
          console.error('[timesheet-entries] trucking resplit failed:', injErr.message);
          return res.status(500).json({
            error: 'Edit failed: could not rewrite the Truck Tracking row. Retry.',
            detail: injErr.message,
          });
        }
        // The unit goes onto the entry as soon as the row that carries it
        // exists, and BEFORE the dust write — which can fail and return, and
        // used to leave the Truck Tracking row stamped with the new unit while
        // the entry still held the old one. The next re-injection reads the
        // entry, so that gap silently reverted the unit on the following edit.
        let truckEntry = existing;
        if (reTruck && fields.unit != null) {
          const [reUnit] = await sql`
            UPDATE timesheet_entries
            SET truck_unit = ${fields.unit || null}, updated_at = NOW()
            WHERE id = ${id} AND company_code = ${companyCode}
            RETURNING *
          `;
          if (reUnit) truckEntry = reUnit;
        }
        // The dust half of the same edit. Reported separately because the two
        // rows live in different tabs: told only "the edit failed", payroll
        // would not know that the haul fee it just corrected did land.
        try {
          if (reDust) await withTomb(rsTomb, async () => {
            await insertDustTrackingRows(sql, companyCode, existing, dustParsed.rows);
            // Written second so the two calls see the same list of legs and
            // each prunes what it no longer owns: a haul the approver just
            // flipped from UB to material is deleted by the first call and
            // created by this one, which is why a flip is a move rather than a
            // row in both grids.
            await insertObRows(sql, companyCode, existing, dustParsed.rows);
            // Third for the same reason, so a haul flipped onto — or off —
            // "Other Billing - Non Billable" moves rather than duplicating.
            await insertEesOtherRows(sql, companyCode, existing, dustParsed.rows);
          });
        } catch (injErr) {
          console.error('[timesheet-entries] dust resplit failed:', injErr.message);
          return res.status(500).json({
            error: 'Edit failed: the Truck Tracking rows were updated but the dust billing rows could not be rewritten. Retry.',
            detail: injErr.message,
          });
        }
        await writeAudit(
          sql, companyCode, payload, id, 'ADMIN_EDIT',
          {
            resplit: true,
            trucking: reTruck,
            dust_tracking: reDust,
            dust_row_count: reDust
              ? dustParsed.rows.filter(l => legDest(l) === 'dust').length : undefined,
            dust_ob_row_count: reDust
              ? dustParsed.rows.filter(l => legDest(l) === 'ob').length : undefined,
            dust_ees_row_count: reDust
              ? dustParsed.rows.filter(l => legDest(l) === 'ees').length : undefined,
            truck_row_count: reTruck ? ((fields.rows) || [{}]).length : undefined,
            truck_unit: fields.unit != null ? (fields.unit || '') : undefined,
          },
          dbToEntry(existing),
        );
        return res.json(await entryJson(sql, companyCode, truckEntry));
      }

      if (existing.entry_type !== 'daily' || !AUTO_INJECT_DIVISIONS.includes(existing.division)) {
        return res.status(400).json({ error: 'Resplit applies only to daily entries in turf/paving/kiewit/mansio/quarry/trucking' });
      }
      if (!existing.job_id) {
        return res.status(400).json({ error: 'Cannot inject: entry has no job_id (project)' });
      }

      const { rows: resplitRows, error } = validateSplit((req.body && req.body.split) || [], existing);
      if (error) return res.status(400).json({ error });
      const splitRows = await renameSplitRows(sql, companyCode, resplitRows, existing.division, existing.job_id);

      // Same rule as the approve path: an answer supplied here wins, an absent
      // key leaves the entry's own alone. This is the only way to correct a
      // mis-classified haul on a day that is already approved, short of
      // un-approving it — and the rows are about to be re-priced from it below.
      let rsPriorHaul = null, rsHaulChanged = false;
      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'haul_type')) {
        const nextHaul = safeHaulType(req.body.haul_type);
        if (nextHaul !== (existing.haul_type || null)) {
          rsPriorHaul = existing.haul_type || null;
          rsHaulChanged = true;
          await sql`
            UPDATE timesheet_entries SET haul_type = ${nextHaul}, updated_at = NOW()
            WHERE id = ${id} AND company_code = ${companyCode}
          `;
        }
        // Read by insertSplitRows below — the resplit path passes `existing`,
        // not a re-read row, so this one IS the pricing source.
        existing.haul_type = nextHaul;
      }

      // Delete the prior injected rows for this entry, then insert the new
      // split. We don't wrap this in a transaction (neon-serverless has
      // limited multi-statement transaction support) — the delete is safe
      // to retry because it's keyed on the entry, and the insert is
      // idempotent on row_id.
      await removeSplitRows(sql, companyCode, id, { reason: 'resplit', via: 'payroll-resplit', by: payload && payload.username });
      // A prior save may have routed rows into trucking, dust or quarry. Those
      // live in their own blobs, so removeSplitRows above — which only knows
      // daily_tracking — cannot see them, and re-injecting without clearing
      // them first would leave the old destination standing beside the new one.
      //
      // Except where this split posts again: those injectors rewrite their own
      // rows in place and carry the destination office's invoice columns across
      // while they do. Sweeping first would throw those away on every re-split.
      await removeSplitDestinationRows(sql, companyCode, existing, {
        keep: splitDestinationDivisions(existing, splitRows),
        tomb: rsTomb,
      });
      let rsDests = [];
      try {
        // Before the write, for the reason the approve path spells out: this
        // record is what keeps the destination tabs from sweeping these rows
        // away as orphans, so it must never lag behind them.
        await saveBlobBoundSplitRows(sql, companyCode, existing, splitRows);
        rsDests = await withTomb(rsTomb, () => injectSplitDestinations(sql, companyCode, existing, splitRows));
      } catch (injErr) {
        console.error('[timesheet-entries] resplit insert failed:', injErr.message);
        // split_destinations is deliberately left as written. It only ever makes
        // the destination tabs' sweeps keep MORE — a record naming rows that
        // were never written matches nothing and costs nothing, while clearing
        // it would expose any row that did land to being swept as an orphan
        // before the retry this error asks for. The retry rewrites both.
        return res.status(500).json({
          error: 'Resplit failed: prior rows deleted but new rows could not be written. Retry.',
          detail: injErr.message,
        });
      }

      // The rows have been re-priced from the new split; the entry's share of
      // prevailing has to follow them. Written after the injection, not before:
      // a resplit that fails leaves the OLD rows deleted and returns above, and
      // moving a driver's hours out of prevailing for a split that was never
      // written is the one way this column could lie about money.
      const rsHaulHours = haulWorkHoursOf(existing, splitRows);
      const rsOffHours  = offSiteHaulHoursOf(existing, splitRows);
      // The re-authored split is the accepted one now, for the same reason
      // approve writes its own back: un-approve deletes the injected rows, and
      // this column is the only place the approver's answer survives them. A
      // resplit that did not write back would leave the entry pre-filling an
      // older breakdown than the one its cost rows were just built from.
      const rsSplit = JSON.stringify(splitRows);
      const rsHours = splitExpectedHours(existing);
      await sql`
        UPDATE timesheet_entries
        SET haul_hours          = ${rsHaulHours},
            haul_off_site_hours = ${rsOffHours},
            proposed_split      = ${rsSplit}::jsonb,
            coded_by_user_id    = ${userId},
            coded_by_name       = ${username},
            coded_at            = NOW(),
            coded_for_hours     = ${rsHours},
            -- Same as approve: this split is the accepted one, so whatever
            -- drive a coder once asked for has been answered by it.
            proposed_travel_hours = NULL,
            coded_source        = 'approve',
            updated_at          = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      // The response and the audit both render from this object, so it has to
      // carry what was just written — exactly as haul_type does above. The
      // coding columns are part of that write now, and leaving them off meant
      // the ADMIN_EDIT snapshot recorded the split this resplit replaced while
      // claiming to describe the one it wrote.
      existing.haul_hours          = rsHaulHours;
      existing.haul_off_site_hours = rsOffHours;
      existing.proposed_split      = splitRows;
      existing.coded_by_user_id    = userId;
      existing.coded_by_name       = username;
      existing.coded_for_hours     = rsHours;
      existing.proposed_travel_hours = null;
      existing.coded_source        = 'approve';
      // The UPDATE above sets this to NOW(); without it here the audit record
      // of the very action that stamped coded_at reports the value it replaced.
      existing.coded_at            = new Date();

      await writeAudit(
        sql, companyCode, payload, id, 'ADMIN_EDIT',
        Object.assign({ resplit: true, split_row_count: splitRows.length },
          rsDests.length ? { split_destinations: rsDests } : null,
          rsHaulChanged
            ? { haul_type_from: rsPriorHaul, haul_type_to: (existing.haul_type || null) }
            : null),
        dbToEntry(existing),
      );
      return res.json(await entryJson(sql, companyCode, existing));
    }

    // ── POST ?action=unapprove — approved → submitted (payroll admin) ────
    // Reverses an approval. Deletes any injected daily_tracking rows so
    // the cost tracking tab reflects reality (entry is no longer approved
    // → its cost rows must go away). Audit log records the action with the
    // count of removed rows.
    if (req.method === 'POST' && req.query.action === 'unapprove') {
      if (!canAdmin) {
        return res.status(403).json({ error: 'Payroll admin access is required' });
      }
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });
      if (existing.status !== 'approved') {
        return res.status(409).json({ error: 'Only approved entries can be un-approved' });
      }
      // Nothing is taken out while another writer holds a list this day has
      // rows in: a busy tab refuses the un-approve whole, before anything
      // changes (lib/injected-stores.js waitTeardownFree).
      await waitTeardownFree(sql, companyCode, teardownPrefixes(existing));

      // Counts as it deletes, so the audit log captures how much cost went away.
      const cnt = await removeSplitRows(sql, companyCode, id, { reason: 'unapproved', via: 'payroll-unapprove', by: payload && payload.username });
      // Everything below used to be gated on the entry's OWN division: a turf
      // day could only have posted into daily_tracking, so there was nothing
      // else to look for. The division override broke that assumption — a turf
      // day can now have posted a Truck Tracking row, a dust row and a quarry
      // row — and a guard that skips the sweep leaves those standing after the
      // approval that created them is gone, billing customers for work payroll
      // has withdrawn.
      //
      // So the sweep is unconditional. Every remover finds its rows by the
      // entry id alone (see removeSplitDestinationRows), so this is correct for
      // an entry that used the override and costs a few empty blob reads for
      // one that did not.
      // Quarry keeps its rows in the fct_quarry_* blobs, trucking (and dust
      // customer work) in fct_truck_division, dust across its three grids —
      // none of them in daily_tracking. removeSplitDestinationRows clears every
      // one of them, so the tabs reflect the un-approval and the dust auto-sync
      // pulls any Intercompany entry those rows had created.
      const removed = cnt + await removeSplitDestinationRows(sql, companyCode, existing, {
        tomb: { reason: 'unapproved', via: 'payroll-unapprove', by: payload && payload.username },
      });
      const [updated] = await sql`
        UPDATE timesheet_entries
        SET status              = 'submitted',
            approved_at         = NULL,
            approved_by_user_id = NULL,
            approved_by_name    = NULL,
            split_destinations  = NULL,
            haul_hours          = NULL,
            haul_off_site_hours = NULL,
            updated_at          = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
        RETURNING *
      `;
      await writeAudit(
        sql, companyCode, payload, id, 'ADMIN_EDIT',
        { unapprove: true, removed_split_rows: removed },
        dbToEntry(updated),
      );
      return res.json(await entryJson(sql, companyCode, updated, { removed_split_rows: removed }));
    }

    // ── POST ?action=refresh-rates — re-resolve money on injected rows ──
    // The rate, job class and equipment price are copied onto an injected row
    // at approval time, so a row approved while a rate was missing from the
    // lists — or while the roster lookup could not match the login — keeps its
    // zeros forever. Un-approving and re-approving fixes one entry; this fixes
    // every approved entry in a date range in place.
    //
    // It only ever touches the four fields the approval derives, and never
    // hours, cost codes, equipment names or anything a supervisor can edit in
    // the division tab. A row whose employee still does not resolve is left
    // exactly as it is and reported back, so the answer is "add this person to
    // Manage Lists" rather than a silently zeroed rate.
    //
    // ?unpriced=1 narrows it to filling blanks, and is what a division tab
    // sends when its Manage Lists closes or its Reload is pressed: a man
    // approved before his rate was on the list posted at $0, and the rate cell
    // is locked on that tab, so typing the rate in afterwards changed nothing on
    // the job. In that mode only a $0 row is touched, a priced row keeps the
    // rate it was approved at (no restating old work after a raise), and a haul
    // — stamped, or a haul by the rule below — is skipped whole, so the fill
    // never moves anyone's prevailing hours. ?division= keeps it to one tab:
    // that tab's own rows, and on the blank fill, a row the tab's days sent to
    // another tab whose list does not hold the man. That row was priced off
    // this tab's list, so a rate typed in here is the one it was waiting for.
    if (req.method === 'POST' && req.query.action === 'refresh-rates') {
      if (!canAdmin) {
        return res.status(403).json({ error: 'Payroll admin access is required' });
      }
      const unpricedOnly = req.query.unpriced === '1';
      // ?dry=1: the same scan and the same reckoning, and nothing written —
      // not the cost rows, not the entries' haul hours, not the audit row.
      // The answer carries the same counts, plus the ids of the cost rows a
      // real run would rewrite (rowIds), so a caller can show what a run will
      // do and then tell whether it still would. Mathis's card is built from
      // it; the pages never send it.
      const dry = req.query.dry === '1';
      const dryRowIds = [];
      const onlyDivision = AUTO_INJECT_DIVISIONS.includes(req.query.division)
        ? req.query.division : null;
      const from = safeDate(req.query.from);
      const to   = safeDate(req.query.to);
      // Bounded so one call cannot outrun the serverless timeout. The caller
      // is told when it hit the cap so it can narrow the range.
      const SCAN_LIMIT = 1000;

      const scanRows = (from && to)
        ? await sql`
            SELECT dt.row_id, dt.division, dt.project_id, dt.employee, dt.job_class, dt.rate,
                   dt.equipment, dt.equip_unit_cost, dt.equip_hours,
                   dt.field_type, dt.cost_code, dt.sub_code, dt.is_haul,
                   dt.timesheet_entry_id, dt.labor_hours,
                   te.username, te.division AS entry_division,
                   te.haul_type, te.truck_unit,
                   te.computed_hours
            FROM daily_tracking dt
            JOIN timesheet_entries te
              ON te.id = dt.timesheet_entry_id AND te.company_code = dt.company_code
            WHERE dt.company_code = ${companyCode}
              AND dt.timesheet_entry_id IS NOT NULL
              AND te.status = 'approved'
              AND te.work_date >= ${from} AND te.work_date <= ${to}
              AND (${onlyDivision}::text IS NULL OR COALESCE(dt.division, 'turf') = ${onlyDivision}
                   OR (${unpricedOnly}::boolean AND te.division = ${onlyDivision}))
              AND (NOT ${unpricedOnly}::boolean OR COALESCE(dt.rate, 0) = 0)
            ORDER BY dt.row_id
            LIMIT ${SCAN_LIMIT}
          `
        : await sql`
            SELECT dt.row_id, dt.division, dt.project_id, dt.employee, dt.job_class, dt.rate,
                   dt.equipment, dt.equip_unit_cost, dt.equip_hours,
                   dt.field_type, dt.cost_code, dt.sub_code, dt.is_haul,
                   dt.timesheet_entry_id, dt.labor_hours,
                   te.username, te.division AS entry_division,
                   te.haul_type, te.truck_unit,
                   te.computed_hours
            FROM daily_tracking dt
            JOIN timesheet_entries te
              ON te.id = dt.timesheet_entry_id AND te.company_code = dt.company_code
            WHERE dt.company_code = ${companyCode}
              AND dt.timesheet_entry_id IS NOT NULL
              AND te.status = 'approved'
              AND (${onlyDivision}::text IS NULL OR COALESCE(dt.division, 'turf') = ${onlyDivision}
                   OR (${unpricedOnly}::boolean AND te.division = ${onlyDivision}))
              AND (NOT ${unpricedOnly}::boolean OR COALESCE(dt.rate, 0) = 0)
            ORDER BY dt.row_id
            LIMIT ${SCAN_LIMIT}
          `;

      // One resolver and one prevailing-wage read per division, not per row.
      const byDivision = new Map();
      for (const r of scanRows) {
        const d = r.division || 'turf';
        if (!byDivision.has(d)) byDivision.set(d, []);
        byDivision.get(d).push(r);
      }

      let updated = 0;
      // entry id → { delta, work }. A row that changes sides moves exactly its
      // own labour hours in or out of the hauled total; see the write below the
      // row loop for why that is adjusted rather than recomputed or cleared.
      const haulHoursMoved = new Map();
      // Keyed on login AND division: the same person can submit into more than
      // one, and each division has its own list. Collapsing them onto one entry
      // sent you to fix a list that was only part of the problem.
      const unresolved = new Map();   // "login\0division" → { username, division, rows }
      // Which roster each division actually searched. "No match" means one of
      // two very different things — the person is missing from that division's
      // list, or they are in it under a name the login does not resolve to —
      // and the answer is useless without seeing the names.
      const rosters = {};
      // The job a row is BOOKED to, which is the job the approval priced it
      // from. A row the split sent elsewhere carries its destination's job here
      // and its destination's division above; the day's own job only says where
      // the day started. Read that instead and a row sent onto another job's
      // prevailing-wage work fell to the standard rate on every refresh, a row
      // sent off a prevailing job took the premium back, and another
      // division's job that only shared the day's number answered for both.
      // Every row an approval posts carries its job (project_id existed before
      // the first one was posted), so the day's is never read, not even as a
      // fallback: on a row sent to another division it is the wrong answer.
      const rowJob = r => String(r.project_id || '');
      // Each home division's list, read once, for the men a destination's list
      // does not hold — see the fallback below.
      const homeResolvers = new Map();
      for (const [division, rows] of byDivision) {
        const resolver = await buildCostResolver(
          sql, companyCode, division, rows.map(r => r.equipment),
        );
        rosters[division] = resolver.rosterNames();
        const pwFlags = await prevailingWageByJob(
          sql, companyCode, division, rows.map(rowJob),
        );

        for (const r of rows) {
          let emp = resolver.employeeFor(r.username);
          // The approval's own fallback (insertSplitRows): a man lent to
          // another division's job is priced off his own division's list when
          // that division's list does not hold him. Without it, every refresh
          // reported him as missing from a list he was never meant to be on,
          // left his row at whatever it was approved at, and the blank fill
          // could never price it.
          const home = r.entry_division;
          let fromHome = false;
          if (!emp && home && home !== division) {
            if (!homeResolvers.has(home)) {
              homeResolvers.set(home, await buildCostResolver(sql, companyCode, home, []));
            }
            emp = homeResolvers.get(home).employeeFor(r.username);
            fromHome = !!emp;
          }
          // A row on another tab, scanned only because its day is this tab's
          // (the blank fill above): it is this tab's to fill only when this
          // tab's list is what prices it. Otherwise it belongs to its own tab's
          // fill and its own list, and is not reported here either.
          if (onlyDivision && division !== onlyDivision && !fromHome) continue;
          if (!emp) {
            const key = `${r.username}\u0000${division}`;
            const seen = unresolved.get(key) || { username: r.username, division, rows: 0 };
            seen.rows += 1;
            unresolved.set(key, seen);
            continue;
          }
          // Same rule the approval applies: travel is paid at the standard
          // rate whatever the job is, so only work rows can take the
          // prevailing rate. An already-posted row carries its Travel marker
          // as field_type; the codes are read too, so a "… - Travel" sub code
          // counts even where the box was never ticked. This is also what
          // re-rates travel posted before the rule existed — run it over the
          // range and those rows correct themselves in place.
          const travelRow = String(r.field_type || '') === 'Travel'
            || isTravelSplitRow({ cost_code: r.cost_code, sub_code: r.sub_code });
          // Same treatment for a haul, and for the same reason it self-heals:
          // read the answer from the ENTRY rather than only from the stamp, so
          // a row posted before the driver was flagged — or before the driver
          // corrected his answer — re-prices and re-stamps itself when the
          // range is run. Travel still outranks it, exactly as on the approval
          // path: the commute is not bought by the truck.
          //
          // But the entry cannot decide it ALONE any more, because the answer is
          // now per row: a driver who hauled to the site and then got out and
          // worked it has one row the truck bought and one it did not, and this
          // sweep must not walk over the approver and re-zero the second. So the
          // entry says whether hauling happened at all, and the ROW says whether
          // it was this one — the truck being on it, or a stamp already saying
          // so. is_haul is what the approval path calls the same two facts.
          //
          // Which keeps both halves honest: a stamped row re-prices and
          // re-stamps as before, a pre-flag row still self-heals because a real
          // haul row carries the truck it was bought by, and a row deliberately
          // taken off the haul stays off it however many times this is run.
          const stamped   = HAUL_FIELD_TYPE_RE.test(String(r.field_type || ''));
          const stored    = storedHaulAnswer(r);
          // is_haul is the approver's own answer, stored. Without it, an absent
          // stamp meant two things at once — "he was working" and "nobody ever
          // asked" — and this sweep could only guess. It guessed wrong on the
          // row this whole change exists for: any machine with hours on it read
          // as the truck, so the site-labour row was re-stamped and re-zeroed on
          // every run, silently undoing the approver for as long as anyone kept
          // running it.
          // And WHICH KIND it was is the row's to say, not the entry's. The
          // question is answered per row now, and daily_tracking keeps that
          // answer in the stamp itself — so re-stamping every haul row from the
          // day would quietly rewrite the on-site leg of a day that holds both
          // as a to/from one, with no rate change to make it visible and no
          // haul_hours delta to correct. The next Edit Split then reads that
          // back as the approved answer and moves those hours out of prevailing
          // on the resave. A row with no stamp of its own still takes the day's,
          // which is what lets a pre-flag row self-heal.
          const rowType   = storedRowHaulType(r) || haulTypeOf(r);
          const haulType  = (!travelRow && isHaulWorkRow({
            equipment:   r.equipment,
            equip_hours: r.equip_hours,
            ...stored,
          }, haulTypeOf(r), r)) ? rowType : null;
          // A driver's labour is inside the truck's rate; pricing it again
          // bills the job twice for one man. Hours are left alone.
          // Kiewit's operator rate: a work row in Pinetree or Mansio where he
          // ran a machine other than a pickup stays at 75, as the approval
          // posts it (api/lib/operator-rate.js).
          const opRate    = (haulType || travelRow) ? null : operatorRate.rateFor({
            employee: r.employee || emp.name, equipment: r.equipment, labor_hours: r.labor_hours,
            sub_code: r.sub_code, cost_code: r.cost_code, field_type: r.field_type,
          }, division);
          const rate      = haulType
            ? 0
            : (opRate != null ? opRate : resolver.rateFor(emp, !travelRow && !!pwFlags.get(rowJob(r))));
          // Filling blanks only: a priced row is not a blank, a haul either way
          // round is the full sweep's call, because changing sides moves the
          // man's prevailing hours, and a roster still at $0 has nothing to
          // fill the row with yet.
          if (unpricedOnly
              && (Number(r.rate) > 0 || stamped || haulType || !(rate > 0))) continue;
          // Re-stamp so the cost tab says why the row is priced at zero — and
          // un-stamp a row that is no longer a haul, so the marker never
          // outlives the answer that put it there.
          // A row that has BECOME travel drops any haul stamp it still carries.
          // sub_code is one of the fields a supervisor may re-code on an
          // injected row, so a haul row can be moved onto a travel code — and
          // the stamp is not cosmetic: rowHaulHours on the division pages
          // subtracts stamped hours from the crew-size and units-per-man-hour
          // denominators. Left behind, it keeps a driver out of a figure he now
          // belongs in, while the rate beside it has already been corrected
          // back to his standard one.
          //
          // Safe to overwrite: an injected row's field_type is only ever
          // 'Travel', a haul stamp, or NULL — there is no third value to lose.
          const fieldType = travelRow
            ? (stamped ? 'Travel' : (r.field_type || 'Travel'))
            : (haulType ? HAUL_FIELD_TYPE[haulType]
              : (stamped ? null : (r.field_type || null)));
          const eqCost    = resolver.equipCostFor(r.equipment);
          // job_class is one of the fields a supervisor may re-categorize in
          // the division tab, so only fill it when it is still empty — never
          // overwrite a deliberate change. rate, employee and the equipment
          // price are locked over there, so they are ours to correct.
          const jobClass  = String(r.job_class || '').trim() ? r.job_class : (emp.job_class || null);
          // Never trade a price we have for one we could not resolve. The blank
          // fill keeps whatever price the row already carries, for the same
          // reason it keeps a rate: that is what the work was approved at.
          const nextEqCost = (unpricedOnly && Number(r.equip_unit_cost) > 0)
            ? Number(r.equip_unit_cost)
            : (eqCost > 0 ? eqCost : (Number(r.equip_unit_cost) || 0));

          const same = Number(r.rate) === rate
            && String(r.employee || '') === String(emp.name || '')
            && String(r.job_class || '') === String(jobClass || '')
            && String(r.field_type || '') === String(fieldType || '')
            && Number(r.equip_unit_cost) === nextEqCost;
          if (same) continue;

          // A row that changed SIDES — hauled to not, or not to hauled — makes
          // its entry's haul_hours a lie, and that column decides how many of
          // the man's hours are prevailing.
          //
          // ADJUSTED by this row's own labour hours, not recomputed and not
          // cleared. Recomputing is out: the scan is bounded at SCAN_LIMIT rows
          // and may hold only part of a day, so summing what it can see would
          // invent a figure from half a split. Clearing looked conservative and
          // is not — null means "never split", which reads as the WHOLE day
          // hauled, so a row LEAVING the haul would have moved more of the
          // man's hours to standard rather than fewer. A supervisor re-coding
          // the driving row onto a travel code is enough to trigger it, and the
          // driver silently loses the prevailing premium on hours he really did
          // work on the covered site.
          //
          // The delta is exact for the one thing that changed, which is all
          // this sweep ever knows about.
          //
          // TWO figures move, not one. haul_hours is every hour in the truck;
          // haul_off_site_hours is the share of them hauled to or from the
          // site, which is the share that loses the prevailing premium. A row
          // joining or leaving the haul always moves the first, and moves the
          // second only when the row is an off-site one — so an on-site leg
          // being re-coded onto a travel code must not take prevailing hours
          // with it.
          const offBefore = stamped && (storedRowHaulType(r) || haulTypeOf(r)) === 'off_site';
          const offAfter  = haulType === 'off_site';
          if ((stamped !== !!haulType || offBefore !== offAfter) && r.timesheet_entry_id) {
            const key  = String(r.timesheet_entry_id);
            const seen = haulHoursMoved.get(key)
              || { delta: 0, offDelta: 0, work: Number(r.computed_hours) || 0 };
            const hrs = Number(r.labor_hours) || 0;
            if (stamped !== !!haulType)   seen.delta    += (haulType ? 1 : -1) * hrs;
            if (offBefore !== offAfter)   seen.offDelta += (offAfter ? 1 : -1) * hrs;
            haulHoursMoved.set(key, seen);
          }

          if (dry) dryRowIds.push(String(r.row_id));
          else {
            await sql`
              UPDATE daily_tracking
              SET employee        = ${emp.name},
                  job_class       = ${jobClass},
                  rate            = ${rate},
                  field_type      = ${fieldType},
                  equip_unit_cost = ${nextEqCost},
                  updated_at      = NOW()
              WHERE row_id = ${r.row_id} AND company_code = ${companyCode}
                AND timesheet_entry_id IS NOT NULL
            `;
          }
          updated++;
        }
      }

      // The entries whose split changed sides above — ONE statement for all of
      // them, and none at all on an ordinary run. A loop of awaited updates
      // costs a serverless round-trip per entry, and the first sweep over a
      // wide range after a deploy is exactly when there are most of them.
      //
      // A null haul_hours starts from the whole day, because that is what null
      // has always meant. Clamped to the day at both ends: the column may never
      // make prevailing + standard stop adding up to the hours the man is owed.
      //
      // A null haul_off_site_hours starts from whichever answer the day gives:
      // haul_hours on an off-site day, where every hour in the truck was to or
      // from the site because the entry only ever held one kind of haul, and 0
      // on any other. Starting both from the same place would have written an
      // off-site figure onto an on-site day out of nothing.
      if (haulHoursMoved.size && !dry) {
        const movedIds    = [...haulHoursMoved.keys()].map(Number);
        const movedDeltas = movedIds.map(id => _r2(haulHoursMoved.get(String(id)).delta));
        const movedOffs   = movedIds.map(id => _r2(haulHoursMoved.get(String(id)).offDelta));
        const movedWork   = movedIds.map(id => haulHoursMoved.get(String(id)).work);
        await sql`
          UPDATE timesheet_entries te
          SET haul_hours = GREATEST(0, LEAST(
                m.work, COALESCE(te.haul_hours, m.work) + m.delta
              )),
              haul_off_site_hours = GREATEST(0, LEAST(
                m.work,
                COALESCE(
                  te.haul_off_site_hours,
                  CASE WHEN te.haul_type = 'off_site'
                       THEN COALESCE(te.haul_hours, m.work) ELSE 0 END
                ) + m.off_delta
              )),
              updated_at = NOW()
          FROM unnest(${movedIds}::bigint[], ${movedDeltas}::numeric[],
                      ${movedOffs}::numeric[], ${movedWork}::numeric[])
            AS m(id, delta, off_delta, work)
          WHERE te.id = m.id AND te.company_code = ${companyCode}
        `;
      }

      // Naming the entries whose prevailing split this moved, not just the row
      // count. Re-pricing a cost row is one thing; changing how many of a man's
      // hours pay at the prevailing rate is his cheque, and a maintenance sweep
      // that does it silently is how nobody finds out until he asks.
      const reclassified = [...haulHoursMoved.keys()].map(Number).sort((a, b) => a - b);
      // The blank fill runs every time a division tab closes Manage Lists, so
      // it is only recorded when it actually filled something.
      if (!dry && (!unpricedOnly || updated)) {
        await writeAudit(
          sql, companyCode, payload, 0, 'ADMIN_EDIT',
          Object.assign({ refresh_rates: true, scanned: scanRows.length, updated },
            unpricedOnly ? { unpriced_only: true, division: onlyDivision } : null,
            reclassified.length ? { haul_hours_reclassified: reclassified } : null),
          null,
        );
      }
      return res.json({
        ok: true,
        scanned: scanRows.length,
        updated,
        reclassified,
        hitLimit: scanRows.length === SCAN_LIMIT,
        unresolved: [...unresolved.values()].sort((a, b) => b.rows - a.rows),
        // Only the lists that something actually failed against — a clean run
        // has no reason to ship every division's roster back.
        rosters: Object.fromEntries(
          Object.entries(rosters).filter(([d]) =>
            [...unresolved.values()].some(u => u.division === d)),
        ),
        ...(dry ? { dry: true, rowIds: dryRowIds.sort() } : {}),
      });
    }

    // ── GET ?action=split&id=N — fetch existing injected rows ────────────
    // Used by the payroll modal when re-editing the split for an already
    // approved entry.
    if (req.method === 'GET' && req.query.action === 'split') {
      // Payroll-only, like every other action on this endpoint. This branch
      // takes an entry id and scopes by company but NOT by user, so without the
      // gate any level-1 timesheet account could read back another employee's
      // injected cost rows — job cost codes and rates, and for a haul the Truck
      // Tracking row with the customer's haul fee on it. The list branch above
      // is careful to scope non-admins to their own rows; this must match.
      // Every caller is a payroll admin screen (payroll.html's three modals).
      if (!canAdmin) {
        return res.status(403).json({ error: 'Payroll admin access is required' });
      }
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      // Quarry entries: return the injected quarry blob row (activity + its
      // value fields) so the payroll modal can pre-fill on re-edit. `id` MUST
      // be selected — quarrySplitForEntry keys the blob lookup on entry.id.
      // truck_unit is read by obSplitForEntry: an Other Billing row posted with
      // no Truck # re-opens on the timesheet's truck.
      const [entryRow] = await sql`
        SELECT id, entry_type, division, job_id, job_label, split_destinations, truck_unit
        FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (entryRow && entryRow.division === 'quarry') {
        const { activity, row } = await quarrySplitForEntry(sql, companyCode, entryRow);
        // Below Payroll level 3 without its pay rate (api/lib/quarry-pay.js),
        // and the answer says so (quarryRatesHidden), so a payroll page opened
        // at level 3 whose login was lowered since greys its rate box too:
        // that approver's re-split is priced from the posted rate or the list.
        const QP = require('./lib/quarry-pay');
        res.setHeader('Cache-Control', 'private, no-store');
        const quarry = { activity, row: QP.splitRowForCaller(row, payload) };
        return res.json(QP.seesPayrollPay(payload) ? { quarry } : { quarry, quarryRatesHidden: true });
      }
      // The same gate the injection uses, not `division === 'trucking'`: a dust
      // customer haul writes a Truck Tracking row too, and pre-filling only half
      // of them meant re-editing a dust haul opened on blank fields and saved
      // the haul fee (now also the unit) back as empty.
      if (needsTruckTrackingRow(entryRow) || needsDustTrackingRow(entryRow)) {
        // Every leg, so a split day re-opens with each haul's own fee rather
        // than the first one's applied to all of them.
        const { rows: truckRows, row } = await truckingSplitForEntry(sql, companyCode, entryRow);
        const answer = { trucking: { row, rows: truckRows } };
        // A dust haul's modal shows both tabs' fields, so it needs both rows
        // back — plus the customer's men, locations, vehicles and defaults, so a
        // box the approver left blank first time round can still be filled from
        // a dropdown rather than typed from memory.
        if (needsDustTrackingRow(entryRow)) {
          // `companies` carries every customer's men, pads and default rates, so
          // a leg pointed at another customer fills itself in the same way the
          // first one did instead of waiting on a second round trip.
          const [dust, ob, ees, options, companies] = await Promise.all([
            dustSplitForEntry(sql, companyCode, entryRow),
            obSplitForEntry(sql, companyCode, entryRow),
            eesSplitForEntry(sql, companyCode, entryRow),
            dustOptionsForEntry(sql, companyCode, entryRow, '', { withLists: true }),
            dustCompanyDirectory(sql, companyCode),
          ]);
          // `ob_rows` and `ees_rows` beside `rows`, each element carrying the
          // leg of the day it describes, so the modal can put a day split across
          // all three grids back on screen in its own order. `row` stays what it
          // always was — the first tracking leg — so a payroll page cached from
          // before the destination toggle still pre-fills instead of opening
          // blank.
          answer.dust = {
            rows: dust.rows, row: dust.row,
            ob_rows: ob.rows, ees_rows: ees.rows,
            options, companies,
          };
        }
        // Below Payroll level 3 without a price on it (api/lib/dust-haul-pay.js).
        res.setHeader('Cache-Control', 'private, no-store');
        return res.json(require('./lib/dust-haul-pay').splitForCaller(answer, payload));
      }

      const rows = await sql`
        SELECT row_id, project_id, division, date, cost_code, sub_code, equipment,
               labor_hours, equip_hours, quantity, field_type, is_haul
        FROM daily_tracking
        WHERE timesheet_entry_id = ${id} AND company_code = ${companyCode}
        ORDER BY id ASC
      `;
      // Where each row actually landed, so a split routed to another division
      // reopens showing that rather than reading as an ordinary row on this
      // entry's own job — which is what the modal would save it back as.
      const homeDiv = entryRow ? entryRow.division : null;
      const homeJob = entryRow ? String(entryRow.job_id == null ? '' : entryRow.job_id) : '';
      const daily = rows.map(r => {
        const rowDiv = r.division || homeDiv;
        const rowJob = String(r.project_id == null ? '' : r.project_id);
        const moved  = rowDiv !== homeDiv || rowJob !== homeJob;
        const rowHaulKind = storedRowHaulType(r);
        return {
          cost_code:   r.cost_code   || '',
          sub_code:    r.sub_code    || '',
          equipment:   r.equipment   || '',
          labor_hours: r.labor_hours != null ? Number(r.labor_hours) : 0,
          equip_hours: r.equip_hours != null ? Number(r.equip_hours) : 0,
          quantity:    r.quantity    != null ? Number(r.quantity)    : 0,
          is_travel:   r.field_type === 'Travel',
          // What the approver settled last time, in the same three states the
          // modal and the pricing rule use — never collapsed to a boolean.
          //
          //   is_haul true  → it was a haul.
          //   is_haul false → he said outright it was not.
          //   neither       → NOBODY SAID. The key is absent, and the truck on
          //                   the row decides, exactly as on a fresh approve.
          //                   A row from before the column existed falls back to
          //                   its 'Haul — …' stamp; see storedHaulAnswer.
          //
          // Sending `false` for that third case is what made re-classifying an
          // approved day impossible: every row of a day that was never a haul
          // came back as a deliberate "not a haul", so switching the picker to
          // "hauled to & from site" re-stamped the entry and re-priced nothing
          // — the truck kept charging the job AND the man kept charging his
          // wage, and no hour left prevailing.
          ...storedHaulAnswer(r),
          // And which kind of haul the row was approved as, off its stamp —
          // the per-row answer the modal asks for. Absent on a row that was
          // never a haul, and on one stamped before the question moved onto
          // the row; the modal falls back to the day's answer for those.
          ...(rowHaulKind ? { haul_type: rowHaulKind } : null),
          // job_label is not a daily_tracking column; the modal already holds
          // the destination division's job list and names it from there.
          ...(moved ? { dest: { division: rowDiv, job_id: rowJob } } : null),
        };
      });
      // The rows that went to a blob tab, which cannot be read back out of it.
      // See timesheet_entries.split_destinations.
      const storedRaw = entryRow ? entryRow.split_destinations : null;
      const stored = Array.isArray(storedRaw) ? storedRaw : [];
      // Below Payroll level 3, a row sent to Trucking or Dust Control without
      // its price (api/lib/dust-haul-pay.js), and one sent to the quarry
      // without its pay rate (api/lib/quarry-pay.js), and the answer says so
      // (quarryRatesHidden), so the window shows no rate box for it and sends
      // none: that approver's save is priced from the list or the posted rate.
      const QP = require('./lib/quarry-pay');
      const shown = QP.splitDestsForCaller(require('./lib/dust-haul-pay').splitDestsForCaller(stored, payload), payload);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json(QP.seesPayrollPay(payload)
        ? { split: daily.concat(shown) }
        : { split: daily.concat(shown), quarryRatesHidden: true });
    }

    // ── PUT — update fields ───────────────────────────────────────────────
    if (req.method === 'PUT') {
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      // An optional compare-and-set: the entry's updated_at as the caller read
      // it. Mathis's change cards send it (the card was built on that copy of
      // the entry), and so do timesheet.html's form and payroll.html's Edit and
      // drive apply, so a copy opened before a change elsewhere never saves
      // over it. Without it (an older open copy of a page) this PUT writes
      // exactly as it always has. Compared to the millisecond, because a
      // timestamp read into JS keeps no microseconds.
      const rawExpect = req.body && req.body.expectUpdatedAt;
      let expectAt = null;
      if (rawExpect != null && rawExpect !== '') {
        const t = Date.parse(String(rawExpect));
        if (!Number.isFinite(t)) return res.status(400).json({ error: 'expectUpdatedAt must be a timestamp' });
        expectAt = new Date(t).toISOString();
      }

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });

      const isOwnDraft      = existing.user_id === userId && existing.status === 'draft';
      // Payroll admins may correct mistakes on both submitted AND approved
      // entries — the audit log records the prior snapshot either way.
      const isAdminEditable = canAdmin && (existing.status === 'submitted' || existing.status === 'approved');
      if (!isOwnDraft && !isAdminEditable) {
        return res.status(403).json({ error: 'This entry cannot be edited from your account' });
      }

      // Changed since the caller read it: nothing is written, and the entry as
      // it stands now comes back so the caller can show it.
      const changedSince = () => res.status(409).json({
        error: 'changed',
        message: 'This entry changed since it was read. Nothing was saved.',
        entry: dbToEntry(existing),
      });
      if (expectAt && new Date(existing.updated_at).getTime() !== Date.parse(expectAt)) return changedSince();

      // If this is an admin edit on an approved entry that already has
      // injected cost rows, refuse — otherwise the timesheet's hours and
      // the daily_tracking split go out of sync silently. The admin must
      // un-approve first (which removes the split), edit, then re-approve
      // with a fresh split.
      if (canAdmin && existing.status === 'approved') {
        let injected = await injectedRowCount(sql, companyCode, existing);
        if (injected > 0) {
          return res.status(409).json({
            error: 'This entry has cost tracking rows injected from approval. Un-approve it first, edit, then re-approve with a fresh split.',
            injected_row_count: injected,
          });
        }
      }

      const { data, error } = normalizeEntryBody(req.body || {}, existing);
      if (error) return res.status(400).json({ error });
      await renameEntry(sql, companyCode, data);

      // Absent split keys on an edit mean "leave the tag as it is" — see
      // normalizeSplitTag. Changing an entry to time off drops it either way.
      const split = (data.entry_type === 'time_off')
        ? { split_group_id: null, split_index: null, split_count: null }
        : (normalizeSplitTag(req.body) || {
            split_group_id: existing.split_group_id || null,
            split_index:    existing.split_index != null ? Number(existing.split_index) : null,
            split_count:    existing.split_count != null ? Number(existing.split_count) : null,
          });

      // Same rule for the two haul fields. payroll.html's entry-edit form has no
      // Unit or Description input — it edits the day, not the haul — so it sends
      // neither key, and taking that as "clear them" silently threw away the
      // driver's unit and description (and the one payroll typed at approval)
      // on any correction to the hours or the job. Absent now means keep.
      // Present still wins, blank included, so timesheet.html can still clear a
      // field the driver filled in by mistake.
      // Only while the entry is STILL a haul, though: normalizeEntryBody forces
      // both to null off a truck row on purpose, so a division change away from
      // trucking/dust must not let a stale unit ride along.
      const body        = req.body || {};
      const staysTruck  = needsTruckTrackingRow({
        entry_type: data.entry_type, division: data.division, job_id: data.job_id,
      });
      // A haul on turf/paving/kiewit/mansio keeps its truck in this same column, so it
      // needs the same "absent means keep" protection. Without it, payroll
      // correcting the hours on a haul day — an edit that sends neither key —
      // wiped the unit the driver had named, while keepHaul below preserved the
      // haul answer: still a haul, no truck, and the approval then posts a row
      // that costs the job nothing at all.
      //
      // "Still a haul" is what the row will hold AFTER this write: the body's
      // answer when it sent one, otherwise the stored one, which keepHaul keeps.
      const nextHaulForUnit = Object.prototype.hasOwnProperty.call(body, 'haul_type')
        ? safeHaulType(body.haul_type)
        : (existing.haul_type || null);
      const staysHaulUnit = data.entry_type === 'daily'
        && !!nextHaulForUnit
        && AUTO_INJECT_DIVISIONS.includes(data.division);
      const keepUnit    = (staysTruck || staysHaulUnit)
        && !Object.prototype.hasOwnProperty.call(body, 'truck_unit');
      const keepTruckDesc = staysTruck && !Object.prototype.hasOwnProperty.call(body, 'truck_description');

      // The same rule again for the six EES columns, for the same reason and
      // with the same failure the two above were added to stop. payroll.html's
      // entry-edit form has no Unit / Customer / Location / Name / Job Number /
      // Billing input — it edits the day, not the EES row — so it sends none of
      // these keys, and taking absent as "clear them" threw away what the driver
      // filled in on any correction to the hours or the job, and reset Billing
      // to Non-Billable. The tab then bills nobody for a day that was Billable.
      // Absent means keep; present still wins, blank included, so timesheet.html
      // can still clear a field the driver filled in by mistake, and payroll's
      // Edit Row (action=resplit) writes them through its own path.
      // Only while the entry is STILL an EES day, though: normalizeEntryBody
      // forces these to null off an EES job on purpose, so a job change to a
      // customer haul must not let stale EES columns ride along.
      const staysEes = data.entry_type === 'daily'
        && data.division === 'dust' && isEesJob(data.job_id);
      const keepEes  = f => staysEes && !Object.prototype.hasOwnProperty.call(body, f);

      // Same hazard, same rule, for the driver's hauling answer. Payroll's Edit
      // Entry modal edits the DAY — date, job, clock, lunch, equipment — and
      // sends none of the timesheet's haul keys, so writing data.haul_type
      // unconditionally would clear it on any correction to the hours or the
      // job. The prevailing-hours split and the $0 labour rate both hang off
      // that answer, so losing it silently moves a driver's hours back into
      // prevailing and re-bills the job for his wage.
      //
      // Absent means keep; present still wins, blank included, so timesheet.html
      // can clear an answer the driver ticked by mistake.
      //
      // Gated on the entry still being a DAILY one, the same shape as staysTruck
      // and staysEes above. normalizeEntryBody already forces haul_type to null
      // on the time_off branch on purpose, and the time-off payload sends no
      // haul_type key — so without this an entry switched from a haul day to
      // time off would keep the answer, and carry it back into a later daily
      // edit that never asked for it, zeroing that block's labour rate.
      // Division and job changes need no such gate — with one exception: a
      // Safety Center day is never a haul (see normalizeEntryBody), so moving a
      // day there clears the answer rather than keeping it.
      const keepHaul = data.entry_type === 'daily'
        && data.division !== SAFETY_DIVISION
        && !Object.prototype.hasOwnProperty.call(body, 'haul_type');

      // A PROPOSAL describes one job on one day. coded_for_hours catches an
      // edit to the hours, because that is what stops a split balancing — but
      // it says nothing about an edit that moves the day somewhere else, and
      // this handler rewrites job_id, division, work_date and entry_type
      // freely on a submitted entry.
      //
      // Nothing downstream would notice. normalizeSplitRow asks only that a
      // row carry SOME cost code, never that the code belongs to the job, and
      // the approve modal's picker is a free-text combobox. So an entry moved
      // from the Route 9 job to Pine Street would keep a proposal whose hours
      // still balance to the cent, pre-fill Route 9's codes under a heading
      // that says Pine Street, and inject them into Pine Street's ledger.
      //
      // The proposal is dropped rather than flagged: it was an answer about a
      // day that no longer exists, and there is nothing to salvage from it.
      const movedDay = data.entry_type !== existing.entry_type
        || String(data.division || '') !== String(existing.division || '')
        || String(data.job_id   || '') !== String(existing.job_id   || '')
        || safeDate(data.work_date)    !== safeDate(existing.work_date);
      const keepCoding = !movedDay;
      // A send is a statement about WHO has the day. Payroll pointing it at
      // somebody else — back at the foreman to fix his codes, most likely —
      // answers that question again, and a stamp left saying "sent" would lock
      // him out of the very day he was just handed: precode and send both
      // refuse a coder a day he already sent. Compared the way the Supervisor
      // picker keys it (id, then the login), so an edit that round-trips the
      // same supervisor keeps the stamp.
      const readdressed =
        (safeInt(data.supervisor_id) || null) !== (safeInt(existing.supervisor_id) || null)
        || String(data.supervisor_name || '').trim().toLowerCase()
           !== String(existing.supervisor_name || '').trim().toLowerCase();
      const keepSent = keepCoding && !readdressed;

      // Same hazard again for the machines named on the day. Payroll's Edit
      // Entry modal edits the DAY and sends no equipment_used key, so writing
      // data.equipment_used unconditionally would blank the list on every
      // correction to the hours or the job — and the cost rows are coded off
      // those names, so losing them puts the approver back to guessing which
      // iron was on the job.
      //
      // Kept only while the answer it belongs to is still YES: an edit that
      // turns operated_equipment off (or to time off) has to take the machines
      // with it, or the row claims no equipment while still naming some.
      // normalizeEntryBody already nulls the list on any other answer, so the
      // ELSE branch does that clearing by itself. Present still wins, empty
      // included, so timesheet.html can clear a list picked by mistake.
      const keepEquipUsed = data.entry_type === 'daily'
        && data.operated_equipment === true
        && !Object.prototype.hasOwnProperty.call(body, 'equipment_used');

      const [updated] = await sql`
        UPDATE timesheet_entries SET
          entry_type         = ${data.entry_type},
          work_date          = ${data.work_date},
          division           = ${data.division},
          job_id             = ${data.job_id},
          job_label          = ${data.job_label},
          start_time         = ${data.start_time},
          end_time           = ${data.end_time},
          computed_hours       = ${data.computed_hours},
          travel_to_site_hours = ${data.travel_to_site_hours},
          travel_to_shop_hours = ${data.travel_to_shop_hours},
          travel_hours         = ${data.travel_hours},
          lunch_break        = ${data.lunch_break},
          operated_equipment = ${data.operated_equipment},
          equipment_used     = CASE WHEN ${keepEquipUsed}::boolean
                                    THEN equipment_used
                                    ELSE ${data.equipment_used ? JSON.stringify(data.equipment_used) : null}::jsonb END,
          haul_type          = CASE WHEN ${keepHaul}::boolean
                                    THEN haul_type ELSE ${data.haul_type}::text END,
          -- The proposed split, dropped when this edit moves the day to another
          -- job, division, date or type. See movedDay above.
          proposed_split     = CASE WHEN ${keepCoding}::boolean THEN proposed_split   ELSE NULL END,
          coded_by_user_id   = CASE WHEN ${keepCoding}::boolean THEN coded_by_user_id ELSE NULL END,
          coded_by_name      = CASE WHEN ${keepCoding}::boolean THEN coded_by_name    ELSE NULL END,
          coded_at           = CASE WHEN ${keepCoding}::boolean THEN coded_at         ELSE NULL END,
          coded_for_hours    = CASE WHEN ${keepCoding}::boolean THEN coded_for_hours  ELSE NULL END,
          -- Part of the same proposal, kept and dropped with it. An edit that
          -- moves the day to another job takes the drive somebody proposed for
          -- the old one with it — those were hours to a different site.
          --
          -- AND DROPPED WHEN THIS EDIT SETS THE DRIVE TO SOMETHING ELSE. The
          -- column means "a figure nobody has acted on yet"; the moment an
          -- approver writes a different one he HAS acted, and leaving the old
          -- claim standing had payroll go on offering to apply it — an "apply
          -- 2.00 h travel" button whose whole effect is to undo the correction
          -- the same approver had just made. Applying the proposal writes the
          -- proposed figure itself, so that path matches here and is kept,
          -- which is what lets the proposal balance and pre-fill afterwards.
          proposed_travel_hours = CASE
            WHEN NOT ${keepCoding}::boolean THEN NULL
            WHEN proposed_travel_hours IS NOT NULL
             AND ${data.travel_hours}::numeric IS DISTINCT FROM proposed_travel_hours
              THEN NULL
            ELSE proposed_travel_hours END,
          coded_source       = CASE WHEN ${keepCoding}::boolean THEN coded_source     ELSE NULL END,
          -- And the record that those codes were sent on. What was sent was a
          -- set of codes for one day; if the day moved, that day no longer
          -- exists, and leaving the stamp would keep an uncoded day on the
          -- foreman's page as "sent", read-only, with nothing on it. Dropped
          -- too when the edit re-addresses the day — see readdressed above.
          sent_at            = CASE WHEN ${keepSent}::boolean THEN sent_at          ELSE NULL END,
          sent_by_user_id    = CASE WHEN ${keepSent}::boolean THEN sent_by_user_id  ELSE NULL END,
          sent_by_name       = CASE WHEN ${keepSent}::boolean THEN sent_by_name     ELSE NULL END,
          -- How much of the day the truck bought, kept or dropped with the
          -- answer it describes. Cleared unconditionally, this had the same
          -- backwards sign the refresh-rates sweep did: null does not mean
          -- "no split", it means THE WHOLE DAY WAS HAULED, so wiping it on an
          -- edit that kept haul_type moved a driver's site hours out of
          -- prevailing — on an entry this branch only reaches with its cost
          -- rows already gone, so nothing would have written a real figure back.
          -- Same "absent means keep" rule as haul_type, truck_unit and the EES
          -- columns beside it; a REPLACED answer drops it, because the hours it
          -- counted were counted under the old one.
          haul_hours         = CASE WHEN ${keepHaul}::boolean
                                    THEN haul_hours ELSE NULL END,
          -- The off-site share of those hours is part of the same answer, so it
          -- is kept and cleared with it. Left behind it would describe a split
          -- the entry no longer has.
          haul_off_site_hours = CASE WHEN ${keepHaul}::boolean
                                    THEN haul_off_site_hours ELSE NULL END,
          supervisor_id      = ${data.supervisor_id},
          supervisor_name    = ${data.supervisor_name},
          notes              = ${data.notes},
          time_off_type      = ${data.time_off_type},
          -- Written straight, not kept-if-absent like the haul columns below.
          -- Those are an approver's split of an answer the worker already gave;
          -- this IS the answer, it comes off the same form as the type beside
          -- it, and an edit that says "half day" has to be able to say it.
          -- Null is a real value here — it reads as a full day.
          time_off_hours     = ${data.time_off_hours},
          truck_unit         = CASE WHEN ${keepUnit}::boolean
                                    THEN truck_unit ELSE ${data.truck_unit}::text END,
          truck_description  = CASE WHEN ${keepTruckDesc}::boolean
                                    THEN truck_description ELSE ${data.truck_description}::text END,
          ees_unit           = CASE WHEN ${keepEes('ees_unit')}::boolean
                                    THEN ees_unit ELSE ${data.ees_unit}::text END,
          ees_customer       = CASE WHEN ${keepEes('ees_customer')}::boolean
                                    THEN ees_customer ELSE ${data.ees_customer}::text END,
          ees_location       = CASE WHEN ${keepEes('ees_location')}::boolean
                                    THEN ees_location ELSE ${data.ees_location}::text END,
          ees_name           = CASE WHEN ${keepEes('ees_name')}::boolean
                                    THEN ees_name ELSE ${data.ees_name}::text END,
          ees_job_number     = CASE WHEN ${keepEes('ees_job_number')}::boolean
                                    THEN ees_job_number ELSE ${data.ees_job_number}::text END,
          ees_billing        = CASE WHEN ${keepEes('ees_billing')}::boolean
                                    THEN ees_billing ELSE ${data.ees_billing}::text END,
          split_group_id     = ${split.split_group_id},
          split_index        = ${split.split_index},
          split_count        = ${split.split_count},
          updated_at         = NOW()
        WHERE id = ${id} AND company_code = ${companyCode}
          -- The caller's compare-and-set, when it sent one (expectAt above):
          -- a write landing between the read and this statement is not
          -- overwritten.
          AND (${expectAt}::timestamptz IS NULL
               OR date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', ${expectAt}::timestamptz))
        RETURNING *
      `;
      if (!updated) {
        const [now] = await sql`
          SELECT * FROM timesheet_entries
          WHERE id = ${id} AND company_code = ${companyCode}
        `;
        if (!now) return res.status(404).json({ error: 'Entry not found' });
        return res.status(409).json({
          error: 'changed',
          message: 'This entry changed since it was read. Nothing was saved.',
          entry: dbToEntry(now),
        });
      }
      await writeAudit(
        sql, companyCode, payload, id,
        isAdminEditable ? 'ADMIN_EDIT' : 'UPDATE',
        null, dbToEntry(updated)
      );
      // The approver moving the break onto this job is exactly a PUT that sets
      // lunch_break true, so this is what makes the move a move rather than a
      // second deduction.
      const released = await releaseSiblingLunch(sql, companyCode, payload, updated, canApprove);
      return res.json(await entryJson(sql, companyCode, updated, releasedOf(released)));
    }

    // ── DELETE ────────────────────────────────────────────────────────────
    // Field user: their OWN drafts only.
    // Payroll admin: any entry regardless of status (recorded as DELETE in
    // the audit log with the full pre-delete snapshot).
    if (req.method === 'DELETE') {
      const id = safeInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'id is required' });

      const [existing] = await sql`
        SELECT * FROM timesheet_entries
        WHERE id = ${id} AND company_code = ${companyCode}
      `;
      if (!existing) return res.status(404).json({ error: 'Entry not found' });

      const isOwnDraft = existing.user_id === userId && existing.status === 'draft';
      if (!isOwnDraft && !canAdmin) {
        return res.status(403).json({ error: 'You do not have permission to delete this entry' });
      }

      // Cascade-remove any injected daily_tracking rows. The FK is ON DELETE
      // SET NULL — relying on that would leave the cost rows alive as
      // "manual" rows, which is invisible and surprising. Explicit DELETE
      // keeps payroll deletion symmetric with the approval/un-approval flow.
      //
      // No sweep keys on the entry's division or its status. An injected row
      // can outlive the thing that should have removed it — a daily_tracking
      // row that lost its link (see removeSplitRows), or a quarry/trucking row
      // whose blob rewrite landed while its mirror delete threw — and either
      // way the entry is left reading 'submitted' with cost still posted
      // against it. Deleting the entry is the last chance to catch those, so
      // nothing about the entry may decide whether to look.
      //
      // The division gates that used to stand here were already only an
      // optimization, and the division override made them wrong: a turf day can
      // now have posted a Truck Tracking row, a dust row and a quarry row, and
      // a gate reading `division === 'trucking'` would walk past every one of
      // them on the way to deleting the only record that they exist. Every
      // remover is keyed on this entry's id, so looking where there is nothing
      // costs a few blob reads and can never match another entry's rows.
      // As un-approve: a busy tab refuses the delete whole, before anything
      // changes.
      await waitTeardownFree(sql, companyCode, teardownPrefixes(existing));
      let removedSplitRows = await removeSplitRows(sql, companyCode, id, { reason: 'entry-deleted', via: 'payroll-entry-delete', by: payload && payload.username });
      removedSplitRows += await removeSplitDestinationRows(sql, companyCode, existing, {
        tomb: { reason: 'entry-deleted', via: 'payroll-entry-delete', by: payload && payload.username },
      });
      await sql`DELETE FROM timesheet_entries WHERE id = ${id} AND company_code = ${companyCode}`;
      await writeAudit(
        sql, companyCode, payload, id, 'DELETE',
        removedSplitRows ? { removed_split_rows: removedSplitRows } : null,
        dbToEntry(existing),
      );
      return res.json({ ok: true, removed_split_rows: removedSplitRows });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    // A tab's list held by another writer for the whole wait: said in plain
    // words, with whether anything had changed yet (busyAnswer).
    if (err && err.code === 'BLOB_BUSY') {
      console.warn('[timesheet-entries] a tab stayed busy:', err.message);
      return res.status(503).json({ error: busyAnswer(req, teardownBegun()), detail: err.message });
    }
    console.error('[timesheet-entries]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};

// One wait budget (eight seconds) for everything a request writes into the
// division tabs' lists: an approve that cannot land rolls back well inside the
// function's time limit (vercel.json), answering as any failed approval does.
module.exports = (req, res) => withWaitBudget(() => handlePayroll(req, res));

// Internal helpers exposed for unit testing only (scripts/test-trucking-injection.js).
// Not part of the HTTP contract — do not depend on these from other endpoints.
module.exports._test = {
  normalizeSplitTag,
  normalizeEntryBody,
  matchRosterEmployee,
  SPLIT_DEST_DIVISIONS,
  validateSplit,
  normalizeSplitDest,
  splitDestOf,
  blobBoundSplitRows,
  injectSplitDestinations,
  removeSplitDestinationRows,
  splitDestinationDivisions,
  splitRowHours,
  // The per-row haul rule — scripts/test-haul-row-rate.js.
  haulTypeOf,
  truckOnRow,
  isHaulWorkRow,
  haulWorkHoursOf,
  offSiteHaulHoursOf,
  rowHaulType,
  storedRowHaulType,
  HAUL_FIELD_TYPE,
  HAUL_FIELD_TYPE_RE,
  isTravelSplitRow,
  pricedMachineOnRow,
  storedHaulAnswer,
  insertQuarryRowsForDests,
  quarryHasInjectedRow,
  insertSplitRows,
  removeSplitRows,
  truckingRowIdPrefix,
  truckingRowId,
  matchTruckingDriver,
  insertTruckingRow,
  insertTruckingRows,
  needsTruckTrackingRow,
  insertEesOtherRow,
  insertEesOtherRows,
  eesOtherRowId,
  eesOtherRowIndexFromId,
  eesSplitForEntry,
  removeEesOtherRows,
  eesOtherRowIdPrefix,
  eesOtherHasInjectedRow,
  clearIcSuppression,
  removeTruckingRows,
  truckingHasInjectedRow,
  truckingSplitForEntry,
  validateTruckingInjection,
  TRUCK_DIVISION_BLOB,
  // Dust Control Tracking injection — scripts/test-dust-injection.js.
  needsDustTrackingRow,
  dustRowId,
  dustRowIdPrefix,
  validateDustInjection,
  dustOptionsForEntry,
  dustCompanyDirectory,
  insertDustTrackingRow,
  insertDustTrackingRows,
  removeDustTrackingRows,
  dustHasInjectedRow,
  dustSplitForEntry,
  // The split on the employee's card — scripts/test-timesheet-payroll-split.js.
  attachPayrollSplit,
  injectedBlobRowsFor,
  dustHaulPieces,
  truckHaulPieces,
  jobSplitPieces,
  // Dust "Other Billing" injection — scripts/test-dust-ob-injection.js.
  legDest,
  legHours,
  buildObRow,
  insertObRows,
  removeObRows,
  obHasInjectedRow,
  obSplitForEntry,
  matchDustEmployee,
  OB_BLOB_KEY,
  // Quarry injection — scripts/test-quarry-fuel-entry.js,
  // scripts/test-quarry-crush-product.js.
  validateQuarryInjection,
  buildQuarryRow,
  Q_MAX,
};

// How many cost-tracking rows an entry has posted (see injectedRowCount):
// Mathis's delete card (api/lib/mathis-actions/kinds/timesheet.js) refuses a
// draft that has any, because the delete would then rewrite the job blobs with
// no compare-and-set of its own. Named here rather than read off _test.
module.exports.injectedRowCount = injectedRowCount;
