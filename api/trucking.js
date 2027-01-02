'use strict';
/**
 * GET /api/trucking?division=turf  — all trucking entries for a division
 *                                    (to the sales level without rates)
 * PUT /api/trucking?division=turf  — full sync: { truckingEntries: [...] };
 *                                    below level 3 the rates are kept on the
 *                                    server (api/lib/trucking-keep.js); in
 *                                    the four job divisions merged onto the
 *                                    list as stored (api/lib/linked-entries.js);
 *                                    ?force=1 (a wipe) taken only from level 3
 *                                    and admin
 * POST /api/trucking?division=turf — one ticket, its cost row and its mirror
 *                                    row in one write: { rid, op, ... }
 *                                    (api/lib/linked-entries.js handlePost)
 *
 * `division` defaults to 'turf' for backward compatibility.
 * Primary source: trucking_entries normalized table (filtered by division).
 * Fallback:       app_data JSON blob (fct_trucking:<division>) when table is empty.
 */
const { neon }            = require('@neondatabase/serverless');
const { requireDivision, mayPriceBid, isSalesIn } = require('./lib/auth');
// A save that would wipe the list: refused (api/lib/wipe-guard.js).
const { checkWipe, refuseWipe, refuseUnchecked } = require('./lib/wipe-guard');
// A machine renamed from the equipment register, saved by its old name from a
// tab loaded before the rename, is saved under the new one.
const { renameRecords } = require('./lib/equipment-rename');
// Rates below level 3 kept on the server (api/lib/trucking-keep.js).
const {
  keepTruckingRates, listNeeded, movedFrom, rateTier, newLinks, withLinksKept, SQL_TRUCK_CLASS_RE, SQL_RATE_LEAD_RE,
} = require('./lib/trucking-keep');
const { readDivisionLists } = require('./lib/division-lists');
// The sales level is sent no rate (api/lib/money-redact.js).
const { truckingEntryWithoutMoney, noStore } = require('./lib/money-redact');
// An out-of-date job page's save keeps an entry's link to a row still in
// Daily Tracking (api/lib/row-links.js).
const { isCurrentPage } = require('./lib/page-rev');
const { keepLinksOfOldPage, letGoOfGoneRows, unlinkTruckingRows } = require('./lib/row-links');
// The ticket endpoint, and old tabs' whole lists merged (api/lib/linked-entries.js).
const linked = require('./lib/linked-entries');

function safeFloat(v) {
  const f = parseFloat(v);
  return isNaN(f) ? null : f;
}

function safeDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return s.length === 10 ? s : null;
}

/** Map a DB trucking_entries row → frontend truckingEntry object */
function dbToTR(r) {
  return {
    id:              r.id,
    tr_number:       r.tr_number       || '',
    driver:          r.driver          || '',
    truck_type:      r.truck_type      || '',
    project_id:      r.project_id      || '',
    date:            safeDate(r.date) || '',
    material_hauled: r.material_hauled || '',
    loads:           r.loads  != null ? String(r.loads)  : '',
    rate:            r.rate   != null ? String(r.rate)   : '',
    hours:           r.hours  != null ? String(r.hours)  : '',
    status:          r.status          || 'pending',
    notes:           r.notes           || '',
    cost_code:       r.cost_code       || '',
    sub_code:        r.sub_code        || '',
    status_changed_at: r.status_changed_at ? String(r.status_changed_at) : undefined,
    status_changed_by: r.status_changed_by || undefined,
    tr_row_id:       r.tr_row_id       || undefined,
  };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // A ticket op names its division in the query, one of the four job
  // divisions; nothing is read before that is so.
  if (req.method === 'POST') {
    const bad = linked.queryDivisionProblem(req);
    if (bad) return res.status(400).json({ error: bad });
  }

  const guard = await requireDivision(req, res);
  if (!guard) return;
  const { payload, division } = guard;

  const { companyCode } = payload;
  const blobKey  = `${companyCode}:fct_trucking:${division}`;
  const sql = neon(process.env.DATABASE_URL);

  try {
    // ── GET ──────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      // A truck's rate is trucking money: level 1 and up see it, the sales
      // level does not (it follows its jobs' trucking, not their cost). Its
      // entries come without `rate` (nor the server's `rate_was`), and the
      // answer says so; a save of them keeps the stored rates (PUT, below).
      // What is sent depends on who asks, so the browser keeps no copy.
      noStore(res);
      const hideRates = isSalesIn(payload, division);
      // Each ticket with the versions of its writes (_c, _t, _l, _e); what
      // is kept of who added it (_r, _a, _ab) is not sent (linked-entries.js).
      const send = list => res.json(hideRates
        ? { truckingEntries: list.map(e => linked.ticketShown(truckingEntryWithoutMoney(e), 'sales')), moneyHidden: true }
        : { truckingEntries: list.map(e => linked.ticketShown(e, 'full')) });

      // JSON blob is the source of truth — PUT always awaits a write to it.
      const blobRows = await sql`
        SELECT value FROM app_data WHERE key = ${blobKey}
      `;
      const blob = blobRows.length ? blobRows[0].value : null;
      const list = Array.isArray(blob) ? blob : [];

      // The four job divisions: a list stored, empty or not, is the list, as
      // their saves read it (linked-entries.js listOf). A row of the second
      // copy that no stored list holds is a leftover (an old emptying save's
      // or a forced wipe's): never shown, so no page can save it back, and
      // listed for an admin in Manage System → Data Check
      // (api/company/ticket-leftovers.js). The second copy is read only
      // where no list is stored. Other divisions: as before.
      if (list.length > 0 || (linked.DIVISIONS.includes(division) && Array.isArray(blob))) {
        return send(list);
      }

      // ── Fallback: normalized table filtered by division ──
      const rows = await sql`
        SELECT * FROM trucking_entries
        WHERE  company_code = ${companyCode} AND division = ${division}
        ORDER  BY created_at ASC
      `;

      return send(rows.map(dbToTR));
    }

    // ── PUT (full sync) ───────────────────────────────────────────────────
    if (req.method === 'PUT') {
      if (!Array.isArray((req.body || {}).truckingEntries)) {
        return res.status(400).json({ error: 'truckingEntries array required' });
      }
      let truckingEntries = await renameRecords(sql, companyCode, division, req.body.truckingEntries, 'truck_type', { field: 'project_id' });

      // What is stored, read whatever ?force says: the wipe checks below and
      // the rates kept by entry id both start from it. A read that fails is
      // not an empty list: nothing is saved rather than a save let through
      // unchecked.
      let existing;
      try { existing = await sql`SELECT value FROM app_data WHERE key = ${blobKey}`; }
      catch (err) {
        console.error('[trucking] read before save failed:', err.message);
        return refuseUnchecked(res, `fct_trucking:${division}`);
      }
      const stored = existing.length ? existing[0].value : null;
      const existingArr = Array.isArray(stored) ? stored : null;

      // Bulk-wipe protection: an empty incoming list against an existing
      // non-trivial blob is almost always a client bug and would silently
      // destroy this division's trucking data. Single-row deletes still
      // work. Override with ?force=1 for genuine wipes, taken only from
      // level 3, admin and a platform admin (linked-entries.js forceTaken;
      // no page sends it): below that the save is checked as one without
      // it, and a refusal the flag would have let through says so. The
      // owner's rule for the Truck Tracking lists (api/truck-division.js),
      // on the job pages' ticket lists.
      const forced = linked.forceSent(req);
      if (!linked.forceTaken(req, payload, division)) {
        if (truckingEntries.length === 0 && existingArr && existingArr.length > 1) {
          console.warn(`[trucking] refused empty PUT: would have wiped ${existingArr.length} entries for ${blobKey}`);
          return res.status(409).json(forced ? linked.FORCE_REFUSED : {
            error: 'Refusing to wipe trucking entries',
            detail: `Cannot replace ${existingArr.length} entries with an empty list. Pass ?force=1 to override.`,
          });
        }
        // A save that keeps none, or less than half, of the stored entries
        // while bringing new ones: what a page whose read of the list failed
        // sends — its one new entry over the division's list.
        const refusal = checkWipe(`fct_trucking:${division}`, stored, truckingEntries, false);
        if (refusal) {
          return refuseWipe(res, req, payload, `fct_trucking:${division}`, forced ? Object.assign({}, refusal, { body: linked.FORCE_REFUSED }) : refusal);
        }
      }

      // The four job divisions: the list sent is merged onto the list as
      // stored, under a compare-and-set, with the link and rate rules below
      // (api/lib/linked-entries.js). Any other division: written as before.
      if (linked.DIVISIONS.includes(division)) {
        const out = await linked.saveWholeList({
          req, sql, payload, division, companyCode, sent: truckingEntries,
          helpers: { syncTrucking: _syncTrucking, pushLinkedRates: _pushLinkedRates },
        });
        return res.status(out.status).json(out.body);
      }

      // The rates. Admin and level 3 save them as sent; below that the
      // stored ones are kept by entry id, and a truck type picked is priced
      // from the division's equipment list (api/lib/trucking-keep.js). With
      // no list stored the entries are kept by the table, as the GET reads
      // them.
      const tier = rateTier({ mayPrice: mayPriceBid(payload, division), isSales: isSalesIn(payload, division) });
      let keepFrom = existingArr && existingArr.length ? existingArr : null;
      if (!keepFrom) {
        try {
          const rows = await sql`
            SELECT * FROM trucking_entries
            WHERE  company_code = ${companyCode} AND division = ${division}
            ORDER  BY created_at ASC
          `;
          keepFrom = rows.map(dbToTR);
        } catch (err) {
          console.error('[trucking] read before save failed:', err.message);
          return refuseUnchecked(res, `fct_trucking:${division}`);
        }
      }
      keepFrom = await renameRecords(sql, companyCode, division, keepFrom, 'truck_type', { field: 'project_id' });

      // Below level 3 a link made with this save is taken only to a truck's
      // own row, or to one not stored yet (the row the page posts with the
      // job pick). One naming another row — a labour or machine row a level 3
      // priced — would have that row's price follow the entry: set back to
      // the link stored (api/lib/trucking-keep.js isTruckRow). A read that
      // fails saves nothing, as above.
      if (tier !== 'full') {
        const linking = newLinks(truckingEntries, keepFrom);
        if (linking.length) {
          let others;
          try {
            others = await sql`
              SELECT row_id FROM daily_tracking
              WHERE company_code = ${companyCode} AND division = ${division} AND row_id = ANY(${linking})
                AND NOT (timesheet_entry_id IS NULL
                         AND COALESCE(job_class, '') ~* ${SQL_TRUCK_CLASS_RE}::text
                         AND COALESCE(labor_hours, 0) = 0)
            `;
          } catch (err) {
            console.error('[trucking] linked rows unread before save:', err.message);
            return refuseUnchecked(res, `fct_trucking:${division}`);
          }
          if (others.length) {
            console.warn(`[trucking] kept ${others.length} entry link(s) off rows that are not a truck's (${blobKey})`);
            truckingEntries = withLinksKept(truckingEntries, keepFrom, new Set(others.map(r => String(r.row_id))));
          }
        }
      }

      let lists = null;
      if (listNeeded(tier, truckingEntries, keepFrom)) {
        // Unread, nothing is filled: each entry keeps the rate it would have.
        try { lists = await readDivisionLists(sql, companyCode, division); }
        catch (err) { console.error('[trucking] equipment list unread, no rate filled from it:', err.message); }
      }
      const kept = keepTruckingRates({ tier, sent: truckingEntries, stored: keepFrom, lists });

      // From a job page that is out of date (api/lib/page-rev.js): an entry
      // whose link it cuts keeps the one stored, where that row is still in
      // Daily Tracking. Such a page cuts it before it deletes the rows, and
      // its delete of a sub code's rows is refused (the bid lines they go
      // with it cannot save): cut, the truck was counted twice, by its row
      // and by the entry. Its delete of one row lets go of the link itself
      // (api/daily-rows.js). A read that fails saves nothing, as above.
      let linksKept = [];
      if (!isCurrentPage(req, payload, division)) {
        try {
          const r = await keepLinksOfOldPage(sql, companyCode, division, kept.list, keepFrom, 'tr_row_id');
          kept.list = r.list;
          linksKept = r.kept;
        } catch (err) {
          console.error('[trucking] linked rows unread before save:', err.message);
          return refuseUnchecked(res, `fct_trucking:${division}`);
        }
      }

      // Always write to the division-specific JSON blob first — source of
      // truth. The list it replaced comes back with it.
      const written = await sql`
        WITH prev AS (SELECT value FROM app_data WHERE key = ${blobKey})
        INSERT INTO app_data (key, value, updated_at)
        VALUES (${blobKey}, ${JSON.stringify(kept.list)}::jsonb, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        RETURNING (SELECT value FROM prev) AS prev
      `;

      // Mirror to normalized table — awaited before response so serverless doesn't kill it.
      try { await _syncTrucking(sql, companyCode, division, kept.list); }
      catch (err) { console.error('[trucking] normalize failed:', err.message); }

      // A row whose link was kept above and that was deleted meanwhile: its
      // entries let go of it now (api/lib/row-links.js).
      if (linksKept.length) {
        try { await letGoOfGoneRows(sql, companyCode, division, linksKept, unlinkTruckingRows); }
        catch (err) { console.error('[row-links] trucking PUT', division, err.message); }
      }

      // Each entry's linked Daily Tracking row carries its rate as the
      // equipment rate: the write the page makes when a rate is typed, made
      // here for the rates this save moved, whoever sent it.
      const prev = written.length && Array.isArray(written[0].prev) && written[0].prev.length ? written[0].prev : null;
      const pushIds = [...new Set([...kept.pushIds, ...(prev ? movedFrom(kept.list, prev) : [])])];
      if (pushIds.length) {
        try { await _pushLinkedRates(sql, companyCode, division, blobKey, pushIds); }
        catch (err) { console.error('[trucking] linked rows not given their rate:', err.message); }
      }

      // Level 1 and 2 are told the rates that are not what they sent; the
      // sales level sees none.
      if (tier === 'keeper' && Object.keys(kept.rates).length) return res.json({ ok: true, rates: kept.rates });
      return res.json({ ok: true });
    }

    // ── POST (one ticket) ─────────────────────────────────────────────────
    if (req.method === 'POST') {
      return await linked.handlePost({
        req, res, sql, payload, division, companyCode,
        helpers: { syncTrucking: _syncTrucking, pushLinkedRates: _pushLinkedRates },
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[trucking]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};

/**
 * The equipment rate of the Daily Tracking rows that entries `ids` link
 * (tr_row_id), set to each entry's rate, read as the page reads it
 * (SQL_RATE_LEAD_RE, a parameter). One statement reading the list as stored
 * at that moment, so of two saves racing, the one pushing last pushes the
 * list as last written. Only a truck's own row of the entry's job takes it
 * (api/lib/trucking-keep.js isTruckRow): a payroll row, or a labour or
 * machine row an entry names, is not touched; nor is a rate too large for
 * the column (the page could not write it either).
 */
async function _pushLinkedRates(sql, companyCode, division, blobKey, ids) {
  await sql`
    UPDATE daily_tracking d
       SET equip_unit_cost = x.rate, updated_at = NOW()
      FROM (
        SELECT e->>'id' AS id, e->>'project_id' AS project_id, e->>'tr_row_id' AS tr_row_id,
               round(COALESCE(substring(e->>'rate' from ${SQL_RATE_LEAD_RE}::text)::numeric, 0), 4) AS rate
          FROM app_data a,
               jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) e
         WHERE a.key = ${blobKey} AND jsonb_typeof(e) = 'object'
      ) x
     WHERE d.company_code = ${companyCode} AND d.division = ${division}
       AND d.row_id = x.tr_row_id AND d.project_id = x.project_id
       AND x.id = ANY(${ids})
       AND abs(x.rate) < 10000000000
       AND d.timesheet_entry_id IS NULL
       AND COALESCE(d.job_class, '') ~* ${SQL_TRUCK_CLASS_RE}::text
       AND COALESCE(d.labor_hours, 0) = 0
       AND d.equip_unit_cost IS DISTINCT FROM x.rate
  `;
}

async function _syncTrucking(sql, companyCode, division, list) {
  const ids = list.map(t => t && t.id).filter(Boolean);

  // Defense in depth: even if an empty list slips past the upstream guard,
  // refuse to wipe the mirror table — leaves a recovery option intact.
  if (ids.length === 0) return;

  await sql`
    DELETE FROM trucking_entries
    WHERE company_code = ${companyCode} AND division = ${division}
      AND id <> ALL(${ids})
  `;

  for (const t of list) {
    if (!t || !t.id) continue;
    await sql`
      INSERT INTO trucking_entries (
        id, company_code, division, tr_number, driver, truck_type, project_id,
        date, material_hauled, loads, rate, hours, status, notes,
        cost_code, sub_code, tr_row_id, status_changed_at, status_changed_by, updated_at
      ) VALUES (
        ${t.id}, ${companyCode}, ${division},
        ${t.tr_number        || null},
        ${t.driver           || null},
        ${t.truck_type       || null},
        ${t.project_id       || null},
        ${safeDate(t.date)},
        ${t.material_hauled  || null},
        ${safeFloat(t.loads)  ?? null},
        ${safeFloat(t.rate)   ?? null},
        ${safeFloat(t.hours)  ?? null},
        ${t.status || 'pending'},
        ${t.notes  || null},
        ${t.cost_code || null},
        ${t.sub_code  || null},
        ${t.tr_row_id || null},
        ${t.status_changed_at || null},
        ${t.status_changed_by || null},
        NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        division           = EXCLUDED.division,
        tr_number          = EXCLUDED.tr_number,
        driver             = EXCLUDED.driver,
        truck_type         = EXCLUDED.truck_type,
        project_id         = EXCLUDED.project_id,
        date               = EXCLUDED.date,
        material_hauled    = EXCLUDED.material_hauled,
        loads              = EXCLUDED.loads,
        rate               = EXCLUDED.rate,
        hours              = EXCLUDED.hours,
        status             = EXCLUDED.status,
        notes              = EXCLUDED.notes,
        cost_code          = EXCLUDED.cost_code,
        sub_code           = EXCLUDED.sub_code,
        tr_row_id          = EXCLUDED.tr_row_id,
        status_changed_at  = EXCLUDED.status_changed_at,
        status_changed_by  = EXCLUDED.status_changed_by,
        updated_at         = NOW()
      WHERE trucking_entries.company_code = EXCLUDED.company_code
    `;
  }
}
