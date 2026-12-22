'use strict';
/**
 * The machines assigned to a job, as Payroll's split window reads them.
 *
 * When an approver or a coder splits a day's hours, the window offers the
 * machines the office assigned to the job beside the division's list, and
 * fills a haul's truck with the job's one machine where the driver named
 * none (payroll.html splitEquipOptsFor, splitHaulTruckName). The sales level
 * is sent a job's record without its card, the machines among it
 * (money-redact.js SALES_CARD_JOB_KEYS), so a payroll login that is sales in
 * Turf or Paving lost them there. They are sent on their own instead, by the
 * payroll endpoint (api/timesheet-job-costcodes.js ?machines=1): to a login
 * with payroll access that also has the job's division, whatever its level
 * there, and only the machines, as stored. Nothing else of the job, and
 * nothing to a login without the division: such a login is refused the
 * job's record too (api/data/[key].js).
 */

const { payrollAccess, hasDivisionAccess } = require('./auth');
const { pageRev } = require('./page-rev');

/**
 * Whether the caller is sent a job's machines for Payroll: it has payroll
 * access (a coder, an approver or a platform admin: payrollAccess canCode,
 * which is true for every payroll login) and the job's division.
 */
function readsJobMachines(payload, division) {
  return Boolean(division) && payrollAccess(payload).canCode && hasDivisionAccess(payload, division);
}

/**
 * The job record's assigned machines, as stored: each name that is text and
 * not blank, with no trimming or renaming. [] where the record is none, or
 * holds no list.
 */
function assignedMachines(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  const list = record.assigned_equipment;
  return Array.isArray(list) ? list.filter(n => typeof n === 'string' && n !== '') : [];
}

/** The file name of the page a request says it came from (its Referer), lower case; '' when none. */
function refererFile(req) {
  const h = (req && req.headers) || {};
  const v = h.referer !== undefined ? h.referer : h.referrer;
  const ref = String(Array.isArray(v) ? v[0] || '' : v == null ? '' : v);
  if (!ref) return '';
  try {
    const p = new URL(ref, 'http://x').pathname;
    return p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  } catch { return ''; }
}

/**
 * Whether a read came from a Payroll page left open since before Payroll read
 * the machines from its own endpoint: such a page reads the job's record
 * itself for them. Payroll names no page build (only the four job pages do,
 * on every request), and its Referer is payroll.html (vercel.json sends
 * Referrer-Policy same-origin, and the read is a same-origin fetch).
 * This only says which page asks, never who may read: that is
 * readsJobMachines.
 */
function fromOldPayrollTab(req) {
  return pageRev(req) === 0 && refererFile(req) === 'payroll.html';
}

module.exports = { readsJobMachines, assignedMachines, refererFile, fromOldPayrollTab };
