'use strict';

/**
 * Shared helpers that write JSON blob data into normalized tables.
 * Called both from api/data/[key].js (live write-through) and
 * api/admin/sync-db.js (full manual resync).
 *
 * All functions are safe to call repeatedly — upserts throughout.
 * Errors are thrown so callers can decide whether to surface or swallow them.
 *
 * The admin sync (api/admin/sync-db.js) and the sign-in's background sync
 * (api/auth/login.js) pass `{ keep: true }`: they delete nothing without a
 * copy and never replace a table's rows with an empty or unread list. The
 * live write-through passes nothing, and mirrors each list whole as it always
 * has.
 */

// The comma handling lives in ./numeric, which every reader of this money
// shares. A bare parseFloat here read a unit cost of '1.234,56' as 1.234.
const { numeric } = require('./numeric');

function safeFloat(v) {
  if (v === null || v === undefined || v === '') return null;
  const f = numeric(v);
  return isNaN(f) ? null : f;
}

function safeDate(v) {
  if (!v) return null;
  const s = String(v).slice(0, 10);
  return s.length === 10 ? s : null;
}

// ── The admin sync's keep (api/admin/sync-db.js) ──────────────────────────
// What each table's answer says: the list was written to it ('synced'), the
// table was left as it was with nothing to write ('kept'), or the list could
// not be read and the table was left as it was (UNREAD, never a 0).
const UNREAD = 'could not be read';
// A list as the admin sync read it: the entries, or null where what is
// stored is not a list. Nothing stored (no record, or null) is no entries.
function keptList(value, itemsKey) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (itemsKey && typeof value === 'object' && Array.isArray(value[itemsKey])) return value[itemsKey];
  return null;
}
// The answer of a table the admin sync only adds to and updates: rows its
// list leaves out are kept (no DELETE).
function upsertAnswer(name, list, written) {
  if (list === null) return { [name]: UNREAD, table: UNREAD };
  return { [name]: written, table: written > 0 ? 'synced' : 'kept' };
}
// Who ran a keeping rebuild and why (each row it copies away carries both:
// 'admin-sync' for the Run Sync, 'sign-in-sync' for the sign-in's background
// sync, api/auth/login.js), and the version of the list it read, which it
// holds to (api/lib/linked-entries.js gives the live sync the same).
function keepingOpts(opts) {
  const o = opts || {};
  return {
    by: o.by ? String(o.by) : null,
    reason: o.reason ? String(o.reason) : 'admin-sync',
    version: o.version ? String(o.version) : null,
  };
}
// A keeping rebuild's one statement, under a lock per company and table where
// the driver has transactions (the deploy's): two rebuilds of the same table
// run at once go one after the other, and the second finds the table already
// holding the list. Without them (a test shim), as it is.
async function runKeeping(sql, lockKey, replace) {
  if (typeof sql.transaction === 'function') {
    const out = await sql.transaction([sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`, replace()]);
    return Array.isArray(out) ? out[1] : null;
  }
  return replace();
}
// The answer of a keeping rebuild, from its statement's row.
//   - the list moved on while the sync ran (a save landed): the table is left
//     to that save's own sync, 'kept';
//   - the table already holds exactly the list: nothing taken away and
//     nothing copied, 'synced' with the list's count;
//   - else the rows written and the rows copied away first.
function keepingAnswer(name, items, rows) {
  const r = rows && rows[0];
  if (!r) return { [name]: UNREAD, table: UNREAD, copied: 0 };
  if (!r.current) return { [name]: 0, table: 'kept', copied: 0 };
  if (!r.differs) return { [name]: items.length, table: 'synced', copied: 0 };
  return { [name]: Number(r.written) || 0, table: 'synced', copied: Number(r.copied) || 0 };
}

// The mirror tables below are keyed on the record id alone, across every
// company, while each company's blob is its own. A record whose id another
// company's row already holds is left out of the mirror — its upsert ends
// `WHERE <table>.company_code = EXCLUDED.company_code`, so the other company's
// row is never written over (before, it took this company's values and kept
// its own company code, and that company's pages read them). The blob, which
// is what this company's pages read, keeps the record either way.
// Whether a guarded upsert left the record out: it handed nothing back (the
// only way it can on the database) and another company's row holds the id. A
// stand-in driver that answers every statement with no rows is not read as a
// refusal. Logged with the company whose save it was.
const _HELD_ELSEWHERE = {
  projects:                     (sql, id, co) => sql`SELECT 1 FROM projects WHERE id = ${id} AND company_code <> ${co} LIMIT 1`,
  bid_items:                    (sql, id, co) => sql`SELECT 1 FROM bid_items WHERE id = ${id} AND company_code <> ${co} LIMIT 1`,
  purchase_orders:              (sql, id, co) => sql`SELECT 1 FROM purchase_orders WHERE id = ${id} AND company_code <> ${co} LIMIT 1`,
  trucking_entries:             (sql, id, co) => sql`SELECT 1 FROM trucking_entries WHERE id = ${id} AND company_code <> ${co} LIMIT 1`,
  scale_manual_entries:         (sql, id, co) => sql`SELECT 1 FROM scale_manual_entries WHERE id = ${id} AND company_code <> ${co} LIMIT 1`,
  intercompany_companies:       (sql, id, co) => sql`SELECT 1 FROM intercompany_companies WHERE id = ${id} AND company_code <> ${co} LIMIT 1`,
  intercompany_billing_entries: (sql, id, co) => sql`SELECT 1 FROM intercompany_billing_entries WHERE id = ${id} AND company_code <> ${co} LIMIT 1`,
};
async function leftOut(sql, written, table, id, companyCode) {
  if (!Array.isArray(written) || written.length) return false;
  const held = await _HELD_ELSEWHERE[table](sql, String(id), companyCode);
  if (!(Array.isArray(held) && held.length)) return false;
  console.warn(`[sync-normalized] left ${table} ${id} out of ${companyCode}'s mirror: another company's row holds that id`);
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// PROJECTS + BID ITEMS
// value: array of project objects OR a single project object
// ─────────────────────────────────────────────────────────────────────────────
async function syncProjects(sql, companyCode, value) {
  const list = Array.isArray(value) ? value : (value && value.id ? [value] : []);
  let projects = 0, bid_items = 0;

  for (const p of list) {
    if (!p || !p.id) continue;

    const wroteProject = await sql`
      INSERT INTO projects (id, company_code, name, job_number, start_date, target_completion, pinned, updated_at)
      VALUES (
        ${p.id}, ${companyCode},
        ${p['project-name'] || p.name || 'Untitled'},
        ${p['job-number']   || p.job_number || null},
        ${safeDate(p['start-date']          || p.start_date)},
        ${safeDate(p['target-completion']   || p.target_completion)},
        ${p.pinned === true},
        NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        name              = EXCLUDED.name,
        job_number        = EXCLUDED.job_number,
        start_date        = EXCLUDED.start_date,
        target_completion = EXCLUDED.target_completion,
        pinned            = EXCLUDED.pinned,
        updated_at        = NOW()
      WHERE projects.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    // Another company's job: none of this record's lines go under it either
    // (they would be listed with that company's job).
    if (await leftOut(sql, wroteProject, 'projects', p.id, companyCode)) continue;
    projects++;

    const bidItems = Array.isArray(p.bidItems) ? p.bidItems : [];
    for (const item of bidItems) {
      if (!item || !item.id) continue;
      const wroteLine = await sql`
        INSERT INTO bid_items (
          id, project_id, company_code, cost_code, sub_code, description,
          quantity, unit, unit_cost, status, start_date, target_date,
          is_complete, change_orders, updated_at
        ) VALUES (
          ${item.id}, ${p.id}, ${companyCode},
          ${item.cost_code   || item.costCode   || ''},
          ${item.sub_code    || item.subCode    || null},
          ${item.description || null},
          ${safeFloat(item.quantity)                           ?? 0},
          ${item.unit || null},
          ${safeFloat(item.unit_cost ?? item.unitCost)         ?? 0},
          ${item.status || 'Active'},
          ${safeDate(item.start_date  || item.startDate)},
          ${safeDate(item.target_date || item.targetDate)},
          ${item.is_complete === true},
          ${JSON.stringify(Array.isArray(item.change_orders) ? item.change_orders : [])}::jsonb,
          NOW()
        )
        ON CONFLICT (id) DO UPDATE SET
          cost_code     = EXCLUDED.cost_code,
          sub_code      = EXCLUDED.sub_code,
          description   = EXCLUDED.description,
          quantity      = EXCLUDED.quantity,
          unit          = EXCLUDED.unit,
          unit_cost     = EXCLUDED.unit_cost,
          status        = EXCLUDED.status,
          start_date    = EXCLUDED.start_date,
          target_date   = EXCLUDED.target_date,
          is_complete   = EXCLUDED.is_complete,
          change_orders = EXCLUDED.change_orders,
          updated_at    = NOW()
        WHERE bid_items.company_code = EXCLUDED.company_code
        RETURNING id
      `;
      if (await leftOut(sql, wroteLine, 'bid_items', item.id, companyCode)) continue;
      bid_items++;
    }
  }

  return { projects, bid_items };
}

// ─────────────────────────────────────────────────────────────────────────────
// LISTS  (employees, equipment, suppliers — all from fct_lists blob)
// ─────────────────────────────────────────────────────────────────────────────
async function syncLists(sql, companyCode, lists) {
  if (!lists || typeof lists !== 'object') return { employees: 0, equipment: 0, suppliers: 0 };
  let employees = 0, equipment = 0, suppliers = 0;

  // Employees
  const employeeList = Array.isArray(lists.employees) ? lists.employees : [];
  for (let i = 0; i < employeeList.length; i++) {
    const e = employeeList[i];
    if (!e) continue;
    const name      = typeof e === 'string' ? e : (e.name || e.value || '');
    if (!name) continue;
    const jobClass  = typeof e === 'object' ? (e.job_class  || e.jobClass  || null) : null;
    const rate      = typeof e === 'object' ? safeFloat(e.rate)                     : null;
    // tracker.html stores prevailing_rate / non_prevailing_rate. Reading only
    // the older pw_rate names wrote NULL over every turf rate on each save, so
    // this table never held the one copy of them that outlives the blob.
    const pwRate    = typeof e === 'object' ? safeFloat(e.prevailing_rate ?? e.pw_rate ?? e.pwRate) : null;
    const nonPwRate = typeof e === 'object' ? safeFloat(e.non_prevailing_rate ?? e.non_pw_rate ?? e.nonPwRate) : null;

    // is_supervisor, is_driver and the contact card (phone, email,
    // supervisor_name) are intentionally NOT in the UPDATE SET — all of them
    // are managed globally from divisions.html ("Manage Users" for the flags,
    // "Team Directory" for the contact card) and must survive every sync of the
    // per-division employee list blob.
    // is_driver especially: a driver hauls for turf, paving, kiewit AND mansio, and
    // those divisions each own a separate roster blob. If a blob sync could
    // clear the flag, saving the turf employee list would silently stop asking
    // that driver the hauling question on every job he touches. The contact
    // columns are the same bargain with worse odds of anyone noticing: a blob
    // carries no phone number to sync back, so listing them here would blank a
    // number that exists nowhere else the moment a division saved its roster.
    await sql`
      INSERT INTO employees (company_code, name, job_class, rate, pw_rate, non_pw_rate, sort_order, updated_at)
      VALUES (${companyCode}, ${name}, ${jobClass}, ${rate}, ${pwRate}, ${nonPwRate}, ${i}, NOW())
      ON CONFLICT (company_code, name) DO UPDATE SET
        job_class   = EXCLUDED.job_class,
        rate        = EXCLUDED.rate,
        pw_rate     = EXCLUDED.pw_rate,
        non_pw_rate = EXCLUDED.non_pw_rate,
        sort_order  = EXCLUDED.sort_order,
        updated_at  = NOW()
    `;
    employees++;
  }

  // Equipment
  const equipList = Array.isArray(lists.equipment)
    ? lists.equipment
    : (Array.isArray(lists.equipmentList) ? lists.equipmentList : []);
  const equipName = [];

  for (let i = 0; i < equipList.length; i++) {
    const eq = equipList[i];
    if (!eq) continue;
    const name     = typeof eq === 'string' ? eq : (eq.name || '');
    if (!name) continue;
    const unitCost = typeof eq === 'object' ? (safeFloat(eq.unit_cost ?? eq.unitCost) ?? 0) : 0;

    // The conflict target names the index's WHERE: the only unique index on
    // (company_code, name) is partial (neon-schema.sql), and Postgres infers a
    // partial index only from its predicate. Without it every upsert here
    // failed ("no unique or exclusion constraint matching the ON CONFLICT
    // specification"), syncForKey logged it and went on, and the table — the
    // Timesheet picker's list of turf's machines — stopped following the list.
    // api/equipment.js has always named it.
    await sql`
      INSERT INTO equipment_list (name, unit_cost, sort_order, company_code, active, updated_at)
      VALUES (${name}, ${unitCost}, ${i}, ${companyCode}, TRUE, NOW())
      ON CONFLICT (company_code, name) WHERE company_code IS NOT NULL DO UPDATE SET
        unit_cost  = EXCLUDED.unit_cost,
        sort_order = EXCLUDED.sort_order,
        active     = TRUE,
        updated_at = NOW()
    `;
    equipName.push(name);
    equipment++;
  }

  // The table mirrors the list: a name the list no longer holds goes off the
  // Timesheet picker (api/lib/equipment.js reads active rows only). Manage
  // Lists saves on every keystroke, so typing "Excavator 2" upserted "E",
  // "Ex", "Exc"... and each stayed on the picker for good, as did a machine
  // renamed or deleted from the list. Rows are kept, not deleted: a timesheet
  // that names one still finds its rate on the list, or prices it as before.
  // Only when the list names machines at all — a save carrying none is not
  // taken to mean the company has none (the wipe guard refuses that save, but
  // syncLists is also run from elsewhere).
  if (Array.isArray(lists.equipment) && equipName.length) {
    await sql`
      UPDATE equipment_list SET active = FALSE, updated_at = NOW()
      WHERE  company_code = ${companyCode} AND active = TRUE AND NOT (name = ANY(${equipName}))
    `;
  }

  // Suppliers
  const supplierList = Array.isArray(lists.suppliers) ? lists.suppliers : [];
  for (let i = 0; i < supplierList.length; i++) {
    const s = supplierList[i];
    if (!s) continue;
    const name = typeof s === 'string' ? s : (s.name || s.value || '');
    if (!name) continue;

    await sql`
      INSERT INTO suppliers (company_code, name, sort_order)
      VALUES (${companyCode}, ${name}, ${i})
      ON CONFLICT (company_code, name) DO UPDATE SET
        sort_order = EXCLUDED.sort_order
    `;
    suppliers++;
  }

  return { employees, equipment, suppliers };
}

// ─────────────────────────────────────────────────────────────────────────────
// PURCHASE ORDERS + DELIVERIES
// Deliveries: delete-then-reinsert per PO to avoid duplicates (they have no UUID).
// ─────────────────────────────────────────────────────────────────────────────
async function syncPurchaseOrders(sql, companyCode, value) {
  const list = Array.isArray(value) ? value : [];
  let purchase_orders = 0, po_deliveries = 0;

  for (const po of list) {
    if (!po || !po.id) continue;

    const deliveries = Array.isArray(po.deliveries) ? po.deliveries : [];

    // Derive status
    let poStatus = po.status || 'Open';
    if (!po.status) {
      const totalDelivered = deliveries.reduce(
        (sum, d) => sum + (safeFloat(d.units_delivered ?? d.unitsDelivered) ?? 0), 0
      );
      const totalUnits = safeFloat(po.total_units ?? po.totalUnits) ?? 0;
      if (totalDelivered >= totalUnits && totalUnits > 0) poStatus = 'Complete';
      else if (totalDelivered > 0) poStatus = 'Partial';
    }

    const wrotePo = await sql`
      INSERT INTO purchase_orders (
        id, company_code, project_id, po_num, supplier, material,
        cost_code, sub_code, total_units, unit_cost, total_cost, status, notes, updated_at
      ) VALUES (
        ${po.id}, ${companyCode},
        ${po.project_id || po.projectId || null},
        ${po.po_num || po.poNum || ''},
        ${po.supplier || null},
        ${po.material || null},
        ${po.cost_code || po.costCode || null},
        ${po.sub_code  || po.subCode  || null},
        ${safeFloat(po.total_units  ?? po.totalUnits)  ?? 0},
        ${safeFloat(po.unit_cost    ?? po.unitCost)    ?? 0},
        ${safeFloat(po.total_cost   ?? po.totalCost)   ?? 0},
        ${poStatus}, ${po.notes || null}, NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        project_id  = EXCLUDED.project_id,
        po_num      = EXCLUDED.po_num,
        supplier    = EXCLUDED.supplier,
        material    = EXCLUDED.material,
        cost_code   = EXCLUDED.cost_code,
        sub_code    = EXCLUDED.sub_code,
        total_units = EXCLUDED.total_units,
        unit_cost   = EXCLUDED.unit_cost,
        total_cost  = EXCLUDED.total_cost,
        status      = EXCLUDED.status,
        notes       = EXCLUDED.notes,
        updated_at  = NOW()
      WHERE purchase_orders.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    // Another company's order: its deliveries are not rewritten either.
    if (await leftOut(sql, wrotePo, 'purchase_orders', po.id, companyCode)) continue;
    purchase_orders++;

    // Delete existing deliveries then reinsert (deliveries have no stable UUID)
    await sql`DELETE FROM po_deliveries WHERE po_id = ${po.id} AND company_code = ${companyCode}`;

    for (const d of deliveries) {
      if (!d) continue;
      const unitsDelivered = safeFloat(d.units_delivered ?? d.unitsDelivered) ?? 0;
      const unitCost       = safeFloat(d.unit_cost       ?? d.unitCost)       ?? 0;
      const delivCost      = safeFloat(d.delivery_cost   ?? d.deliveryCost)   ?? (unitsDelivered * unitCost);

      await sql`
        INSERT INTO po_deliveries (po_id, company_code, delivery_date, units_delivered, unit_cost, delivery_cost, notes)
        VALUES (
          ${po.id}, ${companyCode},
          ${safeDate(d.date || d.delivery_date || d.deliveryDate)},
          ${unitsDelivered}, ${unitCost}, ${delivCost},
          ${d.notes || null}
        )
      `;
      po_deliveries++;
    }
  }

  return { purchase_orders, po_deliveries };
}

// ─────────────────────────────────────────────────────────────────────────────
// INVENTORY
// Delete-then-reinsert so removed items propagate and no duplicates accumulate.
// Frontend inventory entries use rubber_type/bags_produced; map to table columns.
// ─────────────────────────────────────────────────────────────────────────────
// With `version` (the version of fct_inventory this list was written at):
// every statement holds only while the blob is still at that version, so a
// sync overtaken by a later write does nothing and the later write's own
// sync leaves the mirror whole (api/lib/linked-entries.js). Without it, as
// it always was. With `opts.keep` (the admin sync): syncInventoryKeeping.
async function syncInventory(sql, companyCode, value, version, opts = {}) {
  if (opts && opts.keep) return syncInventoryKeeping(sql, companyCode, value, opts);
  const list = Array.isArray(value) ? value
    : (value && Array.isArray(value.items) ? value.items : []);
  if (version) return syncInventoryAt(sql, companyCode, list, String(version));

  // Wipe stale rows before reinserting so deletes and edits are reflected.
  await sql`DELETE FROM inventory_items WHERE company_code = ${companyCode}`;

  let inventory_items = 0;
  for (const item of list) {
    if (!item) continue;
    // rubber_type is the field name used by the inventory tab; fall back to
    // infill_type / type for any legacy data that used the old field names.
    const infillType = item.rubber_type || item.infill_type || item.infillType || item.type || 'Unknown';
    // bags_produced is the primary quantity field for inventory entries.
    const qty = safeFloat(item.bags_produced ?? item.quantity) ?? 0;

    await sql`
      INSERT INTO inventory_items (
        company_code, project_id, infill_type, location,
        quantity, unit, unit_cost, notes, date_added, updated_at
      ) VALUES (
        ${companyCode},
        ${item.project_id || item.projectId || null},
        ${infillType},
        ${item.location || null},
        ${qty},
        ${item.unit || null},
        ${safeFloat(item.unit_cost ?? item.unitCost) ?? null},
        ${item.notes || null},
        ${safeDate(item.date || item.date_added || item.dateAdded)},
        NOW()
      )
    `;
    inventory_items++;
  }

  return { inventory_items };
}
/**
 * The mirror on a list's version: each statement holds to it, so a sync a
 * later write overtook does nothing. With the driver's transactions (the
 * deploy's), the delete and the inserts run as one transaction under a lock
 * per company's inventory: two syncs of the same version, run at once, each
 * replace the rows whole, one after the other, rather than both adding
 * theirs to rows the other deleted. Without them (a shim), one at a time.
 */
async function syncInventoryAt(sql, companyCode, list, version) {
  const blob = `${companyCode}:fct_inventory`;
  const items = list.filter(Boolean).map(item => ({
    project_id: item.project_id || item.projectId || null,
    infill_type: item.rubber_type || item.infill_type || item.infillType || item.type || 'Unknown',
    location: item.location || null,
    quantity: safeFloat(item.bags_produced ?? item.quantity) ?? 0,
    unit: item.unit || null,
    unit_cost: safeFloat(item.unit_cost ?? item.unitCost) ?? null,
    notes: item.notes || null,
    date_added: safeDate(item.date || item.date_added || item.dateAdded),
  }));
  // Built only where run: a shim's query runs as it is made.
  const lock = () => sql`SELECT pg_advisory_xact_lock(hashtext(${'inventory-items:' + companyCode}))`;
  const wipe = () => sql`
    DELETE FROM inventory_items WHERE company_code = ${companyCode}
       AND EXISTS (SELECT 1 FROM app_data WHERE key = ${blob} AND updated_at = ${version}::timestamptz)`;
  const fill = () => sql`
    INSERT INTO inventory_items (
      company_code, project_id, infill_type, location,
      quantity, unit, unit_cost, notes, date_added, updated_at
    )
    SELECT ${companyCode}::text, r.project_id, r.infill_type, r.location, r.quantity, r.unit, r.unit_cost, r.notes, r.date_added, NOW()
      FROM jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
           AS r(project_id text, infill_type text, location text, quantity numeric, unit text, unit_cost numeric, notes text, date_added date)
     WHERE EXISTS (SELECT 1 FROM app_data WHERE key = ${blob} AND updated_at = ${version}::timestamptz)
    RETURNING 1
  `;
  if (typeof sql.transaction === 'function') {
    const out = await sql.transaction([lock(), wipe(), fill()]);
    return { inventory_items: Array.isArray(out) && Array.isArray(out[2]) ? out[2].length : 0 };
  }
  await wipe();
  const rows = await fill();
  return { inventory_items: rows.length };
}

/**
 * The admin sync's inventory rebuild (and the sign-in's, api/auth/login.js).
 * An empty or unread list never replaces a table with rows: the table is left
 * as it is and its answer is "could not be read". A list that does replace it
 * keeps every row it takes away first, whole, in mirror_rows_cleared, in the
 * same statement as the delete and the new rows: if any of it fails, none of
 * it lands. A table that already holds exactly the list is left alone, so a
 * rerun copies nothing; and a list a save moved on from while the sync ran
 * (`opts.version`, the version it was read at) changes nothing, the save's
 * own sync having it. Under the live sync's lock per company's inventory
 * (syncInventoryAt), so the two never interleave.
 */
async function syncInventoryKeeping(sql, companyCode, value, opts = {}) {
  const list = keptList(value, 'items');
  const items = (list || []).filter(Boolean).map(item => ({
    project_id: item.project_id || item.projectId || null,
    infill_type: item.rubber_type || item.infill_type || item.infillType || item.type || 'Unknown',
    location: item.location || null,
    quantity: safeFloat(item.bags_produced ?? item.quantity) ?? 0,
    unit: item.unit || null,
    unit_cost: safeFloat(item.unit_cost ?? item.unitCost) ?? null,
    notes: item.notes || null,
    date_added: safeDate(item.date || item.date_added || item.dateAdded),
  }));
  if (!items.length) {
    const held = await sql`SELECT EXISTS (SELECT 1 FROM inventory_items WHERE company_code = ${companyCode}) AS held`;
    if (list === null || (held[0] && held[0].held)) return { inventory_items: UNREAD, table: UNREAD, copied: 0 };
    return { inventory_items: 0, table: 'synced', copied: 0 };
  }
  const { by, reason, version } = keepingOpts(opts);
  const blob = `${companyCode}:fct_inventory`;
  const replace = () => sql`
    WITH want AS (
      SELECT r.project_id, r.infill_type, r.location, r.quantity::numeric(14,4) AS quantity, r.unit,
             r.unit_cost::numeric(14,4) AS unit_cost, r.notes, r.date_added
        FROM jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
             AS r(project_id text, infill_type text, location text, quantity numeric, unit text, unit_cost numeric, notes text, date_added date)
    ), have AS (
      SELECT project_id, infill_type, location, quantity, unit, unit_cost, notes, date_added
        FROM inventory_items WHERE company_code = ${companyCode}
    ), state AS (
      SELECT (${version}::text IS NULL OR EXISTS (
                SELECT 1 FROM app_data WHERE key = ${blob} AND updated_at = ${version}::timestamptz)) AS current,
             EXISTS (SELECT 1 FROM ((SELECT * FROM want EXCEPT ALL SELECT * FROM have)
                                    UNION ALL
                                    (SELECT * FROM have EXCEPT ALL SELECT * FROM want)) d) AS differs
    ), gone AS (
      DELETE FROM inventory_items
       WHERE company_code = ${companyCode} AND (SELECT current AND differs FROM state)
      RETURNING *
    ), kept AS (
      INSERT INTO mirror_rows_cleared (company_code, table_name, entry, cleared_by, reason)
      SELECT ${companyCode}::text, 'inventory_items', to_jsonb(g), ${by}::text, ${reason}::text FROM gone g
      RETURNING 1
    ), put AS (
      INSERT INTO inventory_items (
        company_code, project_id, infill_type, location,
        quantity, unit, unit_cost, notes, date_added, updated_at
      )
      SELECT ${companyCode}::text, w.project_id, w.infill_type, w.location, w.quantity, w.unit, w.unit_cost, w.notes, w.date_added, NOW()
        FROM want w
       WHERE (SELECT current AND differs FROM state)
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM put)::int AS written, (SELECT count(*) FROM kept)::int AS copied,
           (SELECT current FROM state) AS current, (SELECT differs FROM state) AS differs
  `;
  return keepingAnswer('inventory_items', items, await runKeeping(sql, 'inventory-items:' + companyCode, replace));
}

// ─────────────────────────────────────────────────────────────────────────────
// COST ROWS  (fct_cost_rows → cost_items)
// Delete-then-reinsert by company so edits/deletes propagate.
// With `opts.keep` (the admin sync): syncCostRowsKeeping.
// ─────────────────────────────────────────────────────────────────────────────
async function syncCostRows(sql, companyCode, value, opts = {}) {
  if (opts && opts.keep) return syncCostRowsKeeping(sql, companyCode, value, opts);
  const list = Array.isArray(value) ? value : [];

  await sql`DELETE FROM cost_items WHERE company_code = ${companyCode}`;

  let cost_items = 0;
  for (const row of list) {
    if (!row) continue;
    await sql`
      INSERT INTO cost_items (
        company_code, cost_code, sub_code, quantity, bid_item_cost, status,
        description, updated_at
      ) VALUES (
        ${companyCode},
        ${row.cost_code || row.costCode || ''},
        ${row.sub_code  || row.subCode  || null},
        ${safeFloat(row.quantity)      ?? 0},
        ${safeFloat(row.bid_item_cost ?? row.bidItemCost) ?? 0},
        ${row.status || 'Active'},
        ${row.description || null},
        NOW()
      )
    `;
    cost_items++;
  }

  return { cost_items };
}

/**
 * The admin sync's cost row rebuild, kept as the inventory's is
 * (syncInventoryKeeping): an empty or unread list leaves a table with rows as
 * it is ("could not be read"); a list that replaces it keeps every row it
 * takes away first, in the same statement; a table that already holds the
 * list, or a list a save moved on from meanwhile, is left alone. Under a lock
 * per company's cost rows, so two syncs at once do not both add theirs.
 */
async function syncCostRowsKeeping(sql, companyCode, value, opts = {}) {
  const list = keptList(value);
  const items = (list || []).filter(Boolean).map(row => ({
    cost_code: row.cost_code || row.costCode || '',
    sub_code: row.sub_code || row.subCode || null,
    quantity: safeFloat(row.quantity) ?? 0,
    bid_item_cost: safeFloat(row.bid_item_cost ?? row.bidItemCost) ?? 0,
    status: row.status || 'Active',
    description: row.description || null,
  }));
  if (!items.length) {
    const held = await sql`SELECT EXISTS (SELECT 1 FROM cost_items WHERE company_code = ${companyCode}) AS held`;
    if (list === null || (held[0] && held[0].held)) return { cost_items: UNREAD, table: UNREAD, copied: 0 };
    return { cost_items: 0, table: 'synced', copied: 0 };
  }
  const { by, reason, version } = keepingOpts(opts);
  const blob = `${companyCode}:fct_cost_rows`;
  const replace = () => sql`
    WITH want AS (
      SELECT r.cost_code, r.sub_code, r.quantity::numeric(14,4) AS quantity,
             r.bid_item_cost::numeric(14,4) AS bid_item_cost, r.status, r.description
        FROM jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
             AS r(cost_code text, sub_code text, quantity numeric, bid_item_cost numeric, status text, description text)
    ), have AS (
      SELECT cost_code, sub_code, quantity, bid_item_cost, status, description
        FROM cost_items WHERE company_code = ${companyCode}
    ), state AS (
      SELECT (${version}::text IS NULL OR EXISTS (
                SELECT 1 FROM app_data WHERE key = ${blob} AND updated_at = ${version}::timestamptz)) AS current,
             EXISTS (SELECT 1 FROM ((SELECT * FROM want EXCEPT ALL SELECT * FROM have)
                                    UNION ALL
                                    (SELECT * FROM have EXCEPT ALL SELECT * FROM want)) d) AS differs
    ), gone AS (
      DELETE FROM cost_items
       WHERE company_code = ${companyCode} AND (SELECT current AND differs FROM state)
      RETURNING *
    ), kept AS (
      INSERT INTO mirror_rows_cleared (company_code, table_name, entry, cleared_by, reason)
      SELECT ${companyCode}::text, 'cost_items', to_jsonb(g), ${by}::text, ${reason}::text FROM gone g
      RETURNING 1
    ), put AS (
      INSERT INTO cost_items (company_code, cost_code, sub_code, quantity, bid_item_cost, status, description, updated_at)
      SELECT ${companyCode}::text, w.cost_code, w.sub_code, w.quantity, w.bid_item_cost, w.status, w.description, NOW()
        FROM want w
       WHERE (SELECT current AND differs FROM state)
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM put)::int AS written, (SELECT count(*) FROM kept)::int AS copied,
           (SELECT current FROM state) AS current, (SELECT differs FROM state) AS differs
  `;
  return keepingAnswer('cost_items', items, await runKeeping(sql, 'cost-items:' + companyCode, replace));
}

// TRUCKING ENTRIES: no sync here. The old single ticket list (fct_trucking)
// is no longer saved (api/data/[key].js NOT_WRITTEN_HERE) and the admin sync
// does not rebuild tickets: each ticket save keeps its own second copy
// (api/lib/linked-entries.js syncMirrorAt for the four job divisions,
// api/trucking.js _syncTrucking for the others). The sync this held deleted
// every division's rows that one old Turf list left out, with no copy.

// ─────────────────────────────────────────────────────────────────────────────
// SCALE MANUAL ENTRIES  (fct_scale_manual → scale_manual_entries)
// Upsert by app-provided UUID id. With `opts.keep` (the admin sync) nothing
// is deleted: a row the list leaves out is kept.
// ─────────────────────────────────────────────────────────────────────────────
async function syncScaleManual(sql, companyCode, value, opts = {}) {
  const keep = Boolean(opts && opts.keep);
  const read = keep ? keptList(value) : null;
  const list = keep ? (read || []) : (Array.isArray(value) ? value : []);

  const ids = list.map(e => e && e.id).filter(Boolean);
  if (keep) {
    // Upsert only: a row the list leaves out is kept.
  } else if (ids.length) {
    await sql`
      DELETE FROM scale_manual_entries
      WHERE company_code = ${companyCode}
        AND id <> ALL(${ids})
    `;
  } else {
    await sql`DELETE FROM scale_manual_entries WHERE company_code = ${companyCode}`;
  }

  let scale_manual_entries = 0;
  for (const e of list) {
    if (!e || !e.id) continue;
    const wrote = await sql`
      INSERT INTO scale_manual_entries (
        id, company_code, label, cost_code, sub_code,
        run_qty, total_cost, labor_hrs, equip_hrs,
        bid_qty, bid_unit_cost, created_at
      ) VALUES (
        ${e.id}, ${companyCode},
        ${e.label     || null},
        ${e.cost_code || e.costCode || null},
        ${e.sub_code  || e.subCode  || null},
        ${safeFloat(e.run_qty)       ?? null},
        ${safeFloat(e.total_cost)    ?? null},
        ${safeFloat(e.labor_hrs)     ?? null},
        ${safeFloat(e.equip_hrs)     ?? null},
        ${safeFloat(e.bid_qty)       ?? null},
        ${safeFloat(e.bid_unit_cost) ?? null},
        ${safeDate(e.created_at) || null}
      )
      ON CONFLICT (id) DO UPDATE SET
        label         = EXCLUDED.label,
        cost_code     = EXCLUDED.cost_code,
        sub_code      = EXCLUDED.sub_code,
        run_qty       = EXCLUDED.run_qty,
        total_cost    = EXCLUDED.total_cost,
        labor_hrs     = EXCLUDED.labor_hrs,
        equip_hrs     = EXCLUDED.equip_hrs,
        bid_qty       = EXCLUDED.bid_qty,
        bid_unit_cost = EXCLUDED.bid_unit_cost
      WHERE scale_manual_entries.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    if (await leftOut(sql, wrote, 'scale_manual_entries', e.id, companyCode)) continue;
    scale_manual_entries++;
  }

  if (keep) return upsertAnswer('scale_manual_entries', read, scale_manual_entries);
  return { scale_manual_entries };
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERCOMPANY COMPANIES  (fct_intercompany_companies → intercompany_companies)
// Upsert by app-provided id; delete rows no longer in the list. With
// `opts.keep` (the admin sync) nothing is deleted.
// ─────────────────────────────────────────────────────────────────────────────
async function syncIntercompanyCompanies(sql, companyCode, value, opts = {}) {
  const keep = Boolean(opts && opts.keep);
  const read = keep ? keptList(value) : null;
  const list = keep ? (read || []) : (Array.isArray(value) ? value : []);

  const ids = list.map(c => c && c.id).filter(Boolean);
  if (keep) {
    // Upsert only: a row the list leaves out is kept.
  } else if (ids.length) {
    await sql`
      DELETE FROM intercompany_companies
      WHERE company_code = ${companyCode}
        AND id <> ALL(${ids})
    `;
  } else {
    await sql`DELETE FROM intercompany_companies WHERE company_code = ${companyCode}`;
  }

  let intercompany_companies = 0;
  for (const c of list) {
    if (!c || !c.id) continue;
    const divisions = Array.isArray(c.divisions) ? c.divisions : [];
    const wrote = await sql`
      INSERT INTO intercompany_companies (id, company_code, name, divisions, notes, updated_at)
      VALUES (${c.id}, ${companyCode}, ${c.name || ''}, ${divisions}, ${c.notes || null}, NOW())
      ON CONFLICT (id) DO UPDATE SET
        name       = EXCLUDED.name,
        divisions  = EXCLUDED.divisions,
        notes      = EXCLUDED.notes,
        updated_at = NOW()
      WHERE intercompany_companies.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    if (await leftOut(sql, wrote, 'intercompany_companies', c.id, companyCode)) continue;
    intercompany_companies++;
  }

  if (keep) return upsertAnswer('intercompany_companies', read, intercompany_companies);
  return { intercompany_companies };
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERCOMPANY BILLING ENTRIES  (fct_intercompany_billing_entries → intercompany_billing_entries)
// Upsert by app-provided id; delete rows no longer in the list. With
// `opts.keep` (the admin sync) nothing is deleted: this copy is what lost Dust
// Control rows are rebuilt from (api/dust-rows.js), so a sync run after a lost
// list, when someone would run one, must not take it away.
// Handles both trucking entries (haul_fee, task_number, driver …) and
// dust entries (location, company_man, gallons_ub …).
// ─────────────────────────────────────────────────────────────────────────────
// The Other Billing columns post-date the original table, so older databases
// won't have them. Add them lazily — once per process — the same way the rest
// of the app evolves this schema, or the insert below fails on those DBs.
let _icObColsEnsured = false;
async function _ensureIcObColumns(sql) {
  if (_icObColsEnsured) return;
  await sql`
    ALTER TABLE intercompany_billing_entries
      ADD COLUMN IF NOT EXISTS truck_number   TEXT,
      ADD COLUMN IF NOT EXISTS trailer_number TEXT,
      ADD COLUMN IF NOT EXISTS destination    TEXT,
      ADD COLUMN IF NOT EXISTS state          TEXT,
      ADD COLUMN IF NOT EXISTS material       TEXT,
      ADD COLUMN IF NOT EXISTS gallons_bags   NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS price_per_unit NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS material_total NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS trucking_hrs   NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS trucking_rate  NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS trucking_total NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS comments       TEXT,
      ADD COLUMN IF NOT EXISTS rate           NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS ees_name       TEXT,
      ADD COLUMN IF NOT EXISTS job_number     TEXT,
      ADD COLUMN IF NOT EXISTS billing        TEXT
  `;
  _icObColsEnsured = true;
}

async function syncIntercompanyBillingEntries(sql, companyCode, value, opts = {}) {
  const keep = Boolean(opts && opts.keep);
  const read = keep ? keptList(value) : null;
  const list = keep ? (read || []) : (Array.isArray(value) ? value : []);

  await _ensureIcObColumns(sql);

  const ids = list.map(e => e && e.id).filter(Boolean);
  if (keep) {
    // Upsert only: a row the list leaves out is kept.
  } else if (ids.length) {
    await sql`
      DELETE FROM intercompany_billing_entries
      WHERE company_code = ${companyCode}
        AND id <> ALL(${ids})
    `;
  } else {
    await sql`DELETE FROM intercompany_billing_entries WHERE company_code = ${companyCode}`;
  }

  let intercompany_billing_entries = 0;
  for (const e of list) {
    if (!e || !e.id) continue;
    // The dust tab's recovery reads this mirror (api/dust-rows.js
    // recoverFromIcBilling), so another company's entry written over here
    // put this company's chosen row into that company's Dust Control Tracking.
    const wrote = await sql`
      INSERT INTO intercompany_billing_entries (
        id, company_code, source, source_id, company_id, company_name,
        actual_date, total_hours, total, sent_at, sent_by,
        task_number, driver, unit, actual_start, actual_end,
        haul_fee, customer, description, division, notes,
        qb_invoice, invoiced_date, invoice_sent_date, invoice_status, date_paid,
        location, company_man,
        vehicle1, v1_unit, v1_rate, v1_total,
        vehicle2, v2_unit, v2_rate, v2_total,
        gallons_ub, ub_total, inv_number, inv_status,
        truck_number, trailer_number, destination, state, material,
        gallons_bags, price_per_unit, material_total,
        trucking_hrs, trucking_rate, trucking_total, comments,
        rate, ees_name, job_number, billing,
        updated_at
      ) VALUES (
        ${e.id}, ${companyCode},
        ${e.source || 'trucking'}, ${e.source_id || null},
        ${e.company_id || null}, ${e.company_name || null},
        ${safeDate(e.actual_date)},
        ${safeFloat(e.total_hours) ?? null},
        ${safeFloat(e.total)       ?? null},
        ${e.sent_at ? new Date(e.sent_at).toISOString() : null},
        ${e.sent_by || null},
        ${e.task_number || null}, ${e.driver || null}, ${e.unit || null},
        ${e.actual_start || null}, ${e.actual_end || null},
        ${safeFloat(e.haul_fee)    ?? null},
        ${e.customer || null}, ${e.description || null},
        ${e.division || null}, ${e.notes || null},
        ${e.qb_invoice || null},
        ${safeDate(e.invoiced_date)},
        ${safeDate(e.invoice_sent_date)},
        ${e.invoice_status || null},
        ${safeDate(e.date_paid)},
        ${e.location || null}, ${e.company_man || null},
        ${e.vehicle1 || null}, ${e.v1_unit || null},
        ${safeFloat(e.v1_rate) ?? null}, ${safeFloat(e.v1_total) ?? null},
        ${e.vehicle2 || null}, ${e.v2_unit || null},
        ${safeFloat(e.v2_rate) ?? null}, ${safeFloat(e.v2_total) ?? null},
        ${safeFloat(e.gallons_ub) ?? null}, ${safeFloat(e.ub_total) ?? null},
        ${e.inv_number || null}, ${e.inv_status || null},
        ${e.truck_number || null}, ${e.trailer_number || null},
        ${e.destination || null}, ${e.state || null}, ${e.material || null},
        ${safeFloat(e.gallons_bags)   ?? null},
        ${safeFloat(e.price_per_unit) ?? null},
        ${safeFloat(e.material_total) ?? null},
        ${safeFloat(e.trucking_hrs)   ?? null},
        ${safeFloat(e.trucking_rate)  ?? null},
        ${safeFloat(e.trucking_total) ?? null},
        ${e.comments || null},
        ${safeFloat(e.rate) ?? null},
        ${e.name || null}, ${e.job_number || null}, ${e.billing || null},
        NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        source            = EXCLUDED.source,
        source_id         = EXCLUDED.source_id,
        company_id        = EXCLUDED.company_id,
        company_name      = EXCLUDED.company_name,
        actual_date       = EXCLUDED.actual_date,
        total_hours       = EXCLUDED.total_hours,
        total             = EXCLUDED.total,
        sent_at           = EXCLUDED.sent_at,
        sent_by           = EXCLUDED.sent_by,
        task_number       = EXCLUDED.task_number,
        driver            = EXCLUDED.driver,
        unit              = EXCLUDED.unit,
        actual_start      = EXCLUDED.actual_start,
        actual_end        = EXCLUDED.actual_end,
        haul_fee          = EXCLUDED.haul_fee,
        customer          = EXCLUDED.customer,
        description       = EXCLUDED.description,
        division          = EXCLUDED.division,
        notes             = EXCLUDED.notes,
        qb_invoice        = EXCLUDED.qb_invoice,
        invoiced_date     = EXCLUDED.invoiced_date,
        invoice_sent_date = EXCLUDED.invoice_sent_date,
        invoice_status    = EXCLUDED.invoice_status,
        date_paid         = EXCLUDED.date_paid,
        location          = EXCLUDED.location,
        company_man       = EXCLUDED.company_man,
        vehicle1          = EXCLUDED.vehicle1,
        v1_unit           = EXCLUDED.v1_unit,
        v1_rate           = EXCLUDED.v1_rate,
        v1_total          = EXCLUDED.v1_total,
        vehicle2          = EXCLUDED.vehicle2,
        v2_unit           = EXCLUDED.v2_unit,
        v2_rate           = EXCLUDED.v2_rate,
        v2_total          = EXCLUDED.v2_total,
        gallons_ub        = EXCLUDED.gallons_ub,
        ub_total          = EXCLUDED.ub_total,
        inv_number        = EXCLUDED.inv_number,
        inv_status        = EXCLUDED.inv_status,
        truck_number      = EXCLUDED.truck_number,
        trailer_number    = EXCLUDED.trailer_number,
        destination       = EXCLUDED.destination,
        state             = EXCLUDED.state,
        material          = EXCLUDED.material,
        gallons_bags      = EXCLUDED.gallons_bags,
        price_per_unit    = EXCLUDED.price_per_unit,
        material_total    = EXCLUDED.material_total,
        trucking_hrs      = EXCLUDED.trucking_hrs,
        trucking_rate     = EXCLUDED.trucking_rate,
        trucking_total    = EXCLUDED.trucking_total,
        comments          = EXCLUDED.comments,
        rate              = EXCLUDED.rate,
        ees_name          = EXCLUDED.ees_name,
        job_number        = EXCLUDED.job_number,
        billing           = EXCLUDED.billing,
        updated_at        = NOW()
      WHERE intercompany_billing_entries.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    if (await leftOut(sql, wrote, 'intercompany_billing_entries', e.id, companyCode)) continue;
    intercompany_billing_entries++;
  }

  if (keep) return upsertAnswer('intercompany_billing_entries', read, intercompany_billing_entries);
  return { intercompany_billing_entries };
}

// ─────────────────────────────────────────────────────────────────────────────
// QUARRY LISTS  (fct_quarry_lists → quarry_{locations,products,customers,employees,equipment,tasks})
// Blob shape: { location: [...], product: [...], customer: [...],
//               employees: [...], equipment: [...], tasks: [...] }
// Each item: { id, name, rate? }
// Delete-then-reinsert by company so removals propagate.
// ─────────────────────────────────────────────────────────────────────────────
async function syncQuarryLists(sql, companyCode, value) {
  const lists = (value && typeof value === 'object') ? value : {};

  const buckets = [
    { key: 'location',  table: 'quarry_locations', hasRate: false },
    { key: 'product',   table: 'quarry_products',  hasRate: false },
    { key: 'customer',  table: 'quarry_customers', hasRate: false },
    { key: 'employees', table: 'quarry_employees', hasRate: true  },
    { key: 'equipment', table: 'quarry_equipment', hasRate: false },
    { key: 'tasks',     table: 'quarry_tasks',     hasRate: false },
  ];

  const stats = {
    quarry_locations: 0, quarry_products: 0, quarry_customers: 0,
    quarry_employees: 0, quarry_equipment: 0, quarry_tasks: 0,
  };

  for (const b of buckets) {
    const items = Array.isArray(lists[b.key]) ? lists[b.key] : [];
    const ids = items.map(it => it && it.id).filter(Boolean);

    // Defense in depth: if an empty list slips through, refuse to wipe the
    // mirror table for this bucket. The blob is the source of truth so
    // leaving the mirror intact preserves a recovery option.
    if (ids.length === 0) continue;

    // Wipe rows no longer in the list
    if (b.table === 'quarry_locations') {
      await sql`DELETE FROM quarry_locations WHERE company_code = ${companyCode} AND id <> ALL(${ids})`;
    } else if (b.table === 'quarry_products') {
      await sql`DELETE FROM quarry_products WHERE company_code = ${companyCode} AND id <> ALL(${ids})`;
    } else if (b.table === 'quarry_customers') {
      await sql`DELETE FROM quarry_customers WHERE company_code = ${companyCode} AND id <> ALL(${ids})`;
    } else if (b.table === 'quarry_employees') {
      await sql`DELETE FROM quarry_employees WHERE company_code = ${companyCode} AND id <> ALL(${ids})`;
    } else if (b.table === 'quarry_equipment') {
      await sql`DELETE FROM quarry_equipment WHERE company_code = ${companyCode} AND id <> ALL(${ids})`;
    } else if (b.table === 'quarry_tasks') {
      await sql`DELETE FROM quarry_tasks WHERE company_code = ${companyCode} AND id <> ALL(${ids})`;
    }

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || !it.id || !it.name) continue;

      if (b.table === 'quarry_locations') {
        await sql`
          INSERT INTO quarry_locations (id, company_code, name, sort_order, updated_at)
          VALUES (${it.id}, ${companyCode}, ${it.name}, ${i}, NOW())
          ON CONFLICT (company_code, id) DO UPDATE SET
            name = EXCLUDED.name, sort_order = EXCLUDED.sort_order, updated_at = NOW()
        `;
      } else if (b.table === 'quarry_products') {
        await sql`
          INSERT INTO quarry_products (id, company_code, name, sort_order, updated_at)
          VALUES (${it.id}, ${companyCode}, ${it.name}, ${i}, NOW())
          ON CONFLICT (company_code, id) DO UPDATE SET
            name = EXCLUDED.name, sort_order = EXCLUDED.sort_order, updated_at = NOW()
        `;
      } else if (b.table === 'quarry_customers') {
        await sql`
          INSERT INTO quarry_customers (id, company_code, name, sort_order, updated_at)
          VALUES (${it.id}, ${companyCode}, ${it.name}, ${i}, NOW())
          ON CONFLICT (company_code, id) DO UPDATE SET
            name = EXCLUDED.name, sort_order = EXCLUDED.sort_order, updated_at = NOW()
        `;
      } else if (b.table === 'quarry_employees') {
        await sql`
          INSERT INTO quarry_employees (id, company_code, name, rate, sort_order, updated_at)
          VALUES (${it.id}, ${companyCode}, ${it.name}, ${safeFloat(it.rate)}, ${i}, NOW())
          ON CONFLICT (company_code, id) DO UPDATE SET
            name = EXCLUDED.name, rate = EXCLUDED.rate,
            sort_order = EXCLUDED.sort_order, updated_at = NOW()
        `;
      } else if (b.table === 'quarry_equipment') {
        await sql`
          INSERT INTO quarry_equipment (id, company_code, name, sort_order, updated_at)
          VALUES (${it.id}, ${companyCode}, ${it.name}, ${i}, NOW())
          ON CONFLICT (company_code, id) DO UPDATE SET
            name = EXCLUDED.name, sort_order = EXCLUDED.sort_order, updated_at = NOW()
        `;
      } else if (b.table === 'quarry_tasks') {
        await sql`
          INSERT INTO quarry_tasks (id, company_code, name, sort_order, updated_at)
          VALUES (${it.id}, ${companyCode}, ${it.name}, ${i}, NOW())
          ON CONFLICT (company_code, id) DO UPDATE SET
            name = EXCLUDED.name, sort_order = EXCLUDED.sort_order, updated_at = NOW()
        `;
      }
      stats[b.table]++;
    }
  }

  return stats;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUARRY DAILY  (fct_quarry_daily → quarry_daily_entries)
// Computed totals (labor_cost, fuel_cost, total_cost) are stored on each
// row so SQL reports can read them directly. Recomputed from base fields
// to avoid drift if the UI ever sends stale derived values.
// ─────────────────────────────────────────────────────────────────────────────
async function syncQuarryDaily(sql, companyCode, value, version = null) {
  const list = Array.isArray(value) ? value : [];
  // With the version an injection or a remover wrote (lib/injected-stores.js),
  // every statement does nothing once a later write has moved the blob on.
  const scoped = `${companyCode}:fct_quarry_daily`;

  const ids = list.map(r => r && r.id).filter(Boolean);
  // Defense in depth: if an empty list slips through, refuse to wipe the
  // mirror table. The blob is the source of truth — leave this intact so
  // recovery is possible if the blob itself was corrupted.
  if (ids.length === 0) return { quarry_daily_entries: 0 };
  await sql`DELETE FROM quarry_daily_entries WHERE company_code = ${companyCode} AND id <> ALL(${ids})
    AND (${version}::text IS NULL OR EXISTS (SELECT 1 FROM app_data WHERE key = ${scoped} AND updated_at = ${version}::timestamptz))`;

  let quarry_daily_entries = 0;
  for (const r of list) {
    if (!r || !r.id) continue;

    const hours        = safeFloat(r.hours);
    const rate         = safeFloat(r.rate);
    const fuelGallons  = safeFloat(r.fuelGallons);
    const ppg          = safeFloat(r.ppg);
    const laborCost    = (hours != null && rate != null) ? hours * rate : null;
    const fuelCost     = (fuelGallons != null && ppg != null) ? fuelGallons * ppg : null;
    const totalCost    = (laborCost != null || fuelCost != null)
      ? (laborCost || 0) + (fuelCost || 0)
      : null;

    await sql`
      INSERT INTO quarry_daily_entries (
        id, company_code, date, location_id, location_name,
        employee_id, employee_name, equipment_id, equipment_name,
        task_id, task_name, hours, rate, fuel_gallons, ppg,
        labor_cost, fuel_cost, total_cost, updated_at
      ) SELECT
        ${r.id}, ${companyCode}, ${safeDate(r.date)},
        ${r.locationId || null}, ${r.locationName || null},
        ${r.employeeId || null}, ${r.employeeName || null},
        ${r.equipmentId || null}, ${r.equipmentName || null},
        ${r.taskId || null}, ${r.taskName || null},
        ${hours}, ${rate}, ${fuelGallons}, ${ppg},
        ${laborCost}, ${fuelCost}, ${totalCost},
        NOW()
       WHERE (${version}::text IS NULL OR EXISTS (SELECT 1 FROM app_data WHERE key = ${scoped} AND updated_at = ${version}::timestamptz))
      ON CONFLICT (company_code, id) DO UPDATE SET
        date           = EXCLUDED.date,
        location_id    = EXCLUDED.location_id,
        location_name  = EXCLUDED.location_name,
        employee_id    = EXCLUDED.employee_id,
        employee_name  = EXCLUDED.employee_name,
        equipment_id   = EXCLUDED.equipment_id,
        equipment_name = EXCLUDED.equipment_name,
        task_id        = EXCLUDED.task_id,
        task_name      = EXCLUDED.task_name,
        hours          = EXCLUDED.hours,
        rate           = EXCLUDED.rate,
        fuel_gallons   = EXCLUDED.fuel_gallons,
        ppg            = EXCLUDED.ppg,
        labor_cost     = EXCLUDED.labor_cost,
        fuel_cost      = EXCLUDED.fuel_cost,
        total_cost     = EXCLUDED.total_cost,
        updated_at     = NOW()
    `;
    quarry_daily_entries++;
  }

  return { quarry_daily_entries };
}

// ─────────────────────────────────────────────────────────────────────────────
// QUARRY CRUSHING  (fct_quarry_crushing → quarry_crushing_entries)
// Stored computed fields: total_payroll, total_fuel, estimated_tons,
// tons_per_hour, total_cost, cost_per_ton.
// ─────────────────────────────────────────────────────────────────────────────
async function syncQuarryCrushing(sql, companyCode, value, version = null) {
  const list = Array.isArray(value) ? value : [];
  // With the version an injection or a remover wrote (lib/injected-stores.js),
  // every statement does nothing once a later write has moved the blob on.
  const scoped = `${companyCode}:fct_quarry_crushing`;

  const ids = list.map(r => r && r.id).filter(Boolean);
  // Defense in depth — see syncQuarryDaily.
  if (ids.length === 0) return { quarry_crushing_entries: 0 };
  await sql`DELETE FROM quarry_crushing_entries WHERE company_code = ${companyCode} AND id <> ALL(${ids})
    AND (${version}::text IS NULL OR EXISTS (SELECT 1 FROM app_data WHERE key = ${scoped} AND updated_at = ${version}::timestamptz))`;

  let quarry_crushing_entries = 0;
  for (const r of list) {
    if (!r || !r.id) continue;

    const hourlyRate     = safeFloat(r.hourlyRate);
    const hours          = safeFloat(r.hours);
    const hoursCrushing  = safeFloat(r.hoursCrushing);
    const fuelGallons    = safeFloat(r.fuelGallons);
    const fuelCost       = safeFloat(r.fuelCost);
    const loadsToCrusher = safeFloat(r.loadsToCrusher);
    const tonsPerLoad    = safeFloat(r.tonsPerLoad);

    const totalPayroll   = (hours != null && hourlyRate != null) ? hours * hourlyRate : null;
    // fuelCost is a PER-GALLON rate (matches the crushing grid in quarry.html and
    // api/lib/quarry-metrics.js — both compute fuelGallons × fuelCost). Multiply here so
    // the normalized total_fuel/total_cost columns aren't undercounted by a factor
    // of gallons. Mirrors the Daily branch above (fuelGallons × ppg).
    const totalFuel      = (fuelGallons != null && fuelCost != null) ? fuelGallons * fuelCost : null;
    const estimatedTons  = (loadsToCrusher != null && tonsPerLoad != null) ? loadsToCrusher * tonsPerLoad : null;
    const tonsPerHour    = (estimatedTons != null && hoursCrushing != null && hoursCrushing > 0)
      ? estimatedTons / hoursCrushing
      : null;
    const totalCost      = (totalPayroll != null || totalFuel != null)
      ? (totalPayroll || 0) + (totalFuel || 0)
      : null;
    const costPerTon     = (totalCost != null && estimatedTons != null && estimatedTons > 0)
      ? totalCost / estimatedTons
      : null;

    await sql`
      INSERT INTO quarry_crushing_entries (
        id, company_code, date, location_id, location_name,
        employee_id, employee_name, product_id, product_name,
        hourly_rate, hours, hours_crushing,
        fuel_gallons, fuel_cost, loads_to_crusher, tons_per_load, comments,
        total_payroll, total_fuel, estimated_tons, tons_per_hour,
        total_cost, cost_per_ton, updated_at
      ) SELECT
        ${r.id}, ${companyCode}, ${safeDate(r.date)},
        ${r.locationId || null}, ${r.locationName || null},
        ${r.employeeId || null}, ${r.employeeName || null},
        ${r.productId || null}, ${r.productName || null},
        ${hourlyRate}, ${hours}, ${hoursCrushing},
        ${fuelGallons}, ${fuelCost}, ${loadsToCrusher}, ${tonsPerLoad},
        ${r.comments || null},
        ${totalPayroll}, ${totalFuel}, ${estimatedTons}, ${tonsPerHour},
        ${totalCost}, ${costPerTon}, NOW()
       WHERE (${version}::text IS NULL OR EXISTS (SELECT 1 FROM app_data WHERE key = ${scoped} AND updated_at = ${version}::timestamptz))
      ON CONFLICT (company_code, id) DO UPDATE SET
        date             = EXCLUDED.date,
        location_id      = EXCLUDED.location_id,
        location_name    = EXCLUDED.location_name,
        employee_id      = EXCLUDED.employee_id,
        employee_name    = EXCLUDED.employee_name,
        product_id       = EXCLUDED.product_id,
        product_name     = EXCLUDED.product_name,
        hourly_rate      = EXCLUDED.hourly_rate,
        hours            = EXCLUDED.hours,
        hours_crushing   = EXCLUDED.hours_crushing,
        fuel_gallons     = EXCLUDED.fuel_gallons,
        fuel_cost        = EXCLUDED.fuel_cost,
        loads_to_crusher = EXCLUDED.loads_to_crusher,
        tons_per_load    = EXCLUDED.tons_per_load,
        comments         = EXCLUDED.comments,
        total_payroll    = EXCLUDED.total_payroll,
        total_fuel       = EXCLUDED.total_fuel,
        estimated_tons   = EXCLUDED.estimated_tons,
        tons_per_hour    = EXCLUDED.tons_per_hour,
        total_cost       = EXCLUDED.total_cost,
        cost_per_ton     = EXCLUDED.cost_per_ton,
        updated_at       = NOW()
    `;
    quarry_crushing_entries++;
  }

  return { quarry_crushing_entries };
}

// ─────────────────────────────────────────────────────────────────────────────
// QUARRY SALES  (fct_quarry_sales → quarry_sales_entries)
// Stored computed field: total = tons * price_per_ton.
// ─────────────────────────────────────────────────────────────────────────────
async function syncQuarrySales(sql, companyCode, value, version = null) {
  const list = Array.isArray(value) ? value : [];
  // With the version an injection or a remover wrote (lib/injected-stores.js),
  // every statement does nothing once a later write has moved the blob on.
  const scoped = `${companyCode}:fct_quarry_sales`;

  const ids = list.map(r => r && r.id).filter(Boolean);
  // Defense in depth — see syncQuarryDaily.
  if (ids.length === 0) return { quarry_sales_entries: 0 };
  await sql`DELETE FROM quarry_sales_entries WHERE company_code = ${companyCode} AND id <> ALL(${ids})
    AND (${version}::text IS NULL OR EXISTS (SELECT 1 FROM app_data WHERE key = ${scoped} AND updated_at = ${version}::timestamptz))`;

  let quarry_sales_entries = 0;
  for (const r of list) {
    if (!r || !r.id) continue;
    await upsertQuarrySale(sql, companyCode, r, { version });
    quarry_sales_entries++;
  }

  return { quarry_sales_entries };
}

/**
 * One sale's mirror row. `version`: only while the blob is still at the
 * version it was written at (syncQuarrySales). `stamp`: only while the stored
 * row is still the one that write made (its `_t`, syncOneQuarrySale).
 */
async function upsertQuarrySale(sql, companyCode, r, { version = null, stamp = null } = {}) {
  const scoped = `${companyCode}:fct_quarry_sales`;
  const tons        = safeFloat(r.tons);
  const pricePerTon = safeFloat(r.pricePerTon);
  const total       = (tons != null && pricePerTon != null) ? tons * pricePerTon : null;

  await sql`
    INSERT INTO quarry_sales_entries (
      id, company_code, date, location_id, location_name,
      employee_id, employee_name, customer_id, customer_name,
      product_id, product_name, tons, price_per_ton, payment, total,
      updated_at
    ) SELECT
      ${r.id}, ${companyCode}, ${safeDate(r.date)},
      ${r.locationId || null}, ${r.locationName || null},
      ${r.employeeId || null}, ${r.employeeName || null},
      ${r.customerId || null}, ${r.customerName || null},
      ${r.productId  || null}, ${r.productName  || null},
      ${tons}, ${pricePerTon}, ${r.payment || null}, ${total},
      NOW()
     WHERE (${version}::text IS NULL OR EXISTS (SELECT 1 FROM app_data WHERE key = ${scoped} AND updated_at = ${version}::timestamptz))
       AND (${stamp}::text IS NULL OR EXISTS (SELECT 1 FROM app_data a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS t
                                               WHERE a.key = ${scoped} AND t->>'id' = ${r.id} AND t->>'_t' = ${stamp}))
    ON CONFLICT (company_code, id) DO UPDATE SET
      date           = EXCLUDED.date,
      location_id    = EXCLUDED.location_id,
      location_name  = EXCLUDED.location_name,
      employee_id    = EXCLUDED.employee_id,
      employee_name  = EXCLUDED.employee_name,
      customer_id    = EXCLUDED.customer_id,
      customer_name  = EXCLUDED.customer_name,
      product_id     = EXCLUDED.product_id,
      product_name   = EXCLUDED.product_name,
      tons           = EXCLUDED.tons,
      price_per_ton  = EXCLUDED.price_per_ton,
      payment        = EXCLUDED.payment,
      total          = EXCLUDED.total,
      updated_at     = NOW()
  `;
}

/**
 * The mirror row of one corrected sale (api/quarry-sales-submissions.js), and
 * no other. Tied to the row rather than to the blob's version: a save of some
 * other row in the meantime does not mirror this one if it was a correction
 * too, so being overtaken is no reason to skip it. A row since removed, or
 * corrected again, is left to the write that did that.
 */
async function syncOneQuarrySale(sql, companyCode, row) {
  if (!row || !row.id) return;
  await upsertQuarrySale(sql, companyCode, row, { stamp: row._t || null });
}

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE DISPATCHER
// Given a bare key (no company prefix) and its value, runs the right sync(s).
// Returns a stats object (may be empty if the key doesn't map to any table).
// The old single ticket list (fct_trucking) maps to none: it is no longer
// saved, and its sync deleted every division's tickets the list left out.
// ─────────────────────────────────────────────────────────────────────────────
// `version`, where given, is the version `value` was written at: the
// inventory's sync (syncInventory) and the quarry syncs (syncQuarryDaily,
// syncQuarryCrushing, syncQuarrySales) take it.
async function syncForKey(sql, companyCode, key, value, version) {
  if (!value) return {};

  // Individual project blob: fct_project_{uuid}
  if (/^fct_project_[a-zA-Z0-9_-]+$/.test(key)) {
    return syncProjects(sql, companyCode, value);
  }

  // Full projects array or index
  if (key === 'fct_projects' || key === 'fct_projects_index') {
    return syncProjects(sql, companyCode, value);
  }

  if (key === 'fct_lists') {
    return syncLists(sql, companyCode, value);
  }

  if (key === 'fct_purchase_orders') {
    return syncPurchaseOrders(sql, companyCode, value);
  }

  if (key === 'fct_inventory') {
    return syncInventory(sql, companyCode, value, version);
  }

  if (key === 'fct_cost_rows') {
    return syncCostRows(sql, companyCode, value);
  }

  if (key === 'fct_scale_manual') {
    return syncScaleManual(sql, companyCode, value);
  }

  if (key === 'fct_intercompany_companies') {
    return syncIntercompanyCompanies(sql, companyCode, value);
  }

  if (key === 'fct_intercompany_billing_entries') {
    return syncIntercompanyBillingEntries(sql, companyCode, value);
  }

  if (key === 'fct_quarry_lists') {
    return syncQuarryLists(sql, companyCode, value);
  }

  if (key === 'fct_quarry_daily') {
    return syncQuarryDaily(sql, companyCode, value, version);
  }

  if (key === 'fct_quarry_crushing') {
    return syncQuarryCrushing(sql, companyCode, value, version);
  }

  if (key === 'fct_quarry_sales') {
    return syncQuarrySales(sql, companyCode, value, version);
  }

  return {};
}

module.exports = {
  syncProjects, syncLists, syncPurchaseOrders, syncInventory,
  syncCostRows, syncScaleManual,
  syncIntercompanyCompanies, syncIntercompanyBillingEntries,
  syncQuarryLists, syncQuarryDaily, syncQuarryCrushing, syncQuarrySales, syncOneQuarrySale,
  syncForKey,
};
