'use strict';
/**
 * An Inventory entry's link to the Daily Tracking row it drew (`inv_row_id`),
 * let go of on the server when that row is deleted.
 *
 * The Inventory tab is level 3 and admin. A job picked on an entry adds a
 * Daily Tracking row for the material it delivered, and the entry names that
 * row. A row can be deleted from Daily Tracking at level 2 and up, and the
 * entry must then let go of it: left pointing at a row that is gone, its next
 * edit writes nothing to the job, and it still reads as delivered to one.
 * The job pages did that on their own copy of the inventory and saved it
 * whole (_detachLinkedRows). Below level 3 the inventory is no longer read
 * (api/data/[key].js), so a page there holds no copy to do it on: it is done
 * here, by every delete of Daily Tracking rows (api/daily-rows.js), and for a
 * save of the inventory from below level 3, whose stored entries are
 * otherwise kept as they are.
 *
 * Under a compare-and-set on the list's updated_at, read again and retried
 * CAS_ATTEMPTS times: an inventory save that lands between the read and the
 * write is not undone.
 */

const { CAS_ATTEMPTS } = require('./po-sync');
const { syncForKey } = require('./sync-normalized');

// Each job division's inventory list (the pages' key for it).
const INVENTORY_KEYS = Object.freeze({
  turf:   'fct_inventory',
  paving: 'fct_paving_inventory',
  kiewit: 'fct_kiewit_inventory',
  mansio: 'fct_mansio_inventory',
});

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// The row an entry is linked to, where it is linked to one.
const linkOf = e => (isObj(e) && e.inv_row_id !== undefined && e.inv_row_id !== null && String(e.inv_row_id) !== '')
  ? String(e.inv_row_id) : null;

/**
 * Let every entry of the division's inventory that is linked to one of
 * `rowIds` go of it (`inv_row_id` null), nothing else changed. Answers how
 * many entries it changed. Throws when the list could not be written after
 * CAS_ATTEMPTS rounds; the callers log that and go on.
 */
async function unlinkInventoryRows(sql, companyCode, division, rowIds) {
  const key = INVENTORY_KEYS[division];
  const ids = new Set((rowIds || []).filter(id => id !== undefined && id !== null && String(id) !== '').map(String));
  if (!key || !ids.size) return 0;
  const scoped = `${companyCode}:${key}`;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const cur = await sql`SELECT value, updated_at::text AS t FROM app_data WHERE key = ${scoped}`;
    if (!cur.length || !Array.isArray(cur[0].value)) return 0;
    let changed = 0;
    const next = cur[0].value.map(e => {
      const id = linkOf(e);
      if (id === null || !ids.has(id)) return e;
      changed++;
      return Object.assign({}, e, { inv_row_id: null });
    });
    if (!changed) return 0;
    const wrote = await sql`
      UPDATE app_data SET value = ${JSON.stringify(next)}, updated_at = NOW()
      WHERE key = ${scoped} AND updated_at::text IS NOT DISTINCT FROM ${cur[0].t}::text
      RETURNING 1 AS ok
    `;
    if (wrote.length) {
      // Turf's inventory is mirrored (inventory_items): from what was stored.
      try { await syncForKey(sql, companyCode, key, next); }
      catch (err) { console.error('[inventory-links] mirror', key, err.message); }
      return changed;
    }
  }
  throw new Error(`others were saving ${key} at the same moment`);
}

/**
 * The rows a save of the inventory from below level 3 lets go of: those
 * stored entries are linked to whose entry, as sent (by id), is linked to
 * nothing, and that are no longer in Daily Tracking. Nothing else the save
 * holds is taken (api/data/[key].js keeps the stored entries).
 */
async function rowsLetGoBySave(sql, companyCode, division, sent) {
  const key = INVENTORY_KEYS[division];
  if (!key || !Array.isArray(sent)) return [];
  const sentById = new Map();
  sent.forEach(e => { if (isObj(e) && e.id !== undefined && e.id !== null && String(e.id) !== '') sentById.set(String(e.id), e); });
  const cur = await sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:${key}`}`;
  const stored = cur.length && Array.isArray(cur[0].value) ? cur[0].value : [];
  const asked = new Set();
  stored.forEach(e => {
    const id = linkOf(e);
    if (id === null || !isObj(e) || e.id === undefined || e.id === null) return;
    const s = sentById.get(String(e.id));
    if (s && linkOf(s) === null) asked.add(id);
  });
  if (!asked.size) return [];
  const live = await sql`
    SELECT row_id FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${[...asked]})
  `;
  const still = new Set(live.map(r => String(r.row_id)));
  return [...asked].filter(id => !still.has(id));
}

module.exports = { INVENTORY_KEYS, unlinkInventoryRows, rowsLetGoBySave };
