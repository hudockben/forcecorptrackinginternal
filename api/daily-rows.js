'use strict';

const { neon }            = require('@neondatabase/serverless');
const { requireDivision, mayPriceBid, isSalesIn, levelFor, PO_JOB_DIVISIONS } = require('./lib/auth');
const poSync              = require('./lib/po-sync');
const { PROJECT_KEY_PREFIX } = require('./lib/procurement-docs');
// What a job page left open since before the current build may still do.
const { isCurrentPage, refuseOldPage, refuseOldEntry } = require('./lib/page-rev');
// A machine renamed from the equipment register: a row naming it by its old
// name (a tab loaded before the rename, an offline entry replayed) is saved
// under the new one (api/lib/equipment-rename.js).
const { renameRecords } = require('./lib/equipment-rename');
// Daily-row money below level 3 is the server's: a keeper's row is priced
// from the division's lists, its stored money kept (api/lib/daily-money.js).
const dailyMoney = require('./lib/daily-money');
// Kiewit's operator rate: in Pinetree and Mansio an entry where the employee
// ran a machine other than a pickup is stored at 75, whoever sends it.
const operatorRate = require('./lib/operator-rate');
// Below level 3 a row is sent without its money, with its "no price on file"
// flags; the sales level is sent no payroll haul's money either
// (api/lib/money-redact.js).
const { dailyRowShown, dailyNoPrice, payrollHaulShown, salesDailyRowShown, salesHaulShown, DAILY_PEOPLE_KEYS, noStore } = require('./lib/money-redact');
// An Inventory entry lets go of a Daily Tracking row deleted here
// (api/lib/inventory-links.js).
const { unlinkInventoryRows } = require('./lib/inventory-links');
const { unlinkTruckingRows } = require('./lib/row-links');
// The change feed, the field edit and the delete that can be undone: paths
// nothing sends yet (see api/lib/daily-row-ops.js).
const rowOps = require('./lib/daily-row-ops');
// A phone still on the old Daily Entry form copied a code block's quantity
// onto every crew member's row: counted once (api/lib/qty-once.js).
const qtyOnce = require('./lib/qty-once');
// Days stored before that fix: listed for level 3 and admin, each fixed by a
// person with a confirm, and undone within 24 hours (api/lib/qty-review.js).
const qtyReview = require('./lib/qty-review');
// An order a tab still deletes below level 3: its deliveries' cost rows stay
// on the job (api/lib/po-kept-rows.js).
const poKept = require('./lib/po-kept-rows');

// After job rows are written or deleted, the orders they name follow — see
// "Deliveries recorded from Daily Tracking" in api/lib/po-sync.js. A row that
// names a purchase order is a delivery on it, and the server, which reads the
// row as stored, is the one place that records it: a page holding a list a
// minute old cannot be trusted to.
//
// Never allowed to fail the row write it follows — the row is saved either
// way, and the next write or page load reconciles. Answers with the orders it
// changed, for the page that wrote the row to show at once, and the version of
// the list they are from, so the page can tell them from a newer save's.
async function syncOrders(sql, companyCode, division, rowIds, deletedIds) {
  const ids = (rowIds || []).filter(Boolean), gone = (deletedIds || []).filter(Boolean);
  if (!ids.length && !gone.length) return undefined;
  try {
    const out = await poSync.syncRowsToOrders(sql, { companyCode, division, rowIds: ids, deletedIds: gone });
    if (!out.orders || !out.orders.length) return undefined;
    return { orders: out.orders, ...(out.updatedAt ? { updatedAt: out.updatedAt } : {}) };
  } catch (err) {
    console.error('[daily-rows] could not carry the rows to their purchase orders:', err.message);
    return undefined;
  }
}

const namesPO = v => String(v == null ? '' : v).trim() !== '';

// A row a ticket's or inventory entry's delete took a few minutes ago, with
// its delivery (api/lib/linked-entries.js: an op's remove, or a whole save's
// takeRemovedRows): the job page deleting the entry sends the row's own
// delete just after its save, and finds nothing left to take off the order,
// so the answer carries the order as it stands (its PO #, as the row named
// it), for the page to show without the delivery at once. Undefined where
// there is none; never fails the delete it answers.
async function ordersOfTakenRow(sql, companyCode, division, id) {
  try {
    const [t] = await sql`
      SELECT po_number FROM record_tombstones
      WHERE company_code = ${companyCode} AND kind = 'daily_row' AND scope = ${division} AND record_id = ${String(id)}
        AND via IN ('trucking-remove', 'inventory-remove') AND COALESCE(TRIM(po_number), '') <> ''
        AND deleted_at > NOW() - INTERVAL '10 minutes'
    `;
    if (!t) return undefined;
    const num = String(t.po_number).trim().toLowerCase();
    const [blob] = await sql`
      SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM app_data WHERE key = ${poSync.blobKeyFor(companyCode, division)}
    `;
    const orders = blob && Array.isArray(blob.value)
      ? blob.value.filter(o => o && String(o.po_number == null ? '' : o.po_number).trim().toLowerCase() === num) : [];
    return orders.length ? { orders, ...(blob.at ? { updatedAt: blob.at } : {}) } : undefined;
  } catch (err) {
    if (!tombTableMissing(err)) console.error('[daily-rows] could not read the order of a row a delete took:', err.message);
    return undefined;
  }
}

// ── Deleted stays deleted ──────────────────────────────────────────────────
// Every cost row deleted, by any path, is tombstoned in the statement that
// deletes it (record_tombstones, kind daily_row, scope its division:
// "Deleted stays deleted" in api/lib/po-sync.js): here one row at a time or a
// job's or a code's rows, with its job (api/projects.js), by payroll
// (api/timesheet-entries.js removeSplitRows) and with its purchase order or
// delivery. A job page replays its own queued writes for a week, and a tab
// opened before the delete still holds the row: either would otherwise put it
// back, the job charged again for work or a delivery somebody took off.
// Answered 409 { removed }, which every job page build answers by dropping
// the row; what that write carried is kept in the reject log
// (record_tombstone_rejects, logRowRejects below). A delete of an id that
// was deleted before and came back renews its tombstone (who, how, when, and
// the row as it was this time): see ON CONFLICT in each delete below.

/** The tombstones standing among `ids` in this division: Map id → row. */
async function rowTombstones(sql, companyCode, division, ids) {
  const want = [...new Set((ids || []).map(String).filter(Boolean))];
  if (!want.length) return new Map();
  try {
    const found = await sql`
      SELECT record_id, po_number, deleted_by, deleted_at, via FROM record_tombstones
      WHERE company_code = ${companyCode} AND kind = 'daily_row' AND scope = ${division}
        AND record_id = ANY(${want})
    `;
    return new Map((Array.isArray(found) ? found : []).map(t => [String(t.record_id), t]));
  } catch (err) {
    if (tombTableMissing(err)) return new Map();
    throw err;
  }
}

/**
 * Delete, again, every row of `ids` in this division whose tombstone stands:
 * run straight after a write, it closes the moment between the check above and
 * a delete with its order committing. Never a payroll row. Answers the ids it
 * removed; never fails the write it follows.
 */
async function sweepRemoved(sql, companyCode, division, ids) {
  const want = [...new Set((ids || []).map(String).filter(id => id && !isInjectedRowId(id)))];
  if (!want.length) return new Set();
  try {
    // The tombstone of each row deleted again is dated now, in the same
    // statement: the row was back for a moment, and whoever read it then
    // learns it is gone again.
    const gone = await sql`
      WITH gone AS (
        DELETE FROM daily_tracking d
        WHERE  d.company_code = ${companyCode} AND d.division = ${division} AND d.row_id = ANY(${want})
          AND  d.timesheet_entry_id IS NULL
          AND  EXISTS (SELECT 1 FROM record_tombstones t
                       WHERE t.company_code = d.company_code AND t.kind = 'daily_row'
                         AND t.scope = d.division AND t.record_id = d.row_id)
        RETURNING d.row_id, d.division
      ), moved AS (
        UPDATE record_tombstones rt SET deleted_at = NOW()
        FROM   gone
        WHERE  rt.company_code = ${companyCode} AND rt.kind = 'daily_row'
          AND  rt.scope = gone.division AND rt.record_id = gone.row_id
        RETURNING rt.record_id
      )
      SELECT row_id FROM gone
    `;
    return new Set((Array.isArray(gone) ? gone : []).map(r => String(r.row_id)));
  } catch (err) {
    if (!tombTableMissing(err)) console.error('[daily-rows] could not sweep removed cost rows:', err.message);
    return new Set();
  }
}

/**
 * The deletes that take the row itself, by a person (one row, a job's or a
 * code's rows, the job) or by payroll taking its rows back: no order took the
 * row, so its 409 names none, whatever PO # the row carried. Any other path's
 * tombstone (an order's delete, a delivery's, a re-code, a release) is an
 * order's doing, and its words name the order.
 */
const ROW_OWN_VIAS = new Set(['daily-delete', 'daily-delete-bulk', 'job-delete', 'daily-remove',
  'payroll-unapprove', 'payroll-resplit', 'payroll-entry-delete']);
// A trucking ticket's delete or job change takes its own row (api/lib/linked-entries.js).
ROW_OWN_VIAS.add('trucking-remove');
ROW_OWN_VIAS.add('trucking-job-change');
// So does an inventory entry's (the same file).
ROW_OWN_VIAS.add('inventory-remove');
ROW_OWN_VIAS.add('inventory-job-change');
/**
 * A job's rows, or a code's, deleted whole: a marker (rowOps.CODE_KIND) that
 * an Undo of a row removed before it reads, so the row does not come back into
 * what the delete cleared. Best effort: without it an Undo is as before.
 */
async function markCleared(sql, payload, companyCode, division, recordId, snap) {
  try {
    await sql`
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
      VALUES (${companyCode}, ${rowOps.CODE_KIND}, ${division}, ${recordId}, ${division}, 'deleted',
              ${JSON.stringify(snap)}::jsonb, ${(payload && payload.username) || null}, 'daily-delete-bulk')
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
        deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by, snapshot = EXCLUDED.snapshot
    `;
  } catch (err) {
    if (!tombTableMissing(err)) console.error('[daily-rows] could not mark a bulk delete for the Undo:', err.message);
  }
}

/** The order number a tombstone's 409 names, or '' (ROW_OWN_VIAS). */
function removedWithOrder(t) {
  if (!t || ROW_OWN_VIAS.has(String(t.via || ''))) return '';
  return t.po_number ? String(t.po_number).trim() : '';
}

/**
 * The delivery a tombstoned cost row went with, where it went with one rather
 * than with its whole order: the po_line tombstone, on the same order number
 * in the same division, whose delivery named the row. Its date and invoice,
 * or null — a whole-order delete, or a row deleted here. Never fails the 409
 * it words.
 */
async function rowsDelivery(sql, companyCode, division, rowId, t) {
  const num = removedWithOrder(t);
  if (!num || rowId == null) return null;
  try {
    const hit = await sql`
      SELECT snapshot->>'date' AS date, snapshot->>'invoice_num' AS invoice_num
      FROM   record_tombstones
      WHERE  company_code = ${companyCode} AND kind = 'po_line' AND division = ${division}
        AND  po_number = ${num} AND snapshot->>'po_row_id' = ${String(rowId)}
      ORDER  BY deleted_at DESC
      LIMIT  1
    `;
    return Array.isArray(hit) && hit.length ? hit[0] : null;
  } catch (err) {
    if (!tombTableMissing(err)) console.error('[daily-rows] could not read the delivery a removed row went with:', err.message);
    return null;
  }
}

/**
 * The 409 a write of a tombstoned row gets: "removed with PO-0301" for a row
 * that went with its order, "removed with the 12/8 delivery (KC-200) on
 * PO-0301" for one that went with a delivery (`line`, rowsDelivery) — the
 * order itself is still there — and "This cost row was removed" for a row a
 * person or payroll deleted (ROW_OWN_VIAS), PO # or not.
 */
function removedAnswer(res, t, line) {
  const num = removedWithOrder(t);
  if (!num) line = null;
  const m = line ? /^\d{4}-(\d{2})-(\d{2})/.exec(String(line.date || '')) : null;
  const what = line
    ? 'the ' + (m ? Number(m[1]) + '/' + Number(m[2]) + ' ' : '') + 'delivery'
      + (line.invoice_num ? ` (${String(line.invoice_num).trim()})` : '') + ` on ${num}`
    : num;
  return res.status(409).json({
    error: what ? `This cost row was removed with ${what}` : 'This cost row was removed',
    removed: true,
    // Not a payroll un-approve's 409 (which also says removed): the job
    // pages show `error` for this one, and their payroll wording for that
    // one. ('po' from when only an order's delete left a tombstone.)
    removedWith: 'po',
  });
}

/**
 * A copy of what a request sent, before anything here changes it (a machine
 * renamed, who worked filled in from the stored row): the reject log keeps
 * that and nothing else. null where it cannot be copied.
 */
function sentCopy(v) {
  try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); }
  catch { return null; }
}

/**
 * The reject log's entry for writes of deleted rows (record_tombstone_rejects,
 * through po-sync's logRejects): what each sent, as its sender may see it.
 * Below level 3 without the money keys and the "no price on file" flags,
 * which that sender is not sent; the sales level without who worked either
 * (DAILY_PEOPLE_KEYS). After the answer is decided, never in its way:
 * nothing here throws.
 */
async function logRowRejects(sql, payload, companyCode, division, sent, via) {
  try {
    const belowL3 = !mayPriceBid(payload, division);
    const sales = isSalesIn(payload, division);
    const shown = row => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
      const out = Object.assign({}, row);
      if (belowL3) { for (const k of ROW_PRICE_KEYS) delete out[k]; delete out.noPrice; }
      if (sales) for (const k of DAILY_PEOPLE_KEYS) delete out[k];
      return out;
    };
    const rejects = (sent || []).filter(x => x && x.id != null && String(x.id) !== '').map(x => ({
      kind: 'daily_row', scope: division, division, record_id: String(x.id), answer: 'deleted',
      userId: payload && payload.userId, username: payload && payload.username, via,
      payload: shown(x.row),
    }));
    if (rejects.length) await poSync.logRejects(sql, companyCode, rejects);
  } catch (err) {
    console.error('[daily-rows] could not keep what was sent for a deleted cost row:', err && err.message);
  }
}

// Test hooks (scripts/test-daily-row-tombstones-sql.js); nothing in
// production sets them. _beforeWrite runs between the PUT's read of the
// stored row and its write.
const hooks = { _beforeWrite: null };

/**
 * A cost row an order raised is coded as its delivery's row on the order is:
 * moving the delivery between its job's sub codes, or changing the order's
 * own codes, re-codes the row in place (codesChangedFor in po-sync.js). A job
 * page writes a row whole, from its copy — and a copy that has not taken that
 * order since put the old codes back, the job charged under a sub code the
 * order no longer has it on. Answers the codes the row keeps, as stored
 * ({ cost_code, sub_code }, for the answer's codesKept), or null — the codes
 * the page sent stand. Never fails the write it guards.
 *
 *   - A page that says which delivery the row is of, and its codes as its
 *     copy of the order has them (`poJob`: { orderId, lineId, cost_code,
 *     sub_code }): where the order as stored gives that delivery other
 *     codes, that copy is behind, and the row keeps its own. A current copy's
 *     codes stand — a supervisor's re-code of the row among them.
 *   - A page that says nothing of it — a tab still running a build from
 *     before poJob, which nobody can be asked to reload, or one without the
 *     order in hand: the row keeps its codes only where (1) it is the row of
 *     one of the stored orders' deliveries, (2) it follows that delivery's
 *     row on the order (nobody has re-coded it away from the order's codes),
 *     (3) the write would change its codes, and (4) it changes something else
 *     on the row too — a quantity, a date, a note: what a stale copy sends
 *     with the edit it was opened for. A write that changes the codes alone
 *     is a re-code, and stands.
 */
const ROW_CMP_TEXT = ['field_type', 'employee', 'job_class', 'equipment', 'material', 'supplier', 'po_num'];
const ROW_CMP_NUM  = ['rate', 'labor_hours', 'equip_unit_cost', 'equip_hours', 'units_purchased', 'unit_cost', 'material_cost', 'quantity'];
const codeKey = v => String(v == null ? '' : v).trim().toLowerCase();
/**
 * Does the write `row` change anything on `stored` besides its codes? Money
 * the write does not set is no change: a money key the row leaves out, and
 * any money a keeper sends (`keep`: the server keeps or prices it).
 */
function changesMoreThanCodes(row, stored, keep) {
  if (String(dateOrToday(row.date)).slice(0, 10) !== _isoDate(stored.date)) return true;
  if (ROW_CMP_TEXT.some(k => String(row[k] == null ? '' : row[k]).trim() !== String(stored[k] == null ? '' : stored[k]).trim())) return true;
  return ROW_CMP_NUM.some(k => !(dailyMoney.MONEY_KEYS.includes(k) && (keep || !(k in row)))
    && Math.abs(parseFloatOrZero(row[k]) - parseFloatOrZero(stored[k])) > 0.00005);
}
async function staleRowCodes(sql, companyCode, division, rowId, poJob, row, keep) {
  try {
    if (!row || !(PO_JOB_DIVISIONS || []).includes(division)) return null;
    const told = poJob && typeof poJob === 'object' && !Array.isArray(poJob) && poJob.orderId != null && poJob.lineId != null;
    // The row as stored: only a row that names an order is read (the caller
    // asks for no other), and only here.
    const [stored] = await sql`
      SELECT timesheet_entry_id, po_num, cost_code, sub_code,
             date, field_type, employee, job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours,
             material, supplier, units_purchased, unit_cost, material_cost, quantity
      FROM daily_tracking
      WHERE row_id = ${rowId} AND company_code = ${companyCode} AND division = ${division}
    `;
    if (!stored || stored.timesheet_entry_id != null) return null;
    if (codeKey(row.cost_code) === codeKey(stored.cost_code) && codeKey(row.sub_code) === codeKey(stored.sub_code)) return null;
    if (!told && (!namesPO(stored.po_num) || !changesMoreThanCodes(row, stored, keep))) return null;
    const { list } = await poSync.readPOBlob(sql, poSync.blobKeyFor(companyCode, division));
    const orders = Array.isArray(list) ? list : [];
    const isRow = l => l && !poSync.isDailyLine(l) && String(l.po_row_id == null ? '' : l.po_row_id) === String(rowId);
    if (told) {
      const po = orders.find(p => p && String(p.id) === String(poJob.orderId));
      const line = po && (Array.isArray(po.lines) ? po.lines : []).find(l => l && String(l.id) === String(poJob.lineId));
      if (!isRow(line)) return null;
      const now = poSync.lineJob(po, line);
      if ((now.cost_code || '') === String(poJob.cost_code || '') && (now.sub_code || '') === String(poJob.sub_code || '')) return null;
      return { cost_code: stored.cost_code || '', sub_code: stored.sub_code || '' };
    }
    let po = null, line = null;
    for (const p of orders) {
      const l = p && Array.isArray(p.lines) ? p.lines.find(isRow) : null;
      if (l) { po = p; line = l; break; }
    }
    if (!line) return null;
    const now = poSync.lineJob(po, line);
    if (codeKey(now.cost_code) !== codeKey(stored.cost_code) || codeKey(now.sub_code) !== codeKey(stored.sub_code)) return null;
    console.warn(`[daily-rows] kept the codes of ${po.po_number || 'an order'}'s cost row ${rowId} (${stored.cost_code || ''}/${stored.sub_code || ''})`
      + ` against a whole-row write carrying ${row.cost_code || ''}/${row.sub_code || ''} from a page that did not say which delivery it is of`);
    return { cost_code: stored.cost_code || '', sub_code: stored.sub_code || '' };
  } catch (err) {
    console.error('[daily-rows] could not check a raised row\'s codes against its order:', err.message);
    return null;
  }
}

/** Missing tombstone tables (a schema not applied yet): the delete as it always was. */
function tombTableMissing(err) {
  const msg = String((err && err.message) || '');
  return Boolean(err) && (err.code === '42P01' || /relation "record_tombstone/i.test(msg));
}

// The start of a job record's key, its id to follow, for a division that
// keeps job records; null for one that keeps none. A bulk delete by code
// leaves an archived job's rows (tracker.html's archive): the job is off the
// job list with its daily entries kept, so its production rates still count
// in Cost Tracking, and deleting a sub code there deletes it from the jobs
// on the list. Read from the record, so a page from before the archive
// keeps them too.
const archivedJobKey = (companyCode, division) =>
  (PROJECT_KEY_PREFIX[division] ? `${companyCode}:${PROJECT_KEY_PREFIX[division]}` : null);

// Whether a job has a record: true too for a division that keeps no job
// records. A deleted job's is JSON null, which is none.
async function jobHasRecord(sql, companyCode, division, projectId) {
  const prefix = archivedJobKey(companyCode, division);
  if (!prefix) return true;
  const rows = await sql`
    SELECT 1 AS ok FROM app_data WHERE key = ${prefix + String(projectId)} AND jsonb_typeof(value) = 'object'
  `;
  return rows.length > 0;
}

// Falls back to today when date is missing (schema: date DATE NOT NULL)
function dateOrToday(v) {
  return (v && String(v).trim()) || new Date().toISOString().slice(0, 10);
}

function parseFloatOrNull(v) {
  if (v === '' || v === null || v === undefined) return null;
  const f = parseFloat(v);
  return isNaN(f) ? null : f;
}

// For columns declared NOT NULL DEFAULT 0 — never sends a null to the DB
function parseFloatOrZero(v) {
  if (v === '' || v === null || v === undefined) return 0;
  const f = parseFloat(v);
  return isNaN(f) ? 0 : f;
}

// Rows auto-injected by a payroll approval carry a server-minted row_id of the
// form "ts<entryId>-<stamp>-<i>-<rand>" (api/timesheet-entries.js
// insertSplitRows) alongside the timesheet_entry_id that links them back to the
// entry. Only that path may create them, and only un-approve / resplit may
// remove them.
//
// A division tab that still holds a deleted injected row in memory — the usual
// case is payroll un-approving in another tab — would otherwise put it straight
// back through POST, or through the PUT upsert below. Neither carries
// timesheet_entry_id, so the row comes back UNLINKED: no TS badge, fully
// editable, immune to the next un-approve, and double-counted the moment the
// entry is approved again. Manually-added rows are numeric ids
// (Date.now() + Math.random()), so the "ts<digits>-" prefix is unambiguous.
function isInjectedRowId(id) {
  return /^ts\d+-/.test(String(id == null ? '' : id));
}

// ── Payroll trucking (GET ?trucking=1) ─────────────────────────────────────
// A division's Trucking tab lists its own entries AND the trucking a payroll
// approval auto-inserted into a job's Daily Tracking, so the office can scan
// all of that division's trucking in one place. These rules decide which
// injected rows count as trucking.
//
// Mirrors HAUL_FIELD_TYPE_RE in api/timesheet-entries.js — the stamp payroll
// puts on a row the driver called a haul.
const HAUL_FIELD_TYPE_RE = /^haul\s*[—–-]\s/i;

// A truck by name, whoever logged it. Same rule as jsTruckColumn in
// intercompany.html: "tri-axle" spelled out, because on a turf job "tri" alone
// is a Triplex mower or a line Striper. "Pickup Truck" is a crew truck, not
// trucking, so the word "truck" is deliberately not enough.
const TRUCK_NAME_RES = [/low[\s-]?boy/i, /\btri[\s-]?axle/i];
function isTruckName(equipment) {
  const e = String(equipment == null ? '' : equipment);
  return TRUCK_NAME_RES.some(re => re.test(e));
}

// Is this daily_tracking row payroll trucking?
//
//  - only rows payroll injected (timesheet_entry_id, or the "ts<id>-" row id
//    that survives a lost link). A manual row with job class Trucking is
//    usually one this tab's own entry made, and listing it would show it twice.
//  - a haul the driver called a haul, always.
//  - never a row the approver answered "not a haul" (is_haul = false): the
//    driver was out of the truck and working the site.
//  - otherwise the truck has to be ON the row, by payroll's own test
//    (truckOnRow in api/timesheet-entries.js): named AND priced — every split
//    row starts with his truck named at 0 hours, so a named truck on his travel
//    row is not trucking — and it has to be THE truck. A Tri-Axle or Lowboy is
//    one by name. Any other unit counts only for a Trucking-class driver, and
//    only when it is the truck he named on his timesheet (truck_unit): the
//    roller he ran on site after hauling in is not, and neither is a pickup.
//
// `r.truck_unit` comes from the entry (LEFT JOIN in the query below).
function isPayrollTruckingRow(r) {
  if (!r) return false;
  if (r.timesheet_entry_id == null && !isInjectedRowId(r.row_id)) return false;
  if (HAUL_FIELD_TYPE_RE.test(String(r.field_type || '').trim())) return true;
  if (r.is_haul === false) return false;
  const unit   = String(r.equipment || '').trim();
  const priced = (parseFloat(r.equip_hours) || 0) > 0
              || (parseFloat(r.equip_total_override) || 0) > 0;
  if (!unit || !priced) return false;
  if (isTruckName(unit)) return true;
  const named = String(r.truck_unit || '').trim();
  return String(r.job_class || '').trim().toLowerCase() === 'trucking'
      && named !== '' && unit.toLowerCase() === named.toLowerCase();
}

// The same rule in SQL, so the LIMIT below counts trucking rows rather than
// candidates — a haul day is three split rows (travel, haul, travel) and only
// one is trucking. The patterns go in as parameters: a backslash written into
// the sql`` template is not the backslash Postgres would see.
const SQL_HAUL_RE  = '^\\s*haul\\s*[—–-]\\s';
const SQL_TRUCK_RE = 'low[\\s-]?boy|\\mtri[\\s-]?axle';

// Enough for years of one division's trucking; the tab pages it 20 at a time
// and says so when the newest TRUCKING_ROW_LIMIT are all it was sent.
const TRUCKING_ROW_LIMIT = 5000;

// The Neon HTTP driver returns DATE columns as JavaScript Date objects, not strings.
// String(dateObj) gives locale-dependent text like "Thu Apr 24 2025 ..." which
// <input type="date"> cannot parse.  toISOString() always gives YYYY-MM-DDTHH:mm:ss.sssZ.
function _isoDate(v) {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v);
  return s.length >= 10 ? s.slice(0, 10) : s;  // handles 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:...'
}

function dbRowToFrontend(r) {
  const row = {
    id:              r.row_id,
    _projectId:      r.project_id,
    // When non-null, this row was auto-injected from payroll approval of
    // timesheet_entries.id = this value. The division cost tracking tab
    // renders these rows with a badge and locks them — edits happen only
    // through payroll.html. NULL means a normal manually-entered row.
    timesheet_entry_id: r.timesheet_entry_id != null ? String(r.timesheet_entry_id) : null,
    date:            _isoDate(r.date),
    field_type:      r.field_type      || '',
    employee:        r.employee        || '',
    cost_code:       r.cost_code       || '',
    sub_code:        r.sub_code        || '',
    job_class:       r.job_class       || '',
    rate:            r.rate            != null ? String(r.rate)            : '',
    labor_hours:     r.labor_hours     != null ? String(r.labor_hours)     : '',
    equipment:       r.equipment       || '',
    equip_unit_cost: r.equip_unit_cost != null ? String(r.equip_unit_cost) : '',
    equip_hours:     r.equip_hours     != null ? String(r.equip_hours)     : '',
    material:        r.material        || '',
    supplier:        r.supplier        || '',
    po_num:          r.po_num          != null ? String(r.po_num)          : '',
    units_purchased: r.units_purchased != null ? String(r.units_purchased) : '',
    unit_cost:       r.unit_cost       != null ? String(r.unit_cost)       : '',
    material_cost:   r.material_cost   != null ? String(r.material_cost)   : '',
    quantity:        r.quantity        != null ? String(r.quantity)        : '',
  };
  // Optional override fields from CSV import — only include if non-null
  if (r.equip_total_override != null) row.equip_total_override = String(r.equip_total_override);
  if (r.total_cost_override  != null) row.total_cost            = String(r.total_cost_override);
  if (r.num_laborers         != null) row.num_laborers          = String(r.num_laborers);
  return row;
}

function _rowToValues(r, projectId, companyCode, division) {
  return [
    String(r.id), projectId, companyCode, division,
    dateOrToday(r.date), r.field_type || null, r.employee || null,
    r.cost_code || null, r.sub_code || null, r.job_class || null,
    parseFloatOrZero(r.rate), parseFloatOrZero(r.labor_hours),
    r.equipment || null, parseFloatOrZero(r.equip_unit_cost),
    parseFloatOrZero(r.equip_hours), r.material || null,
    r.supplier || null, r.po_num || null,
    parseFloatOrZero(r.units_purchased), parseFloatOrZero(r.unit_cost),
    parseFloatOrZero(r.material_cost), parseFloatOrZero(r.quantity),
    parseFloatOrNull(r.equip_total_override),
    parseFloatOrNull(r.total_cost),
    parseFloatOrNull(r.num_laborers)
  ];
}

const BATCH_SIZE = 50;

/** One batch's insert, built as the driver's function form, not yet sent (insertRows' transaction). */
function batchInsert(sql, projectId, companyCode, division, batch) {
  const params = [];
  const valueClauses = [];
  batch.forEach(r => {
    const v = _rowToValues(r, projectId, companyCode, division);
    const offset = params.length;
    valueClauses.push(`(${v.map((_, j) => `$${offset + j + 1}`).join(',')})`);
    params.push(...v);
  });
  return sql(`
    INSERT INTO daily_tracking (
      row_id, project_id, company_code, division,
      date, field_type, employee, cost_code, sub_code, job_class,
      rate, labor_hours, equipment, equip_unit_cost, equip_hours,
      material, supplier, po_num, units_purchased, unit_cost,
      material_cost, quantity,
      equip_total_override, total_cost_override, num_laborers
    ) VALUES ${valueClauses.join(',')}
    ON CONFLICT (row_id) DO NOTHING
  `, params);
}

async function insertRows(sql, projectId, companyCode, division, rows) {
  // More than one batch: all of them in one transaction, so a batch the
  // database refuses (a text or a number past its column) leaves none of
  // the others written, and the page that sends them all again (each alone,
  // after a refused bulk save) finds nothing half done.
  if (rows.length > BATCH_SIZE && typeof sql.transaction === 'function') {
    const batches = () => {
      const stmts = [];
      for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        stmts.push(batchInsert(sql, projectId, companyCode, division, rows.slice(i, i + BATCH_SIZE)));
      }
      return stmts;
    };
    // Two such saves at once that share rows in another order can each wait
    // on the other: Postgres ends one (40P01, a deadlock) and lets the other
    // finish. That one is sent once more, and skips the rows the other wrote.
    try { await sql.transaction(batches()); }
    catch (err) {
      if (!err || err.code !== '40P01') throw err;
      await sql.transaction(batches());
    }
    return;
  }
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    if (batch.length === 1) {
      const v = _rowToValues(batch[0], projectId, companyCode, division);
      await sql`
        INSERT INTO daily_tracking (
          row_id, project_id, company_code, division,
          date, field_type, employee, cost_code, sub_code, job_class,
          rate, labor_hours, equipment, equip_unit_cost, equip_hours,
          material, supplier, po_num, units_purchased, unit_cost,
          material_cost, quantity,
          equip_total_override, total_cost_override, num_laborers
        ) VALUES (
          ${v[0]}, ${v[1]}, ${v[2]}, ${v[3]}, ${v[4]}, ${v[5]},
          ${v[6]}, ${v[7]}, ${v[8]}, ${v[9]}, ${v[10]}, ${v[11]},
          ${v[12]}, ${v[13]}, ${v[14]}, ${v[15]}, ${v[16]}, ${v[17]},
          ${v[18]}, ${v[19]}, ${v[20]}, ${v[21]}, ${v[22]}, ${v[23]}, ${v[24]}
        )
        ON CONFLICT (row_id) DO NOTHING
      `;
    } else {
      const params = [];
      const valueClauses = [];
      batch.forEach(r => {
        const v = _rowToValues(r, projectId, companyCode, division);
        const offset = params.length;
        valueClauses.push(`(${v.map((_, j) => `$${offset + j + 1}`).join(',')})`);
        params.push(...v);
      });
      const query = `
        INSERT INTO daily_tracking (
          row_id, project_id, company_code, division,
          date, field_type, employee, cost_code, sub_code, job_class,
          rate, labor_hours, equipment, equip_unit_cost, equip_hours,
          material, supplier, po_num, units_purchased, unit_cost,
          material_cost, quantity,
          equip_total_override, total_cost_override, num_laborers
        ) VALUES ${valueClauses.join(',')}
        ON CONFLICT (row_id) DO NOTHING
      `;
      await sql(query, params);
    }
  }
}

// ── Daily-row money below level 3 ─────────────────────────────────────────
// A keeper's row (a caller below level 3 in the division, or a row that says
// its page draws no job money: dailyMoney.isKeeper) is priced here, not taken
// as sent: new rows by dailyMoney.priceNewRow, stored rows kept unless an
// input that sets a price changed (the PUT below). Admin and level 3 write as
// before, except that a money key a PUT leaves out keeps what is stored.
//
// So is a row a tab read without its money (below level 3, which is sent
// none) and wrote back, whoever sends it: an edit, a copy, a row moved out of
// its job's record, that the browser kept and sent later under a level 3 who
// signed in there. Such a row carries no price above 0, and either neither
// a rate nor a machine price, or the "no price" flags it was read with
// (noPrice, sent with no other read; an older build's tab, whose lists have
// no rates, blanks the rate of an employee picked). A level 3 is sent no
// flags, and every page's own rows carry both keys (a new row has them
// blank), so a level 3's own writes are as before, a price typed taken as
// sent; so is a row from outside the pages that leaves both keys out but
// carries a price, a material price say. Without this a copy left so would
// be stored at $0 instead of its source's money, and that employee at $0
// instead of the list's rate.

const sentKey = (row, k) => Object.prototype.hasOwnProperty.call(row, k) && row[k] !== undefined;
const pricedAbove0 = v => { const f = parseFloat(v); return Number.isFinite(f) && f > 0; };
const ROW_PRICE_KEYS = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];
/** A row written back from a read without money. */
const carriesNoPrice = row => Boolean(row) && typeof row === 'object' && !Array.isArray(row)
  && !ROW_PRICE_KEYS.some(k => sentKey(row, k) && pricedAbove0(row[k]))
  && (!['rate', 'equip_unit_cost'].some(k => sentKey(row, k))
    || (Boolean(row.noPrice) && typeof row.noPrice === 'object'));

/** Is this write a keeper's? Per row: a level 3 tab may send a row a level 1 or 2 tab left unsent. */
const keeperRow = (mayPrice, row, body) =>
  dailyMoney.isKeeper(mayPrice, row) || Boolean(body && body.costFree === true) || carriesNoPrice(row);

// ── A save that names the boxes it changed (PUT with `base`) ──────────────
// How many times a save is weighed again when the row changed between its
// read and its write (each time against the row as it is then).
const BASE_TRIES = Symbol('daily-put base tries');
const BASE_RETRIES = 3;
/**
 * A PUT of a stored row that sends `base` (api/lib/daily-row-ops.js
 * decideBase): `row` is made the row the save writes — the boxes it named
 * that it may take, the rest as stored — and what it was weighed against is
 * answered ({ stored, sent, stamp, named }). null for a save without base,
 * or a row gone since the read above: the save goes on as always. Below
 * level 3 no money is taken from base (the server prices the row, as for any
 * save of theirs); the sales level takes no one's hours or machine.
 */
async function weighBase(sql, { req, payload, companyCode, division, id, projectId, row, existingDt }) {
  const sentBase = rowOps.baseOf(req.body);
  if (!sentBase) return null;
  const stored = await rowOps.readBaseRow(sql, companyCode, division, id);
  if (!stored) return null;
  const { boxes } = sentBase;
  // A machine's name in base as the row's: by its name now, where the
  // register renamed it since the page read it.
  if (boxes.has('equipment')) {
    const names = boxes.get('equipment');
    const renamed = await renameRecords(sql, companyCode, division, names.map(v => ({ equipment: v })), 'equipment',
      projectId != null && projectId !== '' ? String(projectId) : null);
    if (Array.isArray(renamed) && renamed.length === names.length) {
      boxes.set('equipment', names.map((v, i) => (typeof v === 'string' && renamed[i] ? renamed[i].equipment : v)));
    }
  }
  // A date sent in another form than year-month-day: the day Postgres reads
  // from it, as the write stores it, so it compares as that day.
  const sentDate = row.date == null ? '' : String(row.date).trim();
  if (sentDate && !/^\d{4}-\d{2}-\d{2}/.test(sentDate)) {
    const [read] = await sql`SELECT to_char(${sentDate}::date, 'YYYY-MM-DD') AS day`.catch(() => []);
    if (read && read.day) row.date = read.day;
  }
  const keeper = keeperRow(mayPriceBid(payload, division), row, req.body);
  const sales = isSalesIn(payload, division);
  const sent = Object.assign({}, row);
  const decided = rowOps.decideBase({
    stored, sent, base: boxes, division, keeper,
    payroll: existingDt.timesheet_entry_id != null,
    allowed: k => !(keeper && dailyMoney.MONEY_KEYS.includes(k)) && !(sales && DAILY_PEOPLE_KEYS.includes(k)),
  });
  Object.assign(row, decided.merged);
  return { stored, sent, stamp: stored.version, named: decided.named };
}

// ── A number too large for a daily entry ──────────────────────────────────
// Answered 400 in the field edit's plain words (rowOps.TOO_LARGE_TEXT), with
// nothing written, never the database's 500 and its text. Every job page
// build drops a 400 from its write-ahead log (a bulk save sends its rows
// again one by one, so only the row refused is dropped), where a 500 was
// sent again and again for a week.
//   - A value past its column (NUMERIC(14,4)), or a cost the server works out
//     from one, at every level: the PUT's writes are one statement each, and
//     an overflow (22003) is caught at that statement; the POST checks every
//     value before its first batch, as Postgres rounds it (fitsColumn).
//   - Below level 3, units stored as 1,000,000 or more on a row not stored
//     yet, or changing a stored row's (rowOps.unitsHeld): a units change
//     prices the row from the stored unit cost, which the login is not sent,
//     and where the product stops fitting would give that price away. A
//     resend of the stored units is not held: the pages send the whole row,
//     and units unchanged are never multiplied. Whether they change is
//     weighed inside the write itself, against the row as it stands then
//     (the write changes nothing where they do), so a change landing between
//     this save's reads and its write (a level 3's, or the same login's other
//     save) cannot slip a units change past it, and a row deleted meanwhile
//     is answered as deleted. A row the job's record still carries, sent with
//     the record's own units, is not held either: its money is the record's
//     (dailyMoney.priceNewRow), nothing is multiplied, and the pages move
//     such rows into the table at every load (carriedAsSent).
//   - "Below level 3" is the money rules' own test (mayPriceBid): admin and
//     level 3 in Turf, Paving, Kiewit Pinetree and Kiewit Mansio. In any other
//     division nobody prices a daily row, admin included, and nobody's units
//     go past the hold there (no page writes daily rows there).
const TOO_LARGE = Symbol('too large');
// A text too long for its column (22001) the same way: 400, nothing written,
// the field named as the page names its column (rowOps.tooLongField). Each
// write is checked first over the text it writes (the same count Postgres
// makes, so whatever saves today still saves), and a 22001 that gets past it
// (a live column narrower than the schema) is answered in plain words too.
const TOO_LONG = Symbol('too long');
const overflowed = err => (err && err.code === '22003' ? TOO_LARGE
  : err && err.code === '22001' ? TOO_LONG : Promise.reject(err));
const tooLarge = res => res.status(400).json({ error: 'Invalid', detail: rowOps.TOO_LARGE_TEXT });
const tooLong = (res, hit) => res.status(400).json({ error: 'Invalid', detail: rowOps.tooLongText(hit) });
// The text each write binds: the payroll arm's three codes, and a whole row's
// (Material too, for a hidden character: it has no length limit).
const PAYROLL_TEXT = ['cost_code', 'sub_code', 'job_class'];
const ROW_TEXT = ['field_type', 'employee', 'cost_code', 'sub_code', 'job_class', 'equipment', 'material', 'supplier', 'po_num'];
/**
 * The first of `keys` in `row` its column cannot take, as its write binds it
 * (`|| null`): too long, or with a hidden character (rowOps.textRefused).
 */
const longIn = (row, keys) => {
  const bound = {};
  keys.forEach(k => { bound[k] = (row && row[k]) || null; });
  return rowOps.textRefused(bound);
};
/** Does `n` (null for none) fit a NUMERIC(14,4) column, its text rounded as Postgres rounds it? */
const fitsColumn = n => n == null || (Number.isFinite(n) && Math.abs(n) < 9999999999.99995);
// The NUMERIC(14,4) columns among _rowToValues's: rate, labour hours, machine
// price, machine hours, units, unit cost, material cost, quantity, the two
// overrides and the crew size.
const NUMERIC_VALUES = [10, 11, 13, 14, 18, 19, 20, 21, 22, 23, 24];
const rowFits = r => { const v = _rowToValues(r, null, null, null); return NUMERIC_VALUES.every(i => fitsColumn(v[i])); };
/** Is `row`, not stored yet, one its job's record carries (ctx.embedded), sent with the record's own units? */
const carriedAsSent = (ctx, row) => {
  const was = ctx && ctx.embedded ? ctx.embedded.get(String(row && row.id)) : undefined;
  return Boolean(was) && parseFloatOrZero(was.units_purchased) === parseFloatOrZero(row.units_purchased);
};

/**
 * Who worked a row its job's record still carries (ctx.embedded, read by
 * dailyMoney.readKeeperContext), where the row sent leaves a key of it out
 * (DAILY_PEOPLE_KEYS): as the record holds it. The sales level is sent such
 * a row without them (money-redact.js salesJobShown), and its page moves the
 * row out as read. Nothing for a row the record does not carry, or a key sent.
 */
function carriedPeople(row, ctx) {
  const carried = row && ctx && ctx.embedded ? ctx.embedded.get(row.id == null ? '' : String(row.id)) : null;
  const out = {};
  if (!carried || typeof carried !== 'object') return out;
  for (const k of DAILY_PEOPLE_KEYS) if (row[k] === undefined && carried[k] !== undefined) out[k] = carried[k];
  return out;
}

/**
 * New truck's rows `ids` (api/lib/trucking-keep.js isTruckRow, as stored)
 * given the rate of the trucking entry of their job that links each, read in
 * this one statement: from the stored list, else the table. A trucking save
 * that links a row as it is being added finds no row to give its rate to,
 * and the row was priced from what was read before that save landed: of the
 * two, the write landing last leaves the row at the entry's rate. Logged,
 * never fatal: the row is stored, at the rate it was priced or sent at.
 */
async function settleTruckRows(sql, companyCode, division, ids) {
  const { SQL_TRUCK_CLASS_RE: TRUCK_RE, SQL_RATE_LEAD_RE: RATE_RE } = dailyMoney;
  try {
    await sql`
      UPDATE daily_tracking d
         SET equip_unit_cost = x.rate, updated_at = NOW()
        FROM (
          SELECT DISTINCT ON (l.row_id, l.project_id) l.row_id, l.project_id, l.rate
            FROM (
              SELECT e->>'tr_row_id' AS row_id, e->>'project_id' AS project_id, 0 AS pref,
                     round(COALESCE(substring(e->>'rate' from ${RATE_RE}::text)::numeric, 0), 4) AS rate
                FROM app_data a,
                     jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) e
               WHERE a.key = ${companyCode + ':fct_trucking:' + division} AND jsonb_typeof(e) = 'object'
                 AND e->>'tr_row_id' = ANY(${ids})
              UNION ALL
              SELECT t.tr_row_id, t.project_id, 1 AS pref, round(COALESCE(t.rate, 0), 4)
                FROM trucking_entries t
               WHERE t.company_code = ${companyCode} AND t.division = ${division} AND t.tr_row_id = ANY(${ids})
            ) l
           ORDER BY l.row_id, l.project_id, l.pref
        ) x
       WHERE d.company_code = ${companyCode} AND d.division = ${division}
         AND d.row_id = x.row_id AND d.project_id = x.project_id
         AND d.timesheet_entry_id IS NULL
         AND COALESCE(d.job_class, '') ~* ${TRUCK_RE}::text
         AND COALESCE(d.labor_hours, 0) = 0
         AND abs(x.rate) < 10000000000
         AND d.equip_unit_cost IS DISTINCT FROM x.rate
    `;
  } catch (err) {
    console.error('[daily-rows] a truck\'s row not given its entry\'s rate:', err.message);
  }
}

/**
 * The "no price on file" flags of rows a keeper's write just stored, as they
 * stand now ({ <row id>: { labor, equip, material } }, dailyNoPrice): the
 * answer to that write carries them, and the page below level 3, which is
 * sent no row's money, marks the rows by them at once (a GET sends each row
 * its own). Read after the write, never in its way: undefined when there is
 * nothing to say, or the read fails (logged; the next read of the rows says).
 */
async function noPriceOf(sql, companyCode, division, ids) {
  const want = [...new Set((ids || []).map(String).filter(Boolean))];
  if (!want.length) return undefined;
  try {
    const rows = await sql`
      SELECT row_id, field_type, rate, labor_hours, equip_unit_cost, equip_hours, equip_total_override,
             units_purchased, unit_cost, material_cost, total_cost_override
      FROM daily_tracking
      WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${want})
    `;
    const out = {};
    for (const r of Array.isArray(rows) ? rows : []) out[String(r.row_id)] = dailyNoPrice(dbRowToFrontend(r));
    return Object.keys(out).length ? out : undefined;
  } catch (err) {
    console.error('[daily-rows] could not read back which rows have no price on file:', err.message);
    return undefined;
  }
}

/**
 * What a keeper's row is priced from could not be read: nothing is saved,
 * rather than a row priced from nothing (stored as $0). A 503, which every
 * job page build keeps in its write-ahead log and sends again.
 */
function refusePriceRead(res, err) {
  console.error('[daily-rows] could not read the lists a row is priced from; refused:', err && err.message);
  return res.status(503).json({
    error: 'Unavailable',
    detail: 'The server could not read the prices this entry is worked out from, so nothing was saved. Try again in a moment.',
  });
}

// What api/lib/daily-row-ops.js uses of this file's own helpers.
const OPS_KIT = Object.freeze({ dbRowToFrontend, syncOrders, ordersOfTakenRow, sweepRemoved, noPriceOf, namesPO, isInjectedRowId, refusePriceRead });

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const guard = await requireDivision(req, res);
  if (!guard) return;
  const { payload, division } = guard;
  // A save in a division no daily entry is kept in (rowOps.DAILY_DIVISIONS:
  // Quarry, a driver's, Payroll...), at every level: a plain 400 before
  // anything is read or written, which every job page build drops as a save
  // that failed, not sent again, the other rows kept. Reading and deleting
  // are as they were.
  if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')
      && !rowOps.DAILY_DIVISIONS.includes(division)) {
    return res.status(400).json({ error: 'Invalid', detail: rowOps.NO_DAILY_TEXT });
  }
  const companyCode = payload.companyCode;
  const sql = neon(process.env.DATABASE_URL);
  const opsCtx = () => ({ req, res, sql, payload, division, companyCode, kit: OPS_KIT });

  try {
    // ── GET — fetch rows ───────────────────────────────────────────────────
    if (req.method === 'GET') {
      // The rows changed and deleted since a version (daily-row-ops.js).
      if (req.query.changedSince !== undefined) return await rowOps.readFeed(opsCtx());
      // The phone days that may be counted more than once (qty-review.js).
      if (req.query.qtyReview !== undefined) return await qtyReview.list(opsCtx());
      const { projectId, since, limit: qLimit, offset: qOffset, trucking } = req.query;
      const limitVal  = Math.min(Math.max(parseInt(qLimit)  || 10000, 1), 50000);
      const offsetVal = Math.max(parseInt(qOffset) || 0, 0);
      // Below level 3 in the division (level 1, level 2 and sales:
      // mayPriceBid, which asks for access to the division first) the rows
      // come without their money keys (rate, the machine's price, a
      // material's unit cost and cost, the import totals), each with its "no
      // price on file" flags (noPrice, api/lib/money-redact.js), and the
      // answer says `moneyHidden`. A save of such a row keeps the stored money
      // (PUT: a keeper's money is the server's, and a money key a row does
      // not carry is kept). The Trucking tab's payroll hauls keep the truck's
      // price and total for level 1 and 2, who see trucking money; the sales
      // level follows its jobs, not what they cost, and is sent none of it.
      // Nor who worked on them: a row comes to the sales level without its
      // employee, job class, hours, machine and crew size (salesDailyRowShown),
      // and a payroll haul with its driver, truck and hours, as the Trucking
      // tab lists its own entries, but no job class, labour hours or crew size
      // (salesHaulShown). A save of a row read so keeps them (PUT, below).
      // What is sent depends on who asks, so the browser keeps no copy.
      noStore(res);
      const belowL3 = !mayPriceBid(payload, division);
      const sales = isSalesIn(payload, division);
      const sendRows = (rows, hasMore, hauls) => {
        if (!belowL3 && !sales) return res.json({ rows, hasMore });
        const shown = hauls ? (sales ? salesHaulShown : payrollHaulShown) : (sales ? salesDailyRowShown : dailyRowShown);
        return res.json({ rows: rows.map(shown), hasMore, moneyHidden: true });
      };

      // Payroll trucking for the division's Trucking tab — see
      // isPayrollTruckingRow, which the WHERE clause restates and which still
      // runs on what comes back.
      if (trucking === '1' || trucking === 'true') {
        const found = await sql`
          SELECT dt.row_id, dt.project_id, dt.date, dt.field_type, dt.employee,
                 dt.cost_code, dt.sub_code, dt.job_class, dt.rate, dt.labor_hours,
                 dt.equipment, dt.equip_unit_cost, dt.equip_hours, dt.material,
                 dt.supplier, dt.po_num, dt.units_purchased, dt.unit_cost,
                 dt.material_cost, dt.quantity, dt.equip_total_override,
                 dt.total_cost_override, dt.num_laborers, dt.timesheet_entry_id,
                 dt.is_haul, te.truck_unit
          FROM daily_tracking dt
          LEFT JOIN timesheet_entries te
                 ON te.id = dt.timesheet_entry_id AND te.company_code = dt.company_code
          WHERE dt.company_code = ${companyCode} AND dt.division = ${division}
            AND (dt.timesheet_entry_id IS NOT NULL OR dt.row_id LIKE 'ts%')
            AND (
              COALESCE(dt.field_type, '') ~* ${SQL_HAUL_RE}
              OR (
                dt.is_haul IS DISTINCT FROM FALSE
                AND TRIM(COALESCE(dt.equipment, '')) <> ''
                AND (COALESCE(dt.equip_hours, 0) > 0 OR COALESCE(dt.equip_total_override, 0) > 0)
                AND (
                  dt.equipment ~* ${SQL_TRUCK_RE}
                  OR (LOWER(TRIM(COALESCE(dt.job_class, ''))) = 'trucking'
                      AND TRIM(COALESCE(te.truck_unit, '')) <> ''
                      AND LOWER(TRIM(dt.equipment)) = LOWER(TRIM(te.truck_unit)))
                )
              )
            )
          ORDER BY dt.date DESC NULLS LAST, dt.created_at DESC
          LIMIT ${TRUCKING_ROW_LIMIT}
        `;
        return sendRows(found.filter(isPayrollTruckingRow).map(dbRowToFrontend), found.length === TRUCKING_ROW_LIMIT, true);
      }

      // The same read with each row's version and the time of the read.
      if (req.query.asOf === '1' || req.query.asOf === 'true') {
        return await rowOps.readRowsAsOf(opsCtx(), { projectId, since, limitVal, offsetVal });
      }

      let rows;
      if (projectId && since) {
        rows = await sql`
          SELECT row_id, project_id, date, field_type, employee, cost_code, sub_code,
                 job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours,
                 material, supplier, po_num, units_purchased, unit_cost, material_cost,
                 quantity, equip_total_override, total_cost_override, num_laborers,
                 timesheet_entry_id
          FROM daily_tracking
          WHERE company_code = ${companyCode} AND division = ${division}
            AND project_id = ${projectId} AND date >= ${since}
          ORDER BY date ASC NULLS LAST, created_at ASC
          LIMIT ${limitVal} OFFSET ${offsetVal}
        `;
      } else if (projectId) {
        rows = await sql`
          SELECT row_id, project_id, date, field_type, employee, cost_code, sub_code,
                 job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours,
                 material, supplier, po_num, units_purchased, unit_cost, material_cost,
                 quantity, equip_total_override, total_cost_override, num_laborers,
                 timesheet_entry_id
          FROM daily_tracking
          WHERE company_code = ${companyCode} AND division = ${division}
            AND project_id = ${projectId}
          ORDER BY date ASC NULLS LAST, created_at ASC
          LIMIT ${limitVal} OFFSET ${offsetVal}
        `;
      } else if (since) {
        rows = await sql`
          SELECT row_id, project_id, date, field_type, employee, cost_code, sub_code,
                 job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours,
                 material, supplier, po_num, units_purchased, unit_cost, material_cost,
                 quantity, equip_total_override, total_cost_override, num_laborers,
                 timesheet_entry_id
          FROM daily_tracking
          WHERE company_code = ${companyCode} AND division = ${division}
            AND date >= ${since}
          ORDER BY project_id, date ASC NULLS LAST, created_at ASC
          LIMIT ${limitVal} OFFSET ${offsetVal}
        `;
      } else {
        rows = await sql`
          SELECT row_id, project_id, date, field_type, employee, cost_code, sub_code,
                 job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours,
                 material, supplier, po_num, units_purchased, unit_cost, material_cost,
                 quantity, equip_total_override, total_cost_override, num_laborers,
                 timesheet_entry_id
          FROM daily_tracking
          WHERE company_code = ${companyCode} AND division = ${division}
          ORDER BY project_id, date ASC NULLS LAST, created_at ASC
          LIMIT ${limitVal} OFFSET ${offsetVal}
        `;
      }
      return sendRows(rows.map(dbRowToFrontend), rows.length === limitVal);
    }

    // ── POST — insert one or many rows ────────────────────────────────────
    if (req.method === 'POST') {
      // A phone day fixed from the review list, and its Undo (qty-review.js).
      if (req.query.action === qtyReview.OP_FIX || req.query.action === qtyReview.OP_UNDO) return await qtyReview.action(opsCtx());
      // A delete with what goes with it, and its Undo (daily-row-ops.js).
      if (req.query.action !== undefined) return await rowOps.postAction(opsCtx());
      const { projectId, row, rows } = req.body;
      if (!projectId) return res.status(400).json({ error: 'projectId is required' });

      const toInsert = rows || (row ? [row] : []);
      if (!toInsert.length) return res.status(400).json({ error: 'row or rows required' });
      // Each row as it was sent, by id, for the reject log (a row skipped
      // below as deleted): before a machine's rename or anything else here.
      const sentById = new Map();
      for (const r of toInsert) {
        if (r && r.id != null && !sentById.has(String(r.id))) sentById.set(String(r.id), sentCopy(r));
      }

      // Not from a job page that is out of date (api/lib/page-rev.js), for a
      // job with no record. A job made on such a page is refused, and the
      // page goes on showing it: its entries were stored under a job no page
      // lists once reloaded. Told now that they are not saved (404: see
      // refuseOldEntry). To a job that has its record it adds as before.
      if (!isCurrentPage(req, payload, division) && !(await jobHasRecord(sql, companyCode, division, projectId))) {
        return refuseOldEntry(res, req, payload, `a daily entry for job ${projectId}, which has no record`);
      }

      // Payroll owns injected rows — see isInjectedRowId. Skip rather than
      // reject so a legitimate batch (CSV import, offline WAL replay) still
      // lands the rows it is allowed to write.
      const named   = await renameRecords(sql, companyCode, division,
        toInsert.filter(r => r && !isInjectedRowId(r.id)), 'equipment', String(projectId));
      const injected = toInsert.length - named.length;
      if (injected) {
        console.warn(`[daily-rows] refused ${injected} payroll-injected row(s) on POST — approve/un-approve owns these`);
      }
      // ...nor a cost row that was deleted (its tombstone stands): skipped the
      // same way, so the rest of a replayed batch still lands.
      const tombs = await rowTombstones(sql, companyCode, division, named.map(r => r && r.id));
      let clean = named.filter(r => !(r && r.id != null && tombs.has(String(r.id))));
      const removedIds = named.filter(r => r && r.id != null && tombs.has(String(r.id))).map(r => String(r.id));
      if (removedIds.length) {
        console.warn(`[daily-rows] skipped ${removedIds.length} deleted cost row(s) on POST`);
      }
      // A save from a phone still on the old Daily Entry form, which put a
      // code block's quantity on every crew member's row: the quantity stays
      // on the block's first row, the others get 0, and the answer says so.
      // Only that form's save, exactly (api/lib/qty-once.js); never one that
      // says qtyOnce (the form as it is now), nor any other writer's.
      const qtyFix = await qtyOnce.plan(sql, { companyCode, division, projectId, body: req.body, landing: clean });
      if (qtyFix && qtyFix.zeroed.length) {
        clean = qtyFix.rows;
        console.warn(`[daily-rows] an older phone form's entry for job ${projectId}: its quantity kept on row ${qtyFix.keptOn.join(', ') || '(stored)'}, set to 0 on ${qtyFix.zeroed.length} other row(s) (${qtyFix.zeroed.join(', ')})`);
      }
      // A keeper's rows: their money is the server's (dailyMoney.priceNewRow).
      let toWrite = clean;
      const mayPrice = mayPriceBid(payload, division);
      const keepers = clean.filter(r => keeperRow(mayPrice, r, req.body));
      let ctx = null;
      if (keepers.length) {
        try {
          ctx = await dailyMoney.readKeeperContext(sql, { companyCode, division, projectId: String(projectId), rows: keepers, newRows: true });
        } catch (err) { return refusePriceRead(res, err); }
        // A row moved out of its job's record as the sales level read it:
        // who worked, from the record (carriedPeople).
        keepers.forEach(r => Object.assign(r, carriedPeople(r, ctx)));
        const kept = new Set(keepers);
        toWrite = clean.map(r => (kept.has(r) ? Object.assign({}, r, dailyMoney.priceNewRow(r, ctx)) : r));
      }
      // Kiewit's operator rate (api/lib/operator-rate.js): an entry with
      // labour hours where the employee ran a machine other than a pickup is
      // stored at 75, as sent from a tab of any age, a copy or an import.
      toWrite = toWrite.map(r => {
        const op = operatorRate.rateFor(r, division);
        return op != null && parseFloatOrZero(r.rate) !== op ? Object.assign({}, r, { rate: op }) : r;
      });
      // A number too large for a daily entry (above): the whole request 400,
      // before anything is written. Every value, as Postgres rounds it; below
      // level 3 a new row's units of 1,000,000 or more. Not a row already
      // stored, under any company (the insert adds nothing for it: its row id
      // is taken), nor one its job's record carries with those units (its
      // money is the record's: carriedAsSent).
      if (!toWrite.every(rowFits)) return tooLarge(res);
      if (!mayPrice) {
        const big = toWrite.filter(r => rowOps.unitsHeld(parseFloatOrZero(r.units_purchased)) && !carriedAsSent(ctx, r))
          .map(r => String(r.id));
        if (big.length) {
          const have = new Set((await sql`
            SELECT row_id FROM daily_tracking WHERE row_id = ANY(${big})
          `).map(s => String(s.row_id)));
          if (big.some(rid => !have.has(rid))) return tooLarge(res);
        }
      }
      // A text too long for its column (above): the whole request 400, before
      // anything is written, the first row as sent with one named.
      const longRow = toWrite.map(r => longIn(r, ROW_TEXT)).find(Boolean);
      if (longRow) return tooLong(res, longRow);
      const inserted = toWrite.length ? await insertRows(sql, projectId, companyCode, division, toWrite).catch(overflowed) : null;
      if (inserted === TOO_LARGE) return tooLarge(res);
      if (inserted === TOO_LONG) return tooLong(res, toWrite.map(r => longIn(r, ROW_TEXT)).find(Boolean));
      // A keeper's truck's row takes its entry's rate, read again now the
      // row is in: a trucking save linking it may have landed after the read
      // above, and found no row to give its rate to (settleTruckRows). So
      // does anyone's truck's row sent with its price 0 or blank: the row a
      // tab sent no trucking rates (the sales level) adds for a job picked on
      // an entry, sent again from the write-ahead log under another login.
      const followers = clean.filter(r => r && dailyMoney.isTruckRow(r)
        && (keepers.includes(r) || parseFloatOrZero(r.equip_unit_cost) === 0)).map(r => String(r.id));
      if (followers.length) await settleTruckRows(sql, companyCode, division, followers);
      // A row deleted with its order between the check above and the insert
      // is deleted again (sweepTombstonedRows), and counted as skipped.
      const swept = clean.length ? await sweepRemoved(sql, companyCode, division, clean.map(r => String(r.id))) : new Set();
      const landed = swept.size ? clean.filter(r => !swept.has(String(r.id))) : clean;
      swept.forEach(id => removedIds.push(id));
      // The old form's save and a row of it sent alone, handled at once, may
      // each have kept the block's quantity: looked at again now the rows are
      // in, it stays on the earliest row alone (api/lib/qty-once.js settle).
      let qtyAnswer = qtyFix && qtyFix.zeroed.length ? { keptOn: qtyFix.keptOn, zeroed: qtyFix.zeroed } : null;
      const settled = qtyFix ? await qtyOnce.settle(sql, { companyCode, division, projectId, fix: qtyFix }) : [];
      if (settled.length) {
        console.warn(`[daily-rows] an older phone form's entry for job ${projectId} landed twice at once: its quantity set to 0 on ${settled.length} more row(s) (${settled.join(', ')})`);
        const mine = new Set(landed.map(r => String(r && r.id)));
        const ownSettled = settled.filter(id => mine.has(id));
        if (ownSettled.length) {
          const base = qtyAnswer || { keptOn: qtyFix.keptOn, zeroed: [] };
          qtyAnswer = { keptOn: base.keptOn.filter(id => !ownSettled.includes(id)),
            zeroed: base.zeroed.concat(ownSettled.filter(id => !base.zeroed.includes(id))) };
        }
      }
      const skipped = toInsert.length - landed.length;
      // An imported or copied row that names one of its job's orders is a
      // delivery on it from the moment it lands.
      const po = await syncOrders(sql, companyCode, division,
        landed.filter(r => namesPO(r.po_num)).map(r => String(r.id)));
      // A keeper's rows are priced here: which of them have no price on file.
      const noPrice = await noPriceOf(sql, companyCode, division,
        landed.filter(r => keepers.includes(r)).map(r => String(r.id)));
      // What was sent for each deleted row is kept (the reject log).
      if (removedIds.length) {
        await logRowRejects(sql, payload, companyCode, division,
          [...new Set(removedIds)].map(rid => ({ id: rid, row: sentById.get(rid) })), 'daily-post');
      }
      return res.json({ ok: true, inserted: landed.length, skipped,
        ...(removedIds.length ? { removedIds } : {}), ...(po ? { po } : {}), ...(noPrice ? { noPrice } : {}),
        ...(qtyAnswer ? { qtyCorrected: qtyAnswer } : {}) });
    }

    // ── PUT — upsert a single row (insert if missing, update if exists) ──────
    if (req.method === 'PUT') {
      const { id } = req.query;
      if (!id) return res.status(400).json({ error: 'id query param required' });

      const { projectId } = req.body;
      if (!req.body.row) return res.status(400).json({ error: 'row required in body' });
      // The row as it was sent, for the reject log: before a machine's rename
      // and before who worked is filled in from the stored row (below).
      const sentRow = sentCopy(req.body.row);
      const [row] = await renameRecords(sql, companyCode, division, [req.body.row], 'equipment',
        projectId != null && projectId !== '' ? String(projectId) : null);

      // Auto-injected rows (linked to a timesheet_entry_id) are partially
      // editable from the division cost tracking tab — supervisors may
      // re-categorize them (cost_code, sub_code, job_class, quantity) but
      // the labor-truth fields (date, employee, hours, equipment, rate,
      // material/PO columns) are locked because they came from payroll's
      // approval. Hours-affecting changes still must go through
      // payroll.html (resplit).
      const [existingDt] = await sql`
        SELECT timesheet_entry_id, po_num FROM daily_tracking
        WHERE row_id = ${id} AND company_code = ${companyCode} AND division = ${division}
      `;
      // A save that names the boxes it changed (`base`: api/lib/daily-row-ops.js
      // decideBase) changes only those of a stored row, where each still holds
      // what the page read or already holds what is sent, linked boxes
      // together; the rest of the row stays as stored. Written only if the row
      // is still as read (its version, `stamp`), else weighed again. Answered
      // 200 with what was not written (`skipped`) and the row as stored, never
      // 409 for a box changed meanwhile. No base (every page build in use) or
      // a row not stored yet: all of this is skipped and the save is as always.
      const based = existingDt ? await weighBase(sql, { req, payload, companyCode, division, id, projectId, row, existingDt }) : null;
      const stamp = based ? based.stamp : null;
      const basedShown = rowOps.shownFor(payload, division);
      // The save's answer, from the row as stored now: the boxes it named that
      // do not hold what it sent (`skipped`; on a row payroll approved, also
      // a box payroll keeps), and the row as its caller sees it, with its
      // version.
      const basedAnswer = (now, extra = {}) => res.json(Object.assign({ ok: true }, extra, {
        skipped: now ? based.named.filter(k => !rowOps.sameAsStored(now, based.sent, k)) : based.named.slice(),
        row: now ? basedShown(dbRowToFrontend(now)) : null,
        version: now ? now.version : null,
      }));
      // Nothing written where the write expected to change the row: deleted
      // since (the removed answer where it was, as any save), units held below
      // level 3 (today's 400), else changed since: weighed again, three times
      // at most, then answered with the row as stored and nothing written.
      const basedMissed = async (extra = {}, held = false) => {
        const now = await rowOps.readBaseRow(sql, companyCode, division, id);
        if (!now) {
          const t = (await rowTombstones(sql, companyCode, division, [id])).get(String(id));
          if (t) {
            const line = await rowsDelivery(sql, companyCode, division, id, t);
            await logRowRejects(sql, payload, companyCode, division, [{ id, row: sentRow }], 'daily-put');
            return removedAnswer(res, t, line);
          }
          return basedAnswer(null, extra);
        }
        if (held && now.version === stamp) return tooLarge(res);
        const tries = req[BASE_TRIES] || 0;
        if (tries < BASE_RETRIES) {
          req[BASE_TRIES] = tries + 1;
          req.body = Object.assign({}, req.body, { row: sentCopy(sentRow) });
          return module.exports(req, res);
        }
        return basedAnswer(now, extra);
      };
      // Who worked and with what (DAILY_PEOPLE_KEYS), where the row sent
      // leaves a key out: kept as stored, whoever sends it. The sales level is
      // sent rows without them (GET above), and its Trucking tab saves a row
      // an entry links whole, as read (tracker.html _syncTRRowField); a write
      // it could not send goes again from the browser's write-ahead log under
      // whoever signs in there next. Sent blank, a key is blank: every page
      // sends each of them with every row it was sent them on.
      // (The crew size is not written here.)
      const peopleLeftOut = DAILY_PEOPLE_KEYS.filter(k => k !== 'num_laborers' && row[k] === undefined);
      if (existingDt && peopleLeftOut.length) {
        const [was] = await sql`
          SELECT employee, job_class, labor_hours, equipment, equip_hours FROM daily_tracking
          WHERE row_id = ${id} AND company_code = ${companyCode} AND division = ${division}
        `;
        if (was) peopleLeftOut.forEach(k => { row[k] = was[k] == null ? '' : String(was[k]); });
      }
      if (existingDt && existingDt.timesheet_entry_id != null) {
        // Targeted update — only the whitelisted categorization fields are
        // applied. Other fields in the body are silently ignored even if
        // the client sends them, so a tampered request can't overwrite
        // payroll-approved data. A code too long for its column: 400.
        const longCode = longIn(row, PAYROLL_TEXT);
        if (longCode) return tooLong(res, longCode);
        // A save naming its boxes that changes none of the four: nothing written.
        if (based && !rowOps.baseDiffers(based.stored, row, rowOps.PAYROLL_FIELDS)) return basedAnswer(based.stored, { partial: true });
        const partial = await sql`
          UPDATE daily_tracking SET
            cost_code  = ${row.cost_code || null},
            sub_code   = ${row.sub_code  || null},
            job_class  = ${row.job_class || null},
            quantity   = ${parseFloatOrZero(row.quantity)},
            updated_at = CASE WHEN ${stamp}::timestamptz IS NULL THEN NOW()
                              ELSE GREATEST(clock_timestamp(), updated_at + interval '1 microsecond') END
          WHERE row_id = ${id} AND company_code = ${companyCode}
            AND division = ${division}
            AND timesheet_entry_id IS NOT NULL
            AND (${stamp}::timestamptz IS NULL OR updated_at = ${stamp}::timestamptz)
          RETURNING row_id
        `.catch(overflowed);
        if (partial === TOO_LARGE) return tooLarge(res);
        if (partial === TOO_LONG) return tooLong(res, longIn(row, PAYROLL_TEXT));
        if (based) {
          if (!(Array.isArray(partial) && partial.length)) return basedMissed({ partial: true });
          return basedAnswer(await rowOps.readBaseRow(sql, companyCode, division, id), { partial: true });
        }
        return res.json({ ok: true, partial: true });
      }

      // No such row, and the id belongs to payroll: an un-approve deleted it
      // while this tab still held it in memory. The upsert below would put it
      // back WITHOUT its timesheet_entry_id, so the un-approved labor would
      // reappear in cost tracking as an unlinked row nobody can un-approve
      // again. Refuse, and tell the client the row is gone so it drops its copy
      // instead of retrying the write forever.
      if (!existingDt && isInjectedRowId(id)) {
        return res.status(409).json({
          error: 'This row was removed when its timesheet entry was un-approved in payroll, so it can no longer be edited here.',
          removed: true,
        });
      }

      // Nor a cost row deleted since this tab read it (see "Deleted stays
      // deleted" above): 409, the row dropped, what was sent kept.
      if (!existingDt) {
        const t = (await rowTombstones(sql, companyCode, division, [id])).get(String(id));
        if (t) {
          const line = await rowsDelivery(sql, companyCode, division, id, t);
          await logRowRejects(sql, payload, companyCode, division, [{ id, row: sentRow }], 'daily-put');
          return removedAnswer(res, t, line);
        }
      }

      // Nor is a row added here for a job with no record, by a page that is
      // out of date (see POST). A row that is there it still changes.
      if (projectId && !existingDt && !isCurrentPage(req, payload, division) && !(await jobHasRecord(sql, companyCode, division, projectId))) {
        return refuseOldEntry(res, req, payload, `a daily entry for job ${projectId}, which has no record`);
      }

      // Below level 3, units of 1,000,000 or more ("A number too large for a
      // daily entry" above): 400, nothing written, for a row not stored yet
      // (below, once its job's record is read: one the record carries with
      // these units is not held), and for a change of a stored row's units,
      // which the write itself weighs (it changes nothing then). After the
      // three refusals above, which keep their answers.
      const heldUnits = !mayPriceBid(payload, division) && rowOps.unitsHeld(parseFloatOrZero(row.units_purchased));

      // Below level 3 the money is the server's (dailyMoney): a keeper's row
      // keeps what is stored, or is priced where an input that sets a price
      // changed; a row not stored yet is priced as a new one.
      const keep = keeperRow(mayPriceBid(payload, division), row, req.body);

      // A row an order raised, written whole from a copy of the order that
      // missed a re-code of its delivery (staleRowCodes): the codes it
      // carries are that copy's, and the row keeps its own.
      const codesKept = existingDt && existingDt.timesheet_entry_id == null && namesPO(existingDt.po_num)
        ? await staleRowCodes(sql, companyCode, division, id, req.body.poJob, row, keep) : null;
      if (codesKept) {
        row.cost_code = codesKept.cost_code;
        row.sub_code  = codesKept.sub_code;
      }

      // The money each branch below writes. As sent for admin and level 3
      // (a key the row leaves out keeps what is stored, `has`); for a keeper
      // the new row's prices (`fresh`, stored only by an insert) and what a
      // change may re-price the stored row to (`cand`).
      const has = k => Object.prototype.hasOwnProperty.call(row, k) && row[k] !== undefined;
      let fresh = {
        rate: parseFloatOrZero(row.rate), equip_unit_cost: parseFloatOrZero(row.equip_unit_cost),
        unit_cost: parseFloatOrZero(row.unit_cost), material_cost: parseFloatOrZero(row.material_cost),
        equip_total_override: null, total_cost: null,
      };
      let cand = { candRate: null, empOnList: false, eqOnList: false, eqPrice: 0 };
      let carriedRow = false;
      if (keep) {
        try {
          // The job a stored row is stored under (the write does not move it),
          // else the one sent.
          let job = projectId != null && projectId !== '' ? String(projectId) : '';
          if (existingDt) {
            const [at] = await sql`
              SELECT project_id FROM daily_tracking
              WHERE row_id = ${id} AND company_code = ${companyCode} AND division = ${division}
            `;
            if (at && at.project_id != null) job = String(at.project_id);
          }
          const asNew = Object.assign({}, row, { id });
          const ctx = await dailyMoney.readKeeperContext(sql, { companyCode, division, projectId: job, rows: [asNew], newRows: !existingDt });
          // A row not stored yet, moved out of its job's record as the sales
          // level read it: who worked, from the record (carriedPeople).
          if (!existingDt) { const carried = carriedPeople(asNew, ctx); Object.assign(row, carried); Object.assign(asNew, carried); }
          fresh = dailyMoney.priceNewRow(asNew, ctx);
          cand = dailyMoney.putCandidates(row, ctx);
          carriedRow = !existingDt && carriedAsSent(ctx, asNew);
        } catch (err) { return refusePriceRead(res, err); }
      }
      if (heldUnits && !existingDt && !carriedRow) return tooLarge(res);
      // A text too long for its column, over the row as the write below
      // binds it (a machine renamed, who worked filled in, codes kept): 400,
      // nothing written. After every refusal above, which keep their answers.
      const longText = longIn(row, ROW_TEXT);
      if (longText) return tooLong(res, longText);
      const truckKey = `${companyCode}:fct_trucking:${division}`;
      const { SQL_HAUL_RE: HAUL_RE, SQL_TRAVEL_RE: TRAVEL_RE, SQL_TRUCK_CLASS_RE: TRUCK_RE, SQL_RATE_LEAD_RE: RATE_RE } = dailyMoney;
      // A truck's own row (job class Trucking, no labour hours) that an entry
      // of its job links (tr_row_id) is a truck's row: its machine price is
      // the entry's rate. Each write below reads that link itself (`link`:
      // the entries naming this row, from the stored list, else the table, by
      // job), so of this write and a trucking save racing it, whichever lands
      // last leaves the row at the entry's rate. A keeper's write of such a
      // row takes that rate whatever it sent; a row an entry names that is
      // not a truck's own is priced as any other.
      // So does anyone's write that sends the row's price as 0 or blank: a
      // tab that is sent no trucking rates (the sales level) sends a linked
      // row's price as 0 on an hours edit, and a write it could not send is
      // sent again later from the browser's write-ahead log, under whoever
      // signs in there next — a level 3 too.
      const sentNoPrice = parseFloatOrZero(row.equip_unit_cost) === 0;
      const followsEntry = keep || (has('equip_unit_cost') && sentNoPrice);
      const sentTruck = dailyMoney.isTruckRow(row);
      // Kiewit's operator rate (api/lib/operator-rate.js), on the row as this
      // write leaves it: an entry with labour hours where the employee ran a
      // machine other than a pickup is stored at 75, whoever sends it. A
      // keeper's stored rate also follows a row that stops (or starts) being
      // an operator's, the machine cleared or a pickup picked, as it follows a
      // change of the employee, a haul or travel: the rate the list gives it.
      const opRate = operatorRate.rateFor(row, division);
      const opDiv  = operatorRate.appliesTo(division);
      const opNow  = opDiv && operatorRate.isOperatorRow(row);
      const { SQL_PICKUP_RE: OP_PICKUP_RE, SQL_TRAVEL_WORD_RE: OP_TRAVEL_RE, SQL_HAUL_RE: OP_HAUL_RE } = operatorRate;
      const NONBLANK = '\\S';

      // A save naming its boxes that changes nothing (every box it named kept,
      // or already as sent): nothing written, the row's version left as it is.
      if (based && !rowOps.baseDiffers(based.stored, row) && !(opRate != null && parseFloatOrZero(based.stored.rate) !== opRate)) {
        const noPrice = keep ? await noPriceOf(sql, companyCode, division, [String(id)]) : undefined;
        return basedAnswer(based.stored, { ...(codesKept ? { codesKept } : {}), ...(noPrice ? { noPrice } : {}) });
      }

      if (typeof hooks._beforeWrite === 'function') await hooks._beforeWrite({ id: String(id), companyCode, division, existing: existingDt || null });

      // The keeper's test of "changed" is made in the write itself, against
      // the row as stored then: a stale copy cannot put back a price a level 3
      // set meanwhile. A truck's row is never re-priced here.
      if (projectId) {
        const upserted = await sql`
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
          )
          INSERT INTO daily_tracking (
            row_id, project_id, company_code, division,
            date, field_type, employee, cost_code, sub_code, job_class,
            rate, labor_hours, equipment, equip_unit_cost, equip_hours,
            material, supplier, po_num, units_purchased, unit_cost,
            material_cost, quantity, equip_total_override, total_cost_override, updated_at
          ) VALUES (
            ${id}, ${projectId}, ${companyCode}, ${division},
            ${dateOrToday(row.date)}, ${row.field_type || null}, ${row.employee || null},
            ${row.cost_code || null}, ${row.sub_code || null}, ${row.job_class || null},
            ${opRate != null ? opRate : fresh.rate}, ${parseFloatOrZero(row.labor_hours)},
            ${row.equipment || null},
            COALESCE(CASE WHEN ${(keep || sentNoPrice) && sentTruck}::boolean
                          THEN (SELECT link.rate FROM link
                                 WHERE link.project_id = ${String(projectId)}::text AND abs(link.rate) < 10000000000
                                 ORDER BY link.pref LIMIT 1) END,
                     ${fresh.equip_unit_cost}::numeric),
            ${parseFloatOrZero(row.equip_hours)}, ${row.material || null},
            ${row.supplier || null}, ${row.po_num || null},
            ${parseFloatOrZero(row.units_purchased)}, ${fresh.unit_cost},
            ${fresh.material_cost}, ${parseFloatOrZero(row.quantity)},
            ${fresh.equip_total_override}, ${fresh.total_cost},
            NOW()
          )
          ON CONFLICT (row_id) DO UPDATE SET
            date            = EXCLUDED.date,
            field_type      = EXCLUDED.field_type,
            employee        = EXCLUDED.employee,
            cost_code       = EXCLUDED.cost_code,
            sub_code        = EXCLUDED.sub_code,
            job_class       = EXCLUDED.job_class,
            rate            = CASE
              WHEN ${opRate}::numeric IS NOT NULL THEN ${opRate}::numeric
              WHEN NOT ${keep}::boolean THEN
                CASE WHEN ${has('rate')}::boolean THEN EXCLUDED.rate ELSE daily_tracking.rate END
              WHEN ${cand.candRate}::numeric IS NOT NULL
                AND (   (daily_tracking.employee IS DISTINCT FROM EXCLUDED.employee AND ${cand.empOnList}::boolean)
                     OR ((COALESCE(daily_tracking.field_type, '') ~* ${HAUL_RE}::text) <> (COALESCE(EXCLUDED.field_type, '') ~* ${HAUL_RE}::text))
                     OR ((COALESCE(daily_tracking.sub_code, '') ~* ${TRAVEL_RE}::text) <> (COALESCE(EXCLUDED.sub_code, '') ~* ${TRAVEL_RE}::text))
                     OR (${opDiv}::boolean AND (
                           COALESCE(daily_tracking.employee, '') ~ ${NONBLANK}::text
                       AND COALESCE(daily_tracking.equipment, '') ~ ${NONBLANK}::text
                       AND COALESCE(daily_tracking.equipment, '') !~* ${OP_PICKUP_RE}::text
                       AND COALESCE(daily_tracking.sub_code, '') !~* ${OP_TRAVEL_RE}::text
                       AND COALESCE(daily_tracking.cost_code, '') !~* ${OP_TRAVEL_RE}::text
                       AND lower(btrim(COALESCE(daily_tracking.field_type, ''))) <> 'travel'
                       AND COALESCE(daily_tracking.field_type, '') !~* ${OP_HAUL_RE}::text) <> ${opNow}::boolean))
                AND NOT (EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                         AND COALESCE(daily_tracking.job_class, '') ~* ${TRUCK_RE}::text
                         AND COALESCE(daily_tracking.labor_hours, 0) = 0)
                THEN ${cand.candRate}::numeric
              ELSE daily_tracking.rate END,
            labor_hours     = EXCLUDED.labor_hours,
            equipment       = EXCLUDED.equipment,
            equip_unit_cost = CASE
              WHEN ${followsEntry}::boolean
                AND COALESCE(daily_tracking.job_class, '') ~* ${TRUCK_RE}::text
                AND COALESCE(daily_tracking.labor_hours, 0) = 0
                AND EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                THEN COALESCE((SELECT link.rate FROM link
                                WHERE link.project_id = daily_tracking.project_id AND abs(link.rate) < 10000000000
                                ORDER BY link.pref LIMIT 1), daily_tracking.equip_unit_cost)
              WHEN NOT ${keep}::boolean THEN
                CASE WHEN ${has('equip_unit_cost')}::boolean THEN EXCLUDED.equip_unit_cost ELSE daily_tracking.equip_unit_cost END
              WHEN ${cand.eqOnList}::boolean
                AND daily_tracking.equipment IS DISTINCT FROM EXCLUDED.equipment
                AND NOT (EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                         AND COALESCE(daily_tracking.job_class, '') ~* ${TRUCK_RE}::text
                         AND COALESCE(daily_tracking.labor_hours, 0) = 0)
                THEN ${cand.eqPrice}::numeric
              ELSE daily_tracking.equip_unit_cost END,
            equip_hours     = EXCLUDED.equip_hours,
            material        = EXCLUDED.material,
            supplier        = EXCLUDED.supplier,
            po_num          = EXCLUDED.po_num,
            units_purchased = EXCLUDED.units_purchased,
            unit_cost       = CASE WHEN NOT ${keep}::boolean AND ${has('unit_cost')}::boolean
                                   THEN EXCLUDED.unit_cost ELSE daily_tracking.unit_cost END,
            material_cost   = CASE
              WHEN NOT ${keep}::boolean THEN
                CASE WHEN ${has('material_cost')}::boolean THEN EXCLUDED.material_cost ELSE daily_tracking.material_cost END
              WHEN daily_tracking.units_purchased IS DISTINCT FROM EXCLUDED.units_purchased
                THEN round(EXCLUDED.units_purchased * daily_tracking.unit_cost, 4)
              ELSE daily_tracking.material_cost END,
            quantity        = EXCLUDED.quantity,
            updated_at      = CASE WHEN ${stamp}::timestamptz IS NULL THEN NOW()
                                   ELSE GREATEST(clock_timestamp(), daily_tracking.updated_at + interval '1 microsecond') END
          WHERE daily_tracking.company_code = ${companyCode}
            AND daily_tracking.division     = ${division}
            AND NOT (${heldUnits}::boolean AND daily_tracking.units_purchased IS DISTINCT FROM EXCLUDED.units_purchased)
            AND (${stamp}::timestamptz IS NULL OR daily_tracking.updated_at = ${stamp}::timestamptz)
          RETURNING daily_tracking.row_id
        `.catch(overflowed);
        if (upserted === TOO_LARGE) return tooLarge(res);
        if (upserted === TOO_LONG) return tooLong(res, longIn(row, ROW_TEXT));
        // A save naming its boxes, the row changed since it was read: weighed again.
        if (based && !(Array.isArray(upserted) && upserted.length)) return basedMissed({}, heldUnits);
        // Held units that change the stored row's, as it stands now: nothing
        // was written.
        if (heldUnits && !(Array.isArray(upserted) && upserted.length)) return tooLarge(res);
      } else {
        // No job sent (a row added on the phone form, edited before a reload):
        // only a stored row changes. The same money rules, the new values
        // as sent here, the stored ones as the row has them.
        const units = parseFloatOrZero(row.units_purchased);
        const changed = await sql`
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
          )
          UPDATE daily_tracking SET
            date            = ${dateOrToday(row.date)},
            field_type      = ${row.field_type || null},
            employee        = ${row.employee || null},
            cost_code       = ${row.cost_code || null},
            sub_code        = ${row.sub_code || null},
            job_class       = ${row.job_class || null},
            rate            = CASE
              WHEN ${opRate}::numeric IS NOT NULL THEN ${opRate}::numeric
              WHEN NOT ${keep}::boolean THEN
                CASE WHEN ${has('rate')}::boolean THEN ${parseFloatOrZero(row.rate)}::numeric ELSE rate END
              WHEN ${cand.candRate}::numeric IS NOT NULL
                AND (   (employee IS DISTINCT FROM ${row.employee || null}::text AND ${cand.empOnList}::boolean)
                     OR ((COALESCE(field_type, '') ~* ${HAUL_RE}::text) <> (COALESCE(${row.field_type || null}::text, '') ~* ${HAUL_RE}::text))
                     OR ((COALESCE(sub_code, '') ~* ${TRAVEL_RE}::text) <> (COALESCE(${row.sub_code || null}::text, '') ~* ${TRAVEL_RE}::text))
                     OR (${opDiv}::boolean AND (
                           COALESCE(employee, '') ~ ${NONBLANK}::text
                       AND COALESCE(equipment, '') ~ ${NONBLANK}::text
                       AND COALESCE(equipment, '') !~* ${OP_PICKUP_RE}::text
                       AND COALESCE(sub_code, '') !~* ${OP_TRAVEL_RE}::text
                       AND COALESCE(cost_code, '') !~* ${OP_TRAVEL_RE}::text
                       AND lower(btrim(COALESCE(field_type, ''))) <> 'travel'
                       AND COALESCE(field_type, '') !~* ${OP_HAUL_RE}::text) <> ${opNow}::boolean))
                AND NOT (EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                         AND COALESCE(job_class, '') ~* ${TRUCK_RE}::text
                         AND COALESCE(labor_hours, 0) = 0)
                THEN ${cand.candRate}::numeric
              ELSE rate END,
            labor_hours     = ${parseFloatOrZero(row.labor_hours)},
            equipment       = ${row.equipment || null},
            equip_unit_cost = CASE
              WHEN ${followsEntry}::boolean
                AND COALESCE(job_class, '') ~* ${TRUCK_RE}::text
                AND COALESCE(labor_hours, 0) = 0
                AND EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                THEN COALESCE((SELECT link.rate FROM link
                                WHERE link.project_id = daily_tracking.project_id AND abs(link.rate) < 10000000000
                                ORDER BY link.pref LIMIT 1), equip_unit_cost)
              WHEN NOT ${keep}::boolean THEN
                CASE WHEN ${has('equip_unit_cost')}::boolean THEN ${parseFloatOrZero(row.equip_unit_cost)}::numeric ELSE equip_unit_cost END
              WHEN ${cand.eqOnList}::boolean
                AND equipment IS DISTINCT FROM ${row.equipment || null}::text
                AND NOT (EXISTS (SELECT 1 FROM link WHERE link.project_id = daily_tracking.project_id)
                         AND COALESCE(job_class, '') ~* ${TRUCK_RE}::text
                         AND COALESCE(labor_hours, 0) = 0)
                THEN ${cand.eqPrice}::numeric
              ELSE equip_unit_cost END,
            equip_hours     = ${parseFloatOrZero(row.equip_hours)},
            material        = ${row.material || null},
            supplier        = ${row.supplier || null},
            po_num          = ${row.po_num || null},
            units_purchased = ${units},
            unit_cost       = CASE WHEN NOT ${keep}::boolean AND ${has('unit_cost')}::boolean
                                   THEN ${parseFloatOrZero(row.unit_cost)}::numeric ELSE unit_cost END,
            material_cost   = CASE
              WHEN NOT ${keep}::boolean THEN
                CASE WHEN ${has('material_cost')}::boolean THEN ${parseFloatOrZero(row.material_cost)}::numeric ELSE material_cost END
              WHEN units_purchased IS DISTINCT FROM ${units}::numeric(14,4)
                THEN round(${units}::numeric(14,4) * unit_cost, 4)
              ELSE material_cost END,
            quantity        = ${parseFloatOrZero(row.quantity)},
            updated_at      = CASE WHEN ${stamp}::timestamptz IS NULL THEN NOW()
                                   ELSE GREATEST(clock_timestamp(), updated_at + interval '1 microsecond') END
          WHERE row_id = ${id} AND company_code = ${companyCode}
            AND division = ${division}
            AND NOT (${heldUnits}::boolean AND units_purchased IS DISTINCT FROM ${units}::numeric(14,4))
            AND (${stamp}::timestamptz IS NULL OR updated_at = ${stamp}::timestamptz)
          RETURNING row_id
        `.catch(overflowed);
        if (changed === TOO_LARGE) return tooLarge(res);
        if (changed === TOO_LONG) return tooLong(res, longIn(row, ROW_TEXT));
        // The row was there when read and is not now: deleted in between, so
        // this changed nothing. As for a write that put a row back (below):
        // the tab is told it is gone, and what it sent is kept. Without a
        // tombstone it goes on as it always did.
        if (!(Array.isArray(changed) && changed.length)) {
          const t = (await rowTombstones(sql, companyCode, division, [id])).get(String(id));
          if (t) {
            const line = await rowsDelivery(sql, companyCode, division, id, t);
            await logRowRejects(sql, payload, companyCode, division, [{ id, row: sentRow }], 'daily-put');
            return removedAnswer(res, t, line);
          }
          // A save naming its boxes: deleted since, or changed since (weighed again).
          if (based) return basedMissed({}, heldUnits);
          // Held units that change the stored row's, as it stands now.
          if (heldUnits) return tooLarge(res);
        }
      }
      // A delete landing between the read above and this write (the row was
      // there when read, and this write put it back): the row is deleted
      // again, and the tab told it is gone, what it sent kept. After every
      // write: any row can be deleted meanwhile, by a colleague's tab, its
      // job's or its code's delete, or its order.
      {
        const swept = await sweepRemoved(sql, companyCode, division, [String(id)]);
        if (swept.has(String(id))) {
          const t = (await rowTombstones(sql, companyCode, division, [id])).get(String(id));
          const line = t ? await rowsDelivery(sql, companyCode, division, id, t) : null;
          await logRowRejects(sql, payload, companyCode, division, [{ id, row: sentRow }], 'daily-put');
          return removedAnswer(res, t || null, line);
        }
      }
      // A row that named an order before this write, or does now, may have
      // moved, changed or stopped being a delivery. A row that never named one
      // cannot be on an order as a Daily Tracking line, and a row a line raised
      // on an order always carries that order's number — so nothing else needs
      // the read.
      const po = (namesPO(existingDt && existingDt.po_num) || namesPO(row.po_num))
        ? await syncOrders(sql, companyCode, division, [String(id)])
        : undefined;
      // A keeper's row: whether it has a price on file, as this write left it.
      const noPrice = keep ? await noPriceOf(sql, companyCode, division, [String(id)]) : undefined;
      if (based) {
        return basedAnswer(await rowOps.readBaseRow(sql, companyCode, division, id),
          { ...(po ? { po } : {}), ...(codesKept ? { codesKept } : {}), ...(noPrice ? { noPrice } : {}) });
      }
      return res.json({ ok: true, ...(po ? { po } : {}), ...(codesKept ? { codesKept } : {}), ...(noPrice ? { noPrice } : {}) });
    }

    // ── DELETE — by row id, by project, or by cost/sub code ───────────────
    if (req.method === 'DELETE') {
      const { id, projectId, costCode, subCode } = req.query;

      // Every row deleted here, by any branch below: an Inventory entry
      // linked to it lets go of it (api/lib/inventory-links.js), as the job
      // pages did on their own copy of the inventory, which below level 3
      // they no longer read. So does a Trucking entry (api/lib/row-links.js):
      // a save of the entries from a page that is out of date keeps a link
      // to a row still here, and that page's delete of the row comes after
      // it. After the delete, and never in its way: a failure is logged.
      const letGoOfRows = async gone => {
        const ids = (Array.isArray(gone) ? gone : []).map(r => r && r.row_id).filter(v => v !== undefined && v !== null);
        if (!ids.length) return;
        try { await unlinkInventoryRows(sql, companyCode, division, ids); }
        catch (err) { console.error('[inventory-links] daily-rows DELETE', division, err.message); }
        try { await unlinkTruckingRows(sql, companyCode, division, ids); }
        catch (err) { console.error('[row-links] daily-rows DELETE', division, err.message); }
      };
      // A bulk delete with its tombstones (`withTombs`), or, where the
      // tombstone table is not there yet, the plain delete it always was.
      // Any other failure deletes nothing: the delete and its tombstones are
      // one statement.
      const bulkGone = async (withTombs, plain) => {
        try { return await withTombs(); }
        catch (err) { if (!tombTableMissing(err)) throw err; }
        return plain();
      };

      // One row at a time is all a job page that is out of date deletes
      // (api/lib/page-rev.js). A whole job's rows go with the job, and a sub
      // code's with its bid lines, and that page can save neither: the rows
      // went, the job or the bid lines stayed, and the page said nothing had
      // been saved. Refused whole, as the other half is: reload.
      if (!id && !isCurrentPage(req, payload, division)) {
        return refuseOldPage(res, req, payload, projectId
          ? `a delete of every daily entry of job ${projectId}`
          : `a delete of the daily entries under a sub code (${subCode})`);
      }

      // A job's or a code's rows (the three bulk deletes below) go only in a
      // division that keeps jobs, and only for level 3 and admin there: the
      // job pages are the only pages that send one, from Delete Project (level
      // 3 and admin, perm.canDeleteProject) and from Cost Tracking's sub code
      // delete (level 3 and admin), so no page sends one in trucking, dust,
      // intercompany or quarry, nor below level 3. Each row they delete is
      // tombstoned for good. The division first, then the level (levelFor in
      // this division, whose access requireDivision has checked).
      if (!id && (projectId || subCode !== undefined)) {
        if (!(PO_JOB_DIVISIONS || []).includes(division)) {
          return res.status(400).json({ error: 'Not a job division' });
        }
        if (!['admin', 'level3'].includes(levelFor(payload, division))) {
          return res.status(403).json({ error: 'Deleting a job\'s or a code\'s rows takes level 3 or above in that division.' });
        }
      }

      if (id) {
        // Block single-row deletes against auto-injected rows — they belong
        // to the payroll workflow and must be removed by un-approving the
        // timesheet entry, not from the division cost tracking tab.
        const [existingDt] = await sql`
          SELECT timesheet_entry_id FROM daily_tracking
          WHERE row_id = ${id} AND company_code = ${companyCode} AND division = ${division}
        `;
        if (existingDt && existingDt.timesheet_entry_id != null) {
          return res.status(409).json({
            error: 'This row was auto-injected from a payroll-approved timesheet and cannot be deleted from the division tab. Un-approve the timesheet entry in payroll.html instead.',
            timesheet_entry_id: String(existingDt.timesheet_entry_id),
          });
        }
        // A delivery's row whose order the list save just kept, deleted by a
        // tab that still draws the order's ✕ below level 3 (it sends this
        // delete beside that save): not done, and written again so the tab
        // takes it back with its next read. See api/lib/po-kept-rows.js.
        const keptBy = poKept.keptLogin(payload, division);
        if (keptBy && await poKept.isKept(sql, { companyCode, division, username: keptBy, rowId: String(id) })) {
          return res.json({ ok: true, rowKept: true });
        }
        // The row is tombstoned in the statement that deletes it, whatever it
        // is: a write of it still queued in another tab, or a tab that read
        // it before the delete, must not put it back on the job (nor, for a
        // row that named an order, on the order). A row deleted before that
        // came back renews its tombstone.
        let deleted = false;
        let gone = [];
        try {
          gone = await sql`
            WITH d AS (
              DELETE FROM daily_tracking
              WHERE row_id = ${id} AND company_code = ${companyCode} AND division = ${division}
              RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
            ), t AS (
              INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                             po_number, snapshot, deleted_by, via)
              SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, 'deleted',
                     d.po_num, d.snap, ${payload.username || null}::text, 'daily-delete'
              FROM d
              ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
                deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
                po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
                deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
              RETURNING record_tombstones.record_id
            )
            SELECT row_id FROM d
          `;
          deleted = true;
        } catch (err) {
          if (!tombTableMissing(err)) throw err;
        }
        if (!deleted) {
          gone = await sql`
            DELETE FROM daily_tracking
            WHERE row_id = ${id} AND company_code = ${companyCode} AND division = ${division}
            RETURNING row_id
          `;
        }
        // The same, where that save marked the row just as this delete went
        // through: put back at once, as it was. Its answer names no order: the
        // tab that sent it took the order off its screen, and gets it back
        // from that save's answer, which a newer copy here would make it pass
        // over (_drAdoptPO keeps the newest copy of each order).
        const tookOne = Array.isArray(gone) && gone.length > 0;
        if (keptBy && tookOne) {
          const back = await poKept.settleKept(sql, { companyCode, division, username: keptBy, rowIds: [String(id)] });
          if (back.restoredRowIds.includes(String(id))) return res.json({ ok: true, rowKept: true });
        }
        await letGoOfRows(gone);
        // The order it was a delivery on loses it: a Daily Tracking line goes,
        // a line raised on the order is detached (its delivery still happened).
        // Taken a moment ago with its ticket or inventory entry: the order as
        // that left it (ordersOfTakenRow).
        const po = (await syncOrders(sql, companyCode, division, [], [String(id)]))
          || (tookOne ? undefined : await ordersOfTakenRow(sql, companyCode, division, id));
        // ...and where that save marked it (or put it back) while this was
        // letting go of its delivery: the row back on the job, the delivery
        // linked to it again, and the answer names no order, as above.
        if (keptBy && tookOne) {
          const back = await poKept.settleKept(sql, { companyCode, division, username: keptBy, rowIds: [String(id)] });
          if (back.list) return res.json({ ok: true, rowKept: true });
        }
        return res.json({ ok: true, ...(po ? { po } : {}) });
      } else if (projectId) {
        // Every row of the job in this division, a payroll row's too (as
        // before): each tombstoned in the statement (bulkGone).
        const gone = await bulkGone(() => sql`
          WITH d AS (
            DELETE FROM daily_tracking
            WHERE project_id = ${projectId} AND company_code = ${companyCode}
              AND division = ${division}
            RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
          ), t AS (
            INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                           po_number, snapshot, deleted_by, via)
            SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, 'deleted',
                   d.po_num, d.snap, ${payload.username || null}::text, 'daily-delete-bulk'
            FROM d
            WHERE d.row_id IS NOT NULL
            ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
              deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
              po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
              deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
            RETURNING record_tombstones.record_id
          )
          SELECT row_id, po_num FROM d
        `, () => sql`
          DELETE FROM daily_tracking
          WHERE project_id = ${projectId} AND company_code = ${companyCode}
            AND division = ${division}
          RETURNING row_id, po_num
        `);
        await markCleared(sql, payload, companyCode, division, rowOps.codeMarkerId.job(projectId), { project_id: String(projectId) });
        await letGoOfRows(gone);
        const po = await syncOrders(sql, companyCode, division, [],
          gone.filter(r => namesPO(r.po_num)).map(r => String(r.row_id)));
        return res.json({ ok: true, ...(po ? { po } : {}) });
      } else if (costCode !== undefined && subCode !== undefined) {
        // Bulk delete by cost_code + sub_code is invoked from the division
        // tab when a supervisor removes a cost/sub code from the bid items.
        // We intentionally exclude auto-injected rows (timesheet_entry_id IS
        // NOT NULL) so that payroll-approved labor history is preserved even
        // if a sub_code is later removed or renamed. Those rows remain
        // visible in cost tracking (locked + badged) and can still be
        // managed via payroll.html.
        // An archived job's rows are kept too (see archivedJobKey).
        const gone = await bulkGone(() => sql`
          WITH d AS (
            DELETE FROM daily_tracking dt
            WHERE dt.cost_code = ${costCode} AND dt.sub_code = ${subCode}
              AND dt.company_code = ${companyCode} AND dt.division = ${division}
              AND dt.timesheet_entry_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM app_data a
                              WHERE a.key = ${archivedJobKey(companyCode, division)}::text || dt.project_id
                                AND a.value->'archived' = 'true'::jsonb)
            RETURNING dt.row_id, dt.division, dt.po_num, to_jsonb(dt.*) AS snap
          ), t AS (
            INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                           po_number, snapshot, deleted_by, via)
            SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, 'deleted',
                   d.po_num, d.snap, ${payload.username || null}::text, 'daily-delete-bulk'
            FROM d
            WHERE d.row_id IS NOT NULL
            ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
              deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
              po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
              deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
            RETURNING record_tombstones.record_id
          )
          SELECT row_id, po_num FROM d
        `, () => sql`
          DELETE FROM daily_tracking dt
          WHERE dt.cost_code = ${costCode} AND dt.sub_code = ${subCode}
            AND dt.company_code = ${companyCode} AND dt.division = ${division}
            AND dt.timesheet_entry_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM app_data a
                            WHERE a.key = ${archivedJobKey(companyCode, division)}::text || dt.project_id
                              AND a.value->'archived' = 'true'::jsonb)
          RETURNING dt.row_id, dt.po_num
        `);
        await markCleared(sql, payload, companyCode, division, rowOps.codeMarkerId.code(costCode, subCode),
          { cost_code: String(costCode), sub_code: String(subCode) });
        await letGoOfRows(gone);
        const po = await syncOrders(sql, companyCode, division, [],
          gone.filter(r => namesPO(r.po_num)).map(r => String(r.row_id)));
        return res.json({ ok: true, ...(po ? { po } : {}) });
      } else if (subCode !== undefined) {
        // Same preservation rule for bulk-by-subCode (delete a sub code
        // across all cost codes). Injected rows survive, and so do the rows
        // of an archived job (archivedJobKey).
        const gone = await bulkGone(() => sql`
          WITH d AS (
            DELETE FROM daily_tracking dt
            WHERE dt.sub_code = ${subCode} AND dt.company_code = ${companyCode}
              AND dt.division = ${division}
              AND dt.timesheet_entry_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM app_data a
                              WHERE a.key = ${archivedJobKey(companyCode, division)}::text || dt.project_id
                                AND a.value->'archived' = 'true'::jsonb)
            RETURNING dt.row_id, dt.division, dt.po_num, to_jsonb(dt.*) AS snap
          ), t AS (
            INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                           po_number, snapshot, deleted_by, via)
            SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, 'deleted',
                   d.po_num, d.snap, ${payload.username || null}::text, 'daily-delete-bulk'
            FROM d
            WHERE d.row_id IS NOT NULL
            ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
              deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
              po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
              deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
            RETURNING record_tombstones.record_id
          )
          SELECT row_id, po_num FROM d
        `, () => sql`
          DELETE FROM daily_tracking dt
          WHERE dt.sub_code = ${subCode} AND dt.company_code = ${companyCode}
            AND dt.division = ${division}
            AND dt.timesheet_entry_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM app_data a
                            WHERE a.key = ${archivedJobKey(companyCode, division)}::text || dt.project_id
                              AND a.value->'archived' = 'true'::jsonb)
          RETURNING dt.row_id, dt.po_num
        `);
        await markCleared(sql, payload, companyCode, division, rowOps.codeMarkerId.sub(subCode), { sub_code: String(subCode) });
        await letGoOfRows(gone);
        const po = await syncOrders(sql, companyCode, division, [],
          gone.filter(r => namesPO(r.po_num)).map(r => String(r.row_id)));
        return res.json({ ok: true, ...(po ? { po } : {}) });
      } else {
        return res.status(400).json({ error: 'id, projectId, subCode, or costCode+subCode required' });
      }
      return res.json({ ok: true });
    }

    // ── PATCH — change the fields named on one row (daily-row-ops.js) ─────
    if (req.method === 'PATCH') return await rowOps.patchRow(opsCtx());

    res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[daily-rows] error:', err.message);
    const saving = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
    // A save with a hidden character (a NUL) the checks above did not name
    // (22021): a plain 400, never the database's words, as a text too long.
    if (saving && err && err.code === '22021') return res.status(400).json({ error: 'Invalid', detail: rowOps.BAD_CHAR_TEXT });
    // The database's own rule refused the save (23514: the live CHECK, say,
    // left a division out that neon-schema.sql keeps): still a 500, so the
    // pages keep the rows and send them again once it is put right, but in
    // plain words, not the rule's name.
    if (saving && err && err.code === '23514') return res.status(500).json({ error: 'Database error', detail: rowOps.NOT_STORED_TEXT });
    res.status(500).json({ error: 'Database error', detail: err.message });
  }
};

// Internal helpers exposed for unit testing only (scripts/test-injected-row-guard.js,
// scripts/test-trucking-payroll-view.js).
// Not part of the HTTP contract — do not depend on these from other endpoints.
module.exports._test = { isInjectedRowId, isPayrollTruckingRow, isTruckName };
module.exports.hooks = hooks;
// The order and sweep steps, for the inventory endpoint's writes (api/lib/linked-entries.js).
module.exports.kit = OPS_KIT;
