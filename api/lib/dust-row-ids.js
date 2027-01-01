'use strict';
/**
 * Dust Control Tracking rows under an id of the company's own.
 *
 * dust_control_entries is keyed on the row id alone, across every company,
 * while each company's tracking is its own. A row a company sends with an id
 * another company's row already holds is stored under an id of its own
 * instead: <id>~<company>, or, where another company's row holds that as
 * well, the first of <id>~<company>~2, ~3, … that no row holds. It is found
 * there again on every resend of the old id, so a page that keeps the old id
 * (it takes the new one from its next read; pages stay open for days) updates
 * that one row rather than adding a copy each time, and its deletes of the
 * old id reach it. No save is ever refused over an id: every dust.html build
 * read a refusal as "not sent again" and lost the entry at its next read.
 *
 * Its Intercompany entries follow the row to its id (renameIcSourceIds), and a
 * billing list sent from a page still holding the old id is pointed at it
 * (mapIcSourceIds): entries find their row by source_id === row id, so one
 * left under the old id kept its old price and the page billed the row a
 * second time under the new one.
 *
 * Never for a payroll id (tsd-…): those are minted per entry and guarded on
 * their own (api/dust-rows.js _guardInjectedRows).
 */
const { isInjectedDustRowId } = require('./dust-injected');
const { IC_SOURCES } = require('./ic-sources');

const IC_BILLING = 'fct_intercompany_billing_entries';
const IC_REMOVED = 'fct_intercompany_removed_entries';

function companyRowId(id, companyCode, n) {
  return n > 1 ? `${id}~${companyCode}~${n}` : `${id}~${companyCode}`;
}

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isTrackingEntry = e => isObj(e) && e.source === IC_SOURCES.DUST_TRACKING && e.source_id != null && e.source_id !== '';

/**
 * Where each of these ids is, or goes, in this company's tracking: a Map of
 * id → { to, own }. `own`: this company's row holds `to`. Otherwise `to` is
 * where a new row sent with the id is stored: the id itself where no other
 * company's row holds it, else the first company id no row holds.
 *
 * A company id this company already holds wins over the id itself, even once
 * that is free again (the other company deleted its row): a page still
 * holding the old id updates the row it has rather than adding a copy.
 * Payroll ids and blanks are left out.
 */
async function resolveRowIds(sql, companyCode, ids) {
  const out = new Map();
  const asked = [...new Set((ids || []).filter(id => id != null && id !== '').map(String))]
    .filter(id => !isInjectedDustRowId(id));
  if (!asked.length) return out;
  const held = await sql`
    SELECT id, company_code FROM dust_control_entries
    WHERE id = ANY(${asked.concat(asked.map(id => companyRowId(id, companyCode)))})
  `;
  const holder = new Map((Array.isArray(held) ? held : []).map(r => [String(r.id), r.company_code]));
  const deep = [];
  for (const id of asked) {
    const first = companyRowId(id, companyCode);
    const hId = holder.get(id), hFirst = holder.get(first);
    if (hId === companyCode) out.set(id, { to: id, own: true });
    else if (hFirst === companyCode) out.set(id, { to: first, own: true });
    else if (hId == null && hFirst == null) out.set(id, { to: id, own: false });
    else deep.push(id);
  }
  if (!deep.length) return out;

  // The rest of each chain, ~2 on. Read only where another company's row
  // holds the id or its company id (a collision: a crafted id or a race), so
  // a scan by prefix is rare.
  const prefixes = deep.map(id => companyRowId(id, companyCode) + '~');
  const chain = await sql`
    SELECT d.id, d.company_code, p.prefix
    FROM dust_control_entries d
    JOIN unnest(${prefixes}::text[]) AS p(prefix) ON starts_with(d.id, p.prefix)
  `;
  const taken = new Map(prefixes.map(p => [p, new Map()]));
  for (const r of (Array.isArray(chain) ? chain : [])) {
    const p = String(r.prefix), rest = String(r.id).slice(p.length);
    if (!taken.has(p) || !/^[1-9]\d{0,8}$/.test(rest) || Number(rest) < 2) continue;
    taken.get(p).set(Number(rest), r.company_code);
  }
  for (const id of deep) {
    const first = companyRowId(id, companyCode);
    const mine = taken.get(first + '~');
    const ownN = [...mine].filter(([, co]) => co === companyCode).map(([n]) => n).sort((a, b) => a - b)[0];
    if (ownN) { out.set(id, { to: companyRowId(id, companyCode, ownN), own: true }); continue; }
    if (holder.get(id) == null) { out.set(id, { to: id, own: false }); continue; }
    if (holder.get(first) == null) { out.set(id, { to: first, own: false }); continue; }
    let n = 2;
    while (mine.has(n)) n++;
    out.set(id, { to: companyRowId(id, companyCode, n), own: false });
  }
  return out;
}

/**
 * Point this company's Intercompany entries for dust rows now stored under
 * another id at that id: the billing list (and its mirror, which the
 * recovery reads) and the removals. `moves`: a Map of old id → id stored
 * under. An entry is left where one for the new id is already there (two
 * entries for one row would bill it twice). Written on the stored value's
 * stamp, read again where another save landed in between (three tries);
 * a list still unwritten is left for mapIcSourceIds on the page's next sync.
 */
async function renameIcSourceIds(sql, companyCode, moves) {
  if (!moves || !moves.size) return { renamed: 0 };
  let renamed = 0;
  for (const key of [IC_BILLING, IC_REMOVED]) {
    const scoped = `${companyCode}:${key}`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const cur = await sql`SELECT value, updated_at::text AS ts FROM app_data WHERE key = ${scoped}`;
      if (!Array.isArray(cur) || !cur.length || !Array.isArray(cur[0].value)) break;
      const list = cur[0].value;
      const present = new Set(list.filter(isTrackingEntry).map(e => String(e.source_id)));
      let changed = 0;
      const next = list.map(e => {
        if (!isTrackingEntry(e)) return e;
        const to = moves.get(String(e.source_id));
        if (!to) return e;
        if (present.has(to)) {
          console.warn(`[dust-row-ids] ${scoped}: entry ${e.id} left on ${e.source_id}: one for ${to} is there already`);
          return e;
        }
        changed++;
        return Object.assign({}, e, { source_id: to });
      });
      if (!changed) break;
      const wrote = await sql`
        UPDATE app_data SET value = ${JSON.stringify(next)}::jsonb, updated_at = NOW()
        WHERE key = ${scoped} AND updated_at = ${cur[0].ts}::timestamptz
        RETURNING key
      `;
      if (Array.isArray(wrote) && !wrote.length) continue;
      renamed += changed;
      if (key === IC_BILLING) {
        try {
          const { syncForKey } = require('./sync-normalized');
          await syncForKey(sql, companyCode, IC_BILLING, next);
        } catch (err) { console.error('[dust-row-ids] IC mirror after rename:', err.message); }
      }
      break;
    }
  }
  return { renamed };
}

/**
 * A billing list as sent from a page that may still hold a dust row's old
 * id (until its next read): a dust entry naming an id this company's row is
 * stored under another id of names that id. One entry stands for each such
 * row: one of the list naming the new id already, else the stored entry the
 * page sent back under the old id, else the first; any other the page made
 * for the row (it found no entry under the id it holds) is left out, and the
 * page updates the one that stands once it holds the new id. A new entry
 * for a row Intercompany removed the billing of (under either id) is left
 * out too: the removal follows the row to its new id, where the page, which
 * looks it up by the id it holds, no longer finds it until its next read.
 * Only entries new or naming another row than the stored list has them are
 * looked up.
 */
async function mapIcSourceIds(sql, companyCode, sent, stored) {
  if (!Array.isArray(sent)) return sent;
  const storedById = new Map((Array.isArray(stored) ? stored : []).filter(isObj).map(e => [String(e.id), e]));
  const asks = new Set(sent.filter(e => {
    if (!isTrackingEntry(e)) return false;
    const s = storedById.get(String(e.id));
    return !(s && String(s.source_id) === String(e.source_id));
  }));
  if (!asks.size) return sent;
  const where = await resolveRowIds(sql, companyCode, [...asks].map(e => e.source_id));
  const moved = new Map();
  for (const e of asks) {
    const w = where.get(String(e.source_id));
    if (w && w.own && w.to !== String(e.source_id)) moved.set(e, w.to);
  }
  if (!moved.size) return sent;
  const removedRows = await sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:${IC_REMOVED}`}`;
  const removedList = Array.isArray(removedRows) && removedRows.length && Array.isArray(removedRows[0].value) ? removedRows[0].value : [];
  const removed = new Set(removedList.filter(isTrackingEntry).map(t => String(t.source_id)));
  for (const [e, to] of [...moved]) {
    if (storedById.has(String(e.id)) || !(removed.has(to) || removed.has(String(e.source_id)))) continue;
    console.warn(`[dust-row-ids] ${companyCode}: billing entry ${e.id} for row ${e.source_id} left out: Intercompany removed that row's billing (stored under ${to})`);
    moved.set(e, null);
  }
  const targets = new Set([...moved.values()].filter(Boolean));
  const stands = new Map();
  for (const e of sent) {
    if (!moved.has(e) && isTrackingEntry(e) && targets.has(String(e.source_id)) && !stands.has(String(e.source_id))) stands.set(String(e.source_id), e);
  }
  for (const [e, to] of moved) if (to && !stands.has(to) && storedById.has(String(e.id))) stands.set(to, e);
  for (const [e, to] of moved) if (to && !stands.has(to)) stands.set(to, e);
  const out = [];
  for (const e of sent) {
    if (!moved.has(e)) { out.push(e); continue; }
    const to = moved.get(e);
    if (!to) continue;   // its billing removed in Intercompany (above)
    if (stands.get(to) !== e) {
      console.warn(`[dust-row-ids] ${companyCode}: billing entry ${e.id} for row ${e.source_id} left out: entry ${stands.get(to).id} stands for that row, stored under ${to}`);
      continue;
    }
    out.push(Object.assign({}, e, { source_id: to }));
  }
  return out;
}

module.exports = { companyRowId, resolveRowIds, renameIcSourceIds, mapIcSourceIds };
