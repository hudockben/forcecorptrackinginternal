'use strict';
/**
 * Trucking tickets (fct_trucking:<division>, the four job divisions): one
 * ticket, its Daily Tracking cost row and its mirror row (trucking_entries)
 * written together, and the whole lists old tabs save merged onto the list
 * as stored rather than written over it.
 *
 *   POST /api/trucking?division=<d>  { rid, op, id?, ticket?, fields?, expect?, of? }
 *        op add | set | remove | restore           handlePost
 *   PUT  /api/trucking?division=<d>  { truckingEntries }   saveWholeList
 *
 * ── The op ───────────────────────────────────────────────────────────────
 * One statement, modelled on blob-entries.js's writeStatement: the list on
 * the version read (a missing row inserted only while it is still missing),
 * stamped as the engine stamps (MS_STAMP_SQL), while no lease is live, and
 * only with it: the cost row's update, insert or delete (a delete with its
 * daily_row tombstone), the ticket's mirror row (upsert, or delete on a
 * remove), the ticket's tombstone (a remove) or its lift (a restore), its
 * history note (trucking_was) and the request's receipt (trucking_req),
 * written 'pending'. Every part is held to the company. Missed six times:
 * 409 Busy. Then, each on its own: the mirror sync and the linked rates as
 * the PUT runs them, the orders of a deleted row that named a PO #, the
 * inventory entries of a deleted row; then the receipt is settled. A
 * same-login retry of a receipt still pending runs those again and settles
 * it (`replayed: true`).
 *
 * The cost row follows the page (tracker.html _syncTRRowField and the job
 * change of the Trucking tab's change handler), its money as the daily-row
 * PUT prices it for the caller's level: a `set` only updates the linked row
 * of the ticket's job (never one tombstoned, never a payroll row); an `add`
 * with a job, and a job change, insert a row with an id made here (job class
 * Trucking, empty codes; a job change deletes the old row, with its
 * tombstone, and clears the ticket's codes). A ticket with no job has no row.
 *
 * Stamps (as blob-entries.js's): every ticket written `_t`, every ticket of
 * the list `_l`, a ticket an op writes `_e` (its last endpoint write), an
 * add `_c`, a restore keeps `_c` and takes `_r`. GET sends `_c _t _l _e`;
 * `_r _a _ab` (`_ab` names a login) are kept, never sent.
 *
 * ── The whole list (old tabs, every build) ───────────────────────────────
 * Merged onto the stored list (blob-entries.js mergeEntries, with this
 * store's pr6Merge rules) under casBlob as a whole save, never refused for
 * what it carries: a ticket an endpoint wrote since the copy was read keeps
 * that write; a ticket removed by a tab that saw it stays deleted (its edit
 * to the reject log); another login's add the copy never saw is kept. The
 * link and rate rules of the PUT apply to the merged list. Past eight
 * seconds under the lease: 409 Busy. A ticket the save removes with a
 * tombstone takes its cost row, at level 2 and up, as an op's remove does
 * (takeRemovedRows, after the write; the inventory's whole save the same).
 * Below level 2 (level 1, sales) the save removes no ticket: one it leaves
 * out is kept. An empty list over more than one ticket needs ?force=1, and
 * that is taken only from level 3 and admin (forceTaken). A ticket the save
 * moves to another job takes its old cost row with it, as an op's job change
 * does (takeMovedRows): an old tab moves it with its own row delete, which
 * below level 2 is refused, so the save leaves one cost row, on the new job.
 * A move that keeps the old link to a row on another job is not taken
 * (checkLinks).
 */

const crypto = require('crypto');
const E = require('./blob-entries');
const { readVersioned } = require('./job-version');
const poSync = require('./po-sync');
const { MATHIS_RID_RE } = require('./list-entries');
const { mayPriceBid, isSalesIn, capabilities, hasDivisionAccess, normalizeDivision, SALES_DIVISIONS } = require('./auth');
const dailyMoney = require('./daily-money');
const { rateTier, keepTruckingRates, listNeeded, movedFrom, isTruckRow } = require('./trucking-keep');
const { readDivisionLists } = require('./division-lists');
const { renameRecords } = require('./equipment-rename');
const { truckingEntryWithoutMoney, dailyRowShown, salesDailyRowShown } = require('./money-redact');
const { PROJECT_KEY_PREFIX } = require('./procurement-docs');
const { keepLinksOfOldPage, letGoOfGoneRows, unlinkTruckingRows } = require('./row-links');
const { unlinkInventoryRows } = require('./inventory-links');
const { isCurrentPage } = require('./page-rev');

const DIVISIONS = Object.freeze(['turf', 'paving', 'kiewit', 'mansio']);
const KIND = 'trucking_ticket';
const bareKey = division => `fct_trucking:${division}`;
const OPS = Object.freeze(['add', 'set', 'remove', 'restore']);
// What a page sends of a ticket, and what an op may set.
const PAGE_FIELDS = Object.freeze(['driver', 'truck_type', 'project_id', 'date', 'material_hauled', 'loads', 'rate',
  'hours', 'status', 'notes', 'cost_code', 'sub_code']);
// The server's own: an op never takes them (default 16); the link moves only with a job change.
const OWN_FIELDS = Object.freeze(['id', 'tr_number', 'tr_row_id', 'rate_was', 'status_changed_at', 'status_changed_by']);
// Stored on a ticket, never sent.
const HIDDEN_STAMPS = Object.freeze(['_r', '_a', '_ab']);
const TEXT_MAX = { notes: 5000, material_hauled: 2000, status: 50 };
// The columns a ticket's numbers go to: trucking_entries loads NUMERIC(10,2),
// rate and hours NUMERIC(10,4) (daily_tracking's NUMERIC(14,4) holds them).
const LIMITS = Object.freeze({ loads: { max: 1e8, places: 2 }, rate: { max: 1e6, places: 4 }, hours: { max: 1e6, places: 4 } });
const ROW_MAX = 1e10;
const RECEIPT_KEEP_HOURS = 24;
const TOMB_DAYS = 30;
const VIA_REMOVE = 'trucking-remove';
const VIA_JOB = 'trucking-job-change';
// A leftover's tombstone: a row of the second copy that no list held, taken away by a sync (syncMirrorAt).
const VIA_LEFTOVER = 'leftover-clear';
const MATHIS_CALL = Symbol.for('fct.mathis-call');
const RID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const RATE_LEAD_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;

const TOO_LARGE = Object.freeze({ error: 'Invalid', detail: 'A number in this change is too large to store on a trucking ticket.' });
const UNCHECKED = Object.freeze({
  error: 'Unavailable',
  detail: 'The server could not check this save against what is stored, so nothing was saved. Try again in a moment.',
});
// A whole save sent with ?force=1 from below level 3, where the flag would
// have let it through: refused in these words (api/trucking.js answers the
// same). The owner's rule for the Truck Tracking lists (api/truck-division.js)
// holds for the job pages' ticket lists too.
const FORCE_REFUSED = Object.freeze({
  error: 'Refusing to wipe trucking entries',
  detail: 'Only a level 3 or admin login may empty the list.',
});
const WORDS = {
  division: 'division query param is required',
  unknownDivision: 'Unknown division',
  notJob: 'Not a job division',
  editLevel: 'This login cannot change trucking tickets in this division.',
  addLevel: 'Adding, deleting or bringing back a trucking ticket takes level 2 or above in that division.',
  mathisLevel: 'Mathis changes trucking tickets for level 2 and above in that division.',
  salesRate: 'The truck rate is not set from this login.',
  archived: 'This job is archived. Restore it on the job page first.',
  noJob: 'This job is no longer on the job list.',
  present: 'That ticket is in the list; there is nothing to bring back.',
  notBack: 'That ticket cannot be brought back.',
  notYours: 'Only whoever deleted this ticket can bring it back, within 24 hours of the delete.',
  deletedAgain: 'Its cost row was deleted again since, by another change, so this Undo no longer applies.',
  idTaken: 'Its cost row\'s id is now used by another record, so it cannot be brought back.',
  jobCleared: 'All of this job\'s daily entries were deleted after this ticket was, so it cannot be brought back here.',
  codeCleared: 'The daily entries under this ticket\'s sub code were deleted after this ticket was, so it cannot be brought back here.',
  notFound: 'There is no such ticket in this division.',
};

// Test hooks (scripts/test-trucking-ticket-*.js); nothing in production sets
// them. _beforeWrite runs between an attempt's read and its write (op and
// whole save); _breakRow makes the cost-row part of an op's statement fail;
// _afterStatement runs once an op's statement landed, before the steps after
// it (a throw stops the request there).
// _beforeSync runs before an inventory write's mirror sync, once it read what it syncs.
const hooks = { _beforeWrite: null, _breakRow: false, _afterStatement: null, _beforeSync: null };

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const txt = v => (v == null ? '' : String(v));
const linkOf = e => (isObj(e) && e.tr_row_id !== undefined && e.tr_row_id !== null && String(e.tr_row_id) !== '' ? String(e.tr_row_id) : null);
const idOf = e => (isObj(e) && e.id !== undefined && e.id !== null && String(e.id) !== '' ? String(e.id) : null);
const whoOf = payload => (payload && payload.username ? String(payload.username) : null);
const uidOf = payload => (payload && payload.userId != null ? String(payload.userId) : null);
const nameOf = payload => (payload ? String(payload.name || payload.username || '') : '');

/** The tier rates and answers follow: 'full' (admin, level 3), 'keeper' (level 1 and 2) or 'sales'. */
const tierOf = (payload, division) => rateTier({ mayPrice: mayPriceBid(payload, division), isSales: isSalesIn(payload, division) });

/** Was ?force=1 sent? */
const forceSent = req => Boolean(req && req.query && req.query.force === '1');
/**
 * May this login empty a list with ?force=1? Level 3, admin and a platform
 * admin. In the four job divisions that is the test the rates use for saving
 * them as sent (tierOf 'full'), which follows each division's levels and
 * sales settings. Outside them no login prices (auth.js mayPriceBid), so the
 * division's own level is read there, as the Truck Tracking lists read it
 * (api/truck-division.js).
 */
function mayForce(payload, division) {
  if (DIVISIONS.includes(division)) return tierOf(payload, division) === 'full';
  return hasDivisionAccess(payload, division) && capabilities(payload, division).canManage;
}
/**
 * Is ?force=1 taken? Only from a login that may empty a list (mayForce). No
 * page sends it with a ticket list, and the pages remove a ticket one at a
 * time; below level 3 a save with it is checked as one without it.
 */
const forceTaken = (req, payload, division) => forceSent(req) && mayForce(payload, division);

/** A ticket as `tier` is sent it: never `_r`, `_a`, `_ab`; to the sales level without `rate` and `rate_was`. */
function ticketShown(entry, tier) {
  if (!isObj(entry)) return entry;
  const out = {};
  for (const k of Object.keys(entry)) if (!HIDDEN_STAMPS.includes(k)) out[k] = entry[k];
  return tier === 'sales' ? truckingEntryWithoutMoney(out) : out;
}

// The ticket store (blob-entries.js): its receipts and notes are PR 6's
// trucking_req and trucking_was (SIDE_KINDS); `_e` and `rate_was` are the
// server's. A sales copy is merged without `rate` and `rate_was` (taken off
// before the merge), so its page fields are those it holds.
const STORE = E.defineStore({
  kind: KIND, key: /^fct_trucking:(turf|paving|kiewit|mansio)$/, shape: 'array', id: 'id',
  serverOnly: ['_e', 'rate_was'], sideKinds: true, pr6Merge: true,
  redact: (entry, tier) => ticketShown(entry, tier),
});

// ── Small pieces ─────────────────────────────────────────────────────────
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (isObj(v)) return Object.keys(v).sort().reduce((o, k) => { o[k] = stable(v[k]); return o; }, {});
  return v === undefined ? null : v;
}
const printOf = asked => crypto.createHash('sha1').update(JSON.stringify(stable(asked))).digest('hex').slice(0, 16);
function unPH(v, version) {
  if (v === E.PH) return version;
  if (Array.isArray(v)) return v.map(x => unPH(x, version));
  if (isObj(v)) { const o = {}; for (const k of Object.keys(v)) o[k] = unPH(v[k], version); return o; }
  return v;
}
const omit = (o, keys) => { const out = {}; for (const k of Object.keys(o)) if (!keys.includes(k)) out[k] = o[k]; return out; };
function safeFloat(v) { const f = parseFloat(v); return Number.isNaN(f) ? null : f; }
function safeDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) ? s : null;
}
const today = () => new Date().toISOString().slice(0, 10);
/** A number as its column rounds it, where it fits; else null (the mirror's guard). */
function fitting(v, { max, places }) {
  const f = safeFloat(v);
  if (f === null || !Number.isFinite(f)) return null;
  const r = Number(f.toFixed(places));
  return Math.abs(r) < max ? r : null;
}
/** A ticket's rate as its truck's row takes it (parseFloat || 0, to 4 places), or null where the column cannot hold it. */
function rowRate(v) {
  const m = RATE_LEAD_RE.exec(txt(v));
  const f = m ? Number(m[1]) : 0;
  const r = Number.isFinite(f) ? Math.round(f * 1e4) / 1e4 : 0;
  return Math.abs(r) < ROW_MAX ? r : null;
}
const num4 = v => (Number(v) || 0).toFixed(4);
const numOrZero = v => { const f = parseFloat(v); return Number.isFinite(f) ? f : 0; };
const timeOrNull = v => (v && !Number.isNaN(Date.parse(String(v))) ? String(v) : null);

/** A trucking_entries row as GET sends it (api/trucking.js dbToTR). */
function ticketFromMirror(r) {
  return {
    id: r.id, tr_number: r.tr_number || '', driver: r.driver || '', truck_type: r.truck_type || '',
    project_id: r.project_id || '', date: safeDate(r.date) || '', material_hauled: r.material_hauled || '',
    loads: r.loads != null ? String(r.loads) : '', rate: r.rate != null ? String(r.rate) : '',
    hours: r.hours != null ? String(r.hours) : '', status: r.status || 'pending', notes: r.notes || '',
    cost_code: r.cost_code || '', sub_code: r.sub_code || '',
    status_changed_at: r.status_changed_at ? String(r.status_changed_at) : undefined,
    status_changed_by: r.status_changed_by || undefined, tr_row_id: r.tr_row_id || undefined,
  };
}
async function readMirror(sql, co, division) {
  const rows = await sql`
    SELECT * FROM trucking_entries
    WHERE  company_code = ${co} AND division = ${division}
    ORDER  BY created_at ASC
  `;
  return rows.map(ticketFromMirror);
}
/**
 * The list as stored: the blob's tickets, the mirror's only where the blob
 * holds no list (no row yet, a list saved before the blob). A stored list
 * of none is the list (its last ticket removed), never a failed read: the
 * mirror rows an emptying save has yet to take away, or ones a list emptied
 * before this change left, are never written back into it.
 */
async function listOf(sql, co, division, value) {
  if (Array.isArray(value)) return value;
  return readMirror(sql, co, division);
}
/**
 * The PUT's empty-list check, again on the list a whole save's merge reads:
 * an empty copy removes what is stored (blob-entries.js pr6Merge), so it
 * never removes more than one entry unless ?force=1 is taken (`force`,
 * forceTaken), a list another login added to after the PUT's own check read
 * it included. The count stored, or 0 where the copy may go on.
 */
function emptiesMany(store, sent, stored, force) {
  if (sent.length || force) return 0;
  const n = (Array.isArray(stored) ? stored : []).filter(e => !E.isInjected(store, idOf(e))).length;
  return n > 1 ? n : 0;
}

/**
 * The mirror rows (trucking_entries) made the list written at `version`.
 * Each statement holds to that version (AND EXISTS the list at it), so a
 * sync a later write overtook does nothing and the later write's own sync
 * stands: a ticket removed since is never put back in the mirror, where the
 * GET of an emptied list, Daily Tracking's truck rates and Mathis would read
 * it. A list of none empties the division's rows: in the four job divisions
 * it is the list (its last ticket removed), not a failed read.
 *
 * `before` is the list the write replaced. A row the sync takes away that is
 * on it, or that has a ticket tombstone, is a real removal: deleted, as
 * before. Any other is a leftover (a row no list held: an old emptying save's
 * or a forced wipe's): kept whole in trucking_entries_cleared and tombstoned
 * (via leftover-clear), in the same statement and held to the same version,
 * so a tab still holding it cannot save it back and nothing is dropped with
 * no copy. Where `before` is not known it is the list the sync is held to:
 * every row taken away is then kept unless tombstoned.
 */
async function syncMirrorAt(sql, co, division, list, version, before) {
  if (!version || !Array.isArray(list)) return;
  const key = `${co}:${bareKey(division)}`;
  const scope = bareKey(division);
  const ids = list.map(idOf).filter(Boolean);
  const was = (Array.isArray(before) ? before : list).map(idOf).filter(Boolean);
  // `held`: the list row at the version, share-locked for the statement. A
  // write of the list in flight is waited for, and with it landed the row
  // is at another version, so nothing is taken away: a ticket that write
  // put back keeps its row and gets no tombstone. (A plain EXISTS is judged
  // once, on what was there as the statement began.) `lift`: a ticket on
  // the list at the version is no leftover, so a leftover-clear tombstone
  // of it goes (a whole save whose merge read the tombstones just before a
  // sync at the older version set it aside put it back: its version check
  // is on the list alone). Its kept copy stays.
  await sql`
    WITH held AS (
      SELECT 1 FROM app_data WHERE key = ${key} AND updated_at = ${version}::timestamptz FOR SHARE
    ), gone AS (
      DELETE FROM trucking_entries
       WHERE company_code = ${co} AND division = ${division} AND NOT (id = ANY(${ids}::text[]))
         AND EXISTS (SELECT 1 FROM held)
      RETURNING *
    ), lo AS (
      SELECT g.* FROM gone g
       WHERE NOT (g.id = ANY(${was}::text[]))
         AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                          WHERE t.company_code = g.company_code AND t.kind = ${KIND} AND t.scope = ${scope} AND t.record_id = g.id)
    ), kept AS (
      INSERT INTO trucking_entries_cleared (company_code, division, id, entry, list_saved_at, cleared_by, reason)
      SELECT lo.company_code, lo.division, lo.id, to_jsonb(lo), ${version}::timestamptz, NULL, 'left-on-write' FROM lo
    ), lift AS (
      DELETE FROM record_tombstones t
       WHERE t.company_code = ${co} AND t.kind = ${KIND} AND t.scope = ${scope} AND t.via = ${VIA_LEFTOVER}
         AND t.record_id = ANY(${ids}::text[]) AND EXISTS (SELECT 1 FROM held)
    )
    INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
    SELECT lo.company_code, ${KIND}::text, ${scope}::text, lo.id, lo.division, 'deleted',
           jsonb_strip_nulls(jsonb_build_object(
             'id', lo.id, 'tr_number', COALESCE(lo.tr_number, ''), 'driver', COALESCE(lo.driver, ''),
             'truck_type', COALESCE(lo.truck_type, ''), 'project_id', COALESCE(lo.project_id, ''),
             'date', COALESCE(to_char(lo.date, 'YYYY-MM-DD'), ''), 'material_hauled', COALESCE(lo.material_hauled, ''),
             'loads', COALESCE(lo.loads::text, ''), 'rate', COALESCE(lo.rate::text, ''), 'hours', COALESCE(lo.hours::text, ''),
             'status', COALESCE(NULLIF(lo.status, ''), 'pending'), 'notes', COALESCE(lo.notes, ''),
             'cost_code', COALESCE(lo.cost_code, ''), 'sub_code', COALESCE(lo.sub_code, ''),
             'status_changed_by', NULLIF(lo.status_changed_by, ''), 'tr_row_id', NULLIF(lo.tr_row_id, ''))),
           NULL, ${VIA_LEFTOVER}::text
      FROM lo
    ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
  `;
  for (const t of list) {
    if (!idOf(t)) continue;
    await sql`
      INSERT INTO trucking_entries (
        id, company_code, division, tr_number, driver, truck_type, project_id,
        date, material_hauled, loads, rate, hours, status, notes,
        cost_code, sub_code, tr_row_id, status_changed_at, status_changed_by, updated_at
      )
      SELECT ${idOf(t)}::text, ${co}::text, ${division}::text, ${t.tr_number || null}::text, ${t.driver || null}::text,
             ${t.truck_type || null}::text, ${t.project_id || null}::text, ${safeDate(t.date)}::date, ${t.material_hauled || null}::text,
             ${fitting(t.loads, LIMITS.loads)}::numeric, ${fitting(t.rate, LIMITS.rate)}::numeric, ${fitting(t.hours, LIMITS.hours)}::numeric,
             ${t.status || 'pending'}::text, ${t.notes || null}::text, ${t.cost_code || null}::text, ${t.sub_code || null}::text,
             ${linkOf(t)}::text, ${timeOrNull(t.status_changed_at)}::timestamptz, ${t.status_changed_by || null}::text, NOW()
       WHERE EXISTS (SELECT 1 FROM app_data WHERE key = ${key} AND updated_at = ${version}::timestamptz)
      ON CONFLICT (id) DO UPDATE SET
        division = EXCLUDED.division, tr_number = EXCLUDED.tr_number, driver = EXCLUDED.driver, truck_type = EXCLUDED.truck_type,
        project_id = EXCLUDED.project_id, date = EXCLUDED.date, material_hauled = EXCLUDED.material_hauled, loads = EXCLUDED.loads,
        rate = EXCLUDED.rate, hours = EXCLUDED.hours, status = EXCLUDED.status, notes = EXCLUDED.notes,
        cost_code = EXCLUDED.cost_code, sub_code = EXCLUDED.sub_code, tr_row_id = EXCLUDED.tr_row_id,
        status_changed_at = EXCLUDED.status_changed_at, status_changed_by = EXCLUDED.status_changed_by, updated_at = NOW()
       WHERE trucking_entries.company_code = EXCLUDED.company_code
    `;
  }
}
/** The list as it now stands and its version, for syncMirrorAt. */
async function listNow(sql, co, division) {
  const cur = await sql`
    SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
      FROM app_data WHERE key = ${`${co}:${bareKey(division)}`}`;
  return cur.length && Array.isArray(cur[0].value) ? { list: cur[0].value, version: cur[0].version } : null;
}

/** A daily_tracking row (as stored, or a tombstone's jsonb of it) as the job pages read it. */
function rowOut(r) {
  if (!r) return null;
  const n = v => (v == null ? '' : (typeof v === 'number' ? num4(v) : String(v)));
  const out = {
    id: r.row_id, _projectId: r.project_id,
    timesheet_entry_id: r.timesheet_entry_id != null ? String(r.timesheet_entry_id) : null,
    date: r.date_text ? r.date_text : r.date instanceof Date ? r.date.toISOString().slice(0, 10) : txt(r.date).slice(0, 10),
    field_type: r.field_type || '', employee: r.employee || '', cost_code: r.cost_code || '', sub_code: r.sub_code || '',
    job_class: r.job_class || '', rate: n(r.rate), labor_hours: n(r.labor_hours), equipment: r.equipment || '',
    equip_unit_cost: n(r.equip_unit_cost), equip_hours: n(r.equip_hours), material: r.material || '',
    supplier: r.supplier || '', po_num: r.po_num != null ? String(r.po_num) : '', units_purchased: n(r.units_purchased),
    unit_cost: n(r.unit_cost), material_cost: n(r.material_cost), quantity: n(r.quantity),
  };
  if (r.equip_total_override != null) out.equip_total_override = n(r.equip_total_override);
  if (r.total_cost_override != null) out.total_cost = n(r.total_cost_override);
  if (r.num_laborers != null) out.num_laborers = n(r.num_laborers);
  return out;
}
const isTruckRowDb = r => Boolean(r) && r.timesheet_entry_id == null && isTruckRow(r);

/** A job's record: 'ok', 'archived' or 'gone' (daily-row-ops.js jobState). */
async function jobState(sql, co, division, projectId) {
  const prefix = PROJECT_KEY_PREFIX[division];
  if (!prefix) return 'ok';
  const rows = await sql`
    SELECT (value->'archived') = 'true'::jsonb AS archived FROM app_data
    WHERE key = ${`${co}:${prefix}${txt(projectId)}`} AND jsonb_typeof(value) = 'object'
  `;
  if (!rows.length) return 'gone';
  return rows[0].archived === true ? 'archived' : 'ok';
}

/** The next TR-nnnn over the list and the tickets tombstoned in the last 30 days (tracker.html nextTRNumber's rule over both). */
function nextTRNumber(list, gone) {
  const nums = (list || []).concat(gone || []).map(t => {
    const m = /^TR-(\d+)$/.exec(txt(isObj(t) ? t.tr_number : t));
    return m ? parseInt(m[1], 10) : 0;
  });
  const next = nums.length ? Math.max(...nums) + 1 : 1;
  return 'TR-' + String(next).padStart(4, '0');
}
async function recentNumbers(sql, co, division) {
  const rows = await sql`
    SELECT COALESCE(snapshot->'ticket'->>'tr_number', snapshot->>'tr_number') AS tr_number FROM record_tombstones
    WHERE company_code = ${co} AND kind = ${KIND} AND scope = ${bareKey(division)}
      AND deleted_at > NOW() - make_interval(days => ${TOMB_DAYS}::int)
  `;
  return rows.map(r => r.tr_number);
}
/**
 * The numbers of the second copy's rows of the division that `keep` (the
 * ids the list is written with) leaves out: this write's sync takes them
 * away, a leftover kept and tombstoned (syncMirrorAt), so a ticket numbered
 * in the same write never takes the number a kept copy holds.
 */
async function leftoverNumbers(sql, co, division, keep) {
  const rows = await sql`
    SELECT tr_number FROM trucking_entries
     WHERE company_code = ${co} AND division = ${division} AND NOT (id = ANY(${keep}::text[])) AND tr_number IS NOT NULL
  `;
  return rows.map(r => r.tr_number);
}
/** The numbers a ticket numbered now skips: recentNumbers and leftoverNumbers. */
async function takenNumbers(sql, co, division, keep) {
  return (await recentNumbers(sql, co, division)).concat(await leftoverNumbers(sql, co, division, keep.map(idOf).filter(Boolean)));
}

/** A cost row id made here: never a payroll row's (ts<digits>-) nor a Mathis card's (m<card>-). */
const newRowId = () => `tr-${crypto.randomUUID()}`;

// ── Requests ─────────────────────────────────────────────────────────────

/**
 * The division of a POST, from the query only (a body's does not count):
 * null where it is one of the four job divisions, else the 400's words.
 * Nothing is read before it.
 */
function queryDivisionProblem(req) {
  const q = (req && req.query) || {};
  if (typeof q.division !== 'string' || q.division.trim() === '') return WORDS.division;
  const d = normalizeDivision(q.division);
  if (!d || d !== q.division) return WORDS.unknownDivision;
  if (!DIVISIONS.includes(d)) return WORDS.notJob;
  return null;
}

function ridProblem(req, rid) {
  if (typeof rid !== 'string' || !RID_RE.test(rid)) return 'rid must be 1 to 200 letters, digits, ".", "_", ":" or "-".';
  if (rid.startsWith('mathis.') && !(req && req[MATHIS_CALL] === true)) return 'rid must not begin "mathis.": those are a Mathis card\'s own.';
  return null;
}

/**
 * The fields of a `set` (op 'set') or the ticket of an `add`, checked before
 * anything is read: { fields } or { status, body }. A server-own field in a
 * `set` is refused (an add's are dropped: the server makes them); a key that
 * is not a ticket's field is refused; the sales level never sends a rate; a
 * number its column cannot hold is refused in plain words.
 */
function checkFields(obj, { op, tier }) {
  if (!isObj(obj) || (op === 'set' && !Object.keys(obj).length)) {
    return { status: 400, body: { error: 'Invalid', detail: op === 'set' ? 'fields must name at least one field to change.' : 'An add carries the ticket.' } };
  }
  const out = {};
  for (const k of Object.keys(obj)) {
    if (k === '__proto__') continue;
    if (OWN_FIELDS.includes(k) || k.startsWith('_')) {
      if (op === 'set') return { status: 400, body: { error: 'Invalid', detail: `"${k.slice(0, 60)}" is kept by the server; a change does not set it.` } };
      continue;
    }
    if (!PAGE_FIELDS.includes(k)) return { status: 400, body: { error: 'Invalid', detail: `"${k.slice(0, 60)}" is not a field of a trucking ticket.` } };
    if (k === 'rate' && tier === 'sales') return { status: 403, body: { error: WORDS.salesRate, field: 'rate' } };
    const v = obj[k];
    if (v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number') {
      return { status: 400, body: { error: 'Invalid', detail: `${k} must be text.` } };
    }
    const s = v == null ? '' : String(v);
    if (k === 'date' && s !== '' && !safeDate(s)) return { status: 400, body: { error: 'Invalid', detail: 'date must be a day, as YYYY-MM-DD.' } };
    if (LIMITS[k]) {
      if (s.length > 50) return { status: 400, body: { error: 'Invalid', detail: `${k} must be a number.` } };
      const f = safeFloat(s);
      if (f !== null && Number.isFinite(f) && Math.abs(Number(f.toFixed(LIMITS[k].places))) >= LIMITS[k].max) return { status: 400, body: TOO_LARGE };
      if (f !== null && !Number.isFinite(f)) return { status: 400, body: TOO_LARGE };
    } else if (s.length > (TEXT_MAX[k] || 255)) {
      return { status: 400, body: { error: 'Invalid', detail: `${k} is too long.` } };
    }
    out[k] = typeof v === 'number' ? s : (v == null ? '' : v);
  }
  return { fields: out };
}

/** An answer as `tier` is sent it (the receipt keeps it whole): the ticket and the row redacted, `rates` to level 1 and 2 only. */
function shownAnswer(answer, tier) {
  if (!isObj(answer)) return answer;
  const out = Object.assign({}, answer);
  if (isObj(out.ticket)) out.ticket = ticketShown(out.ticket, tier);
  if (isObj(out.row)) out.row = tier === 'sales' ? salesDailyRowShown(out.row) : tier === 'keeper' ? dailyRowShown(out.row) : out.row;
  if (tier !== 'keeper') delete out.rates;
  return out;
}

async function readReceipt(sql, co, division, rid) {
  const r = await sql`
    SELECT reason, snapshot, deleted_by FROM record_tombstones
    WHERE company_code = ${co} AND kind = ${STORE.reqKind} AND scope = ${bareKey(division)} AND record_id = ${rid}
  `;
  return r.length ? r[0] : null;
}

// ── The steps after an op's statement ────────────────────────────────────
/**
 * Each on its own, in this order: the mirror sync and the linked rates as
 * the PUT runs them, the orders of deleted rows that named a PO #, the
 * orders of a row a `set` changed that names one, the inventory entries that
 * linked a deleted row, the orders of a row put back that names one.
 * Idempotent: a resume runs them again. `before` is the list the op's
 * statement replaced (runOp's read); a resume (replay) knows none, so the
 * sync takes the list as it stands (syncMirrorAt).
 */
async function afterSteps(ctx, steps, before) {
  const { sql, companyCode: co, division, helpers } = ctx;
  const key = `${co}:${bareKey(division)}`;
  try {
    const now = await listNow(sql, co, division);
    if (now) await syncMirrorAt(sql, co, division, now.list, now.version, Array.isArray(before) ? before : now.list);
  } catch (err) { console.error('[linked-entries] mirror sync after a ticket write:', err.message); }
  if (Array.isArray(steps.push) && steps.push.length && helpers && typeof helpers.pushLinkedRates === 'function') {
    try { await helpers.pushLinkedRates(sql, co, division, key, steps.push); }
    catch (err) { console.error('[linked-entries] linked rows not given their rate:', err.message); }
  }
  let po;
  if (Array.isArray(steps.deletedPO) && steps.deletedPO.length) {
    try {
      const out = await poSync.syncRowsToOrders(sql, { companyCode: co, division, rowIds: [], deletedIds: steps.deletedPO });
      if (out && out.orders && out.orders.length) po = { orders: out.orders, ...(out.updatedAt ? { updatedAt: out.updatedAt } : {}) };
    } catch (err) { console.error('[linked-entries] could not carry a deleted row to its order:', err.message); }
  }
  if (Array.isArray(steps.rowIds) && steps.rowIds.length) {
    try {
      const out = await poSync.syncRowsToOrders(sql, { companyCode: co, division, rowIds: steps.rowIds, deletedIds: [] });
      if (out && out.orders && out.orders.length) po = { orders: out.orders, ...(out.updatedAt ? { updatedAt: out.updatedAt } : {}) };
    } catch (err) { console.error('[linked-entries] could not carry a changed row to its order:', err.message); }
  }
  if (Array.isArray(steps.deleted) && steps.deleted.length) {
    try { await unlinkInventoryRows(sql, co, division, steps.deleted); }
    catch (err) { console.error('[linked-entries] inventory entries not let go of a deleted row:', err.message); }
  }
  if (Array.isArray(steps.restoredPO) && steps.restoredPO.length) {
    try {
      const out = await poSync.syncRowsToOrders(sql, { companyCode: co, division, rowIds: steps.restoredPO, deletedIds: [] });
      if (out && out.orders && out.orders.length) po = { orders: out.orders, ...(out.updatedAt ? { updatedAt: out.updatedAt } : {}) };
    } catch (err) { console.error('[linked-entries] could not carry a restored row to its order:', err.message); }
  }
  return po;
}

/** The receipt settled (no longer pending), with its answer. Best effort. */
async function settle(ctx, rid, answer, version) {
  const { sql, companyCode: co, division, payload } = ctx;
  try {
    await E.finishReceipt(sql, STORE, { scopedKey: `${co}:${bareKey(division)}`, rid, who: whoOf(payload), answer, version });
  } catch (err) { console.error('[linked-entries] could not settle a receipt:', err.message); }
}

/** A receipt found under the request's rid: refused where it is another login's or another change's; else answered from it, finishing it first where it is still pending. */
async function replay(ctx, receipt, print, tier) {
  const { res, payload } = ctx;
  const snap = isObj(receipt.snapshot) ? receipt.snapshot : {};
  if (receipt.deleted_by !== whoOf(payload) || txt(snap.uid) !== txt(uidOf(payload)) || (snap.print != null && snap.print !== print)) {
    return res.status(409).json(E.RID_TAKEN);
  }
  let answer = isObj(snap.answer) ? snap.answer : {};
  let po;
  if (receipt.reason === 'pending') {
    po = await afterSteps(ctx, isObj(snap.steps) ? snap.steps : {});
    await settle(ctx, ctx.rid, answer, snap.version || null);
  }
  return res.json(Object.assign({}, shownAnswer(answer, tier), po ? { po } : {}, { ok: true, version: snap.version || null, replayed: true }));
}

// ── The op ───────────────────────────────────────────────────────────────

/** POST /api/trucking?division=<d>: one op on one ticket. The division was checked (queryDivisionProblem) before. */
async function handlePost(ctx) {
  const { req, res, sql, payload, division, companyCode: co } = ctx;
  const body = isObj(req.body) ? req.body : {};
  const op = body.op;
  if (!OPS.includes(op)) return res.status(400).json({ error: 'Invalid', detail: 'op must be add, set, remove or restore.' });
  const rid = body.rid;
  const ridBad = ridProblem(req, rid);
  if (ridBad) return res.status(400).json({ error: 'Invalid', detail: ridBad });
  const mathis = MATHIS_RID_RE.test(rid);
  const tier = tierOf(payload, division);
  const l2 = capabilities(payload, division).canUpload;
  if (isSalesIn(payload, division) && !SALES_DIVISIONS.includes(division)) return res.status(403).json({ error: WORDS.editLevel });
  if (mathis && !l2) return res.status(403).json({ error: WORDS.mathisLevel });
  if (op !== 'set' && !l2) return res.status(403).json({ error: WORDS.addLevel });
  if (body.expect !== undefined && body.expect !== null) {
    if (!mathis) return res.status(400).json({ error: 'Invalid', detail: 'expect is sent by Mathis only; a page names the fields it changes.' });
    if (!isObj(body.expect)) return res.status(400).json({ error: 'Invalid', detail: 'expect is the ticket as it was read.' });
  }
  const print = printOf({ op, id: body.id == null ? null : txt(body.id), ticket: body.ticket, fields: body.fields, expect: body.expect, of: body.of });
  const full = Object.assign({}, ctx, { rid, mathis, tier, print, body });

  const earlier = await readReceipt(sql, co, division, rid);
  if (earlier) return replay(full, earlier, print, tier);

  let fields = {};
  if (op === 'set' || op === 'add') {
    const checked = checkFields(op === 'set' ? body.fields : body.ticket, { op, tier });
    if (checked.status) return res.status(checked.status).json(checked.body);
    fields = checked.fields;
    if (fields.truck_type) {
      const [named] = await renameRecords(sql, co, division, [Object.assign({}, fields)], 'truck_type', null);
      if (named && typeof named.truck_type === 'string') fields.truck_type = named.truck_type;
    }
  }
  let id = body.id == null || body.id === '' ? null : txt(body.id);
  if (op === 'add') {
    const own = isObj(body.ticket) && body.ticket.id != null && body.ticket.id !== '' ? txt(body.ticket.id) : null;
    if (id !== null && own !== null && id !== own) return res.status(400).json({ error: 'Invalid', detail: 'The ticket carries another id than the one named.' });
    id = id || own || crypto.randomUUID();
  }
  if (id === null || id.length > 200) return res.status(400).json({ error: 'Invalid', detail: 'Name the ticket (id).' });
  if (op === 'restore') {
    const ofBad = ridProblem(Object.assign({ [MATHIS_CALL]: true }, {}), body.of);
    if (ofBad) return res.status(400).json({ error: 'Invalid', detail: 'of must name the delete this Undo is of (its rid).' });
  }
  return runOp(Object.assign(full, { op, id, fields }));
}

/** The lists, read once a request needs them (a truck type picked below level 3, or a new row priced). */
function listsOnce(ctx) {
  let p = null;
  return () => {
    if (!p) p = readDivisionLists(ctx.sql, ctx.companyCode, ctx.division).catch(err => {
      console.error('[linked-entries] equipment list unread, no rate filled from it:', err.message);
      return null;
    });
    return p;
  };
}

async function runOp(ctx) {
  const { res, sql, companyCode: co, division, op, id, rid, tier } = ctx;
  const bare = bareKey(division);
  const scopedKey = `${co}:${bare}`;
  const lists = listsOnce(ctx);
  let missedAt, missedRow, lastBlocked = false;
  for (let attempt = 0; attempt < poSync.CAS_ATTEMPTS; attempt++) {
    if (attempt > 0) await E.waitBeforeAttempt(attempt, { mode: 'op', phase: 'race', scopedKey });
    const read = await readVersioned(sql, scopedKey);
    const [side] = await E.sideRead(sql, {
      co, bare, scopedKey, rid, kind: KIND, reqKind: STORE.reqKind, wasKind: STORE.wasKind,
      ids: [id], withNotes: false, notePrefix: `${bare}@`,
    });
    if (side.receipt) {
      const r = await readReceipt(sql, co, division, rid);
      if (r) return replay(ctx, r, ctx.print, tier);
    }
    const tomb = (Array.isArray(side.tombs) ? side.tombs : []).find(t => t.id === id) || null;
    const list = await listOf(sql, co, division, read.exists ? read.value : null);
    const plan = await planOp(ctx, { list, tomb, lists });
    if (plan.status) return res.status(plan.status).json(plan.body);
    if (missedAt !== undefined && !lastBlocked && read.version === missedAt && plan.rowVersion === missedRow
      && !(side.lease_holder)) {
      return res.status(409).json(E.REFUSED);
    }
    if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ attempt, op, id, mode: 'op', read: read.exists ? read.version : null, scopedKey });
    let row;
    try {
      [row] = await opStatement(sql, Object.assign({ co, bare, scopedKey, division, base: read.exists ? read.version : null }, plan.p));
    } catch (err) {
      if (err && err.code === '22003') return res.status(400).json(TOO_LARGE);
      if (err && err.code === '23505' && plan.p.insertRow) { missedAt = undefined; continue; }   // a row id another company holds: a new one
      if (err && err.code === '23505' && plan.p.restoreRow) return res.status(409).json({ error: 'Refused', detail: WORDS.idTaken });
      console.error('[linked-entries] ticket op:', scopedKey, err.message);
      return res.status(503).json(err && err.code ? E.UNAVAILABLE : E.UNAVAILABLE_MAYBE);
    }
    if (row && row.version) {
      const answer = unPH(plan.answer, row.version);
      if (typeof hooks._afterStatement === 'function') await hooks._afterStatement({ op, id, rid, version: row.version });
      const po = await afterSteps(ctx, plan.steps, list);
      await settle(ctx, rid, answer, row.version);
      return res.json(Object.assign({}, shownAnswer(answer, tier), po ? { po } : {}, { ok: true, version: row.version }));
    }
    missedAt = read.exists ? read.version : null;
    missedRow = plan.rowVersion;
    lastBlocked = Boolean(row && row.blocked);
  }
  console.warn(`[linked-entries] ${scopedKey} op: Busy after ${poSync.CAS_ATTEMPTS} misses`);
  return res.status(409).json(E.BUSY);
}

async function readRow(sql, co, division, rowId) {
  const r = await sql`
    SELECT d.*, to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
           to_char(d.date, 'YYYY-MM-DD') AS date_text,
           EXISTS (SELECT 1 FROM record_tombstones t WHERE t.company_code = d.company_code AND t.kind = 'daily_row'
                     AND t.scope = d.division AND t.record_id = d.row_id) AS tombstoned
    FROM daily_tracking d
    WHERE d.row_id = ${rowId} AND d.company_code = ${co} AND d.division = ${division}
  `;
  return r.length ? r[0] : null;
}
async function rowTombstoned(sql, co, division, rowId) {
  const r = await sql`
    SELECT record_id, via, snapshot, to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at
    FROM record_tombstones
    WHERE company_code = ${co} AND kind = 'daily_row' AND scope = ${division} AND record_id = ${rowId}
  `;
  return r.length ? r[0] : null;
}

const jobWords = state => (state === 'archived' ? WORDS.archived : WORDS.noJob);
const conflictOf = (cur, tier) => ({ error: 'Conflict', detail: 'That ticket was changed by someone else since it was read, so nothing was saved.', ticket: ticketShown(cur, tier) });
const printTicket = (t, tier) => JSON.stringify(stable(omit(ticketShown(t, tier) || {}, ['_l'])));

/** The note of a ticket's write: the fields it changed, before and after (stamps left out). */
function noteOf(before, after) {
  const b = {}, a = {};
  const keys = new Set(Object.keys(before || {}).concat(Object.keys(after || {})));
  for (const k of keys) {
    if (k.startsWith('_')) continue;
    const x = before ? before[k] : undefined, y = after ? after[k] : undefined;
    if (JSON.stringify(stable(x === undefined ? null : x)) === JSON.stringify(stable(y === undefined ? null : y))) continue;
    b[k] = x === undefined ? null : x;
    a[k] = y === undefined ? null : y;
  }
  return Object.keys(a).length ? { before: b, after: a } : null;
}

/** The new row of an add with a job, or of a job change: the page's fields (tracker.html's job change), priced for the tier. */
async function newRowFor(ctx, ticket, rowId) {
  const { sql, companyCode: co, division, tier } = ctx;
  const rate = rowRate(ticket.rate);
  const row = {
    id: rowId, date: safeDate(ticket.date) || today(), field_type: null, employee: ticket.driver || null,
    cost_code: null, sub_code: null, job_class: 'Trucking', labor_hours: 0, equipment: ticket.truck_type || null,
    equip_hours: numOrZero(ticket.hours), material: ticket.material_hauled || null, supplier: null, po_num: null,
    units_purchased: 0, quantity: numOrZero(ticket.loads),
    rate: 0, equip_unit_cost: rate === null ? 0 : rate, unit_cost: 0, material_cost: 0, equip_total_override: null, total_cost: null,
  };
  if (tier !== 'full') {
    const asNew = { id: rowId, date: row.date, field_type: '', employee: ticket.driver || '', cost_code: '', sub_code: '',
      job_class: 'Trucking', labor_hours: '', equipment: ticket.truck_type || '', equip_hours: String(row.equip_hours),
      material: ticket.material_hauled || '', supplier: '', po_num: '', units_purchased: '', quantity: ticket.loads || '' };
    const kctx = await dailyMoney.readKeeperContext(sql, { companyCode: co, division, projectId: txt(ticket.project_id), rows: [asNew], newRows: true });
    if (rate !== null) kctx.links.set(rowId, rate);
    const m = dailyMoney.priceNewRow(asNew, kctx);
    Object.assign(row, {
      rate: m.rate, equip_unit_cost: rate !== null ? rate : m.equip_unit_cost, unit_cost: m.unit_cost, material_cost: m.material_cost,
      equip_total_override: m.equip_total_override, total_cost: m.total_cost,
    });
  }
  return row;
}

// The page's map of a ticket's fields onto its row (tracker.html _syncTRRowField).
const ROW_MAP = Object.freeze({
  driver: 'employee', truck_type: 'equipment', date: 'date', material_hauled: 'material', loads: 'quantity',
  rate: 'equip_unit_cost', hours: 'equip_hours', cost_code: 'cost_code', sub_code: 'sub_code',
});

/**
 * What a `set` writes to the linked row (row as stored, `next` the ticket as
 * this op leaves it, `sent` the fields set): the page's map, its money as the
 * daily-row PUT would price the page's write for the tier. { set: {col: v} }.
 */
async function rowChange(ctx, row, next, sent) {
  const { sql, companyCode: co, division, tier } = ctx;
  const page = {};
  for (const f of Object.keys(sent)) if (ROW_MAP[f]) page[ROW_MAP[f]] = next[f] || '';
  if (has(sent, 'hours') || has(sent, 'rate')) {
    page.equip_unit_cost = String(parseFloat(next.rate) || 0);
    page.equip_hours = String(parseFloat(next.hours) || 0);
  }
  const set = {};
  if (has(page, 'date')) set.date = safeDate(page.date) || today();
  for (const k of ['employee', 'equipment', 'material', 'cost_code', 'sub_code']) if (has(page, k)) set[k] = page[k] || null;
  if (has(page, 'quantity')) set.quantity = numOrZero(page.quantity);
  if (has(page, 'equip_hours')) set.equip_hours = numOrZero(page.equip_hours);
  const truck = isTruckRowDb(row);
  const linkRate = rowRate(next.rate);
  if (tier === 'full') {
    // As the page sends it: the price it typed onto the row, or the row's own;
    // a truck's row sent at 0 follows its ticket (the PUT's followsEntry).
    let euc = has(page, 'equip_unit_cost') ? numOrZero(page.equip_unit_cost) : Number(row.equip_unit_cost);
    if (truck && !(Number(euc) !== 0) && linkRate !== null) euc = linkRate;
    if (Math.abs(euc) < ROW_MAX && Number(euc) !== Number(row.equip_unit_cost)) set.equip_unit_cost = euc;
    return { set };
  }
  if (truck) {
    if (linkRate !== null && linkRate !== Number(row.equip_unit_cost)) set.equip_unit_cost = linkRate;
    return { set };
  }
  // A row an entry names that is not a truck's own: priced as any other
  // (a new employee's rate, a new machine's price, from the lists).
  const merged = Object.assign(rowOut(row), page, { id: row.row_id });
  const kctx = await dailyMoney.readKeeperContext(sql, { companyCode: co, division, projectId: txt(row.project_id), rows: [merged], newRows: false });
  const cand = dailyMoney.putCandidates(merged, kctx);
  if (has(set, 'employee') && txt(set.employee) !== txt(row.employee) && cand.empOnList && cand.candRate != null) set.rate = cand.candRate;
  if (has(set, 'equipment') && txt(set.equipment) !== txt(row.equipment) && cand.eqOnList) set.equip_unit_cost = cand.eqPrice;
  return { set };
}

/**
 * The op on the list as read: { status, body } refused, or { p, answer,
 * steps, rowVersion } for the statement.
 */
async function planOp(ctx, { list, tomb, lists }) {
  const { sql, payload, companyCode: co, division, op, id, tier, rid, fields, body, mathis } = ctx;
  const who = whoOf(payload);
  const at = list.findIndex(t => idOf(t) === id);
  const cur = at >= 0 ? list[at] : null;
  const items = list.slice();
  const p = {
    rid, who, via: mathis ? 'mathis' : 'op', print: ctx.print, uid: uidOf(payload),
    rowCheckId: null, rowCheckVersion: null, update: null, insertRow: null, deleteRow: null, restoreRow: null, of: null,
    mirror: null, mirrorDelete: false, tomb: null, lift: false, note: null, id, op,
  };
  const steps = { push: [], deleted: [], deletedPO: [], restoredPO: [], rowIds: [] };
  const answer = { op, id };
  let rowVersion = null;

  if (op === 'set' || op === 'remove') {
    // A change of a leftover a sync set aside (its only record a
    // leftover-clear tombstone) is not found, as before that tombstone: a
    // 409 Gone tells builds 10-11 its cost row went too (they drop that
    // row's later saves until a reload), but a leftover's row stays. On the
    // 404 they save their whole list, which the tombstone answers 'deleted'.
    // Its remove stays Gone (taken there as deleted already, as asked).
    if (!cur && tomb && !(op === 'set' && tomb.via === VIA_LEFTOVER)) return { status: 409, body: E.GONE };
    if (!cur) return { status: 404, body: { error: 'Not found', detail: WORDS.notFound } };
    if (body.expect !== undefined && body.expect !== null && printTicket(cur, tier) !== printTicket(body.expect, tier)) {
      return { status: 409, body: conflictOf(cur, tier) };
    }
  }

  if (op === 'add') {
    if (cur) return { status: 409, body: E.ALREADY_THERE };
    if (tomb) return { status: 409, body: E.WAS_REMOVED };
    const base = { id, tr_number: '', driver: '', truck_type: '', project_id: '', date: today(), material_hauled: '',
      loads: '', rate: '', hours: '', status: 'pending', notes: '', cost_code: '', sub_code: '' };
    let next = Object.assign(base, fields);
    next.tr_number = nextTRNumber(list, await takenNumbers(sql, co, division, list.concat([next])));
    const kept = keepTruckingRates({ tier, sent: [next], stored: list, lists: listNeeded(tier, [next], list) ? await lists() : null });
    next = kept.list[0];
    if (tier === 'keeper' && Object.keys(kept.rates).length) answer.rates = kept.rates;
    if (txt(next.project_id)) {
      const state = await jobState(sql, co, division, next.project_id);
      if (state !== 'ok') return { status: 409, body: { error: 'Refused', detail: jobWords(state) } };
      const rowId = newRowId();
      const row = await newRowFor(ctx, next, rowId);
      p.insertRow = Object.assign({ project_id: txt(next.project_id) }, row);
      next.tr_row_id = rowId;
      steps.push.push(id);
      answer.row = rowOut(Object.assign({ row_id: rowId, project_id: txt(next.project_id), total_cost_override: row.total_cost }, row));
    }
    next = Object.assign(next, { _c: E.PH, _t: E.PH, _e: E.PH });
    items.push(next);
    const n = noteOf({}, omit(next, ['id']));
    p.note = n && Object.assign({ op }, n);
    p.mirror = next;
    answer.ticket = next;
  } else if (op === 'set') {
    let next = Object.assign({}, cur, fields);
    if (has(fields, 'status') && txt(fields.status) !== txt(cur.status)) {
      next.status_changed_at = new Date().toISOString();
      next.status_changed_by = nameOf(payload);
    }
    // The rate rules of the PUT, where this set touches the rate or the
    // truck: otherwise the rate and what the server kept of it stand.
    let kept = { pushIds: [] };
    if (has(fields, 'rate') || has(fields, 'truck_type')) {
      // Below level 3 a truck type sent alone is the page's pick, which
      // blanks the rate there (spec 2.9): priced as the PUT prices that blank
      // rate. Taken with the stored rate, the stored rate was kept as the
      // replaced one, and that rate typed back later was dropped.
      const asSent = tier === 'keeper' && has(fields, 'truck_type') && !has(fields, 'rate') ? Object.assign({}, next, { rate: '' }) : next;
      kept = keepTruckingRates({ tier, sent: [asSent], stored: list, lists: listNeeded(tier, [asSent], list) ? await lists() : null });
      next = kept.list[0];
      if (tier === 'keeper' && Object.keys(kept.rates).length) answer.rates = kept.rates;
    }
    const jobChanged = has(fields, 'project_id') && txt(fields.project_id) !== txt(cur.project_id);
    if (jobChanged) {
      // The page's job change: the old row deleted, the codes cleared, a new
      // row on the new job.
      next.cost_code = '';
      next.sub_code = '';
      next.tr_row_id = null;
      if (linkOf(cur) && txt(cur.project_id)) {
        const old = await readRow(sql, co, division, linkOf(cur));
        if (old && txt(old.project_id) === txt(cur.project_id) && old.timesheet_entry_id == null && !old.tombstoned) {
          p.deleteRow = { id: linkOf(cur), job: txt(cur.project_id), via: VIA_JOB };
          p.rowCheckId = linkOf(cur);
          p.rowCheckVersion = old.version;
          rowVersion = old.version;
          steps.deleted.push(linkOf(cur));
          if (txt(old.po_num).trim()) steps.deletedPO.push(linkOf(cur));
          answer.deleted = [linkOf(cur)];
        }
      }
      if (txt(next.project_id)) {
        const state = await jobState(sql, co, division, next.project_id);
        if (state !== 'ok') return { status: 409, body: { error: 'Refused', detail: jobWords(state) } };
        const rowId = newRowId();
        const row = await newRowFor(ctx, next, rowId);
        p.insertRow = Object.assign({ project_id: txt(next.project_id) }, row);
        next.tr_row_id = rowId;
        if (!steps.push.includes(id)) steps.push.push(id);
        answer.row = rowOut(Object.assign({ row_id: rowId, project_id: txt(next.project_id), total_cost_override: row.total_cost }, row));
      }
    } else {
      if (kept.pushIds.includes(id)) steps.push.push(id);
      const link = linkOf(cur);
      if (link && txt(next.project_id)) {
        const row = await readRow(sql, co, division, link);
        const tombed = row ? row.tombstoned : Boolean(await rowTombstoned(sql, co, division, link));
        if (tombed) {
          // A link to a deleted row: let go of on the ticket; no row comes back.
          next.tr_row_id = null;
          const i = steps.push.indexOf(id);
          if (i >= 0) steps.push.splice(i, 1);
        } else if (row && txt(row.project_id) === txt(next.project_id) && row.timesheet_entry_id == null) {
          const change = await rowChange(ctx, row, next, fields);
          p.rowCheckId = link;
          p.rowCheckVersion = row.version;
          rowVersion = row.version;
          if (Object.keys(change.set).length) {
            p.update = { id: link, job: txt(next.project_id), set: change.set };
            // Its delivery on the order it names follows it, as the page's
            // row save carries it (daily-rows.js PUT, syncOrders).
            if (txt(row.po_num).trim()) steps.rowIds.push(link);
          }
          const after = Object.assign({}, row, change.set, has(change.set, 'date') ? { date_text: change.set.date } : {});
          answer.row = rowOut(after);
        }
      }
    }
    const n = noteOf(cur, next);
    if (!n) {
      // Nothing of the ticket changes: answered as it is, nothing written.
      if (!p.update && !p.insertRow && !p.deleteRow) return { status: 200, body: Object.assign(shownAnswer(Object.assign(answer, { ticket: cur }), tier), { ok: true }) };
    }
    next = Object.assign(next, { _t: E.PH, _e: E.PH });
    items[at] = next;
    p.note = n && Object.assign({ op }, n);
    p.mirror = next;
    answer.ticket = next;
  } else if (op === 'remove') {
    items.splice(at, 1);
    const link = linkOf(cur);
    if (link && txt(cur.project_id)) {
      const row = await readRow(sql, co, division, link);
      if (row && txt(row.project_id) === txt(cur.project_id) && row.timesheet_entry_id == null && !row.tombstoned) {
        p.deleteRow = { id: link, job: txt(cur.project_id), via: VIA_REMOVE };
        p.rowCheckId = link;
        p.rowCheckVersion = row.version;
        rowVersion = row.version;
        steps.deleted.push(link);
        if (txt(row.po_num).trim()) steps.deletedPO.push(link);
        answer.deleted = [link];
      }
    }
    p.tomb = { ticket: cur };
    p.mirrorDelete = true;
  } else if (op === 'restore') {
    const of = txt(body.of);
    if (cur) return { status: 409, body: { error: 'Refused', detail: WORDS.present } };
    if (!tomb) return { status: 409, body: { error: 'Refused', detail: WORDS.notBack } };
    const snap = isObj(tomb.snapshot) ? tomb.snapshot : {};
    if (tomb.via !== VIA_REMOVE || snap.rid !== of) return { status: 409, body: { error: 'Refused', detail: WORDS.notBack } };
    if (tomb.by !== who || txt(snap.uid) !== txt(uidOf(payload)) || !(Number(tomb.age_ms) < RECEIPT_KEEP_HOURS * 3600 * 1000)) {
      return { status: 409, body: { error: 'Refused', detail: WORDS.notYours } };
    }
    if (!isObj(snap.ticket)) return { status: 409, body: { error: 'Refused', detail: WORDS.notBack } };
    let next = Object.assign({}, snap.ticket);
    if (txt(next.project_id)) {
      const state = await jobState(sql, co, division, next.project_id);
      if (state !== 'ok') return { status: 409, body: { error: 'Refused', detail: jobWords(state) } };
    }
    const row = isObj(snap.row) ? snap.row : null;
    if (row && row.row_id != null) {
      const rowId = txt(row.row_id);
      const t = await rowTombstoned(sql, co, division, rowId);
      if (!t || t.via !== VIA_REMOVE || !isObj(t.snapshot) || t.snapshot._rid !== of) return { status: 409, body: { error: 'Refused', detail: WORDS.deletedAgain } };
      const anywhere = await sql`SELECT 1 AS hit FROM daily_tracking WHERE row_id = ${rowId} LIMIT 1`;
      if (anywhere.length) return { status: 409, body: { error: 'Refused', detail: WORDS.idTaken } };
      const cleared = await codeClearedSince(sql, co, division, row, t.deleted_at);
      if (cleared) return { status: 409, body: { error: 'Refused', detail: cleared } };
      p.restoreRow = { id: rowId };
      p.of = of;
      if (txt(row.po_num).trim()) steps.restoredPO.push(rowId);
      if (linkOf(next) === rowId) steps.push.push(id);
      answer.row = rowOut(row);
    } else if (linkOf(next)) {
      // Its row was not this delete's (none on the job then): no link back.
      next.tr_row_id = null;
    }
    next = Object.assign(next, { _r: E.PH, _t: E.PH, _e: E.PH });
    items.push(next);
    const n = noteOf({}, omit(next, ['id']));
    p.note = n && Object.assign({ op }, n);
    p.lift = true;
    p.mirror = next;
    answer.ticket = next;
  }

  // Numbers bound for a column (the mirror's are guarded there): the ticket's own as written.
  const written = items.find(t => idOf(t) === id);
  if (written && (op === 'set' || op === 'add')) {
    for (const k of Object.keys(LIMITS)) {
      if (!has(fields, k) && op === 'set') continue;
      const f = safeFloat(written[k]);
      if (f !== null && Math.abs(Number(f.toFixed(LIMITS[k].places))) >= LIMITS[k].max) return { status: 400, body: TOO_LARGE };
    }
  }
  p.value = JSON.stringify(E.stampLatest(STORE, items));
  // The ticket as stored: `_l` the version of this write, as on every ticket.
  if (isObj(answer.ticket)) answer.ticket = Object.assign({}, answer.ticket, { _l: E.PH });
  p.answer = JSON.stringify(answer);
  p.steps = steps;
  return { p, answer, steps, rowVersion };
}

/** Where the removed row's job, or its codes, were deleted whole after `since` (daily-row-ops.js's markers): the refusal's words, else null. */
async function codeClearedSince(sql, co, division, snap, since) {
  const { codeMarkerId, CODE_KIND } = require('./daily-row-ops');
  const keys = [];
  if (snap.project_id != null && snap.project_id !== '') keys.push({ what: 'job', id: codeMarkerId.job(snap.project_id) });
  if (typeof snap.sub_code === 'string') {
    if (typeof snap.cost_code === 'string') keys.push({ what: 'code', id: codeMarkerId.code(snap.cost_code, snap.sub_code) });
    keys.push({ what: 'sub', id: codeMarkerId.sub(snap.sub_code) });
  }
  if (!keys.length || !since) return null;
  const hit = await sql`
    SELECT record_id FROM record_tombstones
    WHERE company_code = ${co} AND kind = ${CODE_KIND} AND scope = ${division}
      AND record_id = ANY(${keys.map(k => k.id)}) AND deleted_at > ${since}::timestamptz
    LIMIT 1
  `;
  if (!hit.length) return null;
  const k = keys.find(x => x.id === hit[0].record_id);
  return k && k.what === 'job' ? WORDS.jobCleared : WORDS.codeCleared;
}

/**
 * The op's one statement (header comment). `p` from planOp; nothing of it
 * lands unless the list does, and the list lands only on the version read,
 * with no lease live and the linked row as read. An inventory op's (planInvOp)
 * names its own kinds, remove's via and tombstone key, and has no mirror row.
 */
function opStatement(sql, p) {
  const PHJ = E.PH_JSON;
  const kind = p.kind || KIND, wasKind = p.wasKind || STORE.wasKind, reqKind = p.reqKind || STORE.reqKind;
  const removeVia = p.removeVia || VIA_REMOVE, snapKey = p.snapKey || 'ticket';
  const u = p.update ? p.update.set : {};
  const S = k => Object.prototype.hasOwnProperty.call(u, k);
  const V = k => (S(k) ? u[k] : null);
  const ins = p.insertRow || {};
  const m = p.mirror || {};
  const divisor = hooks._breakRow ? 0 : 1;
  const tombSnap = p.tomb ? JSON.stringify(p.tomb.entry || p.tomb.ticket) : null;
  const note = p.note ? JSON.stringify({ op: p.note.op, before: p.note.before, after: p.note.after }) : null;
  const steps = JSON.stringify(p.steps || {});
  return sql`
    WITH s AS (
      SELECT GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', app_data.updated_at) + interval '1 millisecond') AS at
        FROM (SELECT 1) AS one LEFT JOIN app_data ON app_data.key = ${p.scopedKey}
    ), v AS (
      SELECT at, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
             to_json(to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text AS vjson
        FROM s
    ), free AS (
      SELECT NOT EXISTS (SELECT 1 FROM blob_write_leases l
                          WHERE l.key = ${p.scopedKey} AND l.until > clock_timestamp()) AS ok
    ), pre AS (
      SELECT (${p.rowCheckId}::text IS NULL
              OR EXISTS (SELECT 1 FROM daily_tracking d
                          WHERE d.row_id = ${p.rowCheckId}::text AND d.company_code = ${p.co} AND d.division = ${p.division}
                            AND to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${p.rowCheckVersion}::text))
         AND (${p.restoreRow ? p.restoreRow.id : null}::text IS NULL
              OR EXISTS (SELECT 1 FROM record_tombstones t
                          WHERE t.company_code = ${p.co} AND t.kind = 'daily_row' AND t.scope = ${p.division}
                            AND t.record_id = ${p.restoreRow ? p.restoreRow.id : null}::text AND t.via = ${removeVia}
                            AND t.snapshot->>'_rid' = ${p.of}::text)) AS ok
    ), wu AS (
      UPDATE app_data a
         SET value = replace(${p.value}::text, ${PHJ}::text, v.vjson)::jsonb, updated_at = v.at
        FROM v, free, pre
       WHERE a.key = ${p.scopedKey} AND ${p.base}::timestamptz IS NOT NULL AND a.updated_at = ${p.base}::timestamptz AND free.ok AND pre.ok
      RETURNING to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), wi AS (
      INSERT INTO app_data (key, value, updated_at)
      SELECT ${p.scopedKey}, replace(${p.value}::text, ${PHJ}::text, v.vjson)::jsonb, v.at
        FROM v, free, pre
       WHERE ${p.base}::timestamptz IS NULL AND free.ok AND pre.ok
      ON CONFLICT (key) DO NOTHING
      RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), w AS (
      SELECT version FROM wu UNION ALL SELECT version FROM wi
    ), ru AS (
      UPDATE daily_tracking d SET
        date            = CASE WHEN ${S('date')}::boolean THEN ${V('date')}::date ELSE d.date END,
        employee        = CASE WHEN ${S('employee')}::boolean THEN ${V('employee')}::text ELSE d.employee END,
        equipment       = CASE WHEN ${S('equipment')}::boolean THEN ${V('equipment')}::text ELSE d.equipment END,
        material        = CASE WHEN ${S('material')}::boolean THEN ${V('material')}::text ELSE d.material END,
        job_class       = CASE WHEN ${S('job_class')}::boolean THEN ${V('job_class')}::text ELSE d.job_class END,
        supplier        = CASE WHEN ${S('supplier')}::boolean THEN ${V('supplier')}::text ELSE d.supplier END,
        po_num          = CASE WHEN ${S('po_num')}::boolean THEN ${V('po_num')}::text ELSE d.po_num END,
        labor_hours     = CASE WHEN ${S('labor_hours')}::boolean THEN ${V('labor_hours')}::numeric ELSE d.labor_hours END,
        units_purchased = CASE WHEN ${S('units_purchased')}::boolean THEN ${V('units_purchased')}::numeric ELSE d.units_purchased END,
        unit_cost       = CASE WHEN ${S('unit_cost')}::boolean THEN ${V('unit_cost')}::numeric ELSE d.unit_cost END,
        material_cost   = CASE WHEN ${S('material_cost')}::boolean THEN ${V('material_cost')}::numeric ELSE d.material_cost END,
        cost_code       = CASE WHEN ${S('cost_code')}::boolean THEN ${V('cost_code')}::text ELSE d.cost_code END,
        sub_code        = CASE WHEN ${S('sub_code')}::boolean THEN ${V('sub_code')}::text ELSE d.sub_code END,
        quantity        = CASE WHEN ${S('quantity')}::boolean THEN ${V('quantity')}::numeric ELSE d.quantity END,
        equip_hours     = CASE WHEN ${S('equip_hours')}::boolean THEN ${V('equip_hours')}::numeric ELSE d.equip_hours END,
        equip_unit_cost = CASE WHEN ${S('equip_unit_cost')}::boolean THEN ${V('equip_unit_cost')}::numeric ELSE d.equip_unit_cost END,
        rate            = CASE WHEN ${S('rate')}::boolean THEN ${V('rate')}::numeric ELSE d.rate END,
        updated_at      = GREATEST(clock_timestamp(), d.updated_at + interval '1 microsecond')
       WHERE ${Boolean(p.update)}::boolean AND 1 / ${divisor}::int = 1
         AND d.row_id = ${p.update ? p.update.id : null}::text AND d.company_code = ${p.co} AND d.division = ${p.division}
         AND d.project_id = ${p.update ? p.update.job : null}::text AND d.timesheet_entry_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                          WHERE t.company_code = ${p.co} AND t.kind = 'daily_row' AND t.scope = ${p.division} AND t.record_id = d.row_id)
         AND EXISTS (SELECT 1 FROM w)
      RETURNING d.row_id
    ), rd AS (
      DELETE FROM daily_tracking d
       WHERE ${Boolean(p.deleteRow)}::boolean AND 1 / ${divisor}::int = 1
         AND d.row_id = ${p.deleteRow ? p.deleteRow.id : null}::text AND d.company_code = ${p.co} AND d.division = ${p.division}
         AND d.project_id = ${p.deleteRow ? p.deleteRow.job : null}::text AND d.timesheet_entry_id IS NULL
         AND EXISTS (SELECT 1 FROM w)
      RETURNING d.row_id, d.po_num, to_jsonb(d.*) AS snap
    ), rt AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, po_number, snapshot, deleted_by, via)
      SELECT ${p.co}::text, 'daily_row', ${p.division}::text, rd.row_id, ${p.division}::text, 'deleted', rd.po_num,
             rd.snap || jsonb_build_object('_rid', ${p.rid}::text), ${p.who}::text, ${p.deleteRow ? p.deleteRow.via : null}::text
        FROM rd
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
        deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
        po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id, deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
      RETURNING 1
    ), ri AS (
      INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code,
                                  job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, supplier, po_num,
                                  units_purchased, unit_cost, material_cost, quantity, equip_total_override, total_cost_override,
                                  created_at, updated_at)
      SELECT ${ins.id || null}::text, ${ins.project_id || ''}::text, ${p.co}::text, ${p.division}::text, ${ins.date || null}::date,
             NULL, ${ins.employee || null}::text, NULL, NULL, ${ins.job_class || null}::text, ${ins.rate || 0}::numeric,
             ${ins.labor_hours || 0}::numeric, ${ins.equipment || null}::text,
             ${ins.equip_unit_cost || 0}::numeric, ${ins.equip_hours || 0}::numeric, ${ins.material || null}::text,
             ${ins.supplier || null}::text, ${ins.po_num || null}::text,
             ${ins.units_purchased || 0}::numeric, ${ins.unit_cost || 0}::numeric, ${ins.material_cost || 0}::numeric, ${ins.quantity || 0}::numeric,
             ${ins.equip_total_override == null ? null : ins.equip_total_override}::numeric,
             ${ins.total_cost == null ? null : ins.total_cost}::numeric, clock_timestamp(), clock_timestamp()
       WHERE ${Boolean(p.insertRow)}::boolean AND 1 / ${divisor}::int = 1 AND EXISTS (SELECT 1 FROM w)
      RETURNING row_id
    ), rr AS (
      INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code,
                                  job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, supplier, po_num,
                                  units_purchased, unit_cost, material_cost, quantity, equip_total_override, total_cost_override,
                                  num_laborers, is_haul, created_at, updated_at)
      SELECT t.record_id, COALESCE(x.project_id, ''), ${p.co}::text, ${p.division}::text, x.date, x.field_type, x.employee,
             x.cost_code, x.sub_code, x.job_class, COALESCE(x.rate, 0), COALESCE(x.labor_hours, 0), x.equipment,
             COALESCE(x.equip_unit_cost, 0), COALESCE(x.equip_hours, 0), x.material, x.supplier, x.po_num,
             COALESCE(x.units_purchased, 0), COALESCE(x.unit_cost, 0), COALESCE(x.material_cost, 0), COALESCE(x.quantity, 0),
             x.equip_total_override, x.total_cost_override, x.num_laborers, x.is_haul, COALESCE(x.created_at, NOW()), clock_timestamp()
        FROM record_tombstones t, jsonb_populate_record(NULL::daily_tracking, t.snapshot - '_rid') x
       WHERE ${Boolean(p.restoreRow)}::boolean AND 1 / ${divisor}::int = 1
         AND t.company_code = ${p.co} AND t.kind = 'daily_row' AND t.scope = ${p.division}
         AND t.record_id = ${p.restoreRow ? p.restoreRow.id : null}::text AND t.via = ${removeVia} AND t.snapshot->>'_rid' = ${p.of}::text
         AND EXISTS (SELECT 1 FROM w)
      RETURNING row_id
    ), rl AS (
      DELETE FROM record_tombstones t
       WHERE ${Boolean(p.restoreRow)}::boolean AND t.company_code = ${p.co} AND t.kind = 'daily_row' AND t.scope = ${p.division}
         AND t.record_id = ${p.restoreRow ? p.restoreRow.id : null}::text AND t.via = ${removeVia}
         AND EXISTS (SELECT 1 FROM w)
      RETURNING 1
    ), mu AS (
      INSERT INTO trucking_entries (
        id, company_code, division, tr_number, driver, truck_type, project_id,
        date, material_hauled, loads, rate, hours, status, notes,
        cost_code, sub_code, tr_row_id, status_changed_at, status_changed_by, updated_at
      )
      SELECT ${p.id}::text, ${p.co}::text, ${p.division}::text, ${m.tr_number || null}::text, ${m.driver || null}::text,
             ${m.truck_type || null}::text, ${m.project_id || null}::text, ${safeDate(m.date)}::date, ${m.material_hauled || null}::text,
             ${fitting(m.loads, LIMITS.loads)}::numeric, ${fitting(m.rate, LIMITS.rate)}::numeric, ${fitting(m.hours, LIMITS.hours)}::numeric,
             ${m.status || 'pending'}::text, ${m.notes || null}::text, ${m.cost_code || null}::text, ${m.sub_code || null}::text,
             ${linkOf(m)}::text, ${timeOrNull(m.status_changed_at)}::timestamptz, ${m.status_changed_by || null}::text, NOW()
       WHERE ${Boolean(p.mirror)}::boolean AND ${kind === KIND}::boolean AND EXISTS (SELECT 1 FROM w)
      ON CONFLICT (id) DO UPDATE SET
        division = EXCLUDED.division, tr_number = EXCLUDED.tr_number, driver = EXCLUDED.driver, truck_type = EXCLUDED.truck_type,
        project_id = EXCLUDED.project_id, date = EXCLUDED.date, material_hauled = EXCLUDED.material_hauled, loads = EXCLUDED.loads,
        rate = EXCLUDED.rate, hours = EXCLUDED.hours, status = EXCLUDED.status, notes = EXCLUDED.notes,
        cost_code = EXCLUDED.cost_code, sub_code = EXCLUDED.sub_code, tr_row_id = EXCLUDED.tr_row_id,
        status_changed_at = EXCLUDED.status_changed_at, status_changed_by = EXCLUDED.status_changed_by, updated_at = NOW()
       WHERE trucking_entries.company_code = EXCLUDED.company_code
      RETURNING 1
    ), md AS (
      DELETE FROM trucking_entries
       WHERE ${Boolean(p.mirrorDelete)}::boolean AND ${kind === KIND}::boolean AND company_code = ${p.co} AND division = ${p.division} AND id = ${p.id}::text
         AND EXISTS (SELECT 1 FROM w)
      RETURNING 1
    ), tt AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}::text, ${kind}::text, ${p.bare}::text, ${p.id}::text, ${p.division}::text, 'deleted',
             jsonb_build_object(${snapKey}::text, ${tombSnap}::jsonb, 'row', (SELECT rd.snap FROM rd LIMIT 1),
                                'rid', ${p.rid}::text, 'uid', ${p.uid}::text),
             v.at, ${p.who}::text, ${removeVia}::text
        FROM v
       WHERE ${Boolean(p.tomb)}::boolean AND EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
        deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via,
        snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason, division = EXCLUDED.division
      RETURNING 1
    ), tl AS (
      DELETE FROM record_tombstones d
       WHERE ${p.lift}::boolean AND d.company_code = ${p.co} AND d.kind = ${kind}::text AND d.scope = ${p.bare}::text
         AND d.record_id = ${p.id}::text AND EXISTS (SELECT 1 FROM w)
      RETURNING 1
    ), n AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}::text, ${wasKind}::text, ${p.bare}::text || '@' || v.version, ${p.id}::text, ${p.division}::text, 'changed',
             jsonb_build_object('key', ${p.bare}::text, 'version', v.version, 'op', x.op, 'before', x.before, 'after', x.after),
             v.at, ${p.who}::text, ${p.via}::text
        FROM jsonb_to_record(${note}::jsonb) AS x(op text, before jsonb, after jsonb), v
       WHERE ${note}::text IS NOT NULL AND EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING 1
    ), r AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}::text, ${reqKind}::text, ${p.bare}::text, ${p.rid}::text, ${p.division}::text, 'pending',
             jsonb_build_object('print', ${p.print}::text, 'uid', ${p.uid}::text, 'op', ${p.op}::text, 'version', v.version,
                                'answer', replace(${p.answer}::text, ${PHJ}::text, v.vjson)::jsonb, 'steps', ${steps}::jsonb),
             v.at, ${p.who}::text, ${p.via}::text
        FROM v
       WHERE EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING 1
    )
    SELECT (SELECT version FROM w LIMIT 1) AS version, NOT (SELECT ok FROM free) AS blocked, (SELECT ok FROM pre) AS pre_ok,
           (SELECT count(*) FROM ru)::int AS updated, (SELECT count(*) FROM rd)::int AS deleted,
           (SELECT count(*) FROM ri)::int AS inserted, (SELECT count(*) FROM rr)::int AS restored,
           (SELECT count(*) FROM rt)::int AS row_tombs, (SELECT count(*) FROM rl)::int AS row_lifts,
           (SELECT count(*) FROM mu)::int AS mirrored, (SELECT count(*) FROM md)::int AS mirror_gone,
           (SELECT count(*) FROM tt)::int AS tombs, (SELECT count(*) FROM tl)::int AS lifts,
           (SELECT count(*) FROM n)::int AS notes, (SELECT count(*) FROM r)::int AS receipts`;
}

// ── The whole list (PUT) ─────────────────────────────────────────────────

/**
 * The links of the merged list (tr_row_id, or an inventory entry's
 * inv_row_id: `field`; taken like a field), each one set or changed checked:
 * to a row of the entry's job and division that is there, or to a row not
 * stored yet and never deleted (the page posts it with the job pick); below
 * level 3 only to a truck's own row. A link to a deleted row, or any other,
 * keeps the link stored. A cut is a cut. Then the job moves (keepJobWithLink;
 * `cutByOldPage`: the links an out-of-date page cut that were kept for it
 * before this save, which count as cut there).
 */
async function checkLinks(sql, co, division, tier, merged, storedById, field = 'tr_row_id', cutByOldPage = []) {
  const list = await checkNewLinks(sql, co, division, tier, merged, storedById, field);
  return keepJobWithLink(sql, co, division, list, storedById, field, cutByOldPage);
}
async function checkNewLinks(sql, co, division, tier, merged, storedById, field = 'tr_row_id') {
  const linkOf = e => (isObj(e) && e[field] !== undefined && e[field] !== null && String(e[field]) !== '' ? String(e[field]) : null);
  const changed = new Set();
  for (const e of merged) {
    const id = idOf(e);
    if (id === null) continue;
    const link = linkOf(e);
    if (link !== null && link !== linkOf(storedById.get(id))) changed.add(e);
  }
  if (!changed.size) return merged;
  const ids = [...new Set([...changed].map(linkOf))];
  const rows = await sql`
    SELECT row_id, company_code, division, project_id, job_class, labor_hours, timesheet_entry_id
    FROM daily_tracking WHERE row_id = ANY(${ids})
  `;
  const tombs = await sql`
    SELECT record_id FROM record_tombstones
    WHERE company_code = ${co} AND kind = 'daily_row' AND scope = ${division} AND record_id = ANY(${ids})
  `;
  const byRow = new Map(rows.map(r => [String(r.row_id), r]));
  const dead = new Set(tombs.map(t => String(t.record_id)));
  return merged.map(e => {
    if (!changed.has(e)) return e;
    const link = linkOf(e);
    const r = byRow.get(link);
    let ok;
    if (dead.has(link)) ok = false;
    else if (!r) ok = true;
    else ok = r.company_code === co && r.division === division && txt(r.project_id) === txt(e.project_id)
      && (tier === 'full' || isTruckRowDb(r));
    if (ok) return e;
    const was = storedById.get(idOf(e));
    const out = Object.assign({}, e);
    if (was && has(was, field)) out[field] = was[field]; else delete out[field];
    return out;
  });
}

/**
 * Each entry whose job a whole save changes while its link (as checkLinks
 * took it) is the one stored: the move is taken only where that row is on
 * the new job, in this company and division, or is not there at all. Where
 * it stands anywhere else (the old job, mostly), the entry keeps its stored
 * job with its link, and the server log names it: a ticket on one job is
 * never left linked to another job's cost row. What the page's job change
 * blanks with the job goes back with it (a ticket's cost and sub codes,
 * which are the job's). No page sends such a save (a job change on the page
 * cuts the link and posts a new row), but a save made by hand can, and so
 * can a tab whose new row's link checkNewLinks refused. A link the server
 * kept for an out-of-date page before this save (`cutByOldPage`: the
 * inventory's PUT keeps it, api/data/[key].js) was cut by that page: its
 * move is taken, and takes the old row (movedPicks counts the link as cut).
 */
async function keepJobWithLink(sql, co, division, list, storedById, field, cutByOldPage = []) {
  const linkOf = e => (isObj(e) && e[field] !== undefined && e[field] !== null && String(e[field]) !== '' ? String(e[field]) : null);
  const cut = new Set((cutByOldPage || []).map(String));
  const moved = new Set(list.filter(e => {
    const id = idOf(e);
    const was = id === null ? null : storedById.get(id);
    const link = linkOf(e);
    return isObj(was) && link !== null && link === linkOf(was) && !cut.has(link) && txt(e.project_id) !== txt(was.project_id);
  }));
  if (!moved.size) return list;
  const ids = [...new Set([...moved].map(linkOf))];
  const rows = await sql`
    SELECT row_id, company_code, division, project_id FROM daily_tracking WHERE row_id = ANY(${ids})
  `;
  const byRow = new Map(rows.map(r => [String(r.row_id), r]));
  const kept = [];
  const out = list.map(e => {
    if (!moved.has(e)) return e;
    const r = byRow.get(linkOf(e));
    if (!r || (r.company_code === co && r.division === division && txt(r.project_id) === txt(e.project_id))) return e;
    const was = storedById.get(idOf(e));
    kept.push(`${idOf(e)} (kept on ${txt(was.project_id) || 'no job'}, not moved to ${txt(e.project_id) || 'no job'}: its row ${linkOf(e)} is on ${txt(r.project_id) || 'no job'})`);
    const back = Object.assign({}, e);
    for (const k of field === 'tr_row_id' ? ['project_id', 'cost_code', 'sub_code'] : ['project_id']) {
      if (has(was, k)) back[k] = was[k]; else delete back[k];
    }
    return back;
  });
  if (kept.length) {
    console.warn(`[linked-entries] ${co} ${division}: a whole save moved ${field === 'inv_row_id' ? 'inventory entries' : 'tickets'} to another job but kept their link to a cost row on another job; the move was not taken:`,
      kept.join(', '));
  }
  return out;
}

// What goes with a field a whole save takes from its copy: a ticket's link
// with its job, its status stamps with its status.
const TIES = Object.freeze([['project_id', ['tr_row_id']], ['status', ['status_changed_at', 'status_changed_by']]]);
/**
 * The merged list with, on each ticket whose job (or status) the merge took
 * from the copy, the link (or status stamps) the copy holds with it: none
 * where the copy has none, as the copy's own save stored it (tracker.html
 * addTR sends no link until a job is picked, and older tickets carry no
 * status stamps). Else a save of an older job would leave the ticket off it
 * yet linked to the newer job's row, or an older status stamped as another's.
 */
function withCopyTies(list, copy, storedById) {
  const copyById = new Map(copy.filter(isObj).map(e => [idOf(e), e]));
  return list.map(e => {
    const c = isObj(e) ? copyById.get(idOf(e)) : null;
    const s = isObj(e) ? storedById.get(idOf(e)) : null;
    if (!c || !s) return e;
    let out = e;
    for (const [lead, keys] of TIES) {
      if (!has(c, lead) || txt(e[lead]) === txt(s[lead])) continue;
      for (const k of keys) {
        if (has(c, k) || !has(out, k)) continue;
        if (out === e) out = Object.assign({}, e);
        delete out[k];
      }
    }
    return out;
  });
}

/**
 * The merged list where no ticket a whole save adds, or renumbers, takes a
 * number another of the list holds (`field`: tr_number, or an inventory
 * entry's inv_number). A page numbers its add from its own copy, so two tabs
 * adding at once send the same number: the new one takes the next number free,
 * as an op's add does (`next.number` over the list and `next.gone(list)`,
 * the numbers deleted in the last 30 days, and for tickets those of the
 * leftovers this write sets aside); one already stored keeps its number.
 */
async function numbersApart(list, stored, field, next) {
  const was = new Map(stored.filter(isObj).map(e => [idOf(e), txt(e[field])]));
  const out = list.slice();
  let gone = null;
  for (let i = 0; i < out.length; i++) {
    const e = out[i];
    if (!isObj(e) || idOf(e) === null) continue;
    const num = txt(e[field]);
    const before = was.has(idOf(e)) ? was.get(idOf(e)) : '';
    if (num === '' || num === before) continue;
    if (!out.some((o, j) => j !== i && isObj(o) && txt(o[field]) === num)) continue;
    let to = before;
    if (!to) {
      if (gone === null) gone = await next.gone(out);
      to = next.number(out, gone);
    }
    out[i] = Object.assign({}, e, { [field]: to });
  }
  return out;
}

/**
 * PUT /api/trucking for the four job divisions, once the PUT's own checks
 * (renamed machines, the empty-list 409, the wipe guard) passed: `sent` merged
 * onto the list as stored (as GET reads it), under casBlob as a whole save.
 * Answers { status, body }.
 */
async function saveWholeList(ctx) {
  const { req, sql, payload, division, companyCode: co, sent, helpers } = ctx;
  const tier = tierOf(payload, division);
  const who = whoOf(payload);
  const bare = bareKey(division);
  const scopedKey = `${co}:${bare}`;
  const lists = listsOnce(ctx);
  const oldPage = !isCurrentPage(req, payload, division);
  const copyIds = sent.map(idOf).filter(id => id !== null);
  let last = null;
  const mutate = async (value, mctx) => {
    let stored, merged;
    try {
      stored = await listOf(sql, co, division, value);
      stored = await renameRecords(sql, co, division, stored, 'truck_type', { field: 'project_id' });
    } catch (err) {
      console.error('[linked-entries] list unread before a whole save:', err.message);
      return { status: 503, body: UNCHECKED };
    }
    const many = emptiesMany(STORE, sent, stored, forceTaken(req, payload, division));
    if (many) {
      console.warn(`[trucking] refused empty PUT: would have wiped ${many} entries for ${scopedKey}`);
      return { status: 409, body: forceSent(req) ? FORCE_REFUSED : {
        error: 'Refusing to wipe trucking entries',
        detail: `Cannot replace ${many} entries with an empty list. Pass ?force=1 to override.`,
      } };
    }
    // The server's keys never come from a copy (the merge keeps them as
    // stored); taken off it, and off what a tombstone kept of a ticket, so a
    // copy holding a deleted ticket as it stood is not logged as an edit. A
    // ticket an op removed keeps itself under `ticket` (with its row).
    const drop = tier === 'sales' ? ['_e', 'rate_was', 'rate'] : ['_e', 'rate_was'];
    const copy = sent.map(e => (isObj(e) ? omit(e, drop) : e));
    const tombs = new Map();
    for (const [id, t] of mctx.tombs) {
      const snap = isObj(t.snapshot) && t.via === VIA_REMOVE && isObj(t.snapshot.ticket) ? t.snapshot.ticket : t.snapshot;
      tombs.set(id, Object.assign({}, t, { snapshot: isObj(snap) ? omit(snap, drop) : snap }));
    }
    // Leftovers (leftoversOf): a ticket the copy holds that the stored list
    // does not, with no tombstone, but that is a row of the second copy or a
    // kept copy of one, was deleted: it is answered so, as a tombstone would
    // be (an edit of it to the reject log), never added. Only where a list
    // is stored: with none the second copy is the list (listOf).
    if (Array.isArray(value)) {
      try {
        for (const [id, t] of await leftoversOf(sql, co, division, stored, copy, tombs)) {
          tombs.set(id, Object.assign({}, t, { snapshot: omit(t.snapshot, drop) }));
        }
      } catch (err) {
        console.error('[linked-entries] second copy unread before a whole save:', err.message);
        return { status: 503, body: UNCHECKED };
      }
    }
    // A copy holding a ticket its own login's save added dates its read no
    // later for it: it made the ticket (ownAddsUnread). Below level 2 (level
    // 1, sales) a save removes no ticket: one it leaves out is kept
    // (keepAll), as that level's remove is refused (WORDS.addLevel) and its
    // page offers no delete; so it cannot empty the list a save at a time.
    // Nor does it add one (noAdds): its page offers no + New Entry and the
    // op add refuses it (WORDS.addLevel), so a ticket only its copy holds is
    // not added, answered deleted (builds 8 to 11 drop it with their own
    // line) and kept in the reject log as 'not-added'. One it sends with no
    // id of its own (none, an empty one, or another ticket's) is not taken
    // either, and a stored one with no id is kept. The rest of the save
    // lands.
    const below = !capabilities(payload, division).canUpload;
    const m = E.mergeEntries(STORE, stored, copy, {
      who, tier, tombs, notes: mctx.notes, horizon: mctx.horizon, base: undefined, readVersion: mctx.version, ownAddsUnread: true,
      keepAll: below, noAdds: below,
    });
    const storedById = new Map(stored.filter(isObj).map(e => [idOf(e), e]));
    let list = withCopyTies(m.value, copy, storedById);
    let linksKept = [];
    try {
      list = await numbersApart(list, stored, 'tr_number', { number: nextTRNumber, gone: l => takenNumbers(sql, co, division, l) });
      list = await checkLinks(sql, co, division, tier, list, storedById);
    } catch (err) {
      console.error('[linked-entries] linked rows unread before a whole save:', err.message);
      return { status: 503, body: UNCHECKED };
    }
    // A sales copy's rate never enters the list (the merge never saw it),
    // but one sent and not taken still puts the linked row back to the
    // stored rate, as the PUT does (trucking-keep.js: not taken).
    let forKeep = list;
    if (tier === 'sales') {
      const sentRate = new Map();
      for (const e of sent) if (isObj(e) && idOf(e) !== null && has(e, 'rate')) sentRate.set(idOf(e), e.rate);
      if (sentRate.size) forKeep = list.map(e => (isObj(e) && sentRate.has(idOf(e)) ? Object.assign({}, e, { rate: sentRate.get(idOf(e)) }) : e));
    }
    const kept = keepTruckingRates({ tier, sent: forKeep, stored, lists: listNeeded(tier, forKeep, stored) ? await lists() : null });
    merged = kept.list;
    if (oldPage) {
      try {
        const r = await keepLinksOfOldPage(sql, co, division, merged, stored, 'tr_row_id');
        merged = r.list;
        linksKept = r.kept;
      } catch (err) {
        console.error('[linked-entries] linked rows unread before a whole save:', err.message);
        return { status: 503, body: UNCHECKED };
      }
    }
    last = { stored, merged, rates: kept.rates, pushIds: kept.pushIds, linksKept, deleted: m.deleted, tombs: m.tombs,
      dated: m.marker.kind !== 'none' || !copy.length, blobPrev: Array.isArray(value) && value.length ? value : null };
    const answer = m.deleted.length ? { deleted: m.deleted } : {};
    const same = JSON.stringify(stable(merged)) === JSON.stringify(stable(stored));
    if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ attempt: mctx.attempt, mode: 'whole', read: mctx.version, scopedKey });
    if (same && !m.tombs.length && !m.lifts.length && !m.notes.length && !m.rejects.length && Array.isArray(value) && value.length) {
      return { write: false, answer };
    }
    return { value: merged, tombs: m.tombs, lifts: m.lifts, notes: m.notes, rejects: m.rejects, answer };
  };
  const started = Date.now();
  const out = await E.casBlob(sql, scopedKey, mutate, {
    store: STORE, mode: 'whole', ids: copyIds, notes: true, who, userId: Number.isInteger(payload.userId) ? payload.userId : null,
    tier, via: 'trucking-put', division,
  });
  if (out.status !== 200) {
    if (out.status === 503 && out.body === E.UNAVAILABLE && Date.now() - started >= E.LONG_WAIT_MS) return { status: 409, body: E.BUSY };
    return { status: out.status, body: out.body };
  }
  const written = out.landed ? out.value : (last ? last.merged : []);
  const prev = last ? last.stored : [];
  // Each on its own: one failing does not skip the rest. The mirror held to
  // the version written (or, with nothing written, the list as it stands),
  // with the list the write replaced. With nothing written, every list this
  // save saw: the one its merge read and the one it syncs (a ticket on
  // either was a ticket, so a later write's removal of it is real, not a
  // leftover).
  try {
    const at = out.landed ? { list: written, version: out.version } : await listNow(sql, co, division);
    const was = out.landed && last ? last.stored : (last ? last.stored.concat(at ? at.list : []) : (at ? at.list : []));
    if (at) await syncMirrorAt(sql, co, division, at.list, at.version, was);
  } catch (err) { console.error('[trucking] normalize failed:', err.message); }
  // The removed tickets' rows, held to the version written as the sync's
  // statements are: a later write that put one back keeps its row.
  const keptIds = new Set(written.map(idOf).filter(Boolean));
  const removed = prev.map(idOf).filter(id => id !== null && !keptIds.has(id));
  if (removed.length && out.landed && out.version) {
    try {
      await sql`
        DELETE FROM trucking_entries
         WHERE company_code = ${co} AND division = ${division} AND id = ANY(${removed})
           AND EXISTS (SELECT 1 FROM app_data WHERE key = ${scopedKey} AND updated_at = ${out.version}::timestamptz)
      `;
    } catch (err) { console.error('[linked-entries] mirror rows of removed tickets left:', err.message); }
  }
  // The rows a removed or moved ticket's row leaves: inventory entries let
  // go of them, an order loses the delivery (takeRemovedRows, takeMovedRows).
  const afterRows = async (ids, poIds) => {
    try { await unlinkInventoryRows(sql, co, division, ids); }
    catch (err) { console.error('[linked-entries] inventory entries not let go of a removed ticket\'s row:', err.message); }
    if (poIds.length) {
      try { await poSync.syncRowsToOrders(sql, { companyCode: co, division, rowIds: [], deletedIds: poIds }); }
      catch (err) { console.error('[linked-entries] could not carry a removed ticket\'s row to its order:', err.message); }
    }
  };
  // The old cost rows of the tickets it moved to another job, as an op's job
  // change takes them (takeMovedRows): before the links kept for an
  // out-of-date page are read again, so a link to a row taken here is let go.
  const rowsMoved = out.landed && out.version && last ? await takeMovedRows(sql, {
    co, division, scopedKey, field: 'tr_row_id', via: VIA_JOB, who, after: afterRows,
    picks: movedPicks(STORE, last.stored, written, 'tr_row_id', last.linksKept),
  }) : [];
  if (last && last.linksKept.length) {
    try { await letGoOfGoneRows(sql, co, division, last.linksKept, unlinkTruckingRows); }
    catch (err) { console.error('[row-links] trucking PUT', division, err.message); }
  }
  // As the PUT: the push ids kept, and those whose rate or link moved from
  // the list the write replaced (the blob's; none where it was empty).
  const pushIds = [...new Set([...(last ? last.pushIds : []), ...(last && last.blobPrev ? movedFrom(written, last.blobPrev) : [])])];
  if (pushIds.length) {
    try { if (helpers && typeof helpers.pushLinkedRates === 'function') await helpers.pushLinkedRates(sql, co, division, scopedKey, pushIds); }
    catch (err) { console.error('[trucking] linked rows not given their rate:', err.message); }
  }
  // The cost rows of the tickets it removed with a tombstone, as an op's
  // remove takes them (takeRemovedRows).
  const rowsDeleted = out.landed && out.version && last ? await takeRemovedRows(sql, {
    payload, co, division, scopedKey, bare, kind: KIND, store: STORE, field: 'tr_row_id', via: VIA_REMOVE, tombs: last.tombs, dated: last.dated,
    after: afterRows,
  }) : [];
  const body = { ok: true };
  if (tier === 'keeper' && last && Object.keys(last.rates).length) body.rates = last.rates;
  if (last && last.deleted.length) body.deleted = last.deleted;
  const rowsGone = [...new Set([...rowsMoved, ...rowsDeleted])];
  if (rowsGone.length) body.rowsDeleted = rowsGone;
  return { status: 200, body };
}

/**
 * The leftovers a whole save's copy holds: ids the copy carries that the
 * stored list does not, with no tombstone, that are a row of the second copy
 * (trucking_entries: a row no stored list holds, which an emptying save or a
 * forced wipe left) or were kept whole when a save took one away
 * (trucking_entries_cleared, kept for good: so after the 30-day tombstone
 * sweep too). A tab that read the list before leftovers were hidden still
 * holds them, and its whole save would put them back as new tickets. Map id
 * → a tombstone-like { snapshot, via: 'leftover', by: null }; the row as it
 * stands first, else its last kept copy. One read, only when the copy holds
 * such ids; a read that fails throws (the save is refused, never let through
 * unchecked).
 */
async function leftoversOf(sql, co, division, stored, copy, tombs) {
  const listed = new Set(stored.map(idOf).filter(Boolean));
  const asked = [...new Set(copy.map(idOf).filter(id => id !== null && !listed.has(id) && !tombs.has(id)))];
  const out = new Map();
  if (!asked.length) return out;
  const rows = await sql`
    SELECT r.*, 0 AS pref FROM trucking_entries r
     WHERE r.company_code = ${co} AND r.division = ${division} AND r.id = ANY(${asked}::text[])
    UNION ALL
    SELECT (jsonb_populate_record(NULL::trucking_entries, k.entry)).*, 1 AS pref
      FROM (SELECT DISTINCT ON (c.id) c.entry FROM trucking_entries_cleared c
             WHERE c.company_code = ${co} AND c.division = ${division} AND c.id = ANY(${asked}::text[])
               AND jsonb_typeof(c.entry) = 'object'
             ORDER BY c.id, c.cleared_at DESC) k
     ORDER BY pref
  `;
  for (const r of rows) {
    const id = r && r.id != null ? String(r.id) : null;
    if (!id || out.has(id) || !asked.includes(id)) continue;
    out.set(id, { id, snapshot: ticketFromMirror(r), via: 'leftover', by: null });
  }
  return out;
}

/**
 * A whole save's removes take their cost rows (tickets and inventory
 * entries alike), as an op's remove does: right after the list was written,
 * for the entries the merge removed with a tombstone (`tombs` of the attempt
 * written: a copy that saw the entry as it stands, or an emptied list). An
 * entry removed with none keeps its row: another copy can bring it back,
 * linked to it. Level 2 and up in the division only (the op remove's rule);
 * below that the rows stay, as before. Nor where the copy dates its read
 * nowhere (`dated` false: no stamp of a read, and not an emptied list): a
 * tab whose read of the list failed shows none, and its first add removes
 * an entry stored before the stamps as if it had seen it; the row stays.
 *
 * One statement for them all, each row deleted only where, as it runs: it is
 * the entry's link, on the entry's job, company and division, not payroll's
 * (nor an injected row's id) and not tombstoned; the entry is still off the
 * list, its whole-save tombstone with that link stands, and no entry of the
 * list links the row. Neither the list's version nor the row's is held: a
 * save landing in between is routine. Each row's daily_row tombstone names
 * the remove's via (a later save of the row is told it was removed), with no
 * `_rid` (no op Undo takes it) and the entry's id as `_of`. A link to a row
 * stored nowhere yet (its tab's post still on its way) is tombstoned the same
 * (marked `_unstored`), so the post, when it lands, is skipped, as any post
 * of a deleted row is. A statement that fails is tried once more, and the
 * try again also counts the rows this save's first try deleted (its answer
 * lost after it ran); then the rows are left as before and logged. Then
 * `after(ids, poIds)`: the other kind's entries let go of the rows, the
 * orders of those that named a PO #. Answers the row ids deleted.
 */
async function takeRemovedRows(sql, { payload, co, division, scopedKey, bare, kind, store, field, via, tombs, dated, after }) {
  if (!dated || !Array.isArray(tombs) || !tombs.length || !capabilities(payload, division).canUpload) return [];
  const picks = [];
  const seen = new Set();
  for (const t of tombs) {
    const e = t && isObj(t.snapshot) ? t.snapshot : null;
    const id = t ? txt(t.id) : '';
    const link = e && e[field] !== undefined && e[field] !== null && String(e[field]) !== '' ? String(e[field]) : null;
    const job = e ? txt(e.project_id) : '';
    if (!id || link === null || !job || E.isInjected(store, id) || poSync.isInjectedRowId(link) || seen.has(link)) continue;
    seen.add(link);
    picks.push({ id, row_id: link, job });
  }
  if (!picks.length) return [];
  const items = JSON.stringify(picks);
  const who = whoOf(payload);
  let got = null;
  for (let attempt = 0; attempt < 2 && got === null; attempt++) {
    try {
      got = await sql`
        WITH x AS (
          SELECT * FROM jsonb_to_recordset(${items}::jsonb) AS x(id text, row_id text, job text)
        ), list AS (
          SELECT e FROM app_data a,
                 jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS e
           WHERE a.key = ${scopedKey}
        ), ok AS (
          SELECT x.id, x.row_id, x.job FROM x
           WHERE EXISTS (SELECT 1 FROM record_tombstones t
                          WHERE t.company_code = ${co} AND t.kind = ${kind}::text AND t.scope = ${bare}::text
                            AND t.record_id = x.id AND t.via = ${E.VIA.whole}::text AND t.snapshot->>${field}::text = x.row_id)
             AND NOT EXISTS (SELECT 1 FROM list WHERE list.e->>'id' = x.id OR list.e->>${field}::text = x.row_id)
        ), rd AS (
          DELETE FROM daily_tracking d USING ok
           WHERE d.row_id = ok.row_id AND d.company_code = ${co} AND d.division = ${division}
             AND d.project_id = ok.job AND d.timesheet_entry_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                              WHERE t.company_code = ${co} AND t.kind = 'daily_row' AND t.scope = ${division} AND t.record_id = d.row_id)
          RETURNING d.row_id, d.po_num, to_jsonb(d.*) AS snap, ok.id AS of
        ), nw AS (
          SELECT ok.id AS of, ok.row_id, ok.job FROM ok
           WHERE NOT EXISTS (SELECT 1 FROM daily_tracking d WHERE d.row_id = ok.row_id)
             AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                              WHERE t.company_code = ${co} AND t.kind = 'daily_row' AND t.scope = ${division} AND t.record_id = ok.row_id)
        ), rt AS (
          INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, po_number, snapshot, deleted_by, via)
          SELECT ${co}::text, 'daily_row', ${division}::text, rd.row_id, ${division}::text, 'deleted', rd.po_num,
                 rd.snap || jsonb_build_object('_of', rd.of), ${who}::text, ${via}::text
            FROM rd
          UNION ALL
          SELECT ${co}::text, 'daily_row', ${division}::text, nw.row_id, ${division}::text, 'deleted', NULL,
                 jsonb_build_object('row_id', nw.row_id, 'project_id', nw.job, 'company_code', ${co}::text, 'division', ${division}::text,
                                    '_of', nw.of, '_unstored', true), ${who}::text, ${via}::text
            FROM nw
          ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
            deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
            po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id, deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
          RETURNING 1
        ), was AS (
          SELECT t.record_id AS row_id, t.po_number AS po_num FROM ok, record_tombstones t
           WHERE ${attempt > 0}::boolean AND t.company_code = ${co} AND t.kind = 'daily_row' AND t.scope = ${division}
             AND t.record_id = ok.row_id AND t.via = ${via}::text AND t.snapshot->>'_of' = ok.id AND NOT (t.snapshot ? '_unstored')
             AND t.deleted_at > NOW() - INTERVAL '10 minutes'
             AND NOT EXISTS (SELECT 1 FROM daily_tracking d WHERE d.row_id = t.record_id)
        )
        SELECT 'took' AS k, row_id, po_num FROM rd
        UNION ALL SELECT 'took', row_id, po_num FROM was
        UNION ALL SELECT 'held', row_id, NULL FROM nw
        UNION ALL SELECT 'left', x.row_id, NULL FROM x
         WHERE EXISTS (SELECT 1 FROM daily_tracking d WHERE d.row_id = x.row_id AND d.company_code = ${co} AND d.division = ${division})
           AND NOT EXISTS (SELECT 1 FROM rd WHERE rd.row_id = x.row_id)`;
    } catch (err) {
      console.error(`[linked-entries] ${scopedKey}: the cost rows of a whole save's removes not deleted${attempt ? '; left as they are' : ', trying once more'}:`, err.message);
    }
  }
  if (got === null) return [];
  const of = k => got.filter(r => r.k === k).map(r => String(r.row_id));
  const named = ids => ids.map(id => `${id} (${(picks.find(p => p.row_id === id) || {}).id || '?'})`).join(', ');
  const gone = got.filter(r => r.k === 'took');
  const ids = gone.map(r => String(r.row_id));
  if (of('left').length) {
    console.warn(`[linked-entries] ${scopedKey}: cost rows not taken with their removed entries (on another job, payroll's, linked again or already tombstoned):`,
      named(of('left')));
  }
  if (of('held').length) {
    console.warn(`[linked-entries] ${scopedKey}: cost rows of removed entries not stored yet, marked removed so they do not land:`, named(of('held')));
  }
  if (ids.length && typeof after === 'function') {
    try { await after(ids, gone.filter(r => txt(r.po_num).trim() !== '').map(r => String(r.row_id))); }
    catch (err) { console.error('[linked-entries] the steps after a whole save\'s row deletes:', err.message); }
  }
  return ids;
}

/**
 * The entries a whole save moves to another job (`written` against
 * `stored`, as the save read them): the cost row each was linked to on its
 * old job, where the save no longer holds that link (a new row's link
 * taken, or the link cut, as a job change on the page leaves it). A link
 * kept for an out-of-date page (keepLinksOfOldPage, `keptLinks`) counts as
 * cut: that page's own delete would have taken the row (`kept`: the entry
 * still holds it). Answers [{ id, row_id, job, kept }] for takeMovedRows.
 */
function movedPicks(store, stored, written, field, keptLinks) {
  const linkOf = e => (isObj(e) && e[field] !== undefined && e[field] !== null && String(e[field]) !== '' ? String(e[field]) : null);
  const storedById = new Map((Array.isArray(stored) ? stored : []).filter(isObj).map(e => [idOf(e), e]));
  const kept = new Set((keptLinks || []).map(String));
  const picks = [];
  const seen = new Set();
  for (const e of Array.isArray(written) ? written : []) {
    const id = idOf(e);
    const was = id === null ? null : storedById.get(id);
    if (!isObj(was)) continue;
    const link = linkOf(was);
    const job = txt(was.project_id);
    if (link === null || !job || txt(e.project_id) === job) continue;
    if (linkOf(e) === link && !kept.has(link)) continue;
    if (E.isInjected(store, id) || poSync.isInjectedRowId(link) || seen.has(link)) continue;
    seen.add(link);
    picks.push({ id, row_id: link, job, kept: linkOf(e) === link });
  }
  return picks;
}

/**
 * A whole save's job moves take their old cost rows, as an op's job change
 * takes the row (planOp and planInvOp: the old row deleted, with its
 * tombstone). Old tabs (builds 5 to 9 for tickets, 5 to 10 for inventory
 * entries, and later builds where the op is not answered) move an entry from
 * the page: their own DELETE of the old row, a POST of the new one, then the
 * whole list. Below level 2 that DELETE is refused (api/daily-rows.js), so
 * without this the old row stayed and the truck or the material was counted
 * on two jobs. At the entry's own level: whoever may change its job (the
 * merge took the move) may move its row.
 *
 * Right after the list was written, one statement for them all, each row
 * deleted only where, as it runs: no entry of the list links the row, this
 * one included (a move undone together with its link keeps it; one undone
 * with a new row, or the entry removed since, does not), a kept link of the
 * entry's own counting as cut while the entry is off the old job; the row is
 * on that old job, in this company and division, not payroll's (nor an
 * injected row's id) and not tombstoned. Whatever its kind, as the op's job
 * change takes it. Its daily_row tombstone keeps the row whole as the copy,
 * names the job change's via (a later save of the row is told it was
 * removed, as for an op's move) and the entry's id as `_of`. A link to a row
 * stored nowhere yet (the tab's post of it still on its way, behind the move)
 * is tombstoned the same, marked `_unstored`, so the post is skipped when it
 * lands, as takeRemovedRows does: the old tab's own delete of it, which waits
 * for that post, is refused below level 2. A statement that fails is tried
 * once more, which also counts the rows the first try deleted (its answer
 * lost after it ran); then the rows are left and logged. Then
 * `after(ids, poIds)`, as takeRemovedRows. Answers the row ids deleted, for
 * the answer's rowsDeleted (a build 10 or 11 tab drops them; build 9 reads
 * no rowsDeleted from this save, and has dropped the row itself).
 */
async function takeMovedRows(sql, { co, division, scopedKey, field, via, picks, who, after }) {
  if (!Array.isArray(picks) || !picks.length) return [];
  const items = JSON.stringify(picks.map(p => Object.assign({}, p, { kept: Boolean(p.kept) })));
  let got = null;
  for (let attempt = 0; attempt < 2 && got === null; attempt++) {
    try {
      got = await sql`
        WITH x AS (
          SELECT * FROM jsonb_to_recordset(${items}::jsonb) AS x(id text, row_id text, job text, kept boolean)
        ), list AS (
          SELECT e FROM app_data a,
                 jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS e
           WHERE a.key = ${scopedKey}
        ), ok AS (
          SELECT x.id, x.row_id, x.job FROM x
           WHERE NOT EXISTS (SELECT 1 FROM list WHERE list.e->>${field}::text = x.row_id
                               AND NOT (x.kept AND COALESCE(list.e->>'id', '') = x.id AND COALESCE(list.e->>'project_id', '') <> x.job))
        ), rd AS (
          DELETE FROM daily_tracking d USING ok
           WHERE d.row_id = ok.row_id AND d.company_code = ${co} AND d.division = ${division}
             AND d.project_id = ok.job AND d.timesheet_entry_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                              WHERE t.company_code = ${co} AND t.kind = 'daily_row' AND t.scope = ${division} AND t.record_id = d.row_id)
          RETURNING d.row_id, d.po_num, to_jsonb(d.*) AS snap, ok.id AS of
        ), nw AS (
          SELECT ok.id AS of, ok.row_id, ok.job FROM ok
           WHERE NOT EXISTS (SELECT 1 FROM daily_tracking d WHERE d.row_id = ok.row_id)
             AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                              WHERE t.company_code = ${co} AND t.kind = 'daily_row' AND t.scope = ${division} AND t.record_id = ok.row_id)
        ), rt AS (
          INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, po_number, snapshot, deleted_by, via)
          SELECT ${co}::text, 'daily_row', ${division}::text, rd.row_id, ${division}::text, 'deleted', rd.po_num,
                 rd.snap || jsonb_build_object('_of', rd.of, '_moved', true), ${who}::text, ${via}::text
            FROM rd
          UNION ALL
          SELECT ${co}::text, 'daily_row', ${division}::text, nw.row_id, ${division}::text, 'deleted', NULL,
                 jsonb_build_object('row_id', nw.row_id, 'project_id', nw.job, 'company_code', ${co}::text, 'division', ${division}::text,
                                    '_of', nw.of, '_moved', true, '_unstored', true), ${who}::text, ${via}::text
            FROM nw
          ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
            deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
            po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id, deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
          RETURNING 1
        ), was AS (
          SELECT t.record_id AS row_id, t.po_number AS po_num FROM x, record_tombstones t
           WHERE ${attempt > 0}::boolean AND t.company_code = ${co} AND t.kind = 'daily_row' AND t.scope = ${division}
             AND t.record_id = x.row_id AND t.via = ${via}::text AND t.snapshot->>'_of' = x.id AND t.snapshot ? '_moved'
             AND NOT (t.snapshot ? '_unstored')
             AND t.deleted_at > NOW() - INTERVAL '10 minutes'
             AND NOT EXISTS (SELECT 1 FROM daily_tracking d WHERE d.row_id = t.record_id)
        )
        SELECT 'took' AS k, row_id, po_num FROM rd
        UNION ALL SELECT 'took', row_id, po_num FROM was
        UNION ALL SELECT 'held', row_id, NULL FROM nw
        UNION ALL SELECT 'left', x.row_id, NULL FROM x
         WHERE EXISTS (SELECT 1 FROM daily_tracking d WHERE d.row_id = x.row_id AND d.company_code = ${co} AND d.division = ${division}
                         AND d.project_id = x.job)
           AND NOT EXISTS (SELECT 1 FROM rd WHERE rd.row_id = x.row_id)`;
    } catch (err) {
      console.error(`[linked-entries] ${scopedKey}: the old cost rows of a whole save's job moves not deleted${attempt ? '; left as they are' : ', trying once more'}:`, err.message);
    }
  }
  if (got === null) return [];
  const of = k => got.filter(r => r.k === k).map(r => String(r.row_id));
  const named = ids => ids.map(id => `${id} (${(picks.find(p => p.row_id === id) || {}).id || '?'})`).join(', ');
  const gone = got.filter(r => r.k === 'took');
  const ids = [...new Set(gone.map(r => String(r.row_id)))];
  if (of('left').length) {
    console.warn(`[linked-entries] ${scopedKey}: old cost rows left on their job after a whole save's job move (linked by an entry, payroll's or already tombstoned):`,
      named(of('left')));
  }
  if (of('held').length) {
    console.warn(`[linked-entries] ${scopedKey}: old cost rows of a whole save's job moves not stored yet, marked removed so they do not land:`, named(of('held')));
  }
  if (ids.length && typeof after === 'function') {
    try { await after(ids, gone.filter(r => txt(r.po_num).trim() !== '').map(r => String(r.row_id))); }
    catch (err) { console.error('[linked-entries] the steps after a whole save\'s job moves:', err.message); }
  }
  return ids;
}

// ── Others writing the key ───────────────────────────────────────────────

/**
 * A ticket pointed back at a row an Undo of daily-row-ops.js brought back,
 * written through the store as an op (the link, `_t`, `_e`, a note), so an
 * old tab's whole save cannot cut it again. Answers as that file's relink:
 * 'linked' (now, or already), 'gone', 'moved', 'taken' or 'left'.
 */
async function relinkTicket(sql, { companyCode: co, division, ticket, rowId, rawId, projectId, who }) {
  if (!ticket || ticket.id == null) return 'none';
  if (!DIVISIONS.includes(division)) return 'left';
  let said = 'left';
  try {
    const out = await E.casBlob(sql, `${co}:${bareKey(division)}`, value => {
      if (!Array.isArray(value)) { said = 'gone'; return { write: false }; }
      const idx = value.findIndex(e => isObj(e) && e.id != null && String(e.id) === String(ticket.id));
      if (idx === -1) { said = 'gone'; return { write: false }; }
      const e = value[idx];
      if (txt(e.project_id) !== txt(projectId)) { said = 'moved'; return { write: false }; }
      const link = linkOf(e);
      if (link === String(rowId)) { said = 'linked'; return { write: false }; }
      if (link !== null) { said = 'taken'; return { write: false }; }
      const next = value.slice();
      next[idx] = Object.assign({}, e, { tr_row_id: rawId, _t: E.PH, _e: E.PH });
      said = 'linked';
      return { value: next, notes: [{ id: String(e.id), op: 'relink', before: { tr_row_id: e.tr_row_id === undefined ? null : e.tr_row_id }, after: { tr_row_id: rawId } }] };
    }, { store: STORE, mode: 'op', who: who || null, division, via: 'op' });
    if (out.status !== 200) return 'left';
    if (out.landed) {
      try {
        await sql`UPDATE trucking_entries SET tr_row_id = ${String(rowId)}
                  WHERE company_code = ${co} AND id = ${String(ticket.id)}
                    AND (tr_row_id IS NULL OR tr_row_id = '')`;
      } catch (err) { console.error('[linked-entries] re-link mirror', division, err.message); }
    }
    return said;
  } catch (err) {
    console.error('[linked-entries] could not re-link', division, err.message);
    return 'left';
  }
}

// ══ Inventory entries (PR 6 G6) ═════════════════════════════════════════
/*
 * The Infill Inventory tab's entries (fct_inventory; fct_paving_inventory,
 * fct_kiewit_inventory and fct_mansio_inventory take the same, though no
 * page shows them): level 3 and admin only, in every division and through
 * every path ([key].js LEVEL3_ONLY).
 *
 *   POST /api/data/<key>  { rid, op, id?, entry?, fields?, expect?, of? }   handleInventoryPost
 *   PUT  /api/data/<key>  { value }, level 3 and admin                       saveWholeInventory
 *
 * The op is the ticket's one statement (opStatement) with this store's kinds:
 * the list, the entry's cost row (update, insert, or delete with its
 * daily_row tombstone), the entry's tombstone or its lift, its history note
 * (inventory_was) and the receipt (inventory_req) written 'pending', each
 * held to the company. No mirror row: Turf's mirror (inventory_items) is
 * synced after, on the version written (syncForKey's fifth argument), so a
 * sync overtaken by a later write does nothing. After the statement, each on
 * its own: the cost rows' orders (sweepRemoved and syncOrders, as the
 * daily-row POST and PUT run them), the mirror; then the receipt is settled.
 *
 * The cost row follows the page, per path (the two disagree; each is kept as
 * the page has it): a `set` as _syncINVRowField (tracker.html), each field
 * sent mapped onto the linked row of the entry's job (rubber type as
 * "<type> Rubber Infill", units purchased or unit cost with material cost
 * units x unit cost, bags with units purchased, quantity and material cost
 * bags x unit cost); an `add` with a job, and a job change, as the job
 * change's post (units purchased and quantity = bags, material cost = units
 * purchased x unit cost), with a row id made here. A job change deletes the
 * old row with its tombstone. Level 3 and admin only: the values are taken as
 * sent, as the daily-row POST and PUT take them at that level.
 *
 * The whole list an old tab saves at level 3 is merged as a ticket list is
 * (saveWholeList), with the inv_row_id link by the same rules; below level 3
 * [key].js keeps the stored entries whole, as before (inventoryKept).
 */
const { INVENTORY_KEYS } = require('./inventory-links');
const { syncForKey } = require('./sync-normalized');

const INV_KIND = 'inventory_entry';
const INVENTORY_RE = /^fct_(?:paving_|kiewit_|mansio_)?inventory$/;
const INV_DIVISION_OF = Object.freeze(Object.fromEntries(Object.entries(INVENTORY_KEYS).map(([d, k]) => [k, d])));
// What the tab sends of an entry (tracker.html addINV), and what an op may set.
const INV_PAGE_FIELDS = Object.freeze(['date', 'project_id', 'employee', 'job_class', 'rate', 'hours', 'rubber_type',
  'bags_produced', 'total_poundage', 'equipment', 'equip_unit_cost', 'equip_hours', 'material', 'supplier', 'po_num',
  'units_purchased', 'unit_cost']);
// The server's own: an op never takes them; the link moves only with a job change.
const INV_OWN_FIELDS = Object.freeze(['id', 'inv_number', 'inv_row_id']);
// Numbers bound for a NUMERIC(14,4) column (the cost row's; the mirror's quantity and unit cost).
const INV_NUMBERS = Object.freeze(['rate', 'hours', 'bags_produced', 'equip_unit_cost', 'equip_hours', 'units_purchased', 'unit_cost']);
const INV_TEXT_MAX = { po_num: 50, material: 2000, total_poundage: 50 };
const VIA_INV_REMOVE = 'inventory-remove';
const VIA_INV_JOB = 'inventory-job-change';
const INV_TOO_LARGE = Object.freeze({ error: 'Invalid', detail: 'A number in this change is too large to store on an inventory entry.' });
const INV_WORDS = {
  level: 'Inventory is level 3 and admin only, so this was not saved.',
  notFound: 'There is no such inventory entry.',
  present: 'That entry is in the list; there is nothing to bring back.',
  notBack: 'That entry cannot be brought back.',
  notYours: 'Only whoever deleted this entry can bring it back, within 24 hours of the delete.',
  deletedAgain: 'Its cost row was deleted again since, by another change, so this Undo no longer applies.',
  idTaken: 'Its cost row\'s id is now used by another record, so it cannot be brought back.',
  jobCleared: 'All of this job\'s daily entries were deleted after this entry was, so it cannot be brought back here.',
  codeCleared: 'The daily entries under this entry\'s sub code were deleted after this entry was, so it cannot be brought back here.',
};

const invLinkOf = e => (isObj(e) && e.inv_row_id !== undefined && e.inv_row_id !== null && String(e.inv_row_id) !== '' ? String(e.inv_row_id) : null);
const namesPO = v => txt(v).trim() !== '';
const pf = v => parseFloat(v) || 0;   // the page's (parseFloat(x) || 0)
/** An entry as an answer sends it: never `_r`, `_a`, `_ab`. */
const invShown = entry => (isObj(entry) ? omit(entry, HIDDEN_STAMPS) : entry);

// The inventory store (blob-entries.js): its receipts and notes are PR 6's
// inventory_req and inventory_was (SIDE_KINDS); `_e` is the server's.
const INV_STORE = E.defineStore({
  kind: INV_KIND, key: INVENTORY_RE, shape: 'array', id: 'id',
  serverOnly: ['_e'], sideKinds: true, pr6Merge: true,
  redact: entry => invShown(entry),
});

/** The next INV-nnnn over the list and the entries tombstoned in the last 30 days (tracker.html nextINVNumber's rule over both). */
function nextINVNumber(list, gone) {
  const nums = (list || []).concat(gone || []).map(e => {
    const m = /^INV-(\d+)$/.exec(txt(isObj(e) ? e.inv_number : e));
    return m ? parseInt(m[1], 10) : 0;
  });
  const next = nums.length ? Math.max(...nums) + 1 : 1;
  return 'INV-' + String(next).padStart(4, '0');
}
async function recentInvNumbers(sql, co, key) {
  // An op's remove keeps the entry under `entry`; a whole save's, as it was.
  const rows = await sql`
    SELECT COALESCE(snapshot->'entry'->>'inv_number', snapshot->>'inv_number') AS inv_number FROM record_tombstones
    WHERE company_code = ${co} AND kind = ${INV_KIND} AND scope = ${key}
      AND deleted_at > NOW() - make_interval(days => ${TOMB_DAYS}::int)
  `;
  return rows.map(r => r.inv_number);
}
const newInvRowId = () => `inv-${crypto.randomUUID()}`;

/**
 * The fields of a `set` or the entry of an `add`, checked before anything is
 * read: { fields } or { status, body } (as checkFields for tickets).
 */
function checkInvFields(obj, op) {
  if (!isObj(obj) || (op === 'set' && !Object.keys(obj).length)) {
    return { status: 400, body: { error: 'Invalid', detail: op === 'set' ? 'fields must name at least one field to change.' : 'An add carries the entry.' } };
  }
  const out = {};
  for (const k of Object.keys(obj)) {
    if (k === '__proto__') continue;
    if (INV_OWN_FIELDS.includes(k) || k.startsWith('_')) {
      if (op === 'set') return { status: 400, body: { error: 'Invalid', detail: `"${k.slice(0, 60)}" is kept by the server; a change does not set it.` } };
      continue;
    }
    if (!INV_PAGE_FIELDS.includes(k)) return { status: 400, body: { error: 'Invalid', detail: `"${k.slice(0, 60)}" is not a field of an inventory entry.` } };
    const v = obj[k];
    if (v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number') {
      return { status: 400, body: { error: 'Invalid', detail: `${k} must be text.` } };
    }
    const s = v == null ? '' : String(v);
    if (k === 'date' && s !== '' && !safeDate(s)) return { status: 400, body: { error: 'Invalid', detail: 'date must be a day, as YYYY-MM-DD.' } };
    if (INV_NUMBERS.includes(k)) {
      if (s.length > 50) return { status: 400, body: { error: 'Invalid', detail: `${k} must be a number.` } };
      const f = safeFloat(s);
      if (f !== null && (!Number.isFinite(f) || Math.abs(Number(f.toFixed(4))) >= ROW_MAX)) return { status: 400, body: INV_TOO_LARGE };
    } else if (s.length > (INV_TEXT_MAX[k] || 255)) {
      return { status: 400, body: { error: 'Invalid', detail: `${k} is too long.` } };
    }
    out[k] = typeof v === 'number' ? s : (v == null ? '' : v);
  }
  return { fields: out };
}

/** The row of an `add` with a job, or of a job change: the job change's post (tracker.html), as the daily-row POST stores it. */
function invNewRow(entry, rowId) {
  return {
    id: rowId, date: safeDate(entry.date) || today(), employee: entry.employee || null, job_class: entry.job_class || null,
    rate: pf(entry.rate), labor_hours: pf(entry.hours), equipment: entry.equipment || null,
    equip_unit_cost: pf(entry.equip_unit_cost), equip_hours: pf(entry.equip_hours),
    material: (entry.rubber_type ? `${entry.rubber_type} Rubber Infill` : entry.material) || null,
    supplier: entry.supplier || null, po_num: entry.po_num || null,
    units_purchased: pf(entry.bags_produced), unit_cost: pf(entry.unit_cost),
    material_cost: pf(entry.units_purchased) * pf(entry.unit_cost), quantity: pf(entry.bags_produced),
    equip_total_override: null, total_cost: null,
  };
}

/**
 * PR 670 Q3: the rate an Infill Inventory entry takes from its employee, by
 * Daily Tracking's prevailing-wage rule (api/lib/daily-money.js rateOut, the
 * rule a daily row's employee pick follows): the employee's prevailing rate on
 * a prevailing-wage job, the standard rate on any other. `row` is the entry's
 * cost row as stored (its sub code and field type, which the rule also reads),
 * or null for one about to be made. Null where the rule has nothing to say: no
 * job, no employee, one not on the division's list, or one whose list has no
 * rate for this side (no prevailing rate on a prevailing-wage job, no standard
 * rate on another): the rate the entry carries then stays as it is, as before
 * Q3, rather than being blanked to a $0 labour cost. A read that fails throws,
 * and the change is refused, as for the job's own read.
 */
async function invListRate(ctx, next, row) {
  const job = txt(next.project_id);
  if (!job || !txt(next.employee).trim()) return null;
  const k = await dailyMoney.readKeeperContext(ctx.sql, { companyCode: ctx.companyCode, division: ctx.division, projectId: job, rows: [], newRows: false });
  const emp = dailyMoney.listEmployee(k.lists, next.employee);
  if (!emp) return null;
  const at = {
    employee: next.employee, equipment: next.equipment, labor_hours: next.hours,
    sub_code: row ? row.sub_code : null, cost_code: row ? row.cost_code : null, field_type: row ? row.field_type : null,
  };
  const rate = dailyMoney.rateOut(at, k.lists, k.prevailing, ctx.division);
  if (rate == null) return null;
  // Travel, a haul and Kiewit's operator rate are the row's own. Any other
  // rate is the list's for this side, and a side the list leaves blank (or 0)
  // has nothing to say.
  if (dailyMoney.fromEmployeeList(at, ctx.division)) {
    const side = safeFloat(k.prevailing ? emp.prevailing_rate : emp.non_prevailing_rate);
    if (side === null || !(side > 0)) return null;
  }
  return { rate, emp };
}
/** `rate` is what a pick fills in for `emp`: blank, or one of the employee's two list rates; not one typed in. */
function invIsListRate(rate, emp) {
  const s = txt(rate).trim();
  if (s === '') return true;
  const r = safeFloat(s);
  if (r === null || !emp) return false;
  return [emp.prevailing_rate, emp.non_prevailing_rate].some(x => {
    const f = x == null || x === '' ? null : safeFloat(x);
    return f !== null && Math.abs(f - r) < 0.00005;
  });
}
/** The ruled rate onto `next`, as the page writes a filled-in rate (blank for none): true when it changed. */
function invTakeRate(next, ruled) {
  if (txt(next.rate).trim() !== '' && safeFloat(next.rate) === ruled.rate) return false;
  const want = ruled.rate ? String(ruled.rate) : '';
  if (txt(next.rate) === want) return false;
  next.rate = want;
  return true;
}

// The page's map of an entry's fields onto its row (tracker.html _syncINVRowField).
const INV_ROW_MAP = Object.freeze({
  employee: 'employee', job_class: 'job_class', rate: 'rate', hours: 'labor_hours', equipment: 'equipment',
  equip_unit_cost: 'equip_unit_cost', equip_hours: 'equip_hours', material: 'material', supplier: 'supplier',
  po_num: 'po_num', units_purchased: 'units_purchased', unit_cost: 'unit_cost', date: 'date',
});
const INV_ROW_TEXT = Object.freeze(['employee', 'job_class', 'equipment', 'material', 'supplier', 'po_num']);
/** What a `set` writes to the linked row (`next` the entry as this op leaves it, `sent` the fields set, in order): { col: value }. */
function invRowSet(next, sent) {
  const page = {};
  for (const f of Object.keys(sent)) {
    if (INV_ROW_MAP[f]) page[INV_ROW_MAP[f]] = next[f] || '';
    if (f === 'rubber_type') page.material = next.rubber_type ? `${next.rubber_type} Rubber Infill` : (next.material || '');
    if (f === 'units_purchased' || f === 'unit_cost') page.material_cost = pf(next.units_purchased) * pf(next.unit_cost);
    if (f === 'bags_produced') {
      page.units_purchased = next.bags_produced || '';
      page.quantity = next.bags_produced || '';
      page.material_cost = pf(next.bags_produced) * pf(next.unit_cost);
    }
  }
  const set = {};
  for (const k of Object.keys(page)) {
    if (k === 'date') set.date = safeDate(page.date) || today();
    else if (INV_ROW_TEXT.includes(k)) set[k] = page[k] || null;
    else set[k] = pf(page[k]);
  }
  return set;
}
/** A machine on a row, renamed as the daily-row POST and PUT rename it (by the row's job). */
async function rowMachine(ctx, equipment, job) {
  if (!equipment) return equipment;
  const [named] = await renameRecords(ctx.sql, ctx.companyCode, ctx.division, [{ equipment }], 'equipment', job || null);
  return named && typeof named.equipment === 'string' ? named.equipment : equipment;
}
const tooLargeRow = vals => Object.values(vals || {}).some(v => typeof v === 'number' && !(Math.abs(Number(v.toFixed(4))) < ROW_MAX));

function invShownAnswer(answer) {
  if (!isObj(answer)) return answer;
  const out = Object.assign({}, answer);
  if (isObj(out.entry)) out.entry = invShown(out.entry);
  return out;
}
async function readInvReceipt(sql, co, key, rid) {
  const r = await sql`
    SELECT reason, snapshot, deleted_by FROM record_tombstones
    WHERE company_code = ${co} AND kind = ${INV_STORE.reqKind} AND scope = ${key} AND record_id = ${rid}
  `;
  return r.length ? r[0] : null;
}

/**
 * Turf's mirror of the list as it stands, on its version (a later write's
 * sync wins). Test hook _beforeSync runs between the read and the sync.
 */
async function syncInventoryMirror(sql, co, key, list, version) {
  if (key !== 'fct_inventory') return;
  try {
    let value = list, at = version;
    if (value === undefined) {
      const cur = await sql`
        SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
        FROM app_data WHERE key = ${`${co}:${key}`}`;
      if (!cur.length || !Array.isArray(cur[0].value)) return;
      value = cur[0].value;
      at = cur[0].version;
    }
    if (typeof hooks._beforeSync === 'function') await hooks._beforeSync({ key, version: at });
    await syncForKey(sql, co, key, value, at);
  } catch (err) { console.error('[linked-entries] inventory mirror not synced:', err.message); }
}

/**
 * The steps after an inventory op's statement, each on its own: the rows it
 * wrote swept where deleted meanwhile, the orders of rows that name a PO #
 * (before or after) and of deleted ones that did, Turf's mirror. Idempotent:
 * a resume runs them again.
 */
async function invAfterSteps(ctx, steps) {
  const { sql, companyCode: co, division, key } = ctx;
  const kit = require('../daily-rows').kit;
  const swept = new Set();
  if (Array.isArray(steps.swept) && steps.swept.length) {
    try { (await kit.sweepRemoved(sql, co, division, steps.swept)).forEach(id => swept.add(String(id))); }
    catch (err) { console.error('[linked-entries] rows of an inventory write not swept:', err.message); }
  }
  const rowIds = (steps.rowIds || []).filter(id => !swept.has(String(id)));
  const deletedIds = (steps.deletedPO || []).concat((steps.rowIds || []).filter(id => swept.has(String(id))));
  let po;
  if (rowIds.length || deletedIds.length) {
    try { po = await kit.syncOrders(sql, co, division, rowIds, deletedIds); }
    catch (err) { console.error('[linked-entries] an inventory write\'s row not carried to its order:', err.message); }
  }
  await syncInventoryMirror(sql, co, key, undefined, undefined);
  return po;
}
async function invSettle(ctx, rid, answer, version) {
  const { sql, companyCode: co, key, payload } = ctx;
  try {
    await E.finishReceipt(sql, INV_STORE, { scopedKey: `${co}:${key}`, rid, who: whoOf(payload), answer, version });
  } catch (err) { console.error('[linked-entries] could not settle an inventory receipt:', err.message); }
}
async function invReplay(ctx, receipt, print) {
  const { res, payload } = ctx;
  const snap = isObj(receipt.snapshot) ? receipt.snapshot : {};
  if (receipt.deleted_by !== whoOf(payload) || txt(snap.uid) !== txt(uidOf(payload)) || (snap.print != null && snap.print !== print)) {
    return res.status(409).json(E.RID_TAKEN);
  }
  const answer = isObj(snap.answer) ? snap.answer : {};
  let po;
  if (receipt.reason === 'pending') {
    po = await invAfterSteps(ctx, isObj(snap.steps) ? snap.steps : {});
    await invSettle(ctx, ctx.rid, answer, snap.version || null);
  }
  return res.json(Object.assign({}, invShownAnswer(answer), po ? { po } : {}, { ok: true, version: snap.version || null, replayed: true }));
}

/** POST /api/data/<inventory key> ([key].js, before the lists' POST): one op on one entry. */
async function handleInventoryPost(sql, req, res, payload, key) {
  const division = INV_DIVISION_OF[key];
  if (!division || !payload || !mayPriceBid(payload, division)) return res.status(403).json({ error: 'Refused', detail: INV_WORDS.level });
  const body = isObj(req.body) ? req.body : {};
  const op = body.op;
  if (!OPS.includes(op)) return res.status(400).json({ error: 'Invalid', detail: 'op must be add, set, remove or restore.' });
  const rid = body.rid;
  const ridBad = ridProblem(req, rid);
  if (ridBad) return res.status(400).json({ error: 'Invalid', detail: ridBad });
  const mathis = MATHIS_RID_RE.test(rid);
  if (body.expect !== undefined && body.expect !== null) {
    if (!mathis) return res.status(400).json({ error: 'Invalid', detail: 'expect is sent by Mathis only; a page names the fields it changes.' });
    if (!isObj(body.expect)) return res.status(400).json({ error: 'Invalid', detail: 'expect is the entry as it was read.' });
  }
  // rowFields (a `set` only): the fields sent whose cost-row write the page's
  // own code makes (_syncINVRowField), the rest the entry's alone. A pick
  // sends what it fills in (an employee's job class and rate, a machine's
  // unit cost) with it and names only the name picked; since PR 670 Q3 the
  // row takes what the pick filled in too, and an employee's rate is the one
  // Daily Tracking's prevailing-wage rule gives on the job (planInvOp).
  // Absent: every field sent (the mapping of 2.11).
  if (body.rowFields !== undefined && body.rowFields !== null
      && (op !== 'set' || !Array.isArray(body.rowFields) || body.rowFields.some(f => typeof f !== 'string' || !INV_PAGE_FIELDS.includes(f)))) {
    return res.status(400).json({ error: 'Invalid', detail: 'rowFields names fields of a change (a set) whose cost row follows them.' });
  }
  const print = printOf(Object.assign({ op, id: body.id == null ? null : txt(body.id), entry: body.entry, fields: body.fields, expect: body.expect, of: body.of },
    Array.isArray(body.rowFields) ? { rowFields: body.rowFields } : {}));
  const ctx = { req, res, sql, payload, division, key, companyCode: payload.companyCode, rid, mathis, print, body };

  const earlier = await readInvReceipt(sql, ctx.companyCode, key, rid);
  if (earlier) return invReplay(ctx, earlier, print);

  let fields = {};
  if (op === 'set' || op === 'add') {
    const checked = checkInvFields(op === 'set' ? body.fields : body.entry, op);
    if (checked.status) return res.status(checked.status).json(checked.body);
    fields = checked.fields;
    if (op === 'add' && !has(fields, 'equipment')) fields.equipment = 'Turf Machine';   // the tab's addINV
    if (fields.equipment) {
      const [named] = await renameRecords(sql, ctx.companyCode, division, [Object.assign({}, fields)], 'equipment', null);
      if (named && typeof named.equipment === 'string') fields.equipment = named.equipment;
    }
  }
  let id = body.id == null || body.id === '' ? null : txt(body.id);
  if (op === 'add') {
    const own = isObj(body.entry) && body.entry.id != null && body.entry.id !== '' ? txt(body.entry.id) : null;
    if (id !== null && own !== null && id !== own) return res.status(400).json({ error: 'Invalid', detail: 'The entry carries another id than the one named.' });
    id = id || own || crypto.randomUUID();
  }
  if (id === null || id.length > 200) return res.status(400).json({ error: 'Invalid', detail: 'Name the entry (id).' });
  if (op === 'restore') {
    const ofBad = ridProblem({ [MATHIS_CALL]: true }, body.of);
    if (ofBad) return res.status(400).json({ error: 'Invalid', detail: 'of must name the delete this Undo is of (its rid).' });
  }
  return runInvOp(Object.assign(ctx, { op, id, fields }));
}

async function runInvOp(ctx) {
  const { res, sql, companyCode: co, division, key, op, id, rid } = ctx;
  const scopedKey = `${co}:${key}`;
  let missedAt, missedRow, lastBlocked = false;
  for (let attempt = 0; attempt < poSync.CAS_ATTEMPTS; attempt++) {
    if (attempt > 0) await E.waitBeforeAttempt(attempt, { mode: 'op', phase: 'race', scopedKey });
    const read = await readVersioned(sql, scopedKey);
    if (read.exists && read.value !== null && !Array.isArray(read.value)) return res.status(409).json(E.UNREADABLE_SHAPE);
    const [side] = await E.sideRead(sql, {
      co, bare: key, scopedKey, rid, kind: INV_KIND, reqKind: INV_STORE.reqKind, wasKind: INV_STORE.wasKind,
      ids: [id], withNotes: false, notePrefix: `${key}@`,
    });
    if (side.receipt) {
      const r = await readInvReceipt(sql, co, key, rid);
      if (r) return invReplay(ctx, r, ctx.print);
    }
    const tomb = (Array.isArray(side.tombs) ? side.tombs : []).find(t => t.id === id) || null;
    const list = read.exists && Array.isArray(read.value) ? read.value : [];
    const plan = await planInvOp(ctx, { list, tomb });
    if (plan.status) return res.status(plan.status).json(plan.body);
    if (missedAt !== undefined && !lastBlocked && read.version === missedAt && plan.rowVersion === missedRow && !(side.lease_holder)) {
      return res.status(409).json(E.REFUSED);
    }
    if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ attempt, op, id, mode: 'op', read: read.exists ? read.version : null, scopedKey });
    let row;
    try {
      [row] = await opStatement(sql, Object.assign({ co, bare: key, scopedKey, division, base: read.exists ? read.version : null,
        kind: INV_KIND, wasKind: INV_STORE.wasKind, reqKind: INV_STORE.reqKind, removeVia: VIA_INV_REMOVE, snapKey: 'entry',
        mirror: null, mirrorDelete: false }, plan.p));
    } catch (err) {
      if (err && err.code === '22003') return res.status(400).json(INV_TOO_LARGE);
      if (err && err.code === '23505' && plan.p.insertRow) { missedAt = undefined; continue; }
      if (err && err.code === '23505' && plan.p.restoreRow) return res.status(409).json({ error: 'Refused', detail: INV_WORDS.idTaken });
      console.error('[linked-entries] inventory op:', scopedKey, err.message);
      return res.status(503).json(err && err.code ? E.UNAVAILABLE : E.UNAVAILABLE_MAYBE);
    }
    if (row && row.version) {
      const answer = unPH(plan.answer, row.version);
      if (typeof hooks._afterStatement === 'function') await hooks._afterStatement({ op, id, rid, version: row.version, key });
      const po = await invAfterSteps(ctx, plan.steps);
      await invSettle(ctx, rid, answer, row.version);
      return res.json(Object.assign({}, invShownAnswer(answer), po ? { po } : {}, { ok: true, version: row.version }));
    }
    missedAt = read.exists ? read.version : null;
    missedRow = plan.rowVersion;
    lastBlocked = Boolean(row && row.blocked);
  }
  console.warn(`[linked-entries] ${scopedKey} op: Busy after ${poSync.CAS_ATTEMPTS} misses`);
  return res.status(409).json(E.BUSY);
}

const invConflictOf = cur => ({ error: 'Conflict', detail: 'That entry was changed by someone else since it was read, so nothing was saved.', entry: invShown(cur) });
const printEntry = e => JSON.stringify(stable(omit(invShown(e) || {}, ['_l'])));
const invJobWords = state => (state === 'archived' ? WORDS.archived : WORDS.noJob);

/** A new cost row for `next` on its job (an add, a job change): into p, the steps and the answer. Null, or the refusal. */
async function invInsertRow(ctx, next, { p, steps, answer }) {
  const { sql, companyCode: co, division } = ctx;
  const state = await jobState(sql, co, division, next.project_id);
  if (state !== 'ok') return { status: 409, body: { error: 'Refused', detail: invJobWords(state) } };
  const rowId = newInvRowId();
  const row = invNewRow(next, rowId);
  row.equipment = await rowMachine(ctx, row.equipment, txt(next.project_id));
  if (tooLargeRow(row)) return { status: 400, body: INV_TOO_LARGE };
  p.insertRow = Object.assign({ project_id: txt(next.project_id) }, row);
  next.inv_row_id = rowId;
  steps.swept.push(rowId);
  if (namesPO(row.po_num)) steps.rowIds.push(rowId);
  answer.row = rowOut(Object.assign({ row_id: rowId, project_id: txt(next.project_id), date_text: row.date }, row));
  return null;
}

/** The op on the list as read: { status, body } refused, or { p, answer, steps, rowVersion } for the statement. */
async function planInvOp(ctx, { list, tomb }) {
  const { sql, payload, companyCode: co, division, key, op, id, rid, fields, body, mathis } = ctx;
  const who = whoOf(payload);
  const at = list.findIndex(e => idOf(e) === id);
  const cur = at >= 0 ? list[at] : null;
  const items = list.slice();
  const p = {
    rid, who, via: mathis ? 'mathis' : 'op', print: ctx.print, uid: uidOf(payload),
    rowCheckId: null, rowCheckVersion: null, update: null, insertRow: null, deleteRow: null, restoreRow: null, of: null,
    tomb: null, lift: false, note: null, id, op,
  };
  const steps = { swept: [], rowIds: [], deletedPO: [] };
  const answer = { op, id };
  let rowVersion = null;
  const shared = { p, steps, answer };

  if (op === 'set' || op === 'remove') {
    if (!cur) return tomb ? { status: 409, body: E.GONE } : { status: 404, body: { error: 'Not found', detail: INV_WORDS.notFound } };
    if (body.expect !== undefined && body.expect !== null && printEntry(cur) !== printEntry(body.expect)) {
      return { status: 409, body: invConflictOf(cur) };
    }
  }

  if (op === 'add') {
    if (cur) return { status: 409, body: E.ALREADY_THERE };
    if (tomb) return { status: 409, body: E.WAS_REMOVED };
    let next = Object.assign({ id, inv_number: '', project_id: '', inv_row_id: null, date: today(), employee: '', job_class: '',
      rate: '', hours: '', rubber_type: '', bags_produced: '', total_poundage: '', equipment: '', equip_unit_cost: '',
      equip_hours: '', material: '', supplier: '', po_num: '', units_purchased: '', unit_cost: '' }, fields);
    next.inv_number = nextINVNumber(list, await recentInvNumbers(sql, co, key));
    if (txt(next.project_id)) {
      // Q3: a rate the employee's pick filled in follows the job's prevailing
      // wage; one typed in stays as it is.
      const ruled = await invListRate(ctx, next, null);
      if (ruled && invIsListRate(next.rate, ruled.emp)) invTakeRate(next, ruled);
      const refused = await invInsertRow(ctx, next, shared);
      if (refused) return refused;
    }
    next = Object.assign(next, { _c: E.PH, _t: E.PH, _e: E.PH });
    items.push(next);
    const n = noteOf({}, omit(next, ['id']));
    p.note = n && Object.assign({ op }, n);
    answer.entry = next;
  } else if (op === 'set') {
    let next = Object.assign({}, cur, fields);
    const jobChanged = has(fields, 'project_id') && txt(fields.project_id) !== txt(cur.project_id);
    if (jobChanged) {
      // The tab's job change: the old row deleted, a new row on the new job.
      next.inv_row_id = null;
      const link = invLinkOf(cur);
      if (link && txt(cur.project_id)) {
        const old = await readRow(sql, co, division, link);
        if (old && txt(old.project_id) === txt(cur.project_id) && old.timesheet_entry_id == null && !old.tombstoned) {
          p.deleteRow = { id: link, job: txt(cur.project_id), via: VIA_INV_JOB };
          p.rowCheckId = link;
          p.rowCheckVersion = old.version;
          rowVersion = old.version;
          if (namesPO(old.po_num)) steps.deletedPO.push(link);
          answer.deleted = [link];
        }
      }
      if (txt(next.project_id)) {
        // Q3: the rate moves with the job's prevailing wage, where the
        // employee's pick filled it in (or the employee is picked with it).
        const ruled = await invListRate(ctx, next, null);
        if (ruled && (has(fields, 'employee') || invIsListRate(next.rate, ruled.emp))) invTakeRate(next, ruled);
        const refused = await invInsertRow(ctx, next, shared);
        if (refused) return refused;
      }
    } else {
      const link = invLinkOf(cur);
      const row = link && txt(next.project_id) ? await readRow(sql, co, division, link) : null;
      const tombed = link && txt(next.project_id)
        ? (row ? row.tombstoned : Boolean(await rowTombstoned(sql, co, division, link))) : false;
      const rowOk = !tombed && Boolean(row) && txt(row.project_id) === txt(next.project_id) && row.timesheet_entry_id == null;
      // Q3: an employee picked takes the rate Daily Tracking's prevailing-wage
      // rule gives on this job, whatever rate the page filled in with it.
      const picked = has(fields, 'employee');
      const ruled = picked ? await invListRate(ctx, next, rowOk ? row : null) : null;
      const rated = ruled ? invTakeRate(next, ruled) : false;
      if (link && txt(next.project_id)) {
        if (tombed) {
          // A link to a deleted row: let go of on the entry; no row comes back.
          next.inv_row_id = null;
        } else if (rowOk) {
          // The fields the row follows, in the order sent (rowFields: those
          // named). A pick writes what it filled in as well (Q3): an
          // employee's job class and rate, a machine's unit cost.
          const names = Array.isArray(body.rowFields) ? Object.keys(fields).filter(f => body.rowFields.includes(f)) : Object.keys(fields);
          if (picked) {
            if (has(fields, 'job_class') && !names.includes('job_class')) names.push('job_class');
            if ((has(fields, 'rate') || rated) && !names.includes('rate')) names.push('rate');
          }
          if (has(fields, 'equipment') && has(fields, 'equip_unit_cost') && !names.includes('equip_unit_cost')) names.push('equip_unit_cost');
          const onRow = Object.fromEntries(names.map(f => [f, next[f]]));
          const set = invRowSet(next, onRow);
          if (has(set, 'equipment')) set.equipment = await rowMachine(ctx, set.equipment, txt(row.project_id));
          if (tooLargeRow(set)) return { status: 400, body: INV_TOO_LARGE };
          p.rowCheckId = link;
          p.rowCheckVersion = row.version;
          rowVersion = row.version;
          if (Object.keys(set).length) {
            p.update = { id: link, job: txt(next.project_id), set };
            steps.swept.push(link);
            if (namesPO(row.po_num) || (has(set, 'po_num') && namesPO(set.po_num))) steps.rowIds.push(link);
          }
          answer.row = rowOut(Object.assign({}, row, set, has(set, 'date') ? { date_text: set.date } : {}));
        }
      }
    }
    const n = noteOf(cur, next);
    if (!n && !p.update && !p.insertRow && !p.deleteRow) {
      return { status: 200, body: Object.assign(invShownAnswer(Object.assign(answer, { entry: cur })), { ok: true }) };
    }
    next = Object.assign(next, { _t: E.PH, _e: E.PH });
    items[at] = next;
    p.note = n && Object.assign({ op }, n);
    answer.entry = next;
  } else if (op === 'remove') {
    items.splice(at, 1);
    const link = invLinkOf(cur);
    if (link && txt(cur.project_id)) {
      const row = await readRow(sql, co, division, link);
      if (row && txt(row.project_id) === txt(cur.project_id) && row.timesheet_entry_id == null && !row.tombstoned) {
        p.deleteRow = { id: link, job: txt(cur.project_id), via: VIA_INV_REMOVE };
        p.rowCheckId = link;
        p.rowCheckVersion = row.version;
        rowVersion = row.version;
        if (namesPO(row.po_num)) steps.deletedPO.push(link);
        answer.deleted = [link];
      }
    }
    p.tomb = { entry: cur };
  } else if (op === 'restore') {
    const of = txt(body.of);
    if (cur) return { status: 409, body: { error: 'Refused', detail: INV_WORDS.present } };
    if (!tomb) return { status: 409, body: { error: 'Refused', detail: INV_WORDS.notBack } };
    const snap = isObj(tomb.snapshot) ? tomb.snapshot : {};
    if (tomb.via !== VIA_INV_REMOVE || snap.rid !== of) return { status: 409, body: { error: 'Refused', detail: INV_WORDS.notBack } };
    if (tomb.by !== who || txt(snap.uid) !== txt(uidOf(payload)) || !(Number(tomb.age_ms) < RECEIPT_KEEP_HOURS * 3600 * 1000)) {
      return { status: 409, body: { error: 'Refused', detail: INV_WORDS.notYours } };
    }
    if (!isObj(snap.entry)) return { status: 409, body: { error: 'Refused', detail: INV_WORDS.notBack } };
    let next = Object.assign({}, snap.entry);
    if (txt(next.project_id)) {
      const state = await jobState(sql, co, division, next.project_id);
      if (state !== 'ok') return { status: 409, body: { error: 'Refused', detail: invJobWords(state) } };
    }
    const row = isObj(snap.row) ? snap.row : null;
    if (row && row.row_id != null) {
      const rowId = txt(row.row_id);
      const t = await rowTombstoned(sql, co, division, rowId);
      if (!t || t.via !== VIA_INV_REMOVE || !isObj(t.snapshot) || t.snapshot._rid !== of) return { status: 409, body: { error: 'Refused', detail: INV_WORDS.deletedAgain } };
      const anywhere = await sql`SELECT 1 AS hit FROM daily_tracking WHERE row_id = ${rowId} LIMIT 1`;
      if (anywhere.length) return { status: 409, body: { error: 'Refused', detail: INV_WORDS.idTaken } };
      const cleared = await codeClearedSince(sql, co, division, row, t.deleted_at);
      if (cleared) return { status: 409, body: { error: 'Refused', detail: cleared === WORDS.jobCleared ? INV_WORDS.jobCleared : INV_WORDS.codeCleared } };
      p.restoreRow = { id: rowId };
      p.of = of;
      steps.swept.push(rowId);
      if (namesPO(row.po_num)) steps.rowIds.push(rowId);
      answer.row = rowOut(row);
    } else if (invLinkOf(next)) {
      // Its row was not this delete's (none on the job then): no link back.
      next.inv_row_id = null;
    }
    next = Object.assign(next, { _r: E.PH, _t: E.PH, _e: E.PH });
    items.push(next);
    const n = noteOf({}, omit(next, ['id']));
    p.note = n && Object.assign({ op }, n);
    p.lift = true;
    answer.entry = next;
  }

  p.value = JSON.stringify(E.stampLatest(INV_STORE, items));
  // The entry answered as stored: its `_l` the version written.
  if (isObj(answer.entry)) answer.entry = Object.assign({}, answer.entry, { _l: E.PH });
  p.answer = JSON.stringify(answer);
  p.steps = steps;
  return { p, answer, steps, rowVersion };
}

/**
 * PUT /api/data/<inventory key> at level 3 and admin ([key].js, in place of
 * its write, once its own checks passed): `sent` merged onto the list as
 * stored, under casBlob as a whole save, the inv_row_id link checked as a
 * ticket's (checkLinks), an out-of-date page's links kept as [key].js kept
 * them (keepLinksOfOldPage). `linksKept`: those [key].js kept before. Then
 * Turf's mirror on the version written, and the rows of kept links deleted
 * meanwhile let go of. Answers { status, body }.
 */
async function saveWholeInventory({ req, sql, payload, key, sent, linksKept = [] }) {
  const division = INV_DIVISION_OF[key];
  const co = payload.companyCode;
  const who = whoOf(payload);
  const scopedKey = `${co}:${key}`;
  const oldPage = !isCurrentPage(req, payload, division);
  const copyIds = sent.map(idOf).filter(id => id !== null);
  let last = null;
  const mutate = async (value, mctx) => {
    let stored = Array.isArray(value) ? value : [];
    stored = await renameRecords(sql, co, division, stored, 'equipment', null);
    // The PUT's empty-list check (api/data/[key].js refuseEmptyList), again
    // on the list read here (emptiesMany). ?force=1 is taken as for a ticket
    // list (forceTaken); only level 3 and admin reach this save at all, as
    // below that [key].js keeps the inventory as stored.
    const many = emptiesMany(INV_STORE, sent, stored, forceTaken(req, payload, division));
    if (many) {
      console.warn(`[data] refused empty-array PUT for ${scopedKey}: ${many} items would have been wiped`);
      return { status: 409, body: {
        error: 'Refusing to wipe data',
        detail: `Cannot replace ${many} items in "${key}" with an empty array. Pass ?force=1 to override.`,
      } };
    }
    // `_e` never comes from a copy; taken off it, and off what a tombstone
    // kept of an entry (an op's remove keeps it under `entry`, with its row).
    const copy = sent.map(e => (isObj(e) ? omit(e, ['_e']) : e));
    const tombs = new Map();
    for (const [id, t] of mctx.tombs) {
      const snap = isObj(t.snapshot) && t.via === VIA_INV_REMOVE && isObj(t.snapshot.entry) ? t.snapshot.entry : t.snapshot;
      tombs.set(id, Object.assign({}, t, { snapshot: isObj(snap) ? omit(snap, ['_e']) : snap }));
    }
    // A copy holding an entry its own login's save added dates its read no
    // later for it: it made the entry (ownAddsUnread).
    const m = E.mergeEntries(INV_STORE, stored, copy, {
      who, tier: 'full', tombs, notes: mctx.notes, horizon: mctx.horizon, base: undefined, readVersion: mctx.version, ownAddsUnread: true,
    });
    const storedById = new Map(stored.filter(isObj).map(e => [idOf(e), e]));
    let merged = m.value;
    let kept = [];
    try {
      // Two tabs adding at once: two numbers (numbersApart).
      merged = await numbersApart(merged, stored, 'inv_number', { number: nextINVNumber, gone: () => recentInvNumbers(sql, co, key) });
      merged = await checkLinks(sql, co, division, 'full', merged, storedById, 'inv_row_id', linksKept);
      if (oldPage) {
        const r = await keepLinksOfOldPage(sql, co, division, merged, stored, 'inv_row_id');
        merged = r.list;
        kept = r.kept;
      }
    } catch (err) {
      console.error('[linked-entries] linked rows unread before an inventory save:', err.message);
      return { status: 503, body: UNCHECKED };
    }
    last = { stored, merged, kept, deleted: m.deleted, tombs: m.tombs, dated: m.marker.kind !== 'none' || !copy.length };
    const answer = m.deleted.length ? { deleted: m.deleted } : {};
    const same = JSON.stringify(stable(merged)) === JSON.stringify(stable(stored));
    if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ attempt: mctx.attempt, mode: 'whole', read: mctx.version, scopedKey });
    if (same && !m.tombs.length && !m.lifts.length && !m.notes.length && !m.rejects.length && Array.isArray(value) && value.length) {
      return { write: false, answer };
    }
    return { value: merged, tombs: m.tombs, lifts: m.lifts, notes: m.notes, rejects: m.rejects, answer };
  };
  const started = Date.now();
  const out = await E.casBlob(sql, scopedKey, mutate, {
    store: INV_STORE, mode: 'whole', ids: copyIds, notes: true, who, userId: Number.isInteger(payload.userId) ? payload.userId : null,
    tier: 'full', via: 'inventory-put', division,
  });
  if (out.status !== 200) {
    if (out.status === 503 && out.body === E.UNAVAILABLE && Date.now() - started >= E.LONG_WAIT_MS) return { status: 409, body: E.BUSY };
    return { status: out.status, body: out.body };
  }
  const written = out.landed ? out.value : (last ? last.merged : []);
  await syncInventoryMirror(sql, co, key, written, out.version);
  // The rows a removed or moved entry's row leaves: tickets let go of them,
  // an order loses the delivery (takeRemovedRows, takeMovedRows).
  const afterRows = async (ids, poIds) => {
    try { await unlinkTruckingRows(sql, co, division, ids); }
    catch (err) { console.error('[linked-entries] tickets not let go of a removed inventory entry\'s row:', err.message); }
    if (poIds.length) {
      try { await require('../daily-rows').kit.syncOrders(sql, co, division, [], poIds); }
      catch (err) { console.error('[linked-entries] could not carry a removed inventory entry\'s row to its order:', err.message); }
    }
  };
  // The old cost rows of the entries it moved to another job, as an op's job
  // change takes them (takeMovedRows), before the kept links are read again.
  const rowsMoved = out.landed && out.version && last ? await takeMovedRows(sql, {
    co, division, scopedKey, field: 'inv_row_id', via: VIA_INV_JOB, who, after: afterRows,
    picks: movedPicks(INV_STORE, last.stored, written, 'inv_row_id', [...(linksKept || []), ...last.kept]),
  }) : [];
  const gone = [...new Set([...(linksKept || []), ...(last ? last.kept : [])])];
  if (gone.length) {
    try { await letGoOfGoneRows(sql, co, division, gone, unlinkInventoryRows); }
    catch (err) { console.error('[row-links] inventory PUT', key, err.message); }
  }
  // The cost rows of the entries it removed with a tombstone, as an op's
  // remove takes them; then the tickets and orders as the Daily Tracking
  // delete leaves them (takeRemovedRows).
  const rowsDeleted = out.landed && out.version && last ? await takeRemovedRows(sql, {
    payload, co, division, scopedKey, bare: key, kind: INV_KIND, store: INV_STORE, field: 'inv_row_id', via: VIA_INV_REMOVE, tombs: last.tombs, dated: last.dated,
    after: afterRows,
  }) : [];
  const body = { ok: true };
  if (last && last.deleted.length) body.deleted = last.deleted;
  const rowsGone = [...new Set([...rowsMoved, ...rowsDeleted])];
  if (rowsGone.length) body.rowsDeleted = rowsGone;
  return { status: 200, body };
}

/**
 * An inventory entry pointed back at a row an Undo of daily-row-ops.js
 * brought back, written through the store as an op (the link, `_t`, `_e`, a
 * note), so an old tab's whole save cannot cut it again; then Turf's mirror
 * on the version written. Answers as relinkTicket.
 */
async function relinkInventory(sql, { companyCode: co, division, entry, rowId, rawId, projectId, who }) {
  if (!entry || entry.id == null) return 'none';
  const key = INVENTORY_KEYS[division];
  if (!key) return 'left';
  let said = 'left';
  try {
    const out = await E.casBlob(sql, `${co}:${key}`, value => {
      if (!Array.isArray(value)) { said = 'gone'; return { write: false }; }
      const idx = value.findIndex(e => isObj(e) && e.id != null && String(e.id) === String(entry.id));
      if (idx === -1) { said = 'gone'; return { write: false }; }
      const e = value[idx];
      if (txt(e.project_id) !== txt(projectId)) { said = 'moved'; return { write: false }; }
      const link = invLinkOf(e);
      if (link === String(rowId)) { said = 'linked'; return { write: false }; }
      if (link !== null) { said = 'taken'; return { write: false }; }
      const next = value.slice();
      next[idx] = Object.assign({}, e, { inv_row_id: rawId, _t: E.PH, _e: E.PH });
      said = 'linked';
      return { value: next, notes: [{ id: String(e.id), op: 'relink', before: { inv_row_id: e.inv_row_id === undefined ? null : e.inv_row_id }, after: { inv_row_id: rawId } }] };
    }, { store: INV_STORE, mode: 'op', who: who || null, division, via: 'op' });
    if (out.status !== 200) return 'left';
    if (out.landed) await syncInventoryMirror(sql, co, key, out.value, out.version);
    return said;
  } catch (err) {
    console.error('[linked-entries] could not re-link an inventory entry', division, err.message);
    return 'left';
  }
}

// ── The sweep (api/cron/mathis-actions-sweep.js) ─────────────────────────
/** Ticket and inventory entry tombstones after 30 days (their receipts and notes are blob-entries.js's sweep's). */
async function sweepLinkedEntries(sql) {
  const gone = await sql`
    DELETE FROM record_tombstones
     WHERE kind = ANY(${[KIND, INV_KIND]}::text[]) AND deleted_at < NOW() - make_interval(days => ${TOMB_DAYS}::int)
    RETURNING 1 AS gone`;
  return { linkedTombstonesSwept: gone.length };
}

module.exports = {
  STORE, KIND, DIVISIONS, PAGE_FIELDS, OWN_FIELDS, HIDDEN_STAMPS, LIMITS, TOO_LARGE, WORDS, VIA_REMOVE, VIA_JOB, VIA_LEFTOVER,
  ticketShown, tierOf, forceSent, forceTaken, FORCE_REFUSED, queryDivisionProblem, checkFields, nextTRNumber, handlePost, saveWholeList,
  relinkTicket, sweepLinkedEntries, hooks,
  INV_STORE, INV_KIND, INVENTORY_RE, INV_PAGE_FIELDS, INV_OWN_FIELDS, INV_TOO_LARGE, INV_WORDS, VIA_INV_REMOVE, VIA_INV_JOB,
  nextINVNumber, checkInvFields, handleInventoryPost, saveWholeInventory, relinkInventory,
};
