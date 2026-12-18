'use strict';
/**
 * GET    /api/equipment         — every machine in the company, as one list:
 *                                  the equipment_list table unioned with the
 *                                  paving and kiewit list blobs, which nothing
 *                                  syncs into it. See api/lib/equipment.js.
 * PUT    /api/equipment         — full replace: sync entire equipment array
 * POST   /api/equipment         — create a single equipment item
 * DELETE /api/equipment?id=N    — hard-delete one item by id
 *
 * The read is open to every login; a machine's rate (unit_cost) only to a
 * company admin or a platform admin. The writes are company admins'.
 */
const { neon }        = require('@neondatabase/serverless');
const { requireAuth } = require('./lib/auth');
const { readEquipmentRoster } = require('./lib/equipment');
const { isCompanyAdmin, refuseUnlessCompanyAdmin } = require('./lib/company-admin');

// Who reads a machine's rate here: a company admin and a platform admin. The
// pages that read this list (the Timesheet's equipment picker, payroll's
// split modal and coding.html's picker) use each machine's name and
// divisions and nothing else, and they are opened by field hands, payroll
// and coders. The rate prices every machine hour payroll approves. A job page
// shows its own division's rate in its equipment list (Manage Lists), to
// admin and level 3 of that division, but the rate here is not any one
// division's: it is one merged figure, Turf's table first, with a missing or
// zero price filled from whichever division's list has one
// (api/lib/equipment.js). So a level 3 of one division would be handed
// another division's price for a machine both keep, a figure no page shows
// him. No page reads unit_cost from here, so it goes to company admins only.
function withoutRate(row) {
  const { unit_cost, ...rest } = row; // eslint-disable-line no-unused-vars
  return rest;
}

module.exports = async (req, res) => {
  const payload = await requireAuth(req, res);
  if (!payload) return;

  // The writes are company admins'. No page sends one: Turf's equipment list
  // is saved in its lists record (fct_lists, through /api/data), which fills
  // this table, and the company's register is applied from
  // equipment-rename.html, which is for company admins too
  // (api/equipment-rename.js). The rate here prices the machine hours payroll
  // approves (api/timesheet-entries.js reads this list), and before this
  // check any login could change it, delete a machine, or empty the list but
  // one. Checked before anything touches the database.
  if (req.method !== 'GET' && refuseUnlessCompanyAdmin(payload, res)) return;

  const { companyCode } = payload;
  const sql = neon(process.env.DATABASE_URL);

  try {
    // ── GET ──────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      // The union of every equipment list in the company, deduplicated by name
      // — see api/lib/equipment.js. The table alone is turf's list and nothing
      // else, because only `fct_lists` is routed to sync-normalized.js, so a
      // paving or kiewit machine was never in it and never reached the
      // Timesheet picker that asks which one he ran.
      const merged = await readEquipmentRoster(sql, companyCode);
      return res.json({ equipment: isCompanyAdmin(payload) ? merged : merged.map(withoutRate) });
    }

    // ── PUT (full replace) ────────────────────────────────────────────────
    if (req.method === 'PUT') {
      const { equipment } = req.body || {};
      if (!Array.isArray(equipment)) return res.status(400).json({ error: 'equipment array required' });

      const incoming = equipment
        .map((e, i) => ({ ...e, _i: i }))
        .filter(e => e.name?.trim());
      const incomingNames = new Set(incoming.map(e => e.name.trim()));

      // Bulk-wipe protection: refuse to wipe the equipment list on an empty
      // PUT against a non-trivial table. Single-item deletes still work via
      // DELETE /api/equipment?id=.
      const existing = await sql`SELECT name FROM equipment_list WHERE company_code = ${companyCode}`;
      if (incoming.length === 0 && existing.length > 1 && req.query.force !== '1') {
        console.warn(`[equipment] refused empty PUT: ${existing.length} items would have been wiped for ${companyCode}`);
        return res.status(409).json({
          error: 'Refusing to wipe equipment',
          detail: `Cannot replace ${existing.length} items with an empty list. Use DELETE /api/equipment?id= for single removals, or pass ?force=1 to override.`,
        });
      }

      // Remove deleted items
      for (const { name } of existing) {
        if (!incomingNames.has(name)) {
          await sql`DELETE FROM equipment_list WHERE company_code = ${companyCode} AND name = ${name}`;
        }
      }

      // Upsert each item
      for (const e of incoming) {
        const unitCost = parseFloat(e.unit_cost) || 0;
        await sql`
          INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active, updated_at)
          VALUES (${companyCode}, ${e.name.trim()}, ${unitCost}, ${e._i}, TRUE, NOW())
          ON CONFLICT (company_code, name) WHERE company_code IS NOT NULL DO UPDATE SET
            unit_cost  = EXCLUDED.unit_cost,
            sort_order = EXCLUDED.sort_order,
            active     = TRUE,
            updated_at = NOW()
        `;
      }
      return res.json({ ok: true });
    }

    // ── POST (single create) ──────────────────────────────────────────────
    if (req.method === 'POST') {
      const { name, unit_cost } = req.body || {};
      if (!name?.trim()) return res.status(400).json({ error: 'name required' });
      const cost = parseFloat(unit_cost) || 0;

      const [row] = await sql`
        INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active, updated_at)
        VALUES (
          ${companyCode}, ${name.trim()}, ${cost},
          (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM equipment_list WHERE company_code = ${companyCode}),
          TRUE, NOW()
        )
        ON CONFLICT (company_code, name) WHERE company_code IS NOT NULL DO UPDATE SET
          unit_cost  = EXCLUDED.unit_cost,
          active     = TRUE,
          updated_at = NOW()
        RETURNING id, name, unit_cost, sort_order
      `;
      return res.status(201).json({ item: row });
    }

    // ── DELETE ────────────────────────────────────────────────────────────
    if (req.method === 'DELETE') {
      const id = parseInt(req.query.id, 10);
      if (!id) return res.status(400).json({ error: 'id required' });
      await sql`DELETE FROM equipment_list WHERE id = ${id} AND company_code = ${companyCode}`;
      return res.json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[equipment]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};
