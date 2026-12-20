'use strict';
/**
 * A supplier renamed: its contacts, the Procurement rows that name it as
 * their Vendor, and the division's purchase orders that name it, moved to
 * the new name.
 *
 * Suppliers have no ids: they are the name entries of a division's lists
 * record, and a contact, a Procurement row and an order belong to one by
 * NAME. So a rename moves each of them too. Two callers run these:
 *   - the contacts route's rename (POST /api/supplier-contacts?action=rename,
 *     api/supplier-contacts.js), which the Suppliers tab calls after it has
 *     saved the list with the new name;
 *   - the list endpoint's rename of a supplier (api/lib/list-entries.js),
 *     which renames the list entry and then runs these for the same names,
 *     so the list and the records move in one request.
 *
 * Which statement moves the contacts is chosen by the route's own test,
 * never by how the list folds a name:
 *   - a change in letter case only ("acme" to "Acme"): recaseStatement. The
 *     contacts are the same supplier's, so nothing can merge: their label is
 *     changed. renameStatement would match each moving contact against
 *     itself as a duplicate (`lower(supplier_name) = lower(to)`) and remove
 *     every one of them softly;
 *   - anything else, a change in spacing only included ("Acme  Supply" to
 *     "Acme Supply"): renameStatement, sent again on a unique violation (a
 *     contact saved under `to` between its snapshot and its write). The
 *     re-case statement on a spacing-only change fails as a whole where the
 *     same person is saved under both spellings (the unique index keys on
 *     lower(supplier_name) with the email); renameStatement merges the two.
 * Then renamePOs, for either.
 *
 * Nothing here runs a statement when it is required.
 */

const { poCapabilities } = require('./auth');
const poSync = require('./po-sync');

// One supplier, however its name was spaced: the page matches an order or a
// row to a supplier trimmed, lower-cased and with each run of white space (a
// non-breaking space pasted from a web page or a spreadsheet included) read
// as one space — so a rename moves every order and row the page takes for
// `from`. SUP_WS is the same run, for Postgres (whose \s alone does not take
// a non-breaking space). Contacts are still matched by lower() alone: two
// spellings can each hold the same person (the unique indexes key on
// lower(supplier_name)), and moving both onto `to` in one statement would
// collide.
const supKey = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase();
const SUP_WS = '[\\s\\u00a0]+';

// What a rename says about the purchase orders (renamePOs).
const poAnswer = po => ({ pos: po.pos, po_ids: po.ids, ...(po.error ? { po_error: po.error } : {}) });

/**
 * Move every live contact of supplier `from` to `to`, in one statement —
 * and the Procurement rows naming `from` as their Vendor (`vendors`), deleted
 * ones too, so one restored later ("removed earlier" on Send to Procurement)
 * comes back under the supplier's current name. Each such row's version
 * moves, so a page showing its job picks the new name up on its next poll.
 *
 * A contact `to` already has (the same email, or with no email the same name)
 * is not moved on top of it: the existing one takes whatever it was missing
 * (name, phone) from the one moving, and the one moving is soft-deleted. So a
 * supplier renamed onto another one ends with one copy of each person.
 *
 * The CTEs see one snapshot and touch disjoint rows — `to`'s contacts, and
 * `from`'s — so nothing is updated twice. Re-casing a name ("acme" → "Acme")
 * is the same supplier and is a plain rename.
 */
function renameStatement(sql, { company, division, who }, from, to) {
  return sql`
    WITH moving AS (
      SELECT id, name, email, phone FROM supplier_contacts
       WHERE company_code = ${company} AND division = ${division} AND deleted_at IS NULL
         AND lower(supplier_name) = lower(${from})
    ), dup AS (
      SELECT m.id AS mid, t.id AS tid, m.name, m.phone
        FROM moving m
        JOIN supplier_contacts t
          ON t.company_code = ${company} AND t.division = ${division} AND t.deleted_at IS NULL
         AND lower(t.supplier_name) = lower(${to})
         AND ((m.email <> '' AND lower(t.email) = lower(m.email))
           OR (m.email = '' AND t.email = '' AND lower(t.name) = lower(m.name)))
    ), filled AS (
      UPDATE supplier_contacts t SET
        name  = CASE WHEN t.name  = '' THEN d.name  ELSE t.name  END,
        phone = CASE WHEN t.phone = '' THEN d.phone ELSE t.phone END,
        updated_at = NOW(), updated_by = ${who}
        FROM dup d
       WHERE t.id = d.tid AND ((t.name = '' AND d.name <> '') OR (t.phone = '' AND d.phone <> ''))
      RETURNING t.id
    ), merged AS (
      UPDATE supplier_contacts
         SET deleted_at = NOW(), deleted_by = ${who}, updated_at = NOW(), updated_by = ${who}
       WHERE id IN (SELECT mid FROM dup)
      RETURNING id
    ), moved AS (
      UPDATE supplier_contacts
         SET supplier_name = ${to}, updated_at = NOW(), updated_by = ${who}
       WHERE id IN (SELECT id FROM moving) AND id NOT IN (SELECT mid FROM dup)
      RETURNING id
    ), vendors AS (
      UPDATE procurement_items
         SET vendor = ${to}, version = version + 1, updated_at = NOW(), updated_by = ${who}
       WHERE company_code = ${company} AND division = ${division}
         AND lower(btrim(regexp_replace(vendor, ${SUP_WS}, ' ', 'g'))) = ${supKey(from)} AND vendor <> ${to}
      RETURNING id
    )
    SELECT (SELECT count(*) FROM moved)::int   AS moved,
           (SELECT count(*) FROM merged)::int  AS merged,
           (SELECT count(*) FROM filled)::int  AS filled,
           (SELECT count(*) FROM vendors)::int AS rows`;
}

/**
 * Rename the supplier on the division's purchase orders. Procurement fills a
 * row's PO # from the job's order with its codes AND its vendor, so orders
 * left on the old name would drop every row that was on one to "Not Ordered"
 * (and Late), and "Create PO from selected" would raise a second order.
 *
 * Done here, not by the page: the page's copy of the order list can be
 * minutes old (its poll does not take a new list while a box has focus, and
 * on Admin > Suppliers one nearly always has), and saving that copy whole put
 * back orders colleagues had deleted and undid their approvals. This touches
 * ONLY the Supplier of the orders that name `from`, on the stored list as it
 * is at the instant of the write — a compare-and-set that starts again from a
 * fresh read whenever someone else saved in between (api/lib/po-sync.js) —
 * then the normalized mirror and the job cost rows those orders' own
 * deliveries made (the rows a Daily Tracking delivery came from keep their
 * own supplier, as on every purchasing save).
 */
async function renamePOs(sql, payload, scope, from, to) {
  // The contacts and rows are renamed by now: a failure here is reported
  // with them (po_error), not as a failed rename.
  try { return await renamePOsNow(sql, payload, scope, from, to); } catch (err) {
    console.error('[supplier-contacts] rename: purchase orders not renamed:', err.message);
    return { pos: 0, ids: [], error: 'failed' };
  }
}
async function renamePOsNow(sql, payload, { company, division }, from, to) {
  const key = poSync.blobKeyFor(company, division);
  const k = supKey;
  const names = po => po && k(po.supplier) === k(from) && po.supplier !== to;
  if (!poCapabilities(payload, division).canUpload) {
    // Not allowed to change orders: said only when there is one to change.
    const { list } = await poSync.readPOBlob(sql, key);
    return list.some(names) ? { pos: 0, ids: [], error: 'no_access' } : { pos: 0, ids: [] };
  }
  let hit = [];
  const saved = await poSync.mutatePOBlob(sql, key, list => {
    hit = [];
    const next = list.map(po => {
      if (!names(po)) return po;
      const renamed = { ...po, supplier: to };
      hit.push(renamed);
      return renamed;
    });
    return hit.length ? next : null;
  });
  if (!saved.ok) return { pos: 0, ids: [], error: 'busy' };
  if (!saved.changed || !hit.length) return { pos: 0, ids: [] };
  const ids = hit.map(po => String(po.id));
  // The stored list is the truth on read; these follow it, best effort.
  try {
    await sql`
      UPDATE purchase_orders SET supplier = ${to}, updated_at = NOW()
       WHERE company_code = ${company} AND division = ${division} AND id = ANY(${ids}::text[])`;
    const rowIds = [...new Set(hit.flatMap(po => (Array.isArray(po.lines) ? po.lines : [])
      .filter(l => l && l.po_row_id && !poSync.isDailyLine(l)).map(l => String(l.po_row_id))))];
    if (rowIds.length) {
      await sql`
        UPDATE daily_tracking SET supplier = ${to}, updated_at = NOW()
         WHERE company_code = ${company} AND division = ${division}
           AND row_id = ANY(${rowIds}::text[]) AND timesheet_entry_id IS NULL`;
    }
  } catch (err) {
    console.error('[supplier-contacts] rename: PO mirror / cost rows not updated:', err.message);
  }
  return { pos: hit.length, ids };
}
/**
 * The contacts route's re-case: `from` and `to` differ only in letter case,
 * so they name the same supplier, and nothing can merge. Every live contact
 * of the supplier (`lower(supplier_name) = lower(from)`) not already labelled
 * `to` takes the label `to`, and so does every Procurement row whose Vendor
 * folds to the supplier (supKey) and is not `to` already. One statement;
 * answers one row { moved, rows }. `who` is the name stamped as updated_by
 * (scope.who where not given).
 */
function recaseStatement(sql, { company, division, who: scopeWho }, from, to, who) {
  const by = who === undefined ? scopeWho : who;
  return sql`
    WITH moved AS (
      UPDATE supplier_contacts SET supplier_name = ${to}, updated_at = NOW(), updated_by = ${by}
       WHERE company_code = ${company} AND division = ${division} AND deleted_at IS NULL
         AND lower(supplier_name) = lower(${from}) AND supplier_name <> ${to}
       RETURNING id
    ), vendors AS (
      UPDATE procurement_items
         SET vendor = ${to}, version = version + 1, updated_at = NOW(), updated_by = ${by}
       WHERE company_code = ${company} AND division = ${division}
         AND lower(btrim(regexp_replace(vendor, ${SUP_WS}, ' ', 'g'))) = ${supKey(from)} AND vendor <> ${to}
       RETURNING id
    )
    SELECT (SELECT count(*) FROM moved)::int AS moved, (SELECT count(*) FROM vendors)::int AS rows`;
}

module.exports = { supKey, SUP_WS, poAnswer, renameStatement, recaseStatement, renamePOs, renamePOsNow };
