'use strict';
/**
 * A Trucking or Inventory entry's link to the Daily Tracking row it drew
 * (`tr_row_id`, `inv_row_id`), as an out-of-date job page's saves leave it.
 *
 * A job page lets go of an entry's link before the row goes: it saves the
 * entries with the link cut (_detachLinkedRows), then deletes the row. A
 * page from before build 5 (api/lib/page-rev.js) still deletes one row at a
 * time, but not a sub code's rows across the jobs: that delete is refused
 * whole, with the bid lines it goes with. Its save of the entries had landed
 * first, so the rows and the bid lines stayed while their entries no longer
 * named them: the next edit of the entry wrote nothing to its row, and the
 * job's Equipment figures counted the truck twice (once by its row, once by
 * the entry, which is counted on its own only when it names no row).
 *
 * So a save of the entries from such a page keeps an entry's stored link
 * where it cuts it and the row is still in Daily Tracking (keepLinksOfOldPage),
 * and a delete of rows lets go of every entry linked to them, on the server
 * (unlinkTruckingRows here; api/lib/inventory-links.js for the inventory):
 * the page's own delete of one row, which follows its save, then takes the
 * link with it, whichever of the two lands first. After the save is written,
 * the rows it kept links to are read again (letGoOfGoneRows): one deleted
 * between the read and the write lets go of its entries there, so no link
 * is left naming a row that is gone.
 *
 * Under a compare-and-set on the list's updated_at, read again and retried
 * CAS_ATTEMPTS times: a save of the list between the read and the write is
 * not undone.
 */

const { CAS_ATTEMPTS } = require('./po-sync');

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// The row an entry is linked to by `field`, where it is linked to one.
const linkOf = (e, field) => (isObj(e) && e[field] !== undefined && e[field] !== null && String(e[field]) !== '')
  ? String(e[field]) : null;
const idOf = e => (isObj(e) && e.id !== undefined && e.id !== null && String(e.id) !== '' ? String(e.id) : null);

/**
 * Let every entry of the division's trucking list that is linked to one of
 * `rowIds` go of it (`tr_row_id` null), nothing else changed, and the same
 * in its mirror (trucking_entries). Answers how many entries it changed.
 * Throws when the list could not be written after CAS_ATTEMPTS rounds; the
 * callers log that and go on.
 */
async function unlinkTruckingRows(sql, companyCode, division, rowIds) {
  const ids = new Set((rowIds || []).filter(id => id !== undefined && id !== null && String(id) !== '').map(String));
  if (!division || !ids.size) return 0;
  const scoped = `${companyCode}:fct_trucking:${division}`;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const cur = await sql`SELECT value, updated_at::text AS t FROM app_data WHERE key = ${scoped}`;
    if (!cur.length || !Array.isArray(cur[0].value)) return 0;
    let changed = 0;
    const next = cur[0].value.map(e => {
      const id = linkOf(e, 'tr_row_id');
      if (id === null || !ids.has(id)) return e;
      changed++;
      return Object.assign({}, e, { tr_row_id: null });
    });
    if (!changed) return 0;
    const wrote = await sql`
      UPDATE app_data SET value = ${JSON.stringify(next)}, updated_at = NOW()
      WHERE key = ${scoped} AND updated_at::text IS NOT DISTINCT FROM ${cur[0].t}::text
      RETURNING 1 AS ok
    `;
    if (wrote.length) {
      try {
        await sql`
          UPDATE trucking_entries SET tr_row_id = NULL
          WHERE company_code = ${companyCode} AND division = ${division} AND tr_row_id = ANY(${[...ids]})
        `;
      } catch (err) { console.error('[row-links] trucking mirror', division, err.message); }
      return changed;
    }
  }
  throw new Error(`others were saving the ${division} trucking list at the same moment`);
}

/**
 * The entries an out-of-date page saves (`sent`), each that cuts its link
 * (`field`) where the stored entry of its id (`stored`) has one to a row
 * still in Daily Tracking given that link back. Answers { list, kept }: the
 * entries to write, and the rows whose links were kept. Anything else the
 * save sends is left as sent. Throws where Daily Tracking cannot be read.
 */
async function keepLinksOfOldPage(sql, companyCode, division, sent, stored, field) {
  if (!Array.isArray(sent) || !Array.isArray(stored)) return { list: sent, kept: [] };
  const storedById = new Map();
  stored.forEach(e => { const id = idOf(e); if (id !== null && !storedById.has(id)) storedById.set(id, e); });
  const asked = new Map();
  sent.forEach((e, i) => {
    const id = idOf(e);
    if (id === null || linkOf(e, field) !== null) return;
    const was = storedById.get(id);
    const link = linkOf(was, field);
    if (link !== null) asked.set(i, { link, raw: was[field] });
  });
  if (!asked.size) return { list: sent, kept: [] };
  const rows = [...new Set([...asked.values()].map(a => a.link))];
  const live = await sql`
    SELECT row_id FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${rows})
  `;
  const still = new Set(live.map(r => String(r.row_id)));
  const kept = new Set();
  const list = sent.map((e, i) => {
    const a = asked.get(i);
    if (!a || !still.has(a.link)) return e;
    kept.add(a.link);
    return Object.assign({}, e, { [field]: a.raw });
  });
  return { list, kept: [...kept] };
}

/**
 * The rows a save kept links to (`rowIds`), read again once it is written:
 * each gone from Daily Tracking since, its entries let go of it (`unlink`,
 * unlinkTruckingRows or unlinkInventoryRows). Answers the rows let go of.
 */
async function letGoOfGoneRows(sql, companyCode, division, rowIds, unlink) {
  const ids = [...new Set((rowIds || []).map(String))];
  if (!ids.length) return [];
  const live = await sql`
    SELECT row_id FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${ids})
  `;
  const still = new Set(live.map(r => String(r.row_id)));
  const gone = ids.filter(id => !still.has(id));
  if (gone.length) await unlink(sql, companyCode, division, gone);
  return gone;
}

module.exports = { unlinkTruckingRows, keepLinksOfOldPage, letGoOfGoneRows };
