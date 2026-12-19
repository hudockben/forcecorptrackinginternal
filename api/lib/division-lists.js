'use strict';
/**
 * Each job division's lists: the one stored value its page reads as `lists`
 * (employees, equipment, suppliers, field types …) and Manage Lists saves.
 * Turf's is the shared fct_lists; paving, kiewit and mansio each keep their
 * own. (api/timesheet-entries.js prices payroll's days off the same keys.)
 */
const DIVISION_LISTS_KEY = Object.freeze({
  turf: 'fct_lists', paving: 'fct_paving_lists', kiewit: 'fct_kiewit_lists', mansio: 'fct_mansio_lists',
});

/**
 * The division's lists, or null where none are stored (or the division keeps
 * none). A read that fails throws: the caller decides what not knowing means.
 */
async function readDivisionLists(sql, companyCode, division) {
  const key = DIVISION_LISTS_KEY[division];
  if (!key) return null;
  const rows = await sql`SELECT value FROM app_data WHERE key = ${companyCode + ':' + key}`;
  const value = rows.length ? rows[0].value : null;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * The rate a page fills when a machine is picked by name: the first
 * equipment entry named exactly `name`, when it carries a unit cost, as text.
 * Null when the list has no such machine or no cost for it — the page then
 * leaves the rate as it was (`if (eq && eq.unit_cost)` on the Trucking tab).
 */
function listEquipmentRate(lists, name) {
  const equipment = lists && Array.isArray(lists.equipment) ? lists.equipment : [];
  const eq = equipment.find(e => e && typeof e === 'object' && e.name === name);
  return eq && eq.unit_cost ? String(eq.unit_cost) : null;
}

module.exports = { DIVISION_LISTS_KEY, readDivisionLists, listEquipmentRate };
