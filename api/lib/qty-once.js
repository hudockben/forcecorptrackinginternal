'use strict';

/**
 * A code block's quantity counted once, from phones still on the old Daily
 * Entry form.
 *
 * The phone Daily Entry form on every job page (submitMobileEntry) put a code
 * block's Quantity on every ticked crew member's row, and every reader adds
 * the rows up: a crew of 3 putting down 100 SY was stored as 300, so Running
 * Qty, % complete, unit cost, MU / labor hour, pace and the projections were
 * wrong. The form now puts it on one row (the first ticked crew member's for
 * that block) and says so with its save: `qtyOnce: true` in the body, which
 * this leaves as sent. Phones stay open for days on the form they loaded, and
 * nobody can be asked to reload, so a save from the old form is corrected
 * here: the quantity stays on the first row and the other rows of that block
 * get 0. The owner's call (2026-12-28): the foremen type the whole crew's
 * amount, so the first row's figure is the day's.
 *
 * Only a save that is the old form's exactly, and only its rows not stored
 * yet (settle, below, also sets to 0 a row of the same submit that landed in
 * the same moment, never edited since). Nothing else that writes daily rows
 * is touched:
 *   - the Daily Tracking grid, a copied row, the CSV import, a mass
 *     add and the ticket and inventory rows mint numeric ids
 *     (Date.now() + Math.random()); the phone form alone mints uid() ids,
 *     Date.now() in base 36 then random digits;
 *   - a purchase order's delivery row (uid()) carries no hours and no
 *     quantity;
 *   - payroll's rows, Undo, the order and ticket syncs write the table
 *     directly, never through this POST;
 *   - an edit (PUT, PATCH) is never changed.
 *
 * The old form's save, sent by drPostBulk as { projectId, rows }:
 *   - two or more rows, every id a uid() minted within one second of the
 *     others (one submit), none with a timesheet entry, none with material,
 *     a supplier, an order, units or their prices, no crew size, all of one
 *     date and field type;
 *   - first the labour rows (an employee, hours above 0), block by block:
 *     each block the same crew in the same order (two or more people), the
 *     same cost code, sub code, hours and quantity on each of its rows; then
 *     the machines' own rows (no hours, no quantity).
 * A save that only partly matches is left as it is.
 *
 * In a bulk save only the save's own rows can hold a block's quantity: the
 * block's first row, or one of its rows stored already (sent alone before
 * the save landed). Another crew's rows never do, however close their
 * phone's clock: two foremen's saves of the same figures, a moment apart,
 * are each counted once.
 *
 * Its rows sent again one at a time ({ projectId, row }: the write-ahead log
 * of a save that did not land, on that tab or the next build's after a
 * reload): a labour row of that shape (uid() id, an employee, hours, a
 * quantity, nothing else) gets 0 where a row of the same submit already
 * stored holds the same quantity for another employee on the same date,
 * codes and hours. "The same submit" here is a uid() minted within
 * HOLD_MS of its own: one submit mints all its ids in one loop, a few ms
 * apart, so another phone's save is very unlikely to fall inside it. So a
 * block's rows sent one by one, in any order, keep the quantity once: on
 * whichever landed first (not always the first crew member's row). A row
 * already stored is not written again (the insert skips a row id taken), so
 * a resend of a save that did land changes nothing.
 *
 * Two requests of one submit handled at the same moment (the save and a row
 * of it sent alone, or two rows sent alone) each read before the other's
 * rows are in, and could each keep the quantity. So after the insert each
 * looks again (settle): where more than one row of a block still holds it,
 * the earliest minted keeps it and the others get 0. Only rows of that
 * submit's block, still as they landed (never edited since), are set to 0,
 * and the earliest is never touched, so whichever request looks last leaves
 * the quantity on exactly one row.
 *
 * The answer says what was changed (qtyCorrected: { keptOn, zeroed }, row
 * ids, of the request's own rows), and the server log says it with the job,
 * as it says the other changes it makes to a page's write. No names are
 * logged.
 */

/** A bulk save's rows, all minted by one submit's uid() calls, are this close in time. */
const SAME_SUBMIT_MS = 1000;
/**
 * A row sent alone and a stored row are taken for one submit's when minted
 * this close: one submit mints its ids in one loop, a few ms apart. Another
 * phone's save of the same figures this close is very unlikely; a submit
 * that took longer is left as sent (counted again, as before the fix)
 * rather than risk taking another crew's quantity.
 */
const HOLD_MS = 100;
/** How lately a row landed for settle() to set it to 0 (two requests handled at once land seconds apart). */
const FRESH = '5 minutes';
/** uid(): Date.now().toString(36) (8 characters until 2059), then Math.random()'s base-36 digits. */
const UID_RE = /^[a-z][0-9a-z]{7}[0-9a-z]{4,}$/;
/** No phone row is older than this (the form's Quantity box came on 2026-03-28). */
const UID_FLOOR_MS = Date.UTC(2026, 0, 1);

const num = v => {
  if (v === '' || v === null || v === undefined) return 0;
  const f = parseFloat(v);
  return Number.isFinite(f) ? f : 0;
};
/** As NUMERIC(14,4) stores it. */
const same4 = (a, b) => Math.abs(num(a) - num(b)) <= 0.00005;
const text = v => (v == null ? '' : String(v)).trim();
const dateKey = v => ((v && String(v).trim()) || new Date().toISOString().slice(0, 10)).slice(0, 10);

/** The time a uid() row id was minted (ms), or null for any other id. */
function uidTime(id) {
  if (typeof id !== 'string' || !UID_RE.test(id)) return null;
  const t = parseInt(id.slice(0, 8), 36);
  return Number.isFinite(t) && t >= UID_FLOOR_MS ? t : null;
}

/** Nothing of a material, an order or a timesheet on it, and no crew size. */
function plainRow(r) {
  return !text(r.material) && !text(r.supplier) && !text(r.po_num)
    && num(r.units_purchased) === 0 && num(r.unit_cost) === 0 && num(r.material_cost) === 0
    && num(r.num_laborers) === 0
    && (r.timesheet_entry_id == null || r.timesheet_entry_id === '');
}
const laborRow = r => text(r.employee) !== '' && num(r.labor_hours) > 0;
/** A machine's own row from the form: no hours, no quantity. */
const machineRow = r => num(r.labor_hours) === 0 && num(r.quantity) === 0 && text(r.equipment) !== '';
const onlyKeys = (o, keys) => Object.keys(o).every(k => keys.includes(k));
const sameBlock = (a, b) => text(a.cost_code) === text(b.cost_code) && text(a.sub_code) === text(b.sub_code)
  && same4(a.labor_hours, b.labor_hours) && same4(a.quantity, b.quantity);

/**
 * The rows of a bulk save that are the old form's blocks with a quantity
 * (each block's rows in order), or null where the save is not the old form's.
 */
function oldFormBlocks(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  if (!rows.every(r => r && typeof r === 'object' && !Array.isArray(r))) return null;
  const times = rows.map(r => uidTime(r.id));
  if (times.some(t => t == null)) return null;
  if (Math.max(...times) - Math.min(...times) > SAME_SUBMIT_MS) return null;
  if (new Set(rows.map(r => String(r.id))).size !== rows.length) return null;
  if (!rows.every(plainRow)) return null;
  const day = dateKey(rows[0].date), kind = text(rows[0].field_type);
  if (!rows.every(r => dateKey(r.date) === day && text(r.field_type) === kind)) return null;
  let n = 0;
  while (n < rows.length && laborRow(rows[n])) n++;
  const labor = rows.slice(0, n);
  if (!rows.slice(n).every(machineRow)) return null;
  const crew = [];
  labor.forEach(r => { if (!crew.includes(text(r.employee))) crew.push(text(r.employee)); });
  if (crew.length < 2 || labor.length % crew.length !== 0) return null;
  const blocks = [];
  for (let i = 0; i < labor.length; i += crew.length) {
    const block = labor.slice(i, i + crew.length);
    if (!block.every((r, k) => text(r.employee) === crew[k] && sameBlock(r, block[0]))) return null;
    if (num(block[0].quantity) !== 0) blocks.push(block);
  }
  return blocks;
}

/** A row sent alone that may be one of the old form's, sent again: a labour row with a quantity and nothing else. */
function oldFormSingle(row) {
  return Boolean(row) && typeof row === 'object' && !Array.isArray(row)
    && uidTime(row.id) != null && plainRow(row) && laborRow(row) && num(row.quantity) !== 0;
}

/**
 * Does `h` hold `r`'s quantity: the same submit (uid() times within `ms`),
 * date, codes, hours and quantity, another employee?
 */
function holds(h, r, ms) {
  const th = uidTime(String(h.id)), tr = uidTime(String(r.id));
  return th != null && tr != null && Math.abs(th - tr) <= ms
    && String(h.id) !== String(r.id)
    && dateKey(h.date) === dateKey(r.date) && text(h.employee) !== text(r.employee)
    && sameBlock(h, r);
}
/**
 * Minted earlier, so every request picks the same row: the uid() time; in the
 * same ms, the crew member first in the Crew list (A to Z, as the form
 * makes the rows); then the id itself.
 */
function mintedBefore(a, b) {
  const ta = uidTime(String(a.id)), tb = uidTime(String(b.id));
  if (ta !== tb) return ta < tb;
  const byName = text(a.employee).localeCompare(text(b.employee));
  return byName !== 0 ? byName < 0 : String(a.id) < String(b.id);
}

/**
 * This job's stored rows of these days that may hold a block's quantity:
 * labour rows with a quantity, of a phone submit (a uid() id), nothing of a
 * material, an order or a timesheet; `fresh` where landed in the last few
 * minutes and never changed since (only such a row is ever set to 0 after
 * it landed: a day stored before is the review list's, never changed here).
 */
async function storedHolders(sql, { companyCode, division, projectId, days }) {
  return (await sql`
    SELECT row_id, date::text AS date, employee, cost_code, sub_code, labor_hours, quantity,
           material, supplier, po_num, units_purchased, unit_cost, material_cost, num_laborers, timesheet_entry_id,
           (updated_at = created_at AND created_at > NOW() - ${FRESH}::interval) AS fresh
    FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division} AND project_id = ${String(projectId)}
      AND date::text = ANY(${days}) AND quantity <> 0 AND labor_hours > 0
      AND COALESCE(employee, '') <> '' AND timesheet_entry_id IS NULL
  `).map(s => Object.assign({}, s, { id: String(s.row_id) }))
    .filter(s => uidTime(s.id) != null && plainRow(s));
}

/**
 * What to change in a POST's rows, or null where the save is not the old
 * form's.
 *
 *   sql          the database
 *   companyCode, division, projectId   whose rows
 *   body         the request's body as sent
 *   landing      the rows the POST will insert, as it holds them (payroll's
 *                rows and deleted rows already left out)
 *
 * Returns { rows, keptOn, zeroed, kept, own, ms }: `rows` is `landing` with
 * the rows to correct copied with quantity 0, in order (`landing` itself
 * where none is); `keptOn` and `zeroed` row ids; `kept`, `own` and `ms` for
 * settle() once the rows are in.
 */
async function plan(sql, { companyCode, division, projectId, body, landing }) {
  if (!body || typeof body !== 'object' || body.qtyOnce === true) return null;
  if (!Array.isArray(landing) || !landing.length) return null;
  let sent, own = null, ms = HOLD_MS;
  if (Array.isArray(body.rows)) {
    if (!onlyKeys(body, ['projectId', 'rows'])) return null;
    const blocks = oldFormBlocks(body.rows);
    if (!blocks || !blocks.length) return null;
    sent = [].concat(...blocks);
    // One submit's rows travel together in its bulk save: only they can hold
    // its quantity (one of them stored already was sent alone before it).
    own = new Set(body.rows.map(r => String(r.id)));
    ms = SAME_SUBMIT_MS;
  } else {
    if (!onlyKeys(body, ['projectId', 'row']) || !oldFormSingle(body.row)) return null;
    sent = [body.row];
  }
  if (sent.some(r => r.qtyOnce === true)) return null;
  // As the POST holds them (a machine renamed), and only those it will insert.
  const byId = new Map(landing.filter(r => r && r.id != null).map(r => [String(r.id), r]));
  const cands = sent.map(r => byId.get(String(r.id))).filter(Boolean);
  if (!cands.length) return null;
  const ids = cands.map(r => String(r.id));
  // Stored already: the insert skips it (its id is taken, under any company).
  const taken = new Set((await sql`
    SELECT row_id FROM daily_tracking WHERE row_id = ANY(${ids})
  `).map(x => String(x.row_id)));
  // This job's rows of the day that may hold a block's quantity, checked
  // below against each row's own submit.
  const days = [...new Set(cands.map(r => dateKey(r.date)))];
  const stored = await storedHolders(sql, { companyCode, division, projectId, days });
  const holders = own ? stored.filter(s => own.has(s.id)) : stored.slice();
  const zero = new Set(), kept = [];
  for (const r of cands) {
    const id = String(r.id);
    if (taken.has(id)) continue;
    if (holders.some(h => holds(h, r, ms))) zero.add(id);
    else { holders.push(r); kept.push(r); }
  }
  const rows = zero.size
    ? landing.map(r => (r && zero.has(String(r.id)) ? Object.assign({}, r, { quantity: 0 }) : r))
    : landing;
  return { rows, keptOn: kept.map(r => String(r.id)), zeroed: [...zero], kept, own, ms };
}

/**
 * After the insert: where two requests of one submit, handled at once, each
 * kept a block's quantity, more than one row of the block holds it. The
 * earliest minted keeps it; the others, still as they landed, get 0 (and
 * their new time, so open pages' rows feed brings the 0). Returns the row ids
 * set to 0 (any request's), none where the block's quantity is on one row.
 */
async function settle(sql, { companyCode, division, projectId, fix }) {
  if (!fix || !Array.isArray(fix.kept) || !fix.kept.length) return [];
  const days = [...new Set(fix.kept.map(r => dateKey(r.date)))];
  const stored = await storedHolders(sql, { companyCode, division, projectId, days });
  const pool = fix.own ? stored.filter(s => fix.own.has(s.id)) : stored;
  const zero = new Set();
  for (const k of fix.kept) {
    const group = pool.filter(s => s.id === String(k.id) || holds(s, k, fix.ms));
    if (group.length < 2) continue;
    const first = group.reduce((a, b) => (mintedBefore(b, a) ? b : a));
    group.forEach(s => { if (s !== first && s.fresh) zero.add(s.id); });
  }
  if (!zero.size) return [];
  return (await sql`
    UPDATE daily_tracking SET quantity = 0, updated_at = NOW()
    WHERE company_code = ${companyCode} AND division = ${division} AND project_id = ${String(projectId)}
      AND row_id = ANY(${[...zero]}) AND quantity <> 0
      AND updated_at = created_at AND created_at > NOW() - ${FRESH}::interval
    RETURNING row_id
  `).map(x => String(x.row_id));
}

module.exports = { plan, settle, oldFormBlocks, oldFormSingle, uidTime, SAME_SUBMIT_MS, HOLD_MS };
// One submit's rows and which of them the form put first, for the review
// list of days stored before the fix (api/lib/qty-review.js).
module.exports.mintedBefore = mintedBefore;
module.exports.plainRow = plainRow;
