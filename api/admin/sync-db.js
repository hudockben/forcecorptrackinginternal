'use strict';

/**
 * POST /api/admin/sync-db
 * Full resync: reads the stored lists from app_data and fills the second
 * copies kept in tables (projects, bid_items, employees, equipment_list,
 * suppliers, inventory_items, cost_items, scale_manual_entries,
 * intercompany_companies, intercompany_billing_entries).
 *
 * Auth: Bearer JWT of an admin (users.role admin, as Manage Users makes one,
 * or a platform admin whatever their stored role: isCompanyAdmin, the test
 * Manage Users makes)  OR  { adminSecret, companyCode } in body (the Run Sync
 * button on admin.html). Level 3 is refused.
 *
 * Nothing is deleted without a copy (`{ keep: true }`, api/lib/sync-normalized.js):
 *   - intercompany billing, intercompany companies and the scale entries are
 *     only added to and updated: a row the list leaves out is kept. The
 *     billing copy is what lost Dust Control rows are rebuilt from.
 *   - cost_items and inventory_items: an empty or unread list never replaces
 *     a table with rows ("could not be read"); a list that replaces one keeps
 *     every row it takes away first (mirror_rows_cleared); a table that
 *     already holds its list is left alone, so a rerun copies nothing.
 *   - tickets and purchase orders are not rebuilt here. They were rebuilt
 *     from the old single lists (fct_trucking, fct_purchase_orders), which no
 *     page saves: that deleted every division's tickets and set-aside copies
 *     the old Turf list left out, put back old tickets, and wrote old orders
 *     and deliveries over the current ones. Each ticket save and each order
 *     save keeps its own copy.
 *
 * The answer names each table: synced, kept or "could not be read".
 *
 * The live write-through in api/data/[key].js keeps tables current on every
 * save. This endpoint is for initial backfill or recovery after an outage.
 */

const { neon } = require('@neondatabase/serverless');
const { authenticate } = require('../lib/auth');
const { isCompanyAdmin } = require('../lib/company-admin');
const {
  syncProjects,
  syncLists,
  syncInventory,
  syncCostRows,
  syncScaleManual,
  syncIntercompanyCompanies,
  syncIntercompanyBillingEntries,
} = require('../lib/sync-normalized');

const ADMINS_ONLY = 'Only an admin can run the database sync.';
const WRONG_SECRET = 'The admin secret is wrong.';
const NOTES = Object.freeze([
  'Tickets: not rebuilt here; each ticket save keeps its own copy.',
  'Purchase orders: not rebuilt here; each order save keeps its own copy.',
]);

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = req.body || {};

  // Auth: accept JWT or admin secret. The JWT arm is judged on the account's
  // role as it stands now (authenticate reads it), not the role the token was
  // signed with, and without sending anything — a refused token still falls
  // through to the admin secret, as it always has. Admins only (the owner's
  // call, 28 December): level 3 is refused.
  let companyCode;
  let by = null;
  const auth = await authenticate(req);
  const jwtPayload = auth.payload;
  if (jwtPayload && isCompanyAdmin(jwtPayload)) {
    // A signed-in admin resyncs their OWN company. Naming another one is for a
    // platform admin, or for the admin secret below: taking the body's code on
    // trust let any company's admin rebuild another company's tables and read
    // back its record counts.
    const own   = String(jwtPayload.companyCode || '').toUpperCase();
    const asked = body.companyCode ? String(body.companyCode).toUpperCase() : own;
    if (asked !== own && !jwtPayload.isPlatformAdmin) {
      return res.status(403).json({ error: 'You can only resync your own company' });
    }
    companyCode = asked;
    by = jwtPayload.username ? String(jwtPayload.username) : null;
  } else if (body.adminSecret && body.adminSecret === process.env.ADMIN_SECRET) {
    if (!body.companyCode) return res.status(400).json({ error: 'companyCode required' });
    companyCode = String(body.companyCode).toUpperCase();
    by = 'admin secret';
  } else if (auth.status === 503) {
    // The account could not be read, so its role is unknown — not refused.
    return res.status(503).json({ error: auth.error });
  } else {
    // A secret was sent (the Run Sync button) and it is not the one: say so,
    // rather than send the button's user to look for an admin.
    return res.status(403).json({ error: body.adminSecret ? WRONG_SECRET : ADMINS_ONLY });
  }

  const sql = neon(process.env.DATABASE_URL);

  try {
    // Load all relevant blobs in one query. Not the old single ticket and
    // order lists (fct_trucking, fct_purchase_orders): see the top.
    const keys = [
      `${companyCode}:fct_projects`,
      `${companyCode}:fct_projects_index`,
      `${companyCode}:fct_lists`,
      `${companyCode}:fct_inventory`,
      `${companyCode}:fct_cost_rows`,
      `${companyCode}:fct_scale_manual`,
      `${companyCode}:fct_intercompany_companies`,
      `${companyCode}:fct_intercompany_billing_entries`,
    ];
    // With each list's version: a rebuild holds to the version it read, so a
    // save that lands while the sync runs is not undone by the older list.
    const rows = await sql`
      SELECT key, value,
             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
        FROM app_data WHERE key = ANY(${keys})`;
    const blobs = {}, versions = {};
    rows.forEach(r => { blobs[r.key] = r.value; versions[r.key] = r.version; });

    // Also pull any per-project blobs stored as fct_project_{id}
    const projectBlobs = await sql`
      SELECT key, value FROM app_data
      WHERE key LIKE ${companyCode + ':fct_project_%'}
        AND key NOT LIKE ${companyCode + ':fct_projects%'}
    `;

    const p = companyCode + ':';
    // Each table's list as stored: undefined where there is none, which the
    // keeping syncs tell from a list that is empty or is not a list.
    const KEEP = { keep: true, by };

    const projectsValue = blobs[`${p}fct_projects`] || blobs[`${p}fct_projects_index`] || [];
    const s1 = await syncProjects(sql, companyCode, projectsValue);

    let extraProjects = 0, extraBidItems = 0;
    for (const row of projectBlobs) {
      if (!row.value) continue;
      const s = await syncProjects(sql, companyCode, row.value);
      extraProjects += s.projects;
      extraBidItems += s.bid_items;
    }

    const s2 = await syncLists(sql, companyCode, blobs[`${p}fct_lists`] || {});
    const s4 = await syncInventory(sql, companyCode, blobs[`${p}fct_inventory`], null,
      { ...KEEP, version: versions[`${p}fct_inventory`] });
    const s5 = await syncCostRows(sql, companyCode, blobs[`${p}fct_cost_rows`],
      { ...KEEP, version: versions[`${p}fct_cost_rows`] });
    const s7 = await syncScaleManual(sql, companyCode, blobs[`${p}fct_scale_manual`], KEEP);
    const s8 = await syncIntercompanyCompanies(sql, companyCode, blobs[`${p}fct_intercompany_companies`], KEEP);
    const s9 = await syncIntercompanyBillingEntries(sql, companyCode, blobs[`${p}fct_intercompany_billing_entries`], KEEP);

    // Record sync timestamp so auto-sync on login knows it's been done
    await sql`
      INSERT INTO app_data (key, value, updated_at)
      VALUES (${companyCode + ':fct_last_sync'}, ${JSON.stringify(new Date().toISOString())}, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `;

    return res.json({
      ok: true,
      companyCode,
      // Rows written to each table; "could not be read" where its list could
      // not be, never a 0.
      stats: {
        projects:             s1.projects      + extraProjects,
        bid_items:            s1.bid_items     + extraBidItems,
        employees:            s2.employees,
        equipment:            s2.equipment,
        suppliers:            s2.suppliers,
        inventory_items:      s4.inventory_items,
        cost_items:           s5.cost_items,
        scale_manual_entries:          s7.scale_manual_entries,
        intercompany_companies:        s8.intercompany_companies,
        intercompany_billing_entries:  s9.intercompany_billing_entries,
      },
      // Each table: 'synced', 'kept' (left as it was, nothing to write) or
      // 'could not be read' (left as it was).
      tables: {
        projects: 'synced', bid_items: 'synced', employees: 'synced', equipment: 'synced', suppliers: 'synced',
        inventory_items:              s4.table,
        cost_items:                   s5.table,
        scale_manual_entries:         s7.table,
        intercompany_companies:       s8.table,
        intercompany_billing_entries: s9.table,
      },
      // The rows a rebuild took away, each kept first (mirror_rows_cleared).
      copied: { inventory_items: s4.copied, cost_items: s5.copied },
      notes: NOTES.slice(),
    });

  } catch (err) {
    console.error('[sync-db] error:', err.message);
    return res.status(500).json({ error: 'Sync failed', detail: err.message });
  }
};
