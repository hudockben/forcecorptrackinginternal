'use strict';
/**
 * An order a job page still deletes below level 3: its deliveries' cost rows
 * stay on the job.
 *
 * A job page opened before the order's ✕ was hidden below level 3 (PR 676,
 * Dec 29) still draws it at level 2, and the page build is the same, so
 * nothing refuses it as an old page. Its deletePO does two things at once:
 * it deletes the cost row of each delivery raised on the order
 * (DELETE /api/daily-rows?id=, one per row, which also lets go of the
 * delivery: see applyRowsToOrders in po-sync.js) and it saves the order list
 * without the order. The list save keeps the order below level 3
 * (api/purchase-orders.js, mayRemoveOrders), but the row deletes went
 * through: the order stayed, and the job was short its deliveries' cost.
 *
 * The page sends the list save first and the row deletes a moment later, and
 * either can land first, so each side does its half:
 *  - the list save that keeps the order marks each delivery's row as kept
 *    (markKept: a KEPT_KIND record beside the tombstones, for that login, for
 *    KEPT_MINUTES), then puts back what that login's row deletes have already
 *    taken (settleKept);
 *  - a row delete from that login of a row so marked is not done (isKept);
 *    one that went through just before the mark is put back by settleKept,
 *    which the row delete also runs once it has deleted. Each side writes
 *    first and reads the other's after, so one of the two always sees both.
 * A mark answers one delete: once it has kept or put back its row it is
 * used, and a delete of that row made later (USED_GRACE on, past the page's
 * own resends) goes through as any other. Each login has its own marks (the
 * mark's scope names the login: markScope), so a second login's old tab
 * deleting the same order takes nothing from the first's.
 *
 * A later save of that login that moves a delivery off its kept row (the
 * order's job changed, or the delivery's split, or the delivery given a new
 * row) removes the kept row with the rows it supersedes (keptRowsLeft). The
 * page deletes the old row beside that save, and a delete kept here would
 * otherwise leave it on the old job with nothing naming it: the delivery
 * charged to both jobs.
 *
 * A row is put back only when all of these hold:
 *  - the same login deleted it, by a row delete (its tombstone's via is
 *    'daily-delete', its PO # the order's), within the last KEPT_MINUTES;
 *  - the delivery is still on the kept order, naming the row, or let go of
 *    by that delete (matched to the row by job, day and quantity);
 *  - the login is below level 3 in the division;
 *  - the row is on the delivery's job, that job is still open, and its rows
 *    (or the row's codes) were not deleted whole since.
 * Never a delete made at level 3 or above, by another login, by any other
 * path (a row's ✕ on Daily Tracking since build 9, a job's or code's delete,
 * Mathis, purchasing), nor the row of a delivery taken off the order.
 *
 * Put back as it was (the tombstone's copy, its own id, cost and creation
 * time), in one statement with the order's link and the tombstone's lifting,
 * under the list's compare-and-set. The row's new version brings it back to
 * the open page with its next read of the rows (the feed); the list save's
 * answer names it (restoredRowIds).
 */
const poSync = require('./po-sync');
const { capabilities, PO_JOB_DIVISIONS } = require('./auth');
const { CODE_KIND, codeMarkerId, receipts } = require('./daily-row-ops');

const KEPT_KIND = 'po_kept_row';
const KEPT_MINUTES = 5;
const KEPT_INTERVAL = `${KEPT_MINUTES} minutes`;
// A used mark still answers the page's own resends of the same delete
// (_fetchRetry: 1 + 2 + 4 seconds apart).
const USED_GRACE = '30 seconds';

const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const txt = v => (v == null ? '' : String(v));
// A login's marks in a division: one per row per login, so two logins' old
// tabs deleting the same order each keep their own.
const markScope = (division, username) => `${division}:${username}`;
const tombMissing = err => Boolean(err) && (err.code === '42P01' || /relation "record_tombstone/i.test(String(err.message || '')));
// A list version as the list save answers it (po-sync's versionText).
const versionOf = v => {
  if (v == null || v === '') return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return isNaN(t) ? null : new Date(t).toISOString();
};

/**
 * The login whose requests take part here: below level 3 in a division that
 * keeps jobs, with a name its tombstones carry. Null for anyone else, whose
 * requests go on exactly as before.
 */
function keptLogin(payload, division) {
  if (!PO_JOB_DIVISIONS.includes(division)) return null;
  const who = payload && typeof payload.username === 'string' ? payload.username : '';
  if (!who.trim()) return null;
  if (capabilities(payload, division).canManage === true) return null;
  return who;
}

/** An order's deliveries raised on it (not recorded from Daily Tracking). */
function raisedLines(po) {
  return (po && Array.isArray(po.lines) ? po.lines : []).filter(l => l && l.id != null && !poSync.isDailyLine(l));
}

const sameDay = (a, b) => txt(a).slice(0, 10) !== '' && txt(a).slice(0, 10) === txt(b).slice(0, 10);
const near = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) < 0.00006;

/**
 * The deliveries of `po` a row delete of this login has already let go of
 * (it landed before the list save), each matched to that delete's row: on
 * the delivery's job, the same day and quantity, its cost breaking a tie.
 * `tombs`: this login's recent row deletes naming the order's number, less
 * the rows a delivery still names. Each row and each delivery once.
 */
function pairLoose(po, tombs) {
  const loose = raisedLines(po).filter(l => txt(l.po_row_id) === '');
  const used = new Set();
  const out = [];
  for (const t of tombs) {
    const snap = isObj(t.snapshot) ? t.snapshot : null;
    if (!snap || snap.timesheet_entry_id != null) continue;
    const fits = loose.filter(l => !used.has(String(l.id))
      && poSync.lineJob(po, l).project_id === txt(snap.project_id)
      && sameDay(l.date, snap.date) && near(l.qty, snap.units_purchased));
    if (!fits.length) continue;
    const pick = fits.find(l => near(poSync.lineAmt(l) + poSync.lineTax(l), snap.material_cost)) || fits[0];
    used.add(String(pick.id));
    out.push({ rowId: String(t.record_id), lineId: String(pick.id) });
  }
  return out;
}

/**
 * The list save kept `orders` (as just stored) that this login set out to
 * delete: each delivery's row is marked kept, for this login, for
 * KEPT_MINUTES — the rows the deliveries name, and those a row delete of
 * this login has already taken (pairLoose). Answers the marks written.
 * Never fails the save: a failure is logged.
 */
async function markKept(sql, { companyCode, division, username, orders }) {
  if (!username || !PO_JOB_DIVISIONS.includes(division)) return [];
  const pairs = [];
  const seen = new Set();
  const add = (po, rowId, lineId) => {
    if (!rowId || seen.has(rowId) || poSync.isInjectedRowId(rowId)) return;
    seen.add(rowId);
    pairs.push({ row_id: rowId, order_id: String(po.id), line_id: lineId, po_number: txt(po.po_number) });
  };
  try {
    const kept = (Array.isArray(orders) ? orders : []).filter(po => po && po.id != null);
    for (const po of kept) {
      for (const l of raisedLines(po)) {
        if (txt(l.po_row_id) !== '' && poSync.lineJob(po, l).project_id) add(po, String(l.po_row_id), String(l.id));
      }
    }
    const loose = kept.filter(po => txt(po.po_number).trim() && raisedLines(po).some(l => txt(l.po_row_id) === ''));
    if (loose.length) {
      const nums = [...new Set(loose.map(po => txt(po.po_number).trim().toLowerCase()))];
      const tombs = await sql`
        SELECT record_id, po_number, snapshot FROM record_tombstones
        WHERE company_code = ${companyCode} AND kind = ${poSync.TOMB_ROW} AND scope = ${division}
          AND via = 'daily-delete' AND deleted_by = ${username}
          AND deleted_at > NOW() - ${KEPT_INTERVAL}::interval
          AND LOWER(TRIM(COALESCE(po_number, ''))) = ANY(${nums})
        ORDER BY deleted_at, record_id
      `;
      for (const po of loose) {
        const num = txt(po.po_number).trim().toLowerCase();
        const mine = tombs.filter(t => txt(t.po_number).trim().toLowerCase() === num && !seen.has(String(t.record_id)));
        pairLoose(po, mine).forEach(p => add(po, p.rowId, p.lineId));
      }
    }
    if (!pairs.length) return [];
    await sql`
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, parent_id, reason,
                                     po_number, snapshot, deleted_by, via)
      SELECT ${companyCode}::text, ${KEPT_KIND}::text, ${markScope(division, username)}::text, x.row_id, ${division}::text, x.order_id,
             'kept', x.po_number, jsonb_build_object('line', x.line_id), ${username}::text, 'job-page-put'
      FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS x(row_id text, order_id text, line_id text, po_number text)
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
        division = EXCLUDED.division, parent_id = EXCLUDED.parent_id, reason = EXCLUDED.reason,
        po_number = EXCLUDED.po_number, snapshot = EXCLUDED.snapshot,
        deleted_by = EXCLUDED.deleted_by, deleted_at = EXCLUDED.deleted_at, via = EXCLUDED.via
    `;
    // Marks a day old say nothing any more.
    await sql`
      DELETE FROM record_tombstones
      WHERE company_code = ${companyCode} AND kind = ${KEPT_KIND} AND deleted_at < NOW() - INTERVAL '1 day'
    `.catch(() => {});
    return pairs;
  } catch (err) {
    if (!tombMissing(err)) console.error('[po-kept-rows] could not mark a kept order\'s rows:', err.message);
    return [];
  }
}

/**
 * A row delete from this login of a row marked kept, whose delivery is still
 * on the kept order naming it: not done. The row is written again (its
 * version only), so the page that deleted it on screen takes it back with
 * its next read of the rows. False on anything else, and on any failure:
 * the delete then goes ahead as it always did.
 */
async function isKept(sql, { companyCode, division, username, rowId }) {
  if (!username || !rowId) return false;
  try {
    const [m] = await sql`
      SELECT parent_id, snapshot->>'line' AS line_id FROM record_tombstones
      WHERE company_code = ${companyCode} AND kind = ${KEPT_KIND} AND scope = ${markScope(division, username)}
        AND record_id = ${String(rowId)} AND deleted_by = ${username}
        AND deleted_at > NOW() - ${KEPT_INTERVAL}::interval
        AND (reason = 'kept' OR (reason = 'used'
             AND (snapshot->>'usedAt')::timestamptz > NOW() - ${USED_GRACE}::interval))
    `;
    if (!m) return false;
    const { list } = await poSync.readPOBlob(sql, poSync.blobKeyFor(companyCode, division));
    const po = list.find(p => p && txt(p.id) === txt(m.parent_id));
    const line = raisedLines(po).find(l => txt(l.id) === txt(m.line_id));
    if (!line || txt(line.po_row_id) !== String(rowId)) return false;
    // The row's version moves on, and the mark is used, in one statement.
    const [r] = await sql`
      WITH touched AS (
        UPDATE daily_tracking SET updated_at = clock_timestamp()
        WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ${String(rowId)}
        RETURNING row_id
      ), used AS (
        UPDATE record_tombstones m SET reason = 'used',
               snapshot = m.snapshot || jsonb_build_object('usedAt', clock_timestamp())
        FROM touched
        WHERE m.company_code = ${companyCode} AND m.kind = ${KEPT_KIND} AND m.scope = ${markScope(division, username)}
          AND m.record_id = touched.row_id AND m.reason = 'kept'
        RETURNING m.record_id
      )
      SELECT (SELECT count(*) FROM touched)::int AS touched
    `;
    return Boolean(r && r.touched > 0);
  } catch (err) {
    if (!tombMissing(err)) console.error('[po-kept-rows] could not read a kept row:', err.message);
    return false;
  }
}

/**
 * The kept rows a save of this login moves their deliveries off: a delivery
 * whose stored link names a row marked kept for this login (used or not,
 * within KEPT_MINUTES) and which this save puts on another job (the order's,
 * its split's, or another split) or gives another row. The page deletes the
 * old row beside such a save; a delete of it that isKept kept (it landed
 * while the stored delivery still named the row) left it on the old job with
 * nothing naming it, the delivery charged there and on its new job. Answered
 * as the save's superseded rows ({ rowId, projectId, poNum }: the old job and
 * the order's number, which the save's delete of them checks), so they go
 * with the save as the page asked, tombstoned by this login.
 * Not a delivery taken off the order (the save's own line removal takes its
 * row), nor one whose link is only cleared on the same job. Never throws: on
 * a failure nothing is answered and the save goes on as before.
 * `stored`: the list as stored before this save; `toWrite`: as it will be.
 */
async function keptRowsLeft(sql, { companyCode, division, username, stored, toWrite }) {
  if (!username || !PO_JOB_DIVISIONS.includes(division)) return [];
  try {
    const storedById = new Map((Array.isArray(stored) ? stored : []).filter(p => p && p.id != null).map(p => [String(p.id), p]));
    const cands = [];
    for (const po of (Array.isArray(toWrite) ? toWrite : [])) {
      const was = po && po.id != null ? storedById.get(String(po.id)) : null;
      if (!was) continue;
      const now = new Map(raisedLines(po).map(l => [String(l.id), l]));
      for (const before of raisedLines(was)) {
        const rowId = txt(before.po_row_id);
        if (!rowId || poSync.isInjectedRowId(rowId)) continue;
        const l = now.get(String(before.id));
        if (!l) continue;
        const link = txt(l.po_row_id);
        if (link === rowId) continue;
        const from = poSync.lineJob(was, before).project_id;
        if (!link && from === poSync.lineJob(po, l).project_id) continue;
        cands.push({ rowId, orderId: String(po.id), lineId: String(before.id), projectId: from, poNum: txt(was.po_number) });
      }
    }
    if (!cands.length) return [];
    const marks = await sql`
      SELECT record_id, parent_id, snapshot->>'line' AS line_id FROM record_tombstones
      WHERE company_code = ${companyCode} AND kind = ${KEPT_KIND} AND scope = ${markScope(division, username)}
        AND deleted_by = ${username} AND deleted_at > NOW() - ${KEPT_INTERVAL}::interval
        AND record_id = ANY(${[...new Set(cands.map(c => c.rowId))]})
    `;
    const marked = new Set(marks.map(m => `${txt(m.record_id)}\n${txt(m.parent_id)}\n${txt(m.line_id)}`));
    return cands.filter(c => c.projectId && marked.has(`${c.rowId}\n${c.orderId}\n${c.lineId}`))
      .map(c => ({ rowId: c.rowId, projectId: c.projectId, poNum: c.poNum }));
  } catch (err) {
    if (!tombMissing(err)) console.error('[po-kept-rows] could not read the kept rows a save moves off:', err.message);
    return [];
  }
}

/**
 * Whether a row deleted at `since` may come back to its job: the job is
 * still there and open, and neither its rows nor the row's codes were
 * deleted whole since (daily-rows.js's bulk deletes leave a CODE_KIND marker;
 * those are level 3's).
 */
async function jobStillTakes(sql, companyCode, division, snap, since) {
  if ((await receipts.jobState(sql, companyCode, division, snap.project_id)) !== 'ok') return false;
  const keys = [codeMarkerId.job(snap.project_id)];
  if (typeof snap.sub_code === 'string') {
    if (typeof snap.cost_code === 'string') keys.push(codeMarkerId.code(snap.cost_code, snap.sub_code));
    keys.push(codeMarkerId.sub(snap.sub_code));
  }
  const hit = await sql`
    SELECT 1 AS hit FROM record_tombstones
    WHERE company_code = ${companyCode} AND kind = ${CODE_KIND} AND scope = ${division}
      AND record_id = ANY(${keys}) AND deleted_at > ${since}::timestamptz
    LIMIT 1
  `;
  return !hit.length;
}

/**
 * Put back the kept rows this login's row deletes took (the rules at the
 * top), and link each to its delivery again where the delete let go of it.
 * `rowIds` / `orderIds`: which marks to look at (a row delete names its row,
 * the list save its kept orders). Answers { restoredRowIds, orders, list,
 * updatedAt }: the orders whose links changed, and the whole list and its
 * version when anything was written (list null otherwise). Never throws: a
 * failure is logged and answers nothing done.
 */
async function settleKept(sql, { companyCode, division, username, rowIds, orderIds }) {
  const none = { restoredRowIds: [], orders: [], list: null, updatedAt: null };
  if (!username || !PO_JOB_DIVISIONS.includes(division)) return none;
  try {
    // `live`: a mark not used yet (or used a moment ago: the page's resend)
    // puts its row back; a used one only links its delivery to the row again.
    const marks = await sql`
      SELECT record_id, parent_id, snapshot->>'line' AS line_id,
             (reason = 'kept' OR (reason = 'used'
              AND (snapshot->>'usedAt')::timestamptz > NOW() - ${USED_GRACE}::interval)) AS live
      FROM record_tombstones
      WHERE company_code = ${companyCode} AND kind = ${KEPT_KIND} AND scope = ${markScope(division, username)}
        AND deleted_by = ${username} AND deleted_at > NOW() - ${KEPT_INTERVAL}::interval
        AND (record_id = ANY(${(rowIds || []).map(String)}) OR parent_id = ANY(${(orderIds || []).map(String)}))
    `;
    if (!marks.length) return none;
    const ids = [...new Set(marks.map(m => String(m.record_id)))];
    const key = poSync.blobKeyFor(companyCode, division);
    for (let attempt = 0; attempt < poSync.CAS_ATTEMPTS; attempt++) {
      const base = await poSync.readPOBlob(sql, key);
      if (!base.exists) return none;
      const present = new Set((await sql`
        SELECT row_id FROM daily_tracking
        WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${ids})
      `).map(r => String(r.row_id)));
      const tombs = new Map((await sql`
        SELECT record_id, po_number, snapshot, deleted_at::text AS deleted_at FROM record_tombstones
        WHERE company_code = ${companyCode} AND kind = ${poSync.TOMB_ROW} AND scope = ${division}
          AND record_id = ANY(${ids}) AND via = 'daily-delete' AND deleted_by = ${username}
          AND deleted_at > NOW() - ${KEPT_INTERVAL}::interval
      `).map(t => [String(t.record_id), t]));
      const next = JSON.parse(JSON.stringify(base.list));
      const relinked = new Set();
      const back = [];
      for (const m of marks) {
        const rowId = String(m.record_id);
        const po = next.find(p => p && txt(p.id) === txt(m.parent_id));
        const line = raisedLines(po).find(l => txt(l.id) === txt(m.line_id));
        // Taken off the order, or the order itself gone: the row stays as it is.
        if (!line) continue;
        const link = txt(line.po_row_id);
        // The delivery has another row now (moved to another job, say).
        if (link && link !== rowId) continue;
        if (present.has(rowId)) {
          if (!link) { line.po_row_id = rowId; relinked.add(po.id); }
          continue;
        }
        // A mark already used: a later delete of the row was meant.
        if (!m.live) continue;
        // Deleted by another login, another way, or too long ago: stays deleted.
        const t = tombs.get(rowId);
        const snap = t && isObj(t.snapshot) ? t.snapshot : null;
        if (!snap || snap.timesheet_entry_id != null) continue;
        if (txt(t.po_number).trim().toLowerCase() !== txt(po.po_number).trim().toLowerCase()) continue;
        if (txt(snap.project_id) !== poSync.lineJob(po, line).project_id) continue;
        if (!(await jobStillTakes(sql, companyCode, division, snap, t.deleted_at))) continue;
        back.push(rowId);
        if (!link) { line.po_row_id = rowId; relinked.add(po.id); }
      }
      if (!back.length && !relinked.size) return none;
      relinked.forEach(id => { const po = next.find(p => p && p.id === id); if (po) poSync.dropShadowedDailyLines(po); });
      // The list (its links), the rows and the tombstones' lifting in one
      // statement: a list that moved on since the read writes none of it.
      const [r] = await sql`
        WITH w AS (
          UPDATE app_data SET value = ${JSON.stringify(next)}::jsonb, updated_at = clock_timestamp()
          WHERE key = ${key} AND updated_at = ${base.updatedAt}::timestamptz
          RETURNING updated_at
        ), src AS (
          SELECT x.*
          FROM w, record_tombstones t, jsonb_populate_record(NULL::daily_tracking, t.snapshot) x
          WHERE t.company_code = ${companyCode} AND t.kind = ${poSync.TOMB_ROW} AND t.scope = ${division}
            AND t.record_id = ANY(${back}) AND t.via = 'daily-delete' AND t.deleted_by = ${username}
            AND t.deleted_at > NOW() - ${KEPT_INTERVAL}::interval
        ), ins AS (
          INSERT INTO daily_tracking (
            row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
            rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, supplier, po_num,
            units_purchased, unit_cost, material_cost, quantity, equip_total_override, total_cost_override,
            num_laborers, is_haul, created_at, updated_at
          )
          SELECT src.row_id, COALESCE(src.project_id, ''), ${companyCode}::text, ${division}::text, src.date, src.field_type,
                 src.employee, src.cost_code, src.sub_code, src.job_class,
                 COALESCE(src.rate, 0), COALESCE(src.labor_hours, 0), src.equipment, COALESCE(src.equip_unit_cost, 0),
                 COALESCE(src.equip_hours, 0), src.material, src.supplier, src.po_num,
                 COALESCE(src.units_purchased, 0), COALESCE(src.unit_cost, 0), COALESCE(src.material_cost, 0),
                 COALESCE(src.quantity, 0), src.equip_total_override, src.total_cost_override,
                 src.num_laborers, src.is_haul, COALESCE(src.created_at, NOW()), clock_timestamp()
          FROM src
          ON CONFLICT (row_id) DO NOTHING
          RETURNING daily_tracking.row_id
        ), lift AS (
          DELETE FROM record_tombstones t USING ins
          WHERE t.company_code = ${companyCode} AND t.kind = ${poSync.TOMB_ROW} AND t.scope = ${division}
            AND t.record_id = ins.row_id
          RETURNING t.record_id
        ), used AS (
          UPDATE record_tombstones m SET reason = 'used',
                 snapshot = m.snapshot || jsonb_build_object('usedAt', clock_timestamp())
          FROM ins
          WHERE m.company_code = ${companyCode} AND m.kind = ${KEPT_KIND} AND m.scope = ${markScope(division, username)}
            AND m.record_id = ins.row_id AND m.reason = 'kept'
          RETURNING m.record_id
        )
        SELECT (SELECT updated_at FROM w) AS updated_at,
               COALESCE((SELECT json_agg(row_id) FROM ins), '[]'::json) AS restored,
               (SELECT count(*) FROM lift)::int AS lifted
      `;
      if (!r || r.updated_at == null) continue;
      const restoredRowIds = (Array.isArray(r.restored) ? r.restored : []).map(String);
      const orders = next.filter(p => p && relinked.has(p.id));
      for (const po of orders) {
        try { await poSync.mirrorOnePO(sql, companyCode, division, po); }
        catch (err) { console.error('[po-kept-rows] could not mirror an order after putting its rows back:', err.message); }
      }
      if (restoredRowIds.length) {
        console.warn(`[po-kept-rows] put back ${restoredRowIds.length} cost row(s) of a kept ${division} order`
          + ` that a delete below level 3 took (${String(companyCode).slice(0, 40)})`);
      }
      return { restoredRowIds, orders, list: next, updatedAt: versionOf(r.updated_at) };
    }
    console.error(`[po-kept-rows] could not put back a kept ${division} order's rows: the list kept changing`);
    return none;
  } catch (err) {
    if (!tombMissing(err)) console.error('[po-kept-rows] could not put back a kept order\'s rows:', err.message);
    return none;
  }
}

module.exports = { KEPT_KIND, KEPT_MINUTES, keptLogin, markKept, isKept, settleKept, keptRowsLeft, pairLoose };
