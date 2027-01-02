'use strict';
/**
 * Daily Tracking rows: what is kept of a deleted row, and for how long.
 *
 * Every daily row a delete takes away leaves a tombstone (record_tombstones,
 * kind daily_row, scope its division: "Deleted stays deleted" in
 * api/daily-rows.js), and what an open tab sent for one afterwards is kept in
 * the reject log (record_tombstone_rejects, kind daily_row). Neither is kept
 * for ever. sweepDailyRows, run by the Mathis actions sweep every 15 minutes
 * (api/cron/mathis-actions-sweep.js), takes away:
 *
 *   - a daily_row tombstone 90 days old whose row named no purchase order. A
 *     job page re-sends its own queued writes for 7 days, so 90 covers them
 *     many times over. Kept while the row is still in its job's stored record
 *     (the record's dailyRows): a job whose rows have not all moved out of its
 *     record yet posts them again at every load, with no age limit, and the
 *     tombstone is what keeps a deleted one deleted. The ids are compared as
 *     text, since the pages give rows numeric ids that the record stores as
 *     JSON numbers. A tombstone of a row that named an order is kept, as the
 *     order's own are.
 *   - a daily_row reject 90 days old (the tombstone it was refused by goes at
 *     90 days too). The rejects of orders are not touched.
 *
 * ── A change feed, a field edit, and a delete that can be undone ─────────
 * Paths of api/daily-rows.js that nothing sends yet (the job pages and Mathis
 * take them up later). Each is opt-in: a parameter, method or `action` no
 * page sends, so every page build keeps working exactly as it did.
 *
 *   GET  ?division=&changedSince=<version>[&projectId=]   readFeed
 *   GET  ?division=&asOf=1 (with the GET's own parameters) readRowsAsOf
 *   PATCH ?division=&id=   { rid, fields, expect? }      patchRow
 *   POST ?division=&action=remove   { rid, id, expect? }  removeRow
 *   POST ?division=&action=restore  { rid, id, of }       restoreRow
 *
 * Every one of them needs `division` in the query (a division sent only in
 * the body does not count), and the writes are in the four job divisions
 * only. Each write is priced and level-checked here as the PUT is: below
 * level 3 no price and no PO # may be sent, and none is answered; the server
 * prices what the edit changes (api/lib/daily-money.js). Sales and level 1
 * are refused every write; level 2 and up edit and delete, as the pages let
 * them. Rubber inventory stays level 3's: below it no answer, refusal or
 * replay says anything of an inventory entry.
 *
 * Versions are the time a row was last written, as job records' are
 * (api/lib/job-version.js): `expect: { version }` makes a write land only on
 * the row as it was read. A write here stamps a time later than the row's
 * last, always; the old paths go on stamping NOW().
 *
 * Receipts: every write carries the request's own id (`rid`). What it did is
 * kept under that id (record_tombstones, kind daily_req, scope
 * daily-rows:<division>), in the statement that does it, so the same request
 * sent again (a connection lost as it answered) is answered from the receipt
 * and nothing is done twice. A request that changed nothing leaves none. The
 * sweep takes receipts away after 2 days (sweepDailyReceipts).
 */

const crypto = require('crypto');
const { PROJECT_KEY_PREFIX } = require('./procurement-docs');
const { hasDivisionAccess, mayPriceBid, isSalesIn, capabilities, normalizeDivision, PO_JOB_DIVISIONS } = require('./auth');
const poSync = require('./po-sync');
const { isVersion, REFUSED } = require('./job-version');
const dailyMoney = require('./daily-money');
const { dailyRowShown, salesDailyRowShown, noStore } = require('./money-redact');
const { MATHIS_RID_RE } = require('./list-entries');
const { renameRecords } = require('./equipment-rename');
const { INVENTORY_KEYS, unlinkInventoryRows } = require('./inventory-links');
const { unlinkTruckingRows } = require('./row-links');

const KEEP_DAYS = 90;

async function sweepDailyRows(sql) {
  const prefixes = JSON.stringify(PROJECT_KEY_PREFIX || {});
  // Each job record named by an old tombstone is read once, its rows' ids
  // set against the tombstones in one join: a record of thousands of rows
  // with thousands of tombstones kept (their rows still in it) is not walked
  // once per tombstone, at every run.
  const gone = await sql`
    WITH old AS (
      SELECT t.company_code, t.kind, t.scope, t.record_id,
             t.company_code || ':' || (${prefixes}::jsonb ->> t.scope) || (t.snapshot->>'project_id') AS rec_key
      FROM   record_tombstones t
      WHERE  t.kind = 'daily_row'
        AND  COALESCE(TRIM(t.po_number), '') = ''
        AND  t.deleted_at < NOW() - make_interval(days => ${KEEP_DAYS}::int)
    ), held AS (
      SELECT DISTINCT a.key, e->>'id' AS id
      FROM   app_data a,
             jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'object' AND jsonb_typeof(a.value->'dailyRows') = 'array'
                                       THEN a.value->'dailyRows' ELSE '[]'::jsonb END) e
      WHERE  a.key IN (SELECT rec_key FROM old WHERE rec_key IS NOT NULL)
    )
    DELETE FROM record_tombstones t
    USING  old o
    WHERE  t.company_code = o.company_code AND t.kind = o.kind AND t.scope = o.scope AND t.record_id = o.record_id
      AND  NOT EXISTS (SELECT 1 FROM held h WHERE h.key = o.rec_key AND h.id = o.record_id)
    RETURNING t.record_id
  `;
  const rejects = await sql`
    DELETE FROM record_tombstone_rejects
    WHERE  kind = 'daily_row' AND created_at < NOW() - make_interval(days => ${KEEP_DAYS}::int)
    RETURNING id
  `;
  return {
    dailyRowsSwept: Array.isArray(gone) ? gone.length : 0,
    dailyRejectsSwept: Array.isArray(rejects) ? rejects.length : 0,
  };
}

// ── Shared pieces ──────────────────────────────────────────────────────────

// Test hooks (scripts/test-daily-row-ops-sql.js); nothing in production sets
// them. _beforeWrite runs between a write's read and its statement;
// _breakTombstone makes the remove's tombstone part fail, so the test can see
// the delete go with it.
const hooks = { _beforeWrite: null, _breakTombstone: false };

const RID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
// The same pattern for SQL's substring(... from ...): the card id it names.
const MATHIS_RID_SQL_RE = MATHIS_RID_RE.source;
const MATHIS_CALL = Symbol.for('fct.mathis-call');
const RECEIPT_KIND = 'daily_req';
const receiptScope = division => `daily-rows:${division}`;
const RECEIPT_KEEP_HOURS = 48;
// A job's rows, or a code's, deleted whole (daily-rows.js's bulk deletes): a
// marker kept as long as a receipt, so an Undo of a row removed before that
// delete does not bring it back into what the delete cleared.
const CODE_KIND = 'daily_code';
const UNDO_HOURS = 24;
const FEED_LIMIT = 2000;
const FEED_OVERLAP = '2 minutes';

// Every field a PATCH may change: the row keys the PUT's update writes.
const PATCH_FIELDS = ['date', 'field_type', 'employee', 'cost_code', 'sub_code', 'job_class', 'rate', 'labor_hours',
  'equipment', 'equip_unit_cost', 'equip_hours', 'material', 'supplier', 'po_num', 'units_purchased', 'unit_cost',
  'material_cost', 'quantity'];
const TEXT_FIELDS = ['field_type', 'employee', 'cost_code', 'sub_code', 'job_class', 'equipment', 'material', 'supplier', 'po_num'];
const NUM_FIELDS = ['rate', 'labor_hours', 'equip_unit_cost', 'equip_hours', 'units_purchased', 'unit_cost', 'material_cost', 'quantity'];
// What a row payroll approved may have changed here (as the PUT's payroll arm).
const PAYROLL_FIELDS = ['cost_code', 'sub_code', 'job_class', 'quantity'];
const PRICE_KEYS = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];
// Below level 3 a units change prices the row from the stored unit cost
// (units x unit cost, kept to the column's 10 digits). Units held under
// this, so a units change cannot be used to find a unit cost from where the
// product stops fitting: only one of $10,000 a unit or more could still
// overflow, and that is answered as any number too large (400).
const UNITS_MAX_BELOW_L3 = 1e6;
// The one answer to a number too large for a daily entry, whichever it was
// and on every path that writes one (here and api/daily-rows.js): a value
// past its column (NUMERIC(14,4)), a cost the server works out from one, or
// units below level 3 that would be stored as 1,000,000 or more. Never the
// database's own words.
const TOO_LARGE_TEXT = 'A number in this change is too large to store on a daily entry.';
// Units held below level 3, for the number as the driver sends it (its text,
// which Postgres rounds half away from zero to 4 places): from 999,999.99995,
// stored as 1,000,000 or more.
const unitsHeld = n => Math.abs(n) >= UNITS_MAX_BELOW_L3 - 0.00005;

// ── A text too long for a daily entry ──────────────────────────────────────
// Answered 400 on every path that writes a row (here and api/daily-rows.js),
// in the page's own column name and the limit, nothing written: never the
// database's 500 and its words (22001), which a job page sent again for a
// week. The bounded columns, in the table's column order (neon-schema.sql
// daily_tracking), with the column's name as the Daily Tracking table heads
// it on every job page. Material is TEXT: no limit of the database's.
const TEXT_LIMITS = Object.freeze([
  ['field_type', 'Field Type', 255], ['employee', 'Employee', 255], ['cost_code', 'Cost Code', 255],
  ['sub_code', 'Sub Code', 255], ['job_class', 'Job Class', 255], ['equipment', 'Equipment', 255],
  ['material', 'Material', null], ['supplier', 'Supplier', 255], ['po_num', 'PO #', 50],
]);
// The field edit's own limit on Material (it always had one).
const PATCH_TEXT_MAX = Object.freeze({ material: 2000 });
const TOO_LONG_TEXT = 'A text in this change is too long to store on a daily entry.';
/**
 * The first of `values` (field → the value a statement binds) too long for
 * its column, in column order: { field, label, max }, or null. Counted as
 * Postgres counts a VARCHAR: in characters (code points), a value past the
 * limit stored cut where all it has past it is plain spaces (U+0020), so
 * whatever saves today still saves. Empty and null are not text written.
 * `limits` adds a limit of the caller's own (PATCH_TEXT_MAX), counted in
 * characters, no spaces let through: the database keeps all of a TEXT.
 */
function tooLongField(values, limits) {
  if (!values || typeof values !== 'object') return null;
  for (const [field, label, column] of TEXT_LIMITS) {
    const own = limits && limits[field] != null ? limits[field] : null;
    const max = own != null ? own : column;
    const v = values[field];
    if (max == null || v == null || v === '') continue;
    const s = String(v);
    if (s.length <= max) continue;
    const chars = Array.from(s);
    if (chars.length <= max) continue;
    if (own == null && chars.slice(max).every(c => c === ' ')) continue;
    return { field, label, max };
  }
  return null;
}
// A text holding a NUL character (U+0000: nobody types one, but a pasted or
// imported text can carry it). Postgres stores none (22021), and its words
// came back in a 500 that a job page sent again for a week: refused the same
// way as a text too long, the column named.
const BAD_CHAR_TEXT = 'A text in this change has a hidden character that cannot be stored on a daily entry.';
/**
 * The first of `values` its column cannot take, in column order: one with a
 * NUL character ({ field, label, bad: true }, Material too) or one too long
 * (tooLongField's hit), or null.
 */
function textRefused(values, limits) {
  if (!values || typeof values !== 'object') return null;
  for (const [field, label] of TEXT_LIMITS) {
    const v = values[field];
    if (v == null || v === '') continue;
    if (String(v).includes('\u0000')) return { field, label, bad: true };
    const long = tooLongField({ [field]: v }, limits);
    if (long) return long;
  }
  return null;
}
/** The words of a too-long answer (or a hidden character's): the column named, else the plain fallback. */
const tooLongText = hit => (!hit ? TOO_LONG_TEXT
  : hit.bad ? `The ${hit.label} has a hidden character that cannot be stored on a daily entry.`
  : `The ${hit.label} is too long (${String(hit.max).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} characters at most).`);
// The divisions a daily entry is kept in: daily_tracking_division_chk in
// neon-schema.sql, restated (scripts/test-daily-text-length-sql.js holds the
// two together), never read from the live database. A save in any other
// (Quarry, a driver's, Payroll...) is refused before anything is read or
// written, in plain words, where it reached the database and came back as
// its own words, or as "saved" with nothing stored.
const DAILY_DIVISIONS = Object.freeze(['turf', 'dust', 'paving', 'kiewit', 'mansio', 'trucking', 'intercompany']);

const WORDS = {
  division: 'division query param is required',
  unknownDivision: 'Unknown division',
  notJob: 'Not a job division',
  editLevel: 'Changing a daily entry takes level 2 or above in that division.',
  deleteLevel: 'Deleting or bringing back a daily entry takes level 2 or above in that division.',
  priceLevel: 'Prices and PO numbers on a daily entry are set at level 3 and above.',
  payrollEdit: 'This row comes from payroll; un-approve it in payroll to change it.',
  payrollDelete: 'This row was auto-injected from a payroll-approved timesheet and cannot be deleted from the division tab. Un-approve the timesheet entry in payroll.html instead.',
  archived: 'This job is archived. Restore it on the job page to change its rows.',
  noJob: 'This job is no longer on the job list.',
  restoreArchived: 'This job is archived. Restore it on the job page first, then bring the entry back.',
  restoreNoJob: 'This job is no longer on the job list, so its entry cannot be brought back.',
  jobCleared: 'All of this job\'s daily entries were deleted after this one was, so it cannot be brought back here.',
  codeCleared: 'The daily entries under this entry\'s sub code were deleted after this one was, so it cannot be brought back here.',
  notYours: 'Only whoever deleted this entry can bring it back here, within 24 hours of the delete.',
  tooOld: 'That delete was more than 24 hours ago, so it can no longer be undone here.',
  deletedAgain: 'This entry was deleted again since, by another change, so this Undo no longer applies.',
  present: 'This entry is on the job; there is nothing to bring back.',
  alreadyRestored: 'This entry is already back on the job. Nothing was changed.',
  idTaken: 'This entry\'s id is now used by another record, so it cannot be brought back.',
  notBack: 'This entry cannot be brought back.',
  orderGone: 'The order this delivery was on has been deleted. Restore the order first, at level 3, then bring the delivery back.',
  orderAway: 'The order this delivery was on is no longer in this division, so the delivery cannot be brought back here.',
  lineElsewhere: 'That delivery was changed on its order since, so it cannot be brought back from here. Restore it on the order.',
  busy: 'Others were saving at the same moment, so nothing was changed. Try again in a moment.',
  unavailable: 'The server could not make this change, so nothing was changed. Try again in a moment.',
  noDaily: 'Daily entries are not kept for this division.',
  tooLong: TOO_LONG_TEXT,
  badChar: BAD_CHAR_TEXT,
  notStored: 'The server could not store this daily entry right now.',
};

const refused = detail => ({ error: 'Refused', detail });
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const txt = v => (v == null ? '' : String(v));

function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (isObj(v)) return Object.keys(v).sort().reduce((o, k) => { o[k] = stable(v[k]); return o; }, {});
  return v === undefined ? null : v;
}
/** What a request asks, for its receipt: the same request sent again has the same print. */
function printOf(asked) {
  return crypto.createHash('sha1').update(JSON.stringify(stable(asked))).digest('hex').slice(0, 16);
}

/** The login a receipt is kept under. */
const whoOf = payload => (payload && payload.username ? String(payload.username) : null);
/**
 * The account behind the login: a receipt and an Undo hold to it as well as
 * to the name, so an account made later under a deleted one's username does
 * not take over its requests.
 */
const uidOf = payload => (payload && payload.userId != null ? String(payload.userId) : null);

/** The row as the caller's level may see it: the GET's redaction. */
function shownFor(payload, division) {
  if (isSalesIn(payload, division)) return salesDailyRowShown;
  if (!mayPriceBid(payload, division)) return dailyRowShown;
  return row => row;
}
const belowL3 = (payload, division) => !mayPriceBid(payload, division);

// ── A save that names the boxes it changed (api/daily-rows.js PUT) ─────────
//
// A job page sends the whole row on every save, as that window last read it,
// so a save put back a box another window (or a ticket on the Trucking tab)
// had changed a moment before. A save that also sends `base` — for each box
// it changed, the values the page may find stored there: { quantity: ['100'] }
// — changes only those boxes, and only where the stored value is still one of
// them, or already is the value sent. A box changed meanwhile keeps what is
// stored, and the answer lists it in `skipped`. No page sends base yet: a
// save without it (every page build in use, 5 to 11) writes the whole row,
// as it always has.
//
// Boxes one value is set from, or counted against, go together (BASE_LINKS):
// a person and their job class, rate and hours; a machine and its price and
// hours; units, unit cost and material cost; the codes and the quantity
// counted against them. The rate also goes with the sub code where Travel is
// picked or cleared (its flat rate), with the field type where a haul is
// (rate 0), and, in Kiewit's divisions, with whatever makes the row an
// operator's or not ($75: api/lib/operator-rate.js). Linked boxes the save
// named are written together or not at all; a linked box it did not name
// must still hold what the page sent, or the named ones are not written.
// The date, material, supplier and PO stand alone. The 4-hour minimum and
// split-day prevailing wage are worked out at each read from what is stored,
// so nothing stored can disagree with them.
const operatorRate = require('./operator-rate');
const BASE_MAX_VALUES = 20;
const BASE_LINKS = Object.freeze([
  ['employee', 'job_class'], ['employee', 'rate'], ['employee', 'labor_hours'],
  ['equipment', 'equip_unit_cost'], ['equipment', 'equip_hours'],
  ['units_purchased', 'material_cost'], ['unit_cost', 'material_cost'], ['units_purchased', 'unit_cost'],
  ['cost_code', 'sub_code'], ['sub_code', 'quantity'], ['cost_code', 'quantity'],
].map(Object.freeze));
const OPERATOR_LINKS = Object.freeze(['employee', 'equipment', 'labor_hours', 'sub_code', 'cost_code', 'field_type']);
// Travel as the save's rate rule reads a sub code (dailyMoney.SQL_TRAVEL_RE).
const isTravelCode = v => String(v == null ? '' : v).trim().toLowerCase() === 'travel';

/**
 * The boxes a save names in `base`: { boxes: Map(box -> values) }, or null
 * for a save without one (then nothing here is used). Only the 18 boxes of a
 * row count; anything else is ignored. A single value is a list of one; a
 * list holding anything but text, numbers and none is ignored; 20 values a
 * box at most (the rest are not read).
 */
function baseOf(body) {
  const b = body && body.base;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const proto = Object.getPrototypeOf(b);
  if (proto !== Object.prototype && proto !== null) return null;
  const boxes = new Map();
  for (const k of PATCH_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) continue;
    const list = Array.isArray(b[k]) ? b[k] : [b[k]];
    if (!list.every(v => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) continue;
    boxes.set(k, list.slice(0, BASE_MAX_VALUES));
  }
  return { boxes };
}

// A box's value as the write stores it, to compare: numbers to the column's
// 4 places (blank as 0), text as stored (blank as none), a date as its day.
// A number is rounded as Postgres stores the text the driver sends for it
// (NUMERIC(14,4): half away from zero), digit by digit: 0.00015 is 0.0002,
// where a multiply by 10,000 would make it 1.4999… and round it down.
function baseNum(v) {
  if (v === '' || v === null || v === undefined) return 0;
  const f = parseFloat(v);
  if (!Number.isFinite(f)) return 0;
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(Math.abs(f)));
  if (!m) return 0;
  let digits = m[1] + (m[2] || '');
  let point = m[1].length + Number(m[3] || 0);
  if (point < 0) { digits = '0'.repeat(-point) + digits; point = 0; }
  const keep = point + 4;
  let n = BigInt(digits.slice(0, keep).padEnd(keep, '0') || '0');
  if (digits.length > keep && digits[keep] >= '5') n += 1n;
  return Math.sign(f) * (Number(n) / 1e4) || 0;
}
function baseDay(v) {
  const s = v == null ? '' : (v instanceof Date ? v.toISOString() : String(v)).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
}
const baseText = v => ((v || null) == null ? '' : String(v));
function boxValue(k, v) {
  if (k === 'date') return baseDay(v);
  if (NUM_FIELDS.includes(k)) return baseNum(v);
  return baseText(v);
}
// As the PUT writes a date: blank is today (api/daily-rows.js dateOrToday).
const sentDay = v => baseDay((v && String(v).trim()) || new Date().toISOString().slice(0, 10));
const storedBox = (stored, k) => (k === 'date'
  ? baseDay(stored.base_day != null ? stored.base_day : stored.date) : boxValue(k, stored[k]));
const sentBox = (row, k) => (k === 'date' ? sentDay(row.date) : boxValue(k, row[k]));

/** Whether the stored row already holds what `row` sends in box `k`. */
const sameAsStored = (stored, row, k) => storedBox(stored, k) === sentBox(row, k);
/** Whether writing `row` would change any box it sends (of `fields`) from the stored row. */
const baseDiffers = (stored, row, fields = PATCH_FIELDS) =>
  fields.some(k => row[k] !== undefined && !sameAsStored(stored, row, k));

/**
 * What a save that names its boxes writes: `merged`, every box of the row
 * but money the row leaves out (as sent where taken, as stored where not:
 * a box the row leaves out, or sends from an older copy, keeps what is
 * stored; money left out is kept by the write itself), and `named`, the
 * boxes it named that count (on a row payroll approved, also those payroll
 * keeps, which are never written).
 *
 *   stored   the row as stored (readBaseRow)
 *   sent     the row as sent (a machine renamed), before anything is filled in
 *   base     baseOf(body).boxes, a machine's names renamed as the row's
 *   allowed  whether this login's save sets a box at all (below level 3 the
 *            money is the server's; the sales level sets no one's hours): a
 *            box it does not is never named and never stands in the way
 *   payroll  a row payroll approved: only its four codes are written
 *   keeper   the money is the server's (below level 3, or a row sent so)
 */
function decideBase({ stored, sent, base, allowed = () => true, division, payroll = false, keeper = false }) {
  const boxes = base instanceof Map ? base : new Map();
  const writes = payroll ? PAYROLL_FIELDS : PATCH_FIELDS;
  const sends = k => sent[k] !== undefined;
  const counts = k => Boolean(allowed(k));
  const same = k => sameAsStored(stored, sent, k);
  const held = k => boxes.get(k).some(v => boxValue(k, v) === storedBox(stored, k));
  const named = PATCH_FIELDS.filter(k => boxes.has(k) && counts(k) && sends(k));
  const namedSet = new Set(named.filter(k => writes.includes(k)));

  // The links, with those that hold only where the save changes what the
  // rate is set from: Travel, a haul, a Kiewit operator's machine. Whether it
  // does is read on the row as the save would leave it, the stored row with
  // the boxes it named: a box sent from an older copy is not written, so it
  // changes nothing the rate is set from.
  const asSent = {}, asStored = {};
  for (const k of PATCH_FIELDS) { asStored[k] = stored[k]; asSent[k] = namedSet.has(k) ? sent[k] : stored[k]; }
  const edges = BASE_LINKS.slice();
  if (isTravelCode(asStored.sub_code) !== isTravelCode(asSent.sub_code)) edges.push(['sub_code', 'rate']);
  if (dailyMoney.isHaul(asStored.field_type) !== dailyMoney.isHaul(asSent.field_type)) edges.push(['field_type', 'rate']);
  if (operatorRate.appliesTo(division)
      && (operatorRate.rateFor(asStored, division) != null) !== (operatorRate.rateFor(asSent, division) != null)) {
    for (const k of OPERATOR_LINKS) edges.push([k, 'rate']);
  }
  const next = new Map(PATCH_FIELDS.map(k => [k, new Set()]));
  for (const [a, b] of edges) { next.get(a).add(b); next.get(b).add(a); }

  const taken = new Set(), seen = new Set();
  for (const first of namedSet) {
    if (seen.has(first)) continue;
    const group = [], todo = [first];
    seen.add(first);
    while (todo.length) {
      const k = todo.pop();
      group.push(k);
      for (const n of next.get(k)) if (namedSet.has(n) && !seen.has(n)) { seen.add(n); todo.push(n); }
    }
    const around = new Set();
    for (const k of group) for (const n of next.get(k)) if (!namedSet.has(n) && sends(n) && counts(n)) around.add(n);
    if (group.every(k => same(k) || held(k)) && [...around].every(same)) group.forEach(k => taken.add(k));
  }

  const merged = {};
  for (const k of PATCH_FIELDS) {
    if (taken.has(k)) merged[k] = sent[k];
    else if (sends(k) || !dailyMoney.MONEY_KEYS.includes(k)) {
      merged[k] = k === 'date' ? storedBox(stored, 'date') : (stored[k] == null ? '' : String(stored[k]));
    }
  }
  // Units or a unit cost changed at level 3 and the material cost not named:
  // units x unit cost, as the page fills it.
  const changedHere = k => taken.has(k) && !same(k);
  if (!keeper && !payroll && !namedSet.has('material_cost') && (changedHere('units_purchased') || changedHere('unit_cost'))) {
    const units = baseNum(merged.units_purchased !== undefined ? merged.units_purchased : stored.units_purchased);
    const unit = baseNum(merged.unit_cost !== undefined ? merged.unit_cost : stored.unit_cost);
    merged.material_cost = String(baseNum(units * unit));
  }
  return { merged, named };
}

/** The stored row a save that names its boxes is weighed against, with its version (to the microsecond). */
async function readBaseRow(sql, companyCode, division, id) {
  const r = await sql`
    SELECT d.*, to_char(d.date, 'YYYY-MM-DD') AS base_day,
           to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM daily_tracking d
    WHERE d.row_id = ${id} AND d.company_code = ${companyCode} AND d.division = ${division}
  `;
  return r.length ? r[0] : null;
}

/**
 * The division named in the query (D16: a body's does not count), and named
 * as one: the sign-in check reads an unknown name as Turf, so a query naming
 * none of the divisions would act on Turf's rows. null where it is fine, else
 * the words of the 400.
 */
function queryDivisionProblem(ctx) {
  const q = ctx.req.query || {};
  if (typeof q.division !== 'string' || q.division.trim() === '') return WORDS.division;
  if (normalizeDivision(q.division) !== ctx.division) return WORDS.unknownDivision;
  return null;
}

/**
 * The checks every write path makes first, in order: a division in the query,
 * a job division, and a level that may write there (level 2 and up: sales and
 * level 1 are refused). Answers true when the request may go on, else answers
 * it and returns false.
 */
function writeGate(ctx, words) {
  const { res, payload, division } = ctx;
  const bad = queryDivisionProblem(ctx);
  if (bad) { res.status(400).json({ error: bad }); return false; }
  if (!PO_JOB_DIVISIONS.includes(division)) { res.status(400).json({ error: WORDS.notJob }); return false; }
  if (!(hasDivisionAccess(payload, division) && capabilities(payload, division).canUpload)) {
    res.status(403).json({ error: words }); return false;
  }
  return true;
}

/** The request id: 400 where it is missing or not of the shape. */
function ridProblem(req, rid) {
  if (typeof rid !== 'string' || !RID_RE.test(rid)) {
    return 'rid must be 1 to 200 letters, digits, ".", "_", ":" or "-".';
  }
  // A card's rid is the card's own: from a page it would file the page's
  // write as the card's, and its receipt would stand in the card's way.
  if (MATHIS_RID_RE.test(rid) && !(req && req[MATHIS_CALL] === true)) {
    return 'rid must not begin "mathis.": those are a Mathis card\'s own.';
  }
  return null;
}
const viaOf = rid => (MATHIS_RID_RE.test(rid) ? 'mathis' : 'page');

/** `expect`, where sent: { version } a version this server gave. */
function expectOf(body) {
  if (!has(body, 'expect') || body.expect === undefined || body.expect === null) return { version: null };
  if (!isObj(body.expect) || !isVersion(body.expect.version)) return { problem: 'expect.version must be a version this server gave.' };
  return { version: body.expect.version };
}

function rowIdOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && v.trim() !== '' && v.length <= 200) return v;
  return null;
}

async function readReceipt(sql, companyCode, division, rid) {
  const r = await sql`
    SELECT snapshot, deleted_by, (deleted_at > NOW() - make_interval(hours => ${UNDO_HOURS}::int)) AS fresh
    FROM record_tombstones
    WHERE company_code = ${companyCode} AND kind = ${RECEIPT_KIND} AND scope = ${receiptScope(division)}
      AND record_id = ${rid}
  `;
  return r.length ? r[0] : null;
}

/** A receipt's results, written once the parts after the write are done (best effort). */
async function settleReceipt(sql, companyCode, division, rid, results) {
  try {
    await sql`
      UPDATE record_tombstones SET snapshot = jsonb_set(snapshot, '{results}', ${JSON.stringify(results)}::jsonb)
      WHERE company_code = ${companyCode} AND kind = ${RECEIPT_KIND} AND scope = ${receiptScope(division)}
        AND record_id = ${rid}
    `;
  } catch (err) {
    console.error('[daily-row-ops] could not write what a request did to its receipt:', err.message);
  }
}

/**
 * A receipt found under the request's rid: 409 Refused where it is another
 * login's (or another account's under the same name), or a request that
 * asked something else; else the answer it recorded, shown at the caller's
 * level now (a login lowered since is sent no more than its level sees
 * today). A receipt still marked pending (`resume`: the first send stopped
 * after its write, before the parts after it finished) has those parts
 * finished now, and is answered with what they did.
 */
async function replay(ctx, receipt, print, answer, resume) {
  const { res, payload } = ctx;
  const snap = isObj(receipt.snapshot) ? receipt.snapshot : {};
  if (receipt.deleted_by !== whoOf(payload) || txt(snap.uid) !== txt(uidOf(payload)) || snap.print !== print) {
    return res.status(409).json(REFUSED);
  }
  let results = isObj(snap.results) ? snap.results : {};
  let extra = {};
  if (results.pending === true && typeof resume === 'function') {
    const done = await resume(results, snap);
    if (done) { results = done.results; extra = done.extra || {}; }
  }
  if (results.status === 'Deleted') return res.status(409).json({ error: 'Conflict', status: 'Deleted', replayed: true });
  return res.json(Object.assign(await answer(results), extra, { replayed: true }));
}

// The parts of a remove or restore, as the caller's level may see them:
// below level 3 nothing of an inventory entry.
function partsShown(parts, payload, division) {
  if (!isObj(parts)) return undefined;
  const out = Object.assign({}, parts);
  if (belowL3(payload, division)) delete out.inventory;
  return out;
}

/** A job's record, read for the write: 'ok', 'archived' or 'gone'. */
async function jobState(sql, companyCode, division, projectId) {
  const prefix = PROJECT_KEY_PREFIX[division];
  if (!prefix) return 'ok';
  const rows = await sql`
    SELECT (value->'archived') = 'true'::jsonb AS archived FROM app_data
    WHERE key = ${`${companyCode}:${prefix}${txt(projectId)}`} AND jsonb_typeof(value) = 'object'
  `;
  if (!rows.length) return 'gone';
  return rows[0].archived === true ? 'archived' : 'ok';
}

const isPayrollRow = (row, kit) => Boolean(row) && (row.timesheet_entry_id != null || kit.isInjectedRowId(row.row_id));

async function readRow(sql, companyCode, division, id) {
  const r = await sql`
    SELECT d.*, to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM daily_tracking d
    WHERE d.row_id = ${id} AND d.company_code = ${companyCode} AND d.division = ${division}
  `;
  return r.length ? r[0] : null;
}

async function readTomb(sql, companyCode, division, id) {
  const r = await sql`
    SELECT record_id, via, snapshot, deleted_by, po_number,
           to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at
    FROM record_tombstones
    WHERE company_code = ${companyCode} AND kind = 'daily_row' AND scope = ${division} AND record_id = ${id}
  `;
  return r.length ? r[0] : null;
}

// ── The change feed ─────────────────────────────────────────────────────────
//
// GET ?division=<d>&changedSince=<version>[&projectId=<p>]
//   { rows, gone, asOf }: the rows of the division (of the job, with
//   projectId) written since the cursor, each with its version and shown as
//   the GET shows them at the caller's level; the ids of rows deleted since
//   (any path's tombstone, never a receipt), less any still there; and the
//   time of the read, the next call's cursor. Two minutes before the cursor
//   are read again, so a write that committed late is not missed. Over 2,000
//   rows or ids: { tooMany: true, asOf }, and the caller reads the job whole.
async function readFeed(ctx) {
  const { req, res, sql, payload, division, companyCode, kit } = ctx;
  const badDivision = queryDivisionProblem(ctx);
  if (badDivision) return res.status(400).json({ error: badDivision });
  noStore(res);
  const cursor = req.query.changedSince;
  if (!isVersion(cursor)) {
    return res.status(400).json({ error: 'Invalid', detail: 'changedSince must be a version this server gave.' });
  }
  const pid = typeof req.query.projectId === 'string' && req.query.projectId !== '' ? req.query.projectId : null;
  const found = await sql`
    SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS as_of, r.*
    FROM (SELECT 1) one
    LEFT JOIN LATERAL (
      SELECT row_id, project_id, date, field_type, employee, cost_code, sub_code,
             job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours,
             material, supplier, po_num, units_purchased, unit_cost, material_cost,
             quantity, equip_total_override, total_cost_override, num_laborers,
             timesheet_entry_id,
             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      FROM daily_tracking
      WHERE company_code = ${companyCode} AND division = ${division}
        AND (${pid}::text IS NULL OR project_id = ${pid}::text)
        AND updated_at > ${cursor}::timestamptz - ${FEED_OVERLAP}::interval
      ORDER BY updated_at, row_id
      LIMIT ${FEED_LIMIT + 1}
    ) r ON true
    ORDER BY r.version, r.row_id
  `;
  const asOf = found.length ? found[0].as_of : null;
  const changed = found.filter(r => r.row_id != null);
  if (changed.length > FEED_LIMIT) return res.json({ tooMany: true, asOf });
  const goneRows = await sql`
    SELECT t.record_id FROM record_tombstones t
    WHERE t.company_code = ${companyCode} AND t.kind = 'daily_row' AND t.scope = ${division}
      AND t.deleted_at > ${cursor}::timestamptz - ${FEED_OVERLAP}::interval
      AND (${pid}::text IS NULL OR t.snapshot->>'project_id' = ${pid}::text)
      AND NOT EXISTS (SELECT 1 FROM daily_tracking d
                      WHERE d.company_code = t.company_code AND d.division = t.scope AND d.row_id = t.record_id)
    ORDER BY t.deleted_at, t.record_id
    LIMIT ${FEED_LIMIT + 1}
  `;
  if (goneRows.length > FEED_LIMIT) return res.json({ tooMany: true, asOf });
  const shown = shownFor(payload, division);
  const ids = new Set(changed.map(r => String(r.row_id)));
  const rows = changed.map(r => Object.assign(shown(kit.dbRowToFrontend(r)), { version: r.version }));
  const gone = goneRows.map(t => String(t.record_id)).filter(id => !ids.has(id));
  return res.json({ rows, gone, asOf, ...(belowL3(payload, division) ? { moneyHidden: true } : {}) });
}

/**
 * GET ?division=&asOf=1: the GET's own read (job, since, limit and offset as
 * it takes them, in its order), each row with its version, and the time of
 * the read (`asOf`), the first cursor of a feed.
 */
async function readRowsAsOf(ctx, { projectId, since, limitVal, offsetVal }) {
  const { res, sql, payload, division, companyCode, kit } = ctx;
  const badDivision = queryDivisionProblem(ctx);
  if (badDivision) return res.status(400).json({ error: badDivision });
  noStore(res);
  const pid = projectId ? String(projectId) : null;
  const from = since ? String(since) : null;
  const found = await sql`
    SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS as_of, r.*
    FROM (SELECT 1) one
    LEFT JOIN LATERAL (
      SELECT row_id, project_id, date, field_type, employee, cost_code, sub_code,
             job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours,
             material, supplier, po_num, units_purchased, unit_cost, material_cost,
             quantity, equip_total_override, total_cost_override, num_laborers,
             timesheet_entry_id, created_at,
             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      FROM daily_tracking
      WHERE company_code = ${companyCode} AND division = ${division}
        AND (${pid}::text IS NULL OR project_id = ${pid}::text)
        AND (${from}::date IS NULL OR date >= ${from}::date)
      ORDER BY project_id, date ASC NULLS LAST, created_at ASC
      LIMIT ${limitVal} OFFSET ${offsetVal}
    ) r ON true
    ORDER BY r.project_id, r.date ASC NULLS LAST, r.created_at ASC
  `;
  const asOf = found.length ? found[0].as_of : null;
  const got = found.filter(r => r.row_id != null);
  const shown = shownFor(payload, division);
  const rows = got.map(r => Object.assign(shown(kit.dbRowToFrontend(r)), { version: r.version }));
  return res.json({ rows, hasMore: got.length === limitVal, asOf, ...(belowL3(payload, division) ? { moneyHidden: true } : {}) });
}

// ── The field edit ──────────────────────────────────────────────────────────

/**
 * The fields a PATCH sends, checked in order, nothing written on any
 * refusal: below level 3 a price or a PO # (403); a key that is not a row
 * field the PUT's update writes (400, named); then each value's shape.
 * Answers { fields } or { status, body }. None of it needs the row: a row
 * payroll approved is held to its four fields once read (patchRow).
 */
function checkFields(fields, { mayPrice }) {
  if (!isObj(fields) || !Object.keys(fields).length) {
    return { status: 400, body: { error: 'Invalid', detail: 'fields must name at least one field to change.' } };
  }
  const keys = Object.keys(fields);
  if (!mayPrice) {
    const priced = keys.find(k => PRICE_KEYS.includes(k) || k === 'po_num');
    if (priced) return { status: 403, body: { error: WORDS.priceLevel, field: priced } };
  }
  const unknown = keys.find(k => !PATCH_FIELDS.includes(k));
  if (unknown) {
    return { status: 400, body: { error: 'Invalid', detail: `"${String(unknown).slice(0, 60)}" is not a field a daily entry's edit can change.` } };
  }
  const out = {};
  for (const k of keys) {
    const v = fields[k];
    if (k === 'date') {
      const d = typeof v === 'string' ? v.trim() : '';
      const ok = /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'))
        && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
      if (!ok) return { status: 400, body: { error: 'Invalid', detail: 'date must be a day, as YYYY-MM-DD.' } };
      out.date = d;
    } else if (TEXT_FIELDS.includes(k)) {
      if (v !== null && typeof v !== 'string' && typeof v !== 'number') {
        return { status: 400, body: { error: 'Invalid', detail: `${k} must be text.` } };
      }
      out[k] = v == null ? '' : String(v);
    } else if (NUM_FIELDS.includes(k)) {
      if (v === null || v === '') { out[k] = 0; continue; }
      const f = typeof v === 'number' ? v : (typeof v === 'string' ? Number(v.trim()) : NaN);
      if (!Number.isFinite(f)) {
        return { status: 400, body: { error: 'Invalid', detail: `${k} must be a number.` } };
      }
      if (Math.abs(f) >= 1e10 || (!mayPrice && k === 'units_purchased' && unitsHeld(f))) {
        return { status: 400, body: { error: 'Invalid', detail: TOO_LARGE_TEXT } };
      }
      out[k] = f;
    }
  }
  // A text too long for its column, counted as the saves count it, or with
  // a hidden character it cannot take (the first in column order, by the
  // page's name for it).
  const long = textRefused(out, PATCH_TEXT_MAX);
  if (long) return { status: 400, body: { error: 'Invalid', detail: tooLongText(long) } };
  return { fields: out };
}

/**
 * PATCH ?division=&id=  { rid, fields, expect? }
 *
 * Changes the fields named, and nothing else, on a row that is there. One
 * statement writes the row (only where `expect.version`, when sent, is the
 * row's version, and where no tombstone stands) and its receipt, and stamps
 * the new version. The money follows the PUT's rules for what changed: below
 * level 3 none may be named and the server prices the row (a new employee's
 * rate from the list by the job's prevailing flag, a machine's price, a
 * material's cost from its units, a truck's row its ticket's rate); at level
 * 3 money named is stored as sent and money not named follows the same rules,
 * as the page would have filled it in. It never creates a row.
 */
async function patchRow(ctx) {
  const { req, res, sql, payload, division, companyCode, kit } = ctx;
  if (!writeGate(ctx, WORDS.editLevel)) return undefined;
  const id = rowIdOf(req.query.id);
  if (!id) return res.status(400).json({ error: 'id query param required' });
  const body = isObj(req.body) ? req.body : {};
  const rid = body.rid;
  const ridBad = ridProblem(req, rid);
  if (ridBad) return res.status(400).json({ error: 'Invalid', detail: ridBad });
  const exp = expectOf(body);
  if (exp.problem) return res.status(400).json({ error: 'Invalid', detail: exp.problem });
  const who = whoOf(payload);
  const print = printOf({ op: 'patch', id, fields: body.fields, expect: exp.version });
  const shown = shownFor(payload, division);
  const replayAnswer = async r => {
    if (r.row) return { ok: true, row: shown(r.row), version: r.version || null, ...(r.noPrice ? { noPrice: r.noPrice } : {}) };
    // Sent again while the first was still finishing: the row as it is now.
    const now = await readRow(sql, companyCode, division, id);
    return { ok: true, row: now ? shown(kit.dbRowToFrontend(now)) : null, version: now ? now.version : null };
  };

  const earlier = await readReceipt(sql, companyCode, division, rid);
  if (earlier) return replay(ctx, earlier, print, replayAnswer);

  // The level's refusals and the fields' shapes come before the row is read:
  // nothing about the row is told to a caller who may not make the change.
  const mayPrice = mayPriceBid(payload, division);
  const checked = checkFields(body.fields, { mayPrice });
  if (checked.status) return res.status(checked.status).json(checked.body);

  const stored = await readRow(sql, companyCode, division, id);
  if (!stored) {
    const t = await readTomb(sql, companyCode, division, id);
    if (t) return res.status(409).json({ error: 'Conflict', status: 'Deleted' });
    return res.status(404).json({ error: 'Not found' });
  }
  const payroll = isPayrollRow(stored, kit);
  if (payroll) {
    const locked = Object.keys(checked.fields).find(k => !PAYROLL_FIELDS.includes(k));
    if (locked) return res.status(403).json({ error: WORDS.payrollEdit, field: locked });
  }
  const job = await jobState(sql, companyCode, division, stored.project_id);
  if (job !== 'ok') return res.status(409).json(refused(job === 'archived' ? WORDS.archived : WORDS.noJob));
  if (exp.version && stored.version !== exp.version) {
    return res.status(409).json({ error: 'Conflict', status: 'stale', row: shown(kit.dbRowToFrontend(stored)), version: stored.version });
  }

  let fields = checked.fields;
  if (has(fields, 'equipment') && fields.equipment) {
    const [named] = await renameRecords(sql, companyCode, division, [Object.assign({}, fields)], 'equipment',
      stored.project_id != null && stored.project_id !== '' ? String(stored.project_id) : null);
    if (named && typeof named.equipment === 'string') fields = Object.assign({}, fields, { equipment: named.equipment });
  }
  const sent = k => has(fields, k);
  const before = kit.dbRowToFrontend(stored);
  const merged = Object.assign({}, before, fields, { id });

  // What the money follows: the lists and the job's prevailing flag, read as
  // the PUT reads them for a keeper's row. A payroll row's money is never
  // touched here (its four fields set no price).
  let cand = { candRate: null, empOnList: false, eqOnList: false, eqPrice: 0 };
  if (!payroll) {
    try {
      const kctx = await dailyMoney.readKeeperContext(sql, { companyCode, division, projectId: String(stored.project_id || ''), rows: [merged], newRows: false });
      cand = dailyMoney.putCandidates(merged, kctx);
    } catch (err) { return kit.refusePriceRead(res, err); }
  }
  const truckKey = `${companyCode}:fct_trucking:${division}`;
  const { SQL_HAUL_RE: HAUL_RE, SQL_TRAVEL_RE: TRAVEL_RE, SQL_TRUCK_CLASS_RE: TRUCK_RE, SQL_RATE_LEAD_RE: RATE_RE } = dailyMoney;
  // A truck's row an entry links takes the entry's rate where no price is
  // named for it, or 0 is (the PUT's followsEntry).
  const followsEntry = !payroll && (!sent('equip_unit_cost') || Number(fields.equip_unit_cost) === 0);
  const S = {}; const V = {};
  PATCH_FIELDS.forEach(k => {
    S[k] = sent(k);
    V[k] = !sent(k) ? null : (NUM_FIELDS.includes(k) ? fields[k] : (k === 'date' ? fields[k] : (fields[k] || null)));
  });
  const receipt = JSON.stringify({ op: 'patch', print, id, uid: uidOf(payload), results: null });
  const payrollOnly = Object.keys(fields).every(k => PAYROLL_FIELDS.includes(k));

  if (typeof hooks._beforeWrite === 'function') {
    await hooks._beforeWrite({ op: 'patch', id, companyCode, division, version: stored.version });
  }

  // A value, or a cost the server works out from one, too large for its
  // column (Postgres 22003): nothing written (one statement), and a 400 in
  // the same words whichever it was, never the database's own. A text too
  // long for its column (22001: a machine renamed to a longer name, past the
  // check above) the same way, named as the check names it.
  const TOO_LARGE = Symbol('too large');
  const TOO_LONG = Symbol('too long');
  const wrote = await sql`
    WITH link AS (
      SELECT te->>'project_id' AS project_id, 0 AS pref,
             round(COALESCE(substring(te->>'rate' from ${RATE_RE}::text)::numeric, 0), 4) AS rate
        FROM app_data ta,
             jsonb_array_elements(CASE WHEN jsonb_typeof(ta.value) = 'array' THEN ta.value ELSE '[]'::jsonb END) te
       WHERE ta.key = ${truckKey} AND jsonb_typeof(te) = 'object' AND te->>'tr_row_id' = ${id}
      UNION ALL
      SELECT t.project_id, 1 AS pref, round(COALESCE(t.rate, 0), 4) AS rate
        FROM trucking_entries t
       WHERE t.company_code = ${companyCode} AND t.division = ${division} AND t.tr_row_id = ${id}
    ), cur AS (
      SELECT d.row_id FROM daily_tracking d
      WHERE d.row_id = ${id} AND d.company_code = ${companyCode} AND d.division = ${division}
        AND (${exp.version}::text IS NULL
             OR to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${exp.version}::text)
        AND (d.timesheet_entry_id IS NULL OR ${payrollOnly}::boolean)
        AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                        WHERE t.company_code = d.company_code AND t.kind = 'daily_row'
                          AND t.scope = d.division AND t.record_id = d.row_id)
    ), r AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
      SELECT ${companyCode}::text, ${RECEIPT_KIND}::text, ${receiptScope(division)}::text, ${rid}::text, ${division}::text,
             'applied', ${receipt}::jsonb, ${who}::text, ${viaOf(rid)}::text
      FROM cur
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING record_id
    ), u AS (
      UPDATE daily_tracking SET
        date            = CASE WHEN ${S.date}::boolean THEN ${V.date}::date ELSE date END,
        field_type      = CASE WHEN ${S.field_type}::boolean THEN ${V.field_type}::text ELSE field_type END,
        employee        = CASE WHEN ${S.employee}::boolean THEN ${V.employee}::text ELSE employee END,
        cost_code       = CASE WHEN ${S.cost_code}::boolean THEN ${V.cost_code}::text ELSE cost_code END,
        sub_code        = CASE WHEN ${S.sub_code}::boolean THEN ${V.sub_code}::text ELSE sub_code END,
        job_class       = CASE WHEN ${S.job_class}::boolean THEN ${V.job_class}::text ELSE job_class END,
        rate            = CASE
          WHEN ${S.rate}::boolean THEN ${V.rate}::numeric
          WHEN ${cand.candRate}::numeric IS NOT NULL
            AND (   (employee IS DISTINCT FROM (CASE WHEN ${S.employee}::boolean THEN ${V.employee}::text ELSE employee END)
                     AND ${cand.empOnList}::boolean)
                 OR ((COALESCE(field_type, '') ~* ${HAUL_RE}::text)
                     <> (COALESCE(CASE WHEN ${S.field_type}::boolean THEN ${V.field_type}::text ELSE field_type END, '') ~* ${HAUL_RE}::text))
                 OR ((COALESCE(sub_code, '') ~* ${TRAVEL_RE}::text)
                     <> (COALESCE(CASE WHEN ${S.sub_code}::boolean THEN ${V.sub_code}::text ELSE sub_code END, '') ~* ${TRAVEL_RE}::text)))
            AND NOT (EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                     AND COALESCE(job_class, '') ~* ${TRUCK_RE}::text
                     AND COALESCE(labor_hours, 0) = 0)
            THEN ${cand.candRate}::numeric
          ELSE rate END,
        labor_hours     = CASE WHEN ${S.labor_hours}::boolean THEN ${V.labor_hours}::numeric ELSE labor_hours END,
        equipment       = CASE WHEN ${S.equipment}::boolean THEN ${V.equipment}::text ELSE equipment END,
        equip_unit_cost = CASE
          WHEN ${followsEntry}::boolean
            AND COALESCE(job_class, '') ~* ${TRUCK_RE}::text
            AND COALESCE(labor_hours, 0) = 0
            AND EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
            THEN COALESCE((SELECT link.rate FROM link
                            WHERE link.project_id = daily_tracking.project_id AND abs(link.rate) < 10000000000
                            ORDER BY link.pref LIMIT 1), equip_unit_cost)
          WHEN ${S.equip_unit_cost}::boolean THEN ${V.equip_unit_cost}::numeric
          WHEN ${cand.eqOnList}::boolean
            AND equipment IS DISTINCT FROM (CASE WHEN ${S.equipment}::boolean THEN ${V.equipment}::text ELSE equipment END)
            AND NOT (EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                     AND COALESCE(job_class, '') ~* ${TRUCK_RE}::text
                     AND COALESCE(labor_hours, 0) = 0)
            THEN ${cand.eqPrice}::numeric
          ELSE equip_unit_cost END,
        equip_hours     = CASE WHEN ${S.equip_hours}::boolean THEN ${V.equip_hours}::numeric ELSE equip_hours END,
        material        = CASE WHEN ${S.material}::boolean THEN ${V.material}::text ELSE material END,
        supplier        = CASE WHEN ${S.supplier}::boolean THEN ${V.supplier}::text ELSE supplier END,
        po_num          = CASE WHEN ${S.po_num}::boolean THEN ${V.po_num}::text ELSE po_num END,
        units_purchased = CASE WHEN ${S.units_purchased}::boolean THEN ${V.units_purchased}::numeric ELSE units_purchased END,
        unit_cost       = CASE WHEN ${S.unit_cost}::boolean THEN ${V.unit_cost}::numeric ELSE unit_cost END,
        material_cost   = CASE
          WHEN ${S.material_cost}::boolean THEN ${V.material_cost}::numeric
          WHEN units_purchased IS DISTINCT FROM (CASE WHEN ${S.units_purchased}::boolean THEN ${V.units_purchased}::numeric(14,4) ELSE units_purchased END)
            OR unit_cost IS DISTINCT FROM (CASE WHEN ${S.unit_cost}::boolean THEN ${V.unit_cost}::numeric(14,4) ELSE unit_cost END)
            THEN round((CASE WHEN ${S.units_purchased}::boolean THEN ${V.units_purchased}::numeric(14,4) ELSE units_purchased END)
                       * (CASE WHEN ${S.unit_cost}::boolean THEN ${V.unit_cost}::numeric(14,4) ELSE unit_cost END), 4)
          ELSE material_cost END,
        quantity        = CASE WHEN ${S.quantity}::boolean THEN ${V.quantity}::numeric ELSE quantity END,
        updated_at      = GREATEST(clock_timestamp(), daily_tracking.updated_at + interval '1 microsecond')
      WHERE daily_tracking.row_id = ${id} AND daily_tracking.company_code = ${companyCode}
        AND daily_tracking.division = ${division}
        AND EXISTS (SELECT 1 FROM r)
        AND (${exp.version}::text IS NULL
             OR to_char(daily_tracking.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${exp.version}::text)
      RETURNING daily_tracking.*,
                to_char(daily_tracking.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    )
    SELECT u.*, (SELECT count(*) FROM r)::int AS receipt_n
    FROM (SELECT 1) one LEFT JOIN u ON true
  `.catch(err => {
    if (err && err.code === '22003') return TOO_LARGE;
    if (err && err.code === '22001') return TOO_LONG;
    throw err;
  });
  if (wrote === TOO_LARGE) {
    return res.status(400).json({ error: 'Invalid', detail: TOO_LARGE_TEXT });
  }
  if (wrote === TOO_LONG) {
    return res.status(400).json({ error: 'Invalid', detail: tooLongText(tooLongField(fields, PATCH_TEXT_MAX)) });
  }
  const out = wrote[0] || {};
  if (out.row_id == null) {
    // Nothing written. A receipt this statement wrote for nothing (the row
    // changed between its checks and its write) goes again.
    if (out.receipt_n > 0) {
      try {
        await sql`DELETE FROM record_tombstones
                  WHERE company_code = ${companyCode} AND kind = ${RECEIPT_KIND} AND scope = ${receiptScope(division)}
                    AND record_id = ${rid} AND snapshot->>'print' = ${print} AND snapshot->'results' = 'null'::jsonb`;
      } catch (err) { console.error('[daily-row-ops] could not take back an empty receipt:', err.message); }
    } else {
      // The same request, sent twice at once: the other landed.
      const theirs = await readReceipt(sql, companyCode, division, rid);
      if (theirs) return replay(ctx, theirs, print, replayAnswer);
    }
    const now = await readRow(sql, companyCode, division, id);
    if (!now) {
      const t = await readTomb(sql, companyCode, division, id);
      return t ? res.status(409).json({ error: 'Conflict', status: 'Deleted' }) : res.status(404).json({ error: 'Not found' });
    }
    if ((await readTomb(sql, companyCode, division, id))) return res.status(409).json({ error: 'Conflict', status: 'Deleted' });
    return res.status(409).json({ error: 'Conflict', status: 'stale', row: shown(kit.dbRowToFrontend(now)), version: now.version });
  }

  // A delete landing between this write and its commit: the row goes again
  // (as after every PUT), and the edit is answered as deleted.
  const swept = await kit.sweepRemoved(sql, companyCode, division, [id]);
  if (swept.has(id)) {
    await settleReceipt(sql, companyCode, division, rid, { status: 'Deleted' });
    return res.status(409).json({ error: 'Conflict', status: 'Deleted' });
  }
  const po = (kit.namesPO(stored.po_num) || kit.namesPO(out.po_num)) ? await kit.syncOrders(sql, companyCode, division, [id]) : undefined;
  const noPrice = !mayPrice && !payroll ? await kit.noPriceOf(sql, companyCode, division, [id]) : undefined;
  const row = kit.dbRowToFrontend(out);
  await settleReceipt(sql, companyCode, division, rid, { status: 'ok', row, version: out.version, ...(noPrice ? { noPrice } : {}) });
  return res.json({ ok: true, row: shown(row), version: out.version, ...(po ? { po } : {}), ...(noPrice ? { noPrice } : {}) });
}

// ── The delete composite ────────────────────────────────────────────────────

/**
 * What a row is linked to, read before it is deleted: the trucking ticket
 * naming it (tr_row_id: the stored list, else the table), the inventory entry
 * (inv_row_id) and every order line naming it (po_row_id), each delivery
 * raised on an order recorded by its order and line id.
 */
async function readLinks(sql, companyCode, division, id) {
  const links = { ticket: null, inventory: null, lines: [] };
  const truck = await sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:fct_trucking:${division}`}`;
  const tList = truck.length && Array.isArray(truck[0].value) ? truck[0].value : [];
  const t = tList.find(e => isObj(e) && e.tr_row_id != null && String(e.tr_row_id) === id && e.id != null);
  if (t) links.ticket = { id: String(t.id), project_id: txt(t.project_id), raw: t.tr_row_id };
  else {
    const m = await sql`
      SELECT id, project_id FROM trucking_entries
      WHERE company_code = ${companyCode} AND division = ${division} AND tr_row_id = ${id} LIMIT 1
    `;
    if (m.length) links.ticket = { id: String(m[0].id), project_id: txt(m[0].project_id), raw: id };
  }
  const invKey = INVENTORY_KEYS[division];
  if (invKey) {
    const inv = await sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:${invKey}`}`;
    const iList = inv.length && Array.isArray(inv[0].value) ? inv[0].value : [];
    const e = iList.find(x => isObj(x) && x.inv_row_id != null && String(x.inv_row_id) === id && x.id != null);
    if (e) links.inventory = { id: String(e.id), project_id: txt(e.project_id), raw: e.inv_row_id };
  }
  const { list } = await poSync.readPOBlob(sql, poSync.blobKeyFor(companyCode, division));
  for (const po of list) {
    for (const l of (po && Array.isArray(po.lines) ? po.lines : [])) {
      if (l && l.id != null && l.po_row_id != null && String(l.po_row_id) === id) {
        links.lines.push({ orderId: String(po.id), lineId: String(l.id), raised: !poSync.isDailyLine(l) });
      }
    }
  }
  return links;
}

/**
 * The parts of a delete after the row's own statement, each finished
 * whatever the others did, each safe to run again: the deliveries named go
 * from their orders (by line id, whatever row they name by now), and the
 * ticket and the inventory entry let go of the row. 'done', 'none' (nothing
 * to do) or 'left' (could not finish: a new request finishes it).
 */
async function finishParts(ctx, id, links, { poNamed }) {
  const { sql, companyCode, division, payload } = ctx;
  const parts = { delivery: 'none', ticket: 'none', inventory: 'none' };
  let po;
  const lines = (Array.isArray(links && links.lines) ? links.lines : []);
  if (lines.length || poNamed) {
    try {
      const out = await poSync.syncRowsToOrders(sql, {
        companyCode, division, rowIds: [], deletedIds: [id], removeDeliveries: true,
        lines: lines.filter(l => l && l.raised).map(l => ({ orderId: l.orderId, lineId: l.lineId })),
        by: whoOf(payload), via: 'daily-remove',
      });
      if (!out.ok) parts.delivery = 'left';
      else {
        parts.delivery = (out.orders && out.orders.length) || lines.length ? 'done' : 'none';
        if (out.orders && out.orders.length) po = { orders: out.orders, ...(out.updatedAt ? { updatedAt: out.updatedAt } : {}) };
      }
    } catch (err) {
      console.error('[daily-row-ops] a removed row\'s delivery was not taken off its order:', err.message);
      parts.delivery = 'left';
    }
  }
  try {
    const n = await unlinkTruckingRows(sql, companyCode, division, [id]);
    parts.ticket = n || (links && links.ticket) ? 'done' : 'none';
  } catch (err) {
    console.error('[daily-row-ops] a removed row\'s ticket kept its link:', err.message);
    parts.ticket = 'left';
  }
  try {
    const n = await unlinkInventoryRows(sql, companyCode, division, [id]);
    parts.inventory = n || (links && links.inventory) ? 'done' : 'none';
  } catch (err) {
    console.error('[daily-row-ops] a removed row\'s inventory entry kept its link:', err.message);
    parts.inventory = 'left';
  }
  return { parts, po };
}

/**
 * finishParts for a remove's own row (`t`, its 'daily-remove' tombstone, and
 * `links` from it), and the tombstone marked once its delivery part is
 * finished (`_links.deliveryDone`): from then on, a remove of the same old id
 * sent again (any rid, any login) leaves the order alone. An Undo, or
 * Mathis's restore of the delivery, may have brought that delivery back
 * since, with a row of its own, and neither is the old id's to take.
 */
async function finishRemoveParts(ctx, id, links, t) {
  const { sql, companyCode, division } = ctx;
  const done = links.deliveryDone === true;
  const out = await finishParts(ctx, id, done ? Object.assign({}, links, { lines: [] }) : links,
    { poNamed: !done && Boolean(txt(t && t.po_number).trim()) });
  if (!done && out.parts.delivery !== 'left' && links.rid) {
    try {
      await sql`
        UPDATE record_tombstones SET snapshot = jsonb_set(snapshot, '{_links,deliveryDone}', 'true'::jsonb)
        WHERE company_code = ${companyCode} AND kind = 'daily_row' AND scope = ${division} AND record_id = ${id}
          AND via = 'daily-remove' AND snapshot->'_links'->>'rid' = ${String(links.rid)}
      `;
    } catch (err) {
      console.error('[daily-row-ops] could not mark a removed row\'s delivery as finished:', err.message);
    }
  }
  return out;
}

/**
 * POST ?division=&action=remove  { rid, id, expect? }
 *
 * Deletes a row with everything that goes with it, in one call: the row and
 * its tombstone (with what it was linked to, `_links`) and the receipt in one
 * statement, then the delivery it was on its order (removed, with the
 * delivery's own tombstone, so Mathis's delivery restore can bring it back),
 * and the ticket's and inventory entry's links. A part that could not finish
 * is answered 'left', and the same remove sent again (a new rid) finishes it.
 * The job page's own delete makes two writes, the row's and then the order's,
 * and a failure between them leaves the delivery on the order with its row
 * gone; this does not.
 */
async function removeRow(ctx) {
  const { req, res, sql, payload, division, companyCode, kit } = ctx;
  if (!writeGate(ctx, WORDS.deleteLevel)) return undefined;
  const body = isObj(req.body) ? req.body : {};
  const id = rowIdOf(body.id);
  if (!id) return res.status(400).json({ error: 'Invalid', detail: 'id must name the entry to delete.' });
  const rid = body.rid;
  const ridBad = ridProblem(req, rid);
  if (ridBad) return res.status(400).json({ error: 'Invalid', detail: ridBad });
  const exp = expectOf(body);
  if (exp.problem) return res.status(400).json({ error: 'Invalid', detail: exp.problem });
  const who = whoOf(payload);
  const print = printOf({ op: 'remove', id, expect: exp.version });
  const answerOf = r => ({
    ok: true, status: r.status || 'ok', id,
    ...(r.parts ? { parts: partsShown(r.parts, payload, division) } : {}),
    ...(r.deletedAt ? { deletedAt: r.deletedAt } : {}),
  });

  // A send of this remove that stopped after its delete (a timeout, a dropped
  // connection) left its receipt pending: its parts are finished here, from
  // the tombstone's `_links`, while the tombstone is still this remove's.
  const resume = async () => {
    const t = await readTomb(sql, companyCode, division, id);
    const links = t && isObj(t.snapshot) && isObj(t.snapshot._links) ? t.snapshot._links : null;
    if (!t || t.via !== 'daily-remove' || !links || links.rid !== rid) return null;
    const { parts, po } = await finishRemoveParts(ctx, id, links, t);
    const results = { status: 'ok', parts, deletedAt: t.deleted_at };
    await settleReceipt(sql, companyCode, division, rid, results);
    return { results, extra: po ? { po } : {} };
  };

  const earlier = await readReceipt(sql, companyCode, division, rid);
  if (earlier) return replay(ctx, earlier, print, answerOf, resume);

  const stored = await readRow(sql, companyCode, division, id);
  if (!stored) return finishGone(ctx, { id, rid, print, answerOf, resume });
  if (isPayrollRow(stored, kit)) {
    return res.status(409).json({ error: WORDS.payrollDelete,
      ...(stored.timesheet_entry_id != null ? { timesheet_entry_id: String(stored.timesheet_entry_id) } : {}) });
  }
  const job = await jobState(sql, companyCode, division, stored.project_id);
  if (job !== 'ok') return res.status(409).json(refused(job === 'archived' ? WORDS.archived : WORDS.noJob));
  const shown = shownFor(payload, division);
  if (exp.version && stored.version !== exp.version) {
    return res.status(409).json({ error: 'Conflict', status: 'stale', row: shown(kit.dbRowToFrontend(stored)), version: stored.version });
  }
  const links = await readLinks(sql, companyCode, division, id);
  const tombLinks = JSON.stringify({ rid, ticket: links.ticket, inventory: links.inventory, lines: links.lines });
  const receipt = JSON.stringify({ op: 'remove', print, id, uid: uidOf(payload), results: { status: 'ok', pending: true } });

  if (typeof hooks._beforeWrite === 'function') {
    await hooks._beforeWrite({ op: 'remove', id, companyCode, division, version: stored.version });
  }

  let gone;
  try {
    gone = await sql`
      WITH d AS (
        DELETE FROM daily_tracking
        WHERE row_id = ${id} AND company_code = ${companyCode} AND division = ${division}
          AND timesheet_entry_id IS NULL
          AND (${exp.version}::text IS NULL
               OR to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${exp.version}::text)
        RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
      ), t AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                       po_number, snapshot, deleted_by, via)
        SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, 'deleted',
               d.po_num, d.snap || jsonb_build_object('_links', ${tombLinks}::jsonb), ${who}::text, 'daily-remove'
        FROM d
        WHERE 1 / ${hooks._breakTombstone ? 0 : 1}::int = 1
        ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
          deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
          po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
          deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
        RETURNING to_char(record_tombstones.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at
      ), r AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
        SELECT ${companyCode}::text, ${RECEIPT_KIND}::text, ${receiptScope(division)}::text, ${rid}::text, ${division}::text,
               'applied', ${receipt}::jsonb, ${who}::text, ${viaOf(rid)}::text
        FROM d
        ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
        RETURNING record_id
      )
      SELECT d.row_id, d.po_num, (SELECT deleted_at FROM t LIMIT 1) AS deleted_at, (SELECT count(*) FROM r)::int AS receipt_n
      FROM d
    `;
  } catch (err) {
    console.error('[daily-row-ops] remove refused, nothing deleted:', err.message);
    return res.status(503).json({ error: 'Unavailable', detail: WORDS.unavailable });
  }
  if (!gone.length) {
    // Another request got there first: the same rid at once, or another delete.
    const theirs = await readReceipt(sql, companyCode, division, rid);
    if (theirs) return replay(ctx, theirs, print, answerOf, resume);
    const now = await readRow(sql, companyCode, division, id);
    if (now) return res.status(409).json({ error: 'Conflict', status: 'stale', row: shown(kit.dbRowToFrontend(now)), version: now.version });
    return finishGone(ctx, { id, rid, print, answerOf, resume });
  }
  const deletedAt = gone[0].deleted_at;
  const { parts, po } = await finishRemoveParts(ctx, id, JSON.parse(tombLinks), { po_number: kit.namesPO(stored.po_num) ? stored.po_num : '' });
  await settleReceipt(sql, companyCode, division, rid, { status: 'ok', parts, deletedAt });
  return res.json({ ok: true, status: 'ok', id, parts: partsShown(parts, payload, division), deletedAt, ...(po ? { po } : {}) });
}

/**
 * A remove of a row that is not there. No tombstone: nothing to do, nothing
 * written. This composite's own tombstone (by anyone): the parts its `_links`
 * name are finished, each safe to run again (the delivery only until it has
 * once finished: finishRemoveParts), and a receipt is kept where one did
 * something the caller's level may see. The tombstone of this very request
 * (the same rid sent twice at once, the other first): its receipt's answer.
 * Any other path's tombstone: nothing touched, since that path chose what
 * went with the row; save a ticket's or inventory entry's delete that took it
 * (api/lib/linked-entries.js), whose order step runs after its delete and
 * only logs a failure: the delivery goes from its order here, as the row's
 * DELETE ?id takes it off (syncOrders, under the order's compare-and-set),
 * and the answer carries the order as that left it (ordersOfTakenRow), for
 * the page to take on. Before, the ✕ on such a row let go of the delivery on
 * the page alone, and the order kept it on the server.
 */
async function finishGone(ctx, { id, rid, print, answerOf, resume }) {
  const { res, sql, payload, division, companyCode, kit } = ctx;
  const t = await readTomb(sql, companyCode, division, id);
  if (t && (t.via === 'trucking-remove' || t.via === 'inventory-remove')) {
    const po = (await kit.syncOrders(sql, companyCode, division, [], [id])) || await kit.ordersOfTakenRow(sql, companyCode, division, id);
    return res.json({ ok: true, status: 'alreadyGone', id, ...(po ? { po } : {}) });
  }
  if (!t || t.via !== 'daily-remove') return res.json({ ok: true, status: 'alreadyGone', id });
  const links = isObj(t.snapshot) && isObj(t.snapshot._links) ? t.snapshot._links : {};
  if (links.rid === rid) {
    const mine = await readReceipt(sql, companyCode, division, rid);
    if (mine) return replay(ctx, mine, print, answerOf, resume);
  }
  const { parts, po } = await finishRemoveParts(ctx, id, links, t);
  // Below level 3 an inventory entry is not the caller's to know of (D29): a
  // part done there alone keeps no receipt, so a send again is not told by
  // its being replayed.
  const did = Object.entries(parts).some(([k, v]) => v === 'done' && (k !== 'inventory' || !belowL3(payload, division)));
  if (did) {
    try {
      const receipt = JSON.stringify({ op: 'remove', print, id, uid: uidOf(payload),
        results: { status: 'alreadyGone', parts, deletedAt: t.deleted_at } });
      await sql`
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
        VALUES (${companyCode}, ${RECEIPT_KIND}, ${receiptScope(division)}, ${rid}, ${division}, 'applied', ${receipt}::jsonb,
                ${whoOf(payload)}, ${viaOf(rid)})
        ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      `;
    } catch (err) { console.error('[daily-row-ops] could not keep the receipt of a finished remove:', err.message); }
  }
  return res.json({ ...answerOf({ status: 'alreadyGone', parts, deletedAt: t.deleted_at }), ...(po ? { po } : {}) });
}

// ── Re-links after an Undo ──────────────────────────────────────────────────

async function relinkParts(ctx, links, rowId, projectId, sameId) {
  const { sql, companyCode, division } = ctx;
  const parts = {};
  const ticket = links && links.ticket;
  // Through the ticket store, as an op (its link, _t, _e and a note), so an
  // old tab's whole save cannot cut it again (api/lib/linked-entries.js).
  parts.ticket = ticket ? await require('./linked-entries').relinkTicket(sql, {
    companyCode, division, ticket, rowId, projectId, who: whoOf(ctx.payload),
    rawId: sameId && ticket.raw != null ? ticket.raw : rowId,
  }) : 'none';
  // The inventory entry likewise, through its store (Turf's mirror synced on
  // the version written).
  const inv = links && links.inventory;
  const invKey = INVENTORY_KEYS[division];
  parts.inventory = inv && invKey ? await require('./linked-entries').relinkInventory(sql, {
    companyCode, division, entry: inv, rowId, projectId, who: whoOf(ctx.payload),
    rawId: sameId && inv.raw != null ? inv.raw : rowId,
  }) : 'none';
  return parts;
}

// ── The Undo ────────────────────────────────────────────────────────────────

/**
 * POST ?division=&action=restore  { rid, id, of }
 *
 * The Undo of this login's own remove (`of`, its rid), within 24 hours,
 * while its tombstone stands. A row an order's delivery raised comes back
 * with its delivery, through the order (a new row id; the old one stays
 * deleted); any other row is put back as it was, under its own id, with its
 * creation time, in one statement that lifts its tombstone and keeps the
 * receipt only if the row went in. Then the ticket and the inventory entry
 * point at it again where they still can. Another Undo of the same remove
 * that lands first: 'alreadyRestored' (or 'alreadyBack' for a delivery Mathis
 * brought back), nothing done twice.
 */
async function restoreRow(ctx) {
  const { req, res, sql, payload, division, companyCode, kit } = ctx;
  if (!writeGate(ctx, WORDS.deleteLevel)) return undefined;
  const body = isObj(req.body) ? req.body : {};
  const id = rowIdOf(body.id);
  if (!id) return res.status(400).json({ error: 'Invalid', detail: 'id must name the entry to bring back.' });
  const rid = body.rid;
  const ridBad = ridProblem(req, rid);
  if (ridBad) return res.status(400).json({ error: 'Invalid', detail: ridBad });
  const of = body.of;
  if (typeof of !== 'string' || !RID_RE.test(of)) {
    return res.status(400).json({ error: 'Invalid', detail: 'of must be the rid of the delete to undo.' });
  }
  const who = whoOf(payload);
  const print = printOf({ op: 'restore', id, of });
  const shown = shownFor(payload, division);
  const answerOf = r => ({
    ok: true, status: r.status || 'ok', id: r.id || id, ...(r.was ? { was: r.was } : {}),
    ...(r.row ? { row: shown(r.row) } : {}), ...(r.version ? { version: r.version } : {}),
    ...(r.parts ? { parts: partsShown(r.parts, payload, division) } : {}),
  });

  const earlier = await readReceipt(sql, companyCode, division, rid);
  if (earlier) return replay(ctx, earlier, print, answerOf, resumeRestore(ctx, rid));

  // The remove being undone: this login's (this account's), of this row,
  // under 24 hours old.
  const removed = await readReceipt(sql, companyCode, division, of);
  const rsnap = removed && isObj(removed.snapshot) ? removed.snapshot : null;
  if (!removed || !rsnap || rsnap.op !== 'remove' || String(rsnap.id) !== id || removed.deleted_by !== who
      || txt(rsnap.uid) !== txt(uidOf(payload))) {
    return res.status(409).json(refused(WORDS.notYours));
  }
  if (removed.fresh !== true) return res.status(409).json(refused(WORDS.tooOld));

  // The row on the job already: brought back by an Undo of this remove
  // (its receipt says so), else by nothing this can undo.
  if (await readRow(sql, companyCode, division, id)) return restorePresent(ctx, { id, of });
  const t = await readTomb(sql, companyCode, division, id);
  if (!t) return restoreUntombed(ctx, { id, rid, of, print, answerOf });
  const tsnap = isObj(t.snapshot) ? t.snapshot : {};
  const links = isObj(tsnap._links) ? tsnap._links : {};
  if (t.via !== 'daily-remove' || links.rid !== of) return res.status(409).json(refused(WORDS.deletedAgain));
  if (tsnap.timesheet_entry_id != null) return res.status(409).json(refused(WORDS.notBack));
  const job = await jobState(sql, companyCode, division, tsnap.project_id);
  if (job !== 'ok') return res.status(409).json(refused(job === 'archived' ? WORDS.restoreArchived : WORDS.restoreNoJob));
  // Nor into a job's rows, or a code's, that level 3 deleted after this
  // remove (a delete of those takes only the rows still there, so this one
  // kept its own tombstone): bringing it back would undo part of that.
  const cleared = await codeDeletedSince(sql, companyCode, division, tsnap, t.deleted_at);
  if (cleared) return res.status(409).json(refused(cleared));

  const raised = (Array.isArray(links.lines) ? links.lines : []).filter(l => l && l.raised && l.orderId != null && l.lineId != null);
  if (raised.length) return restoreDelivery(ctx, { id, rid, of, print, links, raised, answerOf });
  return restoreInPlace(ctx, { id, rid, of, print, links, answerOf });
}

/**
 * The row this Undo would bring back is on the job already: 'alreadyRestored'
 * where an Undo of this remove put it there (its receipt says so; the row
 * itself is not sent, so nothing of it is answered at any level), else the
 * refusal that it is there (the id was written again since, by something
 * this cannot undo).
 */
async function restorePresent(ctx, { id, of }) {
  const { res, sql, companyCode, division } = ctx;
  if (await restoredBefore(sql, companyCode, division, of)) {
    return res.json({ ok: true, status: 'alreadyRestored', id, detail: WORDS.alreadyRestored });
  }
  return res.status(409).json(refused(WORDS.present));
}

/**
 * No tombstone for the row, read after the row itself was not found: another
 * Undo of this remove may have landed between the two reads (its one
 * statement puts the row in and lifts the tombstone), so both are read again
 * before anything is answered. This very request's receipt (the same Undo
 * sent twice at once, the other first): its answer, at the caller's level.
 * The row on the job now: restorePresent's answer. Neither: the row cannot
 * be brought back.
 */
async function restoreUntombed(ctx, { id, rid, of, print, answerOf }) {
  const { res, sql, companyCode, division } = ctx;
  const theirs = await readReceipt(sql, companyCode, division, rid);
  if (theirs) return replay(ctx, theirs, print, answerOf, resumeRestore(ctx, rid));
  if (await readRow(sql, companyCode, division, id)) return restorePresent(ctx, { id, of });
  return res.status(409).json(refused(WORDS.notBack));
}

/**
 * Where the rows of the removed row's job, or of its codes, were deleted
 * whole (daily-rows.js's bulk deletes leave a 'daily_code' marker) after
 * `since`: the words of the refusal, else null.
 */
async function codeDeletedSince(sql, companyCode, division, snap, since) {
  const keys = codeMarkers(snap);
  if (!keys.length || !since) return null;
  const hit = await sql`
    SELECT record_id FROM record_tombstones
    WHERE company_code = ${companyCode} AND kind = ${CODE_KIND} AND scope = ${division}
      AND record_id = ANY(${keys.map(k => k.id)}) AND deleted_at > ${since}::timestamptz
    LIMIT 1
  `;
  if (!hit.length) return null;
  const k = keys.find(x => x.id === hit[0].record_id);
  return k && k.what === 'job' ? WORDS.jobCleared : WORDS.codeCleared;
}

/**
 * The plain Undo: the row put back as it was, under its own id, with its
 * creation time, in one statement that lifts its tombstone and keeps the
 * receipt (pending until the parts after it are done) only if the row went
 * in. Then its order (a PO # named), the ticket and the inventory entry.
 */
async function restoreInPlace(ctx, { id, rid, of, print, links, answerOf }) {
  const { res, sql, payload, division, companyCode, kit } = ctx;
  const who = whoOf(payload);
  const shown = shownFor(payload, division);
  const keep = { ticket: links.ticket || null, inventory: links.inventory || null };
  const receipt = JSON.stringify({ op: 'restore', print, id, of, uid: uidOf(payload), links: keep,
    results: { status: 'ok', id, pending: true } });
  if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ op: 'restore', id, companyCode, division });
  const ins = await sql`
    WITH src AS (
      SELECT x.*
      FROM record_tombstones t,
           jsonb_populate_record(NULL::daily_tracking, t.snapshot - '_links') x
      WHERE t.company_code = ${companyCode} AND t.kind = 'daily_row' AND t.scope = ${division}
        AND t.record_id = ${id} AND t.via = 'daily-remove' AND t.snapshot->'_links'->>'rid' = ${of}
    ), ins AS (
      INSERT INTO daily_tracking (
        row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
        rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, supplier, po_num,
        units_purchased, unit_cost, material_cost, quantity, equip_total_override, total_cost_override,
        num_laborers, is_haul, created_at, updated_at
      )
      SELECT ${id}::text, COALESCE(src.project_id, ''), ${companyCode}::text, ${division}::text, src.date, src.field_type,
             src.employee, src.cost_code, src.sub_code, src.job_class,
             COALESCE(src.rate, 0), COALESCE(src.labor_hours, 0), src.equipment, COALESCE(src.equip_unit_cost, 0),
             COALESCE(src.equip_hours, 0), src.material, src.supplier, src.po_num,
             COALESCE(src.units_purchased, 0), COALESCE(src.unit_cost, 0), COALESCE(src.material_cost, 0),
             COALESCE(src.quantity, 0), src.equip_total_override, src.total_cost_override,
             src.num_laborers, src.is_haul, COALESCE(src.created_at, NOW()), clock_timestamp()
      FROM src
      ON CONFLICT (row_id) DO NOTHING
      RETURNING daily_tracking.*,
                to_char(daily_tracking.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), lift AS (
      DELETE FROM record_tombstones t USING ins
      WHERE t.company_code = ${companyCode} AND t.kind = 'daily_row' AND t.scope = ${division} AND t.record_id = ins.row_id
      RETURNING t.record_id
    ), rcpt AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
      SELECT ${companyCode}::text, ${RECEIPT_KIND}::text, ${receiptScope(division)}::text, ${rid}::text, ${division}::text,
             'applied', ${receipt}::jsonb, ${who}::text, ${viaOf(rid)}::text
      FROM ins
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING record_id
    )
    SELECT ins.*, (SELECT count(*) FROM lift)::int AS lifted FROM ins
  `;
  if (!ins.length) {
    // Nothing went in: another Undo of this remove first, or the id is
    // another record's now (row ids are unique across companies).
    const theirs = await readReceipt(sql, companyCode, division, rid);
    if (theirs) return replay(ctx, theirs, print, answerOf, resumeRestore(ctx, rid));
    if (await readRow(sql, companyCode, division, id)) return restorePresent(ctx, { id, of });
    const anywhere = await sql`SELECT 1 AS hit FROM daily_tracking WHERE row_id = ${id} LIMIT 1`;
    return res.status(409).json(refused(anywhere.length ? WORDS.idTaken : WORDS.deletedAgain));
  }
  const row = ins[0];
  const { results, po } = await finishRestore(ctx, row, keep);
  await settleReceipt(sql, companyCode, division, rid, results);
  return res.json({ ok: true, status: 'ok', id, row: shown(results.row), version: row.version,
    parts: partsShown(results.parts, payload, division), ...(po ? { po } : {}) });
}

/** The parts of an Undo after its row is back: its order, then the re-links. */
async function finishRestore(ctx, row, links) {
  const { sql, companyCode, division, kit } = ctx;
  const rowId = String(row.row_id);
  const po = kit.namesPO(row.po_num) ? await kit.syncOrders(sql, companyCode, division, [rowId]) : undefined;
  const parts = await relinkParts(ctx, links, rowId, txt(row.project_id), true);
  return { results: { status: 'ok', id: rowId, row: kit.dbRowToFrontend(row), version: row.version, parts }, po };
}

/**
 * An Undo's receipt still pending (the send stopped after the row went in):
 * its order and re-links done now, from the links the receipt kept, where
 * the row is still there.
 */
function resumeRestore(ctx, rid) {
  const { sql, companyCode, division } = ctx;
  return async (results, snap) => {
    const rowId = txt(results.id);
    const row = rowId ? await readRow(sql, companyCode, division, rowId) : null;
    if (!row) return null;
    const done = await finishRestore(ctx, row, isObj(snap.links) ? snap.links : {});
    await settleReceipt(sql, companyCode, division, rid, done.results);
    return { results: done.results, extra: done.po ? { po: done.po } : {} };
  };
}

/**
 * The markers a bulk delete leaves (CODE_KIND): its record id, for a job's
 * rows, a cost and sub code's, or a sub code's, as daily-rows.js's DELETE
 * names them (the same exact match its statement makes).
 */
const codeMarkerId = {
  job: projectId => 'job:' + JSON.stringify(String(projectId)),
  code: (costCode, subCode) => 'code:' + JSON.stringify([String(costCode), String(subCode)]),
  sub: subCode => 'sub:' + JSON.stringify(String(subCode)),
};
/** The markers that would clear a row, from its snapshot. */
function codeMarkers(snap) {
  const out = [];
  if (!isObj(snap)) return out;
  if (snap.project_id != null && snap.project_id !== '') out.push({ what: 'job', id: codeMarkerId.job(snap.project_id) });
  if (typeof snap.sub_code === 'string') {
    if (typeof snap.cost_code === 'string') out.push({ what: 'code', id: codeMarkerId.code(snap.cost_code, snap.sub_code) });
    out.push({ what: 'sub', id: codeMarkerId.sub(snap.sub_code) });
  }
  return out;
}

/** Whether an Undo of the remove `of` already landed (its receipt). */
async function restoredBefore(sql, companyCode, division, of) {
  const r = await sql`
    SELECT 1 AS hit FROM record_tombstones
    WHERE company_code = ${companyCode} AND kind = ${RECEIPT_KIND} AND scope = ${receiptScope(division)}
      AND snapshot->>'op' = 'restore' AND snapshot->>'of' = ${of}
    LIMIT 1
  `;
  return r.length > 0;
}

/**
 * The Undo of a row a delivery on an order raised: the delivery comes back on
 * its order (po-sync's restore, the path Mathis's delivery restore takes), and
 * with it a new row for it (its id from this request's rid, so the same
 * request sent again raises the same row). Not where the order already holds
 * the delivery with another row (Mathis brought it back first): 'alreadyBack',
 * nothing written. The order checked as read (expectOrder), so a restore of
 * the same delivery landing in between is refused by the order's
 * compare-and-set and answered 'alreadyBack' too.
 *
 * A delivery the order still holds is looked at by the row it names: this
 * request's own row (a send of it that stopped after the order took it) is
 * finished, the re-links and the receipt; the removed row itself (the
 * remove's delivery part never finished) is put back under its own id, as
 * any other row; none (a save of the order let go of the removed row since)
 * is given a row by the same order write.
 */
async function restoreDelivery(ctx, { id, rid, of, print, links, raised, answerOf }) {
  const { res, sql, payload, division, companyCode, kit } = ctx;
  const who = whoOf(payload);
  const byOrder = new Map();
  raised.forEach(l => { const k = String(l.orderId); if (!byOrder.has(k)) byOrder.set(k, []); byOrder.get(k).push(String(l.lineId)); });
  const blobKey = poSync.blobKeyFor(companyCode, division);
  const plans = [];
  const newIds = [];
  let stillNamed = false;
  for (const [orderId, lineIds] of byOrder) {
    const { list } = await poSync.readPOBlob(sql, blobKey);
    const order = list.find(p => p && String(p.id) === orderId) || null;
    if (!order) {
      const ot = await sql`
        SELECT reason FROM record_tombstones
        WHERE company_code = ${companyCode} AND kind = 'po' AND scope = ${division} AND record_id = ${orderId}
      `;
      return res.status(409).json(refused(ot.length && ot[0].reason !== 'moved' ? WORDS.orderGone : WORDS.orderAway));
    }
    const missing = [];
    const unlinked = [];
    for (const lid of lineIds) {
      const held = (order.lines || []).find(l => l && String(l.id) === lid) || null;
      if (!held) { missing.push(lid); continue; }
      const link = held.po_row_id == null ? '' : String(held.po_row_id);
      if (link === poSync.derivedRowId(rid, orderId, lid)) newIds.push(link);
      else if (link === id) stillNamed = true;
      else if (link === '') unlinked.push(lid);
    }
    if (!missing.length && !unlinked.length) continue;
    const restored = [];
    for (const lid of missing) {
      const lt = await sql`
        SELECT snapshot, via FROM record_tombstones
        WHERE company_code = ${companyCode} AND kind = 'po_line' AND scope = '' AND record_id = ${poSync.lineTombId(orderId, lid)}
      `;
      if (!lt.length || lt[0].via !== 'daily-remove' || !isObj(lt[0].snapshot)) return res.status(409).json(refused(WORDS.lineElsewhere));
      const snap = lt[0].snapshot;
      const line = Object.assign({}, snap, { po_row_id: null });
      delete line.charged_to;
      delete line._tomb;
      // Where it comes back: the row of the order it was charged to when it
      // went (preview.js buildDeliveryRestore). A row of the order no longer
      // there: not restored.
      const charged = isObj(snap.charged_to) && snap.charged_to.project_id
        ? { project_id: txt(snap.charged_to.project_id), cost_code: txt(snap.charged_to.cost_code), sub_code: txt(snap.charged_to.sub_code) } : null;
      const wasOn = txt(line.split).trim();
      const lands = poSync.lineJob(order, line);
      const rowGone = wasOn && !poSync.poSplits(order).some(s => s.id === wasOn && s.project_id);
      if (charged ? !poSync.sameJobCodes(lands, charged) || rowGone : rowGone) {
        const back = charged && poSync.jobEntriesOn(order, charged.project_id).find(e => poSync.sameJobCodes(e, charged));
        if (!back) {
          return res.status(409).json(refused(`The job row that delivery was on is no longer on ${order.po_number || 'the order'}. Add it back to the order first, then restore the delivery.`));
        }
        if (back.id) line.split = back.id; else delete line.split;
      }
      restored.push(line);
    }
    plans.push({ orderId, order, restored, unlinked });
  }
  // The delivery never left its order, still naming the removed row: that
  // row comes back as it was.
  if (stillNamed && !plans.length && !newIds.length) return restoreInPlace(ctx, { id, rid, of, print, links, answerOf });
  if (!plans.length && !newIds.length) return res.json({ ok: true, status: 'alreadyBack', id });

  if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ op: 'restore', id, companyCode, division, delivery: true });

  const orders = [];
  for (const { orderId, order, restored, unlinked } of plans) {
    const lids = restored.map(l => String(l.id));
    const after = JSON.parse(JSON.stringify(order));
    delete after._division;
    after.lines = (Array.isArray(after.lines) ? after.lines : []).concat(restored);
    const projection = { fields: ['po_number', 'project_id', 'cost_code', 'sub_code', 'title', 'supplier', 'status'], lines: lids.concat(unlinked) };
    const editedLineFields = {};
    lids.forEach(lid => { editedLineFields[lid] = poSync.LINE_KEYS.slice(); });
    let out;
    try {
      out = await poSync.upsertPO(sql, {
        companyCode, division, po: after, deletedLineIds: [], editedLineIds: lids, editedFields: [], editedLineFields,
        username: who, userId: payload && payload.userId, via: 'daily-restore',
        expectOrder: { projection, print: poSync.orderFingerprint(order, projection) },
        ...(lids.length ? { restore: { lineIds: lids } } : {}), rowSeed: rid,
      });
    } catch (err) {
      console.error('[daily-row-ops] a delivery\'s Undo did not land:', err.message);
      return res.status(503).json({ error: 'Unavailable', detail: WORDS.unavailable });
    }
    if (out && out.aborted && out.reason === 'stale') {
      // Something changed the order since it was read: the same delivery
      // brought back (Mathis), or the order itself.
      const now = (await poSync.readPOBlob(sql, blobKey)).list.find(p => p && String(p.id) === orderId) || null;
      if (now && lids.every(lid => (now.lines || []).some(l => l && String(l.id) === lid))) continue;
      return res.status(409).json({ error: 'Conflict', detail: 'The order was changed at the same moment. Try the Undo again.' });
    }
    if (out && (out.deleted || out.moved)) return res.status(409).json(refused(out.moved ? WORDS.orderAway : WORDS.orderGone));
    if (!out || !out.ok) return res.status(503).json({ error: 'Busy', detail: WORDS.busy });
    // The rows the order now names for the deliveries this Undo brought back
    // or gave a row to.
    const stored = out.purchaseOrder || ((await poSync.readPOBlob(sql, blobKey)).list.find(p => p && String(p.id) === orderId) || null);
    lids.concat(unlinked).forEach(lid => {
      const l = stored && (stored.lines || []).find(x => x && String(x.id) === lid);
      newIds.push(l && l.po_row_id ? String(l.po_row_id) : poSync.derivedRowId(rid, orderId, lid));
    });
    if (out.purchaseOrder) orders.push(out.purchaseOrder);
  }
  if (!newIds.length) return res.json({ ok: true, status: 'alreadyBack', id });
  const newId = newIds[0];
  const nrow = await readRow(sql, companyCode, division, newId);
  const parts = nrow ? await relinkParts(ctx, links, newId, txt(nrow.project_id), false) : { ticket: 'left', inventory: 'left' };
  parts.delivery = 'done';
  const front = nrow ? kit.dbRowToFrontend(nrow) : null;
  const results = { status: 'ok', id: newId, was: id, ...(front ? { row: front, version: nrow.version } : {}), parts };
  try {
    const receipt = JSON.stringify({ op: 'restore', print, id, of, uid: uidOf(payload), delivery: true, results });
    await sql`
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
      VALUES (${companyCode}, ${RECEIPT_KIND}, ${receiptScope(division)}, ${rid}, ${division}, 'applied', ${receipt}::jsonb,
              ${who}, ${viaOf(rid)})
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
    `;
  } catch (err) { console.error('[daily-row-ops] could not keep the receipt of a delivery\'s Undo:', err.message); }
  return res.json({ ...answerOf(results), ...(newIds.length > 1 ? { ids: newIds } : {}),
    ...(orders.length ? { po: { orders } } : {}) });
}

/** POST ?action=: 'remove' or 'restore'; any other is 400. */
async function postAction(ctx) {
  const { req, res } = ctx;
  const action = req.query.action;
  const badDivision = queryDivisionProblem(ctx);
  if (badDivision) return res.status(400).json({ error: badDivision });
  if (action === 'remove') return removeRow(ctx);
  if (action === 'restore') return restoreRow(ctx);
  return res.status(400).json({ error: 'Unknown action' });
}

// ── The receipts' sweep (api/cron/mathis-actions-sweep.js) ─────────────────
/**
 * A request's receipt is kept 2 days, as a list's are (list-entries.js
 * sweepListRows): long enough for any page or card to send it again. A
 * Mathis card's (its rid names the card) for as long as the card is
 * interrupted or executing, and 2 days after it finished. Without the table
 * of Mathis's cards, every Mathis receipt is kept and the rest swept.
 */
async function sweepDailyReceipts(sql) {
  let receipts;
  try {
    receipts = await sql`
      DELETE FROM record_tombstones r
       WHERE r.kind = ${RECEIPT_KIND} AND r.deleted_at < NOW() - make_interval(hours => ${RECEIPT_KEEP_HOURS}::int)
         AND NOT EXISTS (
           SELECT 1 FROM mathis_actions a
            WHERE a.company_code = r.company_code
              AND a.id = substring(r.record_id from ${MATHIS_RID_SQL_RE}::text)
              AND (a.status IN ('interrupted', 'executing') OR a.finished_at > NOW() - interval '2 days'))
      RETURNING 1 AS gone`;
  } catch (err) {
    if (!/mathis_actions.*does not exist/i.test(String(err && err.message))) throw err;
    receipts = await sql`
      DELETE FROM record_tombstones r
       WHERE r.kind = ${RECEIPT_KIND} AND r.deleted_at < NOW() - make_interval(hours => ${RECEIPT_KEEP_HOURS}::int)
         AND r.record_id !~ ${MATHIS_RID_SQL_RE}::text
      RETURNING 1 AS gone`;
  }
  // A bulk delete's markers matter only while an Undo can land (24 hours).
  let markers = [];
  try {
    markers = await sql`
      DELETE FROM record_tombstones
       WHERE kind = ${CODE_KIND} AND deleted_at < NOW() - make_interval(hours => ${RECEIPT_KEEP_HOURS}::int)
      RETURNING 1 AS gone`;
  } catch (err) {
    console.error('[daily-row-ops] could not sweep the bulk deletes\' markers:', err.message);
  }
  return { dailyReceiptsSwept: receipts.length, dailyMarkersSwept: markers.length };
}

module.exports = {
  sweepDailyRows, KEEP_DAYS,
  readFeed, readRowsAsOf, patchRow, removeRow, restoreRow, postAction, sweepDailyReceipts,
  PATCH_FIELDS, RECEIPT_KIND, CODE_KIND, codeMarkerId, hooks,
};
// The plain too-large answer and the units hold, for the old save as well
// (api/daily-rows.js).
module.exports.TOO_LARGE_TEXT = TOO_LARGE_TEXT;
module.exports.unitsHeld = unitsHeld;
// A text too long for a daily entry, and the divisions one is kept in, for
// the old save as well (api/daily-rows.js) and any later writer of a row.
module.exports.TEXT_LIMITS = TEXT_LIMITS;
module.exports.tooLongField = tooLongField;
module.exports.textRefused = textRefused;
module.exports.tooLongText = tooLongText;
module.exports.TOO_LONG_TEXT = TOO_LONG_TEXT;
module.exports.BAD_CHAR_TEXT = BAD_CHAR_TEXT;
module.exports.NOT_STORED_TEXT = WORDS.notStored;
module.exports.DAILY_DIVISIONS = DAILY_DIVISIONS;
module.exports.NO_DAILY_TEXT = WORDS.noDaily;
// The receipts and the 24-hour Undo, for the phone days' review list as well
// (api/lib/qty-review.js): its fix and its Undo keep their receipt here, as
// a field edit, a delete and its Undo do.
module.exports.receipts = Object.freeze({
  readReceipt, replay, settleReceipt, printOf, whoOf, uidOf, ridProblem, viaOf, receiptScope,
  queryDivisionProblem, jobState, refused, RID_RE, RECEIPT_KIND, UNDO_HOURS,
});
// A save that names the boxes it changed (`base`), for the old save
// (api/daily-rows.js PUT): what it writes, and the row as its caller sees it.
module.exports.baseOf = baseOf;
module.exports.decideBase = decideBase;
module.exports.readBaseRow = readBaseRow;
module.exports.sameAsStored = sameAsStored;
module.exports.baseDiffers = baseDiffers;
module.exports.shownFor = shownFor;
module.exports.PAYROLL_FIELDS = PAYROLL_FIELDS;
module.exports.BASE_LINKS = BASE_LINKS;
