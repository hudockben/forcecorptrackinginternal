'use strict';
/**
 * A company admin, for the endpoints that only a company admin may use.
 *
 * The same test Manage Users makes (api/company/users.js) and the PATCH paths
 * of api/employees.js: users.role 'admin', or a platform admin. requireAuth
 * reads the users row on every request (api/lib/auth.js accessFromRow), so a
 * login stood down from admin loses this on its next request. payload.role is
 * the login's Turf role when it holds one, else users.role, which Manage Users
 * keeps as the highest role the login holds anywhere.
 *
 * Used by the old table endpoints no page calls any more, or calls only to
 * read: api/scale-manual.js, and the writes of api/equipment.js and
 * api/employees.js. (api/suppliers.js and api/cost-rows.js, which no page
 * called, are gone; their tables stay.) Each page keeps those lists in its own
 * lists record, saved through /api/data, which fills these tables.
 *
 * That route is not closed by this. api/data/[key].js checks only that the
 * caller holds the record's division, not the level: a level 1, level 2 or
 * sales login of Turf, Paving, Kiewit or Mansio can still read and rewrite
 * that division's pay rates and machine rates (fct_lists,
 * fct_paving_lists, fct_kiewit_lists, fct_mansio_lists), and in Turf the
 * scale entries' costs and the cost rows' bid costs (fct_scale_manual,
 * fct_cost_rows). That is left to the server-side money redaction on
 * /api/data. What this closes is these endpoints, for every login: for a
 * login with no job division (the Timesheet, payroll, coders, dust) it was
 * the only way in.
 */

const COMPANY_ADMIN_REQUIRED = 'Company admin access required';

function isCompanyAdmin(payload) {
  return Boolean(payload && (payload.role === 'admin' || payload.isPlatformAdmin));
}

/**
 * Sends a 403 and returns true unless the caller is a company admin, so an
 * endpoint can `if (refuseUnlessCompanyAdmin(payload, res)) return;` before
 * it touches the database.
 */
function refuseUnlessCompanyAdmin(payload, res) {
  if (isCompanyAdmin(payload)) return false;
  res.status(403).json({ error: COMPANY_ADMIN_REQUIRED });
  return true;
}

module.exports = { isCompanyAdmin, refuseUnlessCompanyAdmin, COMPANY_ADMIN_REQUIRED };
