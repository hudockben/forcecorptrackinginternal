'use strict';
/**
 * GET  /api/truck-division  — all entries + lists for the company
 * PUT  /api/truck-division  — full sync: { entries: [...], lists: { drivers, customers, units } }
 *
 * The haul log's rows by level (lib/haul-log-level.js): a Truck Tracking
 * level 1 save stores its lists and keeps every row as stored (a Manage
 * Lists merge or unit rename excepted), answered 409 'Partly saved' with
 * `haulLog: 'view'` where it carried a row change. Level 2 and up as before.
 *
 * `lists` is stored as-is in the blob, so what the page keeps alongside those
 * three rosters — the record of deleted names, the per-customer rates — rides
 * with them. The normalized tables mirror the three the rest of the app reads.
 *
 * Source of truth: truck_division_entries + truck_division_units + dropdown_lists tables.
 * On first GET, if the normalized tables are empty, migrates from the
 * company's own app_data JSON blobs (<company>:fct_truck_division / _lists).
 * Never from the bare keys saved before companies were separated: those are
 * no company's to be shown (lib/own-records.js).
 *
 * GET also sweeps out payroll-injected rows that outlived their timesheet entry
 * (see lib/truck-injected.js). Those rows are the one kind the tab cannot get
 * rid of on its own — it refuses to delete a payroll row, and payroll can only
 * un-approve an entry that still exists and still owns that row id — so the
 * read path is where a stranded one gets cleaned up.
 */

const { neon }        = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess, hasAnyDivisionAccess } = require('./lib/auth');
const {
  sweepInjectedTruckRows,
  backfillInjectedTaskNumbers,
} = require('./lib/truck-injected');
const { guardInjectedBlobWrite } = require('./lib/injected-blob-guard');
// The server's write stamps on payroll's rows are no field of the tab's
// (lib/injected-stores.js withoutStamps).
const { withoutStamps } = require('./lib/injected-stores');
const { readOwn, dropOldTruckItems, heldByOthers, ownerSaveRefusal, TRUCK_PREVIEW_REFUSAL, OLD_HAULS_LEFT_OUT } = require('./lib/own-records');
// Level 1 views the haul log: its saves keep the rows as stored (lib/haul-log-level.js).
const { viewsHaulLog, fenceHaulLog, HAUL_LOG_KEPT, HAUL_LOG_ROWS_KEPT } = require('./lib/haul-log-level');
const { reachOf } = require('./lib/dispatch-entries');

// Who reads the dropdown rosters alone (GET ?lists=1): the trucking office,
// and the two pages that ask for them besides trucking.html — payroll.html's
// haul approve modal and timesheet.html's Unit box. Each of those pages lets
// in only its own division's users, who need not hold trucking.
const LIST_READERS = ['trucking', 'payroll', 'timesheet'];

function safeFloat(v) {
  const f = parseFloat(v);
  return isNaN(f) ? null : f;
}

function safeDate(v) {
  if (!v) return null;
  // Handle JS Date objects returned by Neon for DATE columns
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v);
  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // MM/DD/YYYY or M/D/YYYY
  const a = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (a) return `${a[3]}-${a[1].padStart(2,'0')}-${a[2].padStart(2,'0')}`;
  // ISO timestamp (e.g. 2026-04-15T00:00:00.000Z)
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
  return null;
}

function dbToEntry(r) {
  return {
    id:                r.id,
    task_number:       r.task_number       || '',
    actual_date:       safeDate(r.actual_date) || '',
    driver:            r.driver            || '',
    unit:              r.unit              || '',
    actual_start:      r.actual_start      || '',
    actual_end:        r.actual_end        || '',
    total_hours:       r.total_hours    != null ? String(r.total_hours)    : '',
    haul_fee:          r.haul_fee       != null ? String(r.haul_fee)       : '',
    // The office's backup fee, and payroll's own figure behind it. Mirrored so
    // that a fallback to the tables (blob lost or not yet written) still knows
    // the fee on the row was set here and what it replaced — haul_fee above is
    // already the derived one, so the money is right either way, but without
    // these the tab would stop offering to hand the row back to payroll.
    ...(r.haul_fee_override != null ? { haul_fee_override: Number(r.haul_fee_override) } : {}),
    ...(r.haul_fee_payroll  != null ? { haul_fee_payroll:  Number(r.haul_fee_payroll)  } : {}),
    customer:          r.customer          || '',
    description:       r.description       || '',
    division:          r.division          || '',
    notes:             r.notes             || '',
    qb_invoice:        r.qb_invoice        || '',
    invoiced_date:     safeDate(r.invoiced_date)     || '',
    invoice_sent_date: safeDate(r.invoice_sent_date) || '',
    invoice_status:    r.invoice_status    || 'Unpaid',
    date_paid:         safeDate(r.date_paid)         || '',
  };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;

  // The Trucking division's haul log and its rosters: only trucking.html reads
  // the log or saves either, and it lets in only trucking users (as
  // api/data/[key].js keeps the fct_truck_division blobs to them). The
  // rosters alone go to the pages that fill a dropdown from them
  // (LIST_READERS). Checked before anything touches the database: even a GET
  // writes, since it sweeps payroll's stranded rows.
  const listsOnly = req.method === 'GET' && req.query && req.query.lists === '1';
  if (listsOnly ? !hasAnyDivisionAccess(payload, LIST_READERS) : !hasDivisionAccess(payload, 'trucking')) {
    return res.status(403).json({ error: 'You do not have access to the Trucking division.' });
  }

  const { companyCode } = payload;
  const sql = neon(process.env.DATABASE_URL);

  try {
    // ── GET ?lists=1 — the dropdown rosters on their own ───────────────────
    // Payroll's approve modal offers the trucking office's own unit names when
    // it asks for a haul's unit, so that a unit typed there is one the office
    // recognises rather than a near-miss its tab cannot match. It needs only the
    // rosters, and the full GET below hands back every tracking row with them —
    // thousands of rows to fill one dropdown. Same data, same reader, less of it.
    //
    // It reads no entries, so it deliberately does not run the orphaned-row
    // sweep the full GET does: there is nothing here for the sweep to correct,
    // and a dropdown being filled is no reason to rewrite the tracking blob.
    if (req.method === 'GET' && req.query.lists === '1') {
      const [blobL, driverRows, customerRows, unitRows] = await Promise.all([
        readOwn(sql, companyCode, 'fct_truck_division_lists'),
        sql`SELECT value FROM dropdown_lists
            WHERE company_code = ${companyCode} AND list_name = 'truck_drivers'
            ORDER BY sort_order, value`,
        sql`SELECT value FROM dropdown_lists
            WHERE company_code = ${companyCode} AND list_name = 'truck_customers'
            ORDER BY sort_order, value`,
        sql`SELECT name, number, type FROM truck_division_units
            WHERE company_code = ${companyCode} ORDER BY sort_order, name`,
      ]);

      // Blob first, same as the full GET: the trucking page PUTs it
      // synchronously while the normalized tables are synced fire-and-forget,
      // so a unit added minutes ago is in the blob and may not be in the table
      // yet. Fall back to the tables only when the blob has nothing to say.
      const asObj = v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;
      const fromBlob = asObj(blobL[0]?.value);
      const arr = v => (Array.isArray(v) ? v : []);
      const blobHasAny = !!fromBlob && (
        arr(fromBlob.units).length || arr(fromBlob.drivers).length || arr(fromBlob.customers).length);

      // The rates only at Payroll level 3 and admin, and never from a cache
      // (api/lib/dust-haul-pay.js): below that the approve window is not
      // shown them, and the server prices the haul itself.
      const DH = require('./lib/dust-haul-pay');
      res.setHeader('Cache-Control', 'private, no-store');

      // What each company is billed per hour, as set in the Trucking tab's
      // Manage Lists. Payroll pre-fills a haul's fee from it, so a day is
      // approved at the rate the office agreed rather than at whatever the
      // approver remembers — the same number the tab itself drops onto a row
      // when you name a customer on it.
      //
      // Read from the blob whatever the rosters came from: rates have no
      // normalized table (dropdown_lists stores a customer as a bare name), so
      // the blob is the only place they exist. Same shape the tab stores and
      // the full GET returns — { 'Kinkead': '121' } — normalized here so a
      // reader never has to guess at a stray space or a non-numeric value.
      const rates = {};
      const rawRates = asObj(fromBlob && fromBlob.rates);
      if (rawRates) {
        for (const key of Object.keys(rawRates)) {
          const name = String(key).trim();
          const val  = String(rawRates[key] == null ? '' : rawRates[key]).trim();
          if (name && val && !isNaN(parseFloat(val))) rates[name] = val;
        }
      }

      return res.json({
        ...DH.listsForCaller({ lists: blobHasAny
          ? { drivers: arr(fromBlob.drivers), customers: arr(fromBlob.customers), units: arr(fromBlob.units), rates }
          : {
              drivers:   driverRows.map(r => r.value),
              customers: customerRows.map(r => r.value),
              units:     unitRows.map(r => ({ name: r.name, number: r.number || '', type: r.type || '' })),
              rates,
            } }, payload),
      });
    }

    // ── GET ────────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      const [entryRows, driverRows, customerRows, unitRows] = await Promise.all([
        sql`SELECT * FROM truck_division_entries
            WHERE company_code = ${companyCode} ORDER BY created_at ASC`,
        sql`SELECT value FROM dropdown_lists
            WHERE company_code = ${companyCode} AND list_name = 'truck_drivers'
            ORDER BY sort_order, value`,
        sql`SELECT value FROM dropdown_lists
            WHERE company_code = ${companyCode} AND list_name = 'truck_customers'
            ORDER BY sort_order, value`,
        sql`SELECT name, number, type FROM truck_division_units
            WHERE company_code = ${companyCode} ORDER BY sort_order, name`,
      ]);

      // Always check the blob so we can detect if normalized tables are stale.
      // The company's own only: a company with none of its own gets the empty
      // state, never the bare keys saved before companies were separated.
      const [blobE, blobL] = await Promise.all([
        readOwn(sql, companyCode, 'fct_truck_division'),
        readOwn(sql, companyCode, 'fct_truck_division_lists'),
      ]);
      // An old record only shown (lib/own-records.js): nothing is written from it.
      const shownOnly = Boolean(blobE.readThrough || blobL.readThrough);

      const scopedEntries  = Array.isArray(blobE[0]?.value) ? blobE[0].value : null;
      const blobEntries = scopedEntries || [];

      const scopedLists = (blobL[0]?.value && typeof blobL[0].value === 'object') ? blobL[0].value : null;
      const blobLists = scopedLists || { drivers: [], customers: [], units: [] };

      // Prefer blob — PUT writes the blob synchronously so it always reflects the
      // latest save.  The normalized tables are synced fire-and-forget and may lag
      // behind by seconds, causing GET to return stale driver/unit/customer values
      // that then overwrite correct in-memory data on the client.
      const normCount = entryRows.length;
      const blobCount = blobEntries.length;

      if (blobCount > 0) {
        // Drop injected rows whose timesheet entry was un-approved or deleted
        // before returning them, so the tab is clean on the same load that
        // cleaned it up. Non-fatal: a sweep that fails must not take the tab's
        // data with it, so the unfiltered list is served instead.
        let entries = blobEntries;
        if (blobE.readThrough) return res.json({ entries: withoutStamps('fct_truck_division', entries), lists: blobLists });
        try {
          ({ entries } = await sweepInjectedTruckRows(sql, companyCode, blobEntries));
        } catch (err) {
          console.error('[truck-division] injected-row sweep failed:', err.message);
        }
        // Number any payroll row still carrying a blank Task Number. Rows
        // injected before payroll started minting one are blank in the column
        // the office bills a haul out of, and the tab cannot fill them in
        // itself — its writes against a payroll row are refused. Same
        // self-healing-on-read bargain as the sweep above, and equally
        // non-fatal: a numbering that fails must not take the tab's data with
        // it, so the rows are served as they are.
        try {
          ({ entries } = await backfillInjectedTaskNumbers(sql, companyCode, entries));
        } catch (err) {
          console.error('[truck-division] task-number backfill failed:', err.message);
        }
        // Keep normalized tables in sync in background when they're behind.
        // Ids another company's mirror rows hold are rows the sync leaves
        // alone (see _syncEntries), so they are not rows this mirror lacks.
        let behind = normCount < entries.length * 0.9;
        if (behind) {
          const elsewhere = await heldByOthers(sql, 'truck_division_entries', companyCode, entries.map(e => e && e.id))
            .catch(() => 0);
          behind = normCount < (entries.length - elsewhere) * 0.9;
        }
        if (behind && !shownOnly) {
          _syncToTables(sql, companyCode, entries, blobLists).catch(err =>
            console.error('[truck-division] re-sync from blob failed:', err.message)
          );
        }
        // Without the server's write stamps (lib/injected-stores.js withoutStamps).
        entries = withoutStamps('fct_truck_division', entries);
        return res.json({ entries, lists: blobLists });
      }

      // Blob is empty — fall back to normalized tables (first-load / migration path).
      if (normCount > 0 || driverRows.length > 0) {
        let entries = entryRows.map(dbToEntry);
        try {
          ({ entries } = await sweepInjectedTruckRows(sql, companyCode, entries));
        } catch (err) {
          console.error('[truck-division] injected-row sweep failed:', err.message);
        }
        try {
          ({ entries } = await backfillInjectedTaskNumbers(sql, companyCode, entries));
        } catch (err) {
          console.error('[truck-division] task-number backfill failed:', err.message);
        }
        return res.json({
          entries,
          lists: {
            drivers:   driverRows.map(r => r.value),
            customers: customerRows.map(r => r.value),
            // The type is what sections the dispatch sheet — a unit that comes
            // back without one is a tri-axle filed under Other on every sheet
            // that goes out, so it rides with the name and number.
            units:     unitRows.map(r => ({ name: r.name, number: r.number || '', type: r.type || '' })),
            // The normalized tables hold no record of a name the office
            // deleted, and the page re-seeds its lists from the stored rows —
            // so without carrying this over from the blob, falling back to the
            // tables would quietly undo every deletion. Same for the per-customer
            // rates: the tables store a customer as a bare name.
            removed:   (blobLists && blobLists.removed) || undefined,
            // And the Manage Lists renames, which let a level 1 or 2 save carry
            // a merge onto hauls outside its reach (lib/dispatch-entries.js).
            renamed:   (blobLists && blobLists.renamed) || undefined,
            rates:     (blobLists && blobLists.rates)   || undefined,
            // And the same again for the sign-ins the office has said are not
            // drivers: no table records that answer, so dropping it here would
            // put every office login back on the drivers tab as a name to add.
            notDrivers: (blobLists && blobLists.notDrivers) || undefined,
            // And again for the companies whose hauls keep their own name
            // instead of pooling under EES: no table records that choice, and
            // dropping it here would put a division back on the default list
            // and quietly re-point its Intercompany billing.
            icKeep:     (blobLists && blobLists.icKeep)     || undefined,
          },
        });
      }

      return res.json({ entries: [], lists: { drivers: [], customers: [], units: [] } });
    }

    // ── PUT ────────────────────────────────────────────────────────────────
    if (req.method === 'PUT') {
      let { entries, lists } = req.body || {};
      if (!Array.isArray(entries)) {
        return res.status(400).json({ error: 'entries array required' });
      }
      // The save is a full sync of the lists too: the lists blob is stored as
      // sent, whole. One that sends none — or an object without the rosters,
      // `{}` — stored empty rosters over the office's drivers, customers,
      // units, rates and the record of deleted names. trucking.html sends
      // its lists in every build since April 2026, an object that always
      // holds the three rosters as arrays (divTruckLists is made with them
      // and only ever given arrays for them), so only a deliberate replace
      // (?force=1) may leave them out.
      const listsObject = Boolean(lists) && typeof lists === 'object' && !Array.isArray(lists);
      const hasLists = listsObject && ['drivers', 'customers', 'units'].every(k => Array.isArray(lists[k]));
      if (!hasLists && req.query.force !== '1') {
        return res.status(409).json({
          error: 'Refusing to wipe truck division lists',
          detail: 'This save carried no drivers, customers or units, so it was not stored. Pass ?force=1 to override.',
        });
      }
      // And ?force=1 only from a login whose level changes any haul (level 3,
      // admin, a platform admin): no page sends one, and Manage Lists, which
      // every level keeps, changes the lists a name at a time, never all of
      // them at once to nothing.
      if (!hasLists && reachOf(payload, 'whole') !== 'any') {
        return res.status(409).json({
          error: 'Refusing to wipe truck division lists',
          detail: 'This save carried no drivers, customers or units, so it was not stored. Only a level 3 or admin login may empty the lists.',
        });
      }
      let safeLists = listsObject
        ? lists
        : { drivers: [], customers: [], units: [] };

      // The main workspace's records saved before companies were separated
      // are copied to it on production (lib/own-records.js). A save of
      // either record from a preview, while it holds none of its own, would
      // stop that copy for good: refused, nothing written, in words that
      // say the page drops the change at its next refresh (it adds "Your
      // edits are kept locally." to every refusal). On production the copy
      // is made first and this save lands on it.
      const notOnPreview = await ownerSaveRefusal(sql, companyCode, ['fct_truck_division', 'fct_truck_division_lists']);
      if (notOnPreview) {
        return res.status(409).json({ error: 'Not saved on a preview', detail: TRUCK_PREVIEW_REFUSAL });
      }

      // Bulk-wipe protection: an empty incoming entries list against an
      // existing non-trivial table is almost always a client bug (race,
      // stale poll, network blip) and would silently destroy the user's
      // truck division data via the blob+normalized writes below.
      // Single-row deletes still work. Override with ?force=1.
      if (entries.length === 0 && req.query.force !== '1') {
        const existing = await sql`
          SELECT value FROM app_data WHERE key = ${companyCode + ':fct_truck_division'}
        `;
        const existingArr = Array.isArray(existing[0]?.value) ? existing[0].value : null;
        if (existingArr && existingArr.length > 1) {
          console.warn(`[truck-division] refused empty PUT: would have wiped ${existingArr.length} entries for ${companyCode}`);
          return res.status(409).json({
            error: 'Refusing to wipe truck division entries',
            detail: `Cannot replace ${existingArr.length} entries with an empty list. Pass ?force=1 to override.`,
          });
        }
      }

      // A tab that loaded the records saved before companies were separated
      // (any tab opened before this change, and the poll keeps that copy)
      // sends them back with every save. They are no company's to take on:
      // left out of every save, unless this company already holds them. Such
      // a tab never takes up the server's copy again, so its save is laid
      // over what is stored instead of replacing it: it cannot wipe hauls,
      // names or prices colleagues saved since. lib/own-records.js.
      // When that leaves what is stored as it is, or would make a record of
      // nothing for a company with none, that part is not written at all.
      const own = await dropOldTruckItems(sql, companyCode, entries, safeLists);
      let keepEntries = Boolean(own.keepEntries) || (entries.length > 0 && own.entries.length === 0);
      const keepLists   = Boolean(own.keepLists);
      entries   = own.entries;
      safeLists = own.lists;

      // Level 1 (sales and no access with it, as Truck Tracking reads a
      // level) views the haul log: every row stays as stored, whatever the
      // page sent, save the rows a Manage Lists merge or unit rename in
      // these lists renames. The lists are stored as before.
      // lib/haul-log-level.js.
      let rowsKept = null;
      if (viewsHaulLog(payload)) {
        const storedLog = await sql`SELECT value FROM app_data WHERE key = ${companyCode + ':fct_truck_division'}`;
        const fenced = fenceHaulLog(storedLog[0] ? storedLog[0].value : [], entries, safeLists);
        keepEntries = !fenced.changed;
        if (fenced.changed) entries = fenced.entries;
        if (fenced.notSaved.length || fenced.unnamed) rowsKept = fenced;
      }

      // Payroll owns the rows it injected, on write as well as on read. This
      // page saves the whole list, and the copy it saves was read before any
      // approval that has landed since — so without this a routine cell edit
      // silently deletes work payroll approved seconds earlier, and a stale
      // copy of an un-approved row puts it back. See lib/injected-blob-guard.
      let stored = keepEntries ? [] : entries;
      if (!keepEntries) {
        try {
          stored = await guardInjectedBlobWrite(sql, companyCode, 'fct_truck_division', entries);
        } catch (err) {
          // Non-fatal, but say so loudly: this write is unguarded.
          console.error('[truck-division] injected-row write guard failed:', err.message);
        }
      }

      // Write blobs in parallel with the normalized sync so neither blocks the response
      await Promise.all([
        !keepEntries && sql`
          INSERT INTO app_data (key, value, updated_at)
          VALUES (${companyCode + ':fct_truck_division'}, ${JSON.stringify(stored)}::jsonb, NOW())
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        `,
        !keepLists && sql`
          INSERT INTO app_data (key, value, updated_at)
          VALUES (${companyCode + ':fct_truck_division_lists'}, ${JSON.stringify(safeLists)}::jsonb, NOW())
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        `,
      ]);

      // Mirror to normalized tables (fire-and-forget). Mirrors what was stored,
      // not what was sent — otherwise the mirror would delete the very payroll
      // rows the guard just kept. (Entries left as they are sync nothing:
      // _syncEntries does nothing with an empty list; lists left as they are
      // pass null.) A save that wrote nothing syncs nothing.
      if (keepLists) safeLists = null;
      if (!keepEntries || !keepLists) {
        _syncToTables(sql, companyCode, stored, safeLists).catch(err =>
          console.error('[truck-division] normalize failed:', err.message)
        );
      }

      // Rows a level 1 save changed, kept as stored: the rest is stored and
      // the page is told so in words, as below. This build's page reads the
      // stored rows at once (`haulLog`); one opened before shows the detail.
      // Where the save took a Manage Lists rename, OK: a page opened before
      // this change renames the boards' hauls and the sign-ins only on an OK
      // answer, and else puts them back on the old name, which the lists no
      // longer hold (its rows already carry the new name, and it reads the
      // rest at its next poll).
      if (rowsKept) {
        const ids = rowsKept.notSaved;
        console.warn(`[truck-division] ${payload.username || 'a login'} (${companyCode}) views the haul log: ${ids.length + rowsKept.unnamed} row change(s) kept as stored${ids.length ? ': ' + ids.slice(0, 20).join(', ') : ''}${rowsKept.changed ? ' (a Manage Lists rename taken)' : ''}`);
        const body = {
          error: 'Partly saved', saved: true, haulLog: 'view', notSaved: ids.slice(0, 200),
          detail: own.droppedIds.length ? HAUL_LOG_ROWS_KEPT + ' ' + OLD_HAULS_LEFT_OUT : HAUL_LOG_KEPT,
        };
        if (rowsKept.changed && !own.droppedIds.length) {
          return res.json({ ok: true, haulLog: 'view', notSaved: body.notSaved, detail: body.detail });
        }
        return res.status(409).json(body);
      }

      // Old hauls left out (a tab that still shows them): the rest is
      // stored, and the page is told so in words. trucking.html shows a
      // 409's detail in its banner and takes no other step on it; a plain
      // 200 marked edits to those hauls "Saved".
      if (own.droppedIds.length) {
        return res.status(409).json({ error: 'Partly saved', saved: true, leftOut: own.droppedIds.length, detail: OLD_HAULS_LEFT_OUT });
      }
      return res.json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[truck-division]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};

// ── Sync helpers ────────────────────────────────────────────────────────────

async function _syncToTables(sql, companyCode, entries, lists) {
  await Promise.all([
    _syncEntries(sql, companyCode, entries),
    lists ? _syncLists(sql, companyCode, lists) : null,
  ]);
}

async function _syncEntries(sql, companyCode, entries) {
  const ids = entries.map(e => e && e.id).filter(Boolean);

  // Defense in depth: even if an empty list slips past the upstream guard
  // (e.g. during the legacy migration path), refuse to wipe the mirror
  // table. The blob is the source of truth — leaving the mirror intact
  // preserves a recovery option.
  if (ids.length === 0) return;

  await sql`
    DELETE FROM truck_division_entries
    WHERE company_code = ${companyCode} AND id <> ALL(${ids})
  `;

  for (const e of entries) {
    if (!e || !e.id) continue;
    // Ids are one key across companies. A row another company holds under
    // this id is theirs: never written from this company's record.
    const written = await sql`
      INSERT INTO truck_division_entries (
        id, company_code, task_number, actual_date, driver, unit,
        actual_start, actual_end, total_hours, haul_fee,
        haul_fee_override, haul_fee_payroll, customer,
        description, division, notes, qb_invoice, invoiced_date,
        invoice_sent_date, invoice_status, date_paid, updated_at
      ) VALUES (
        ${e.id}, ${companyCode},
        ${e.task_number        || null},
        ${safeDate(e.actual_date)},
        ${e.driver             || null},
        ${e.unit               || null},
        ${e.actual_start       || null},
        ${e.actual_end         || null},
        ${safeFloat(e.total_hours)},
        ${safeFloat(e.haul_fee)},
        ${safeFloat(e.haul_fee_override)},
        ${safeFloat(e.haul_fee_payroll)},
        ${e.customer           || null},
        ${e.description        || null},
        ${e.division           || null},
        ${e.notes              || null},
        ${e.qb_invoice         || null},
        ${safeDate(e.invoiced_date)},
        ${safeDate(e.invoice_sent_date)},
        ${e.invoice_status     || 'Unpaid'},
        ${safeDate(e.date_paid)},
        NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        task_number       = EXCLUDED.task_number,
        actual_date       = EXCLUDED.actual_date,
        driver            = EXCLUDED.driver,
        unit              = EXCLUDED.unit,
        actual_start      = EXCLUDED.actual_start,
        actual_end        = EXCLUDED.actual_end,
        total_hours       = EXCLUDED.total_hours,
        haul_fee          = EXCLUDED.haul_fee,
        haul_fee_override = EXCLUDED.haul_fee_override,
        haul_fee_payroll  = EXCLUDED.haul_fee_payroll,
        customer          = EXCLUDED.customer,
        description       = EXCLUDED.description,
        division          = EXCLUDED.division,
        notes             = EXCLUDED.notes,
        qb_invoice        = EXCLUDED.qb_invoice,
        invoiced_date     = EXCLUDED.invoiced_date,
        invoice_sent_date = EXCLUDED.invoice_sent_date,
        invoice_status    = EXCLUDED.invoice_status,
        date_paid         = EXCLUDED.date_paid,
        updated_at        = NOW()
      WHERE truck_division_entries.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    if (Array.isArray(written) && !written.length) {
      console.warn(`[truck-division] left haul ${e.id} out of ${companyCode}'s mirror: another company's row holds that id`);
    }
  }
}

async function _syncLists(sql, companyCode, lists) {
  const drivers   = Array.isArray(lists.drivers)   ? lists.drivers   : [];
  const customers = Array.isArray(lists.customers) ? lists.customers : [];
  const units     = Array.isArray(lists.units)     ? lists.units     : [];

  // Drivers
  await sql`
    DELETE FROM dropdown_lists
    WHERE company_code = ${companyCode} AND list_name = 'truck_drivers'
  `;
  for (let i = 0; i < drivers.length; i++) {
    if (!drivers[i]) continue;
    await sql`
      INSERT INTO dropdown_lists (company_code, list_name, value, sort_order)
      VALUES (${companyCode}, 'truck_drivers', ${drivers[i]}, ${i})
      ON CONFLICT (company_code, list_name, value) DO UPDATE SET sort_order = EXCLUDED.sort_order
    `;
  }

  // Customers
  await sql`
    DELETE FROM dropdown_lists
    WHERE company_code = ${companyCode} AND list_name = 'truck_customers'
  `;
  for (let i = 0; i < customers.length; i++) {
    if (!customers[i]) continue;
    await sql`
      INSERT INTO dropdown_lists (company_code, list_name, value, sort_order)
      VALUES (${companyCode}, 'truck_customers', ${customers[i]}, ${i})
      ON CONFLICT (company_code, list_name, value) DO UPDATE SET sort_order = EXCLUDED.sort_order
    `;
  }

  // Units
  await sql`DELETE FROM truck_division_units WHERE company_code = ${companyCode}`;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (!u || !u.name) continue;
    await sql`
      INSERT INTO truck_division_units (company_code, name, number, type, sort_order)
      VALUES (${companyCode}, ${u.name}, ${u.number || null}, ${u.type || null}, ${i})
      ON CONFLICT (company_code, name) DO UPDATE SET
        number     = EXCLUDED.number,
        type       = EXCLUDED.type,
        sort_order = EXCLUDED.sort_order
    `;
  }
}
