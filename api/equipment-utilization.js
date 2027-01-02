'use strict';
/**
 * Equipment utilization and cost recovery (api/lib/equipment-metrics.js).
 *
 *   GET ?division=all&year=2027     the whole company: the Executive
 *                                   division's Equipment tab, and the Usage tab
 *                                   of the Equipment page. Executive access
 *                                   as the Executive page lets in (auth.js
 *                                   mapOnlyHeld), or a company admin.
 *   GET ?division=all&year=2027&machine=KEY
 *                                   → { ok, jobs }: that machine's work, job
 *                                   by job, and Trucking's and Dust's by
 *                                   customer. The same access.
 *   GET ?division=paving&year=2027  one division's machines (those it is home
 *                                   to, and those that worked for it): the
 *                                   panel on its Equipment Utilization tab.
 *                                   Access to the division. Trucking and
 *                                   Dust too (?division=trucking, dust):
 *                                   their hours are Truck Tracking's and
 *                                   Dust Control Tracking's, by unit number.
 *   PUT { hoursPerDay }             the company's hours per work day.
 *                                   Company admins.
 *
 * GET → { ok, year, years, today, period, hoursPerDay, costs, focus, labels,
 *         registerCount, machines, fleet, byDivision, trucking, dust }
 *
 * `trucking` (the company's view and Trucking's only) says how Truck
 * Tracking's rows were matched to machines: the units no machine answers to,
 * those several do, and the hours set aside as already logged on a job or on
 * Dust's log. `dust` (the company's view and Dust's only) says the same of
 * Dust Control Tracking's vehicles.
 *
 * Ownership cost, rate, break-even and recovery go only to those who see a
 * division's costs in full: company admins, a division's admins and level 3,
 * and the Executive division. Everyone else who can open the tab gets the
 * hours and utilization (`costs: false`). Paving and Kiewit show their
 * Equipment Utilization tab to level 1 and 2 as well, which is why the line
 * is drawn here and not by who can open the tab.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess, mapOnlyHeld, levelFor } = require('./lib/auth');
const M = require('./lib/equipment-metrics');

const isCompanyAdmin = p => !!p && (p.role === 'admin' || !!p.isPlatformAdmin);

// A division's own view goes by the login's level there as the division's
// pages read it (auth.js levelFor): an older account with no role map is its
// account-wide role, so an older level 3 sees the costs on its division's
// panel as it sees the division's other money.
function canSeeCosts(payload, focus) {
  if (isCompanyAdmin(payload)) return true;
  if (mapOnlyHeld(payload, 'executive')) return true;
  const role = focus !== 'all' && hasDivisionAccess(payload, focus) ? levelFor(payload, focus) : null;
  return role === 'admin' || role === 'level3';
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'PUT') return res.status(405).json({ ok: false, error: 'Method not allowed' });
  const payload = await requireAuth(req, res);
  if (!payload) return;
  const co = payload.companyCode;
  if (!co) return res.status(400).json({ ok: false, error: 'No company on this login' });
  res.setHeader('Cache-Control', 'no-store');
  const sql = neon(process.env.DATABASE_URL);

  if (req.method === 'PUT') {
    if (!isCompanyAdmin(payload)) return res.status(403).json({ ok: false, error: 'Company admin access required' });
    const hpd = Number((req.body || {}).hoursPerDay);
    if (!Number.isFinite(hpd) || hpd < 0.5 || hpd > 24) return res.status(400).json({ ok: false, error: 'Hours per work day must be a number from 0.5 to 24.' });
    try {
      const settings = { hoursPerDay: Math.round(hpd * 100) / 100, updatedBy: String(payload.username || '').slice(0, 120) || null, updatedAt: new Date().toISOString() };
      await M.writeSettings(sql, co, settings);
      return res.json({ ok: true, hoursPerDay: settings.hoursPerDay });
    } catch (err) {
      console.error('[equipment-utilization] settings', err.message);
      return res.status(500).json({ ok: false, error: `Could not save the setting: ${err.message}` });
    }
  }

  const q = req.query || {};
  const focus = String(q.division || 'all').toLowerCase();
  if (focus === 'all') {
    if (!isCompanyAdmin(payload) && !mapOnlyHeld(payload, 'executive')) return res.status(403).json({ ok: false, error: 'You do not have access to the Executive Division' });
  } else if (!M.FOCUS_DIVISIONS.includes(focus)) {
    return res.status(400).json({ ok: false, error: 'Unknown division' });
  } else if (!hasDivisionAccess(payload, focus)) {
    return res.status(403).json({ ok: false, error: 'You do not have access to this division' });
  }
  const today = M.todayIn(M.TZ);
  const thisYear = Number(today.slice(0, 4));
  const year = /^\d{4}$/.test(String(q.year || '')) ? Number(q.year) : thisYear;
  if (year < 2000 || year > thisYear + 1) return res.status(400).json({ ok: false, error: 'Pick a year from 2000 to next year.' });
  const costs = canSeeCosts(payload, focus);

  try {
    const per = M.periodFor(year, today);
    if (q.machine != null) {
      if (focus !== 'all') return res.status(400).json({ ok: false, error: 'A machine\'s jobs are in the company view.' });
      const units = await M.readRegister(sql, co);
      const { hours } = await M.readAllHours(sql, co, per, units);
      const jobs = await M.readMachineJobs(sql, co, per, { units, hours, key: String(q.machine) });
      if (!jobs) return res.status(404).json({ ok: false, error: 'That machine is not listed any more. Read the figures again.' });
      return res.json({ ok: true, year, jobs });
    }
    const [settings, units, first] = await Promise.all([
      M.readSettings(sql, co), M.readRegister(sql, co), M.firstYear(sql, co),
    ]);
    const { hours, trucking, dust } = await M.readAllHours(sql, co, per, units);
    const report = M.buildReport({ units, hours, per, hoursPerDay: settings.hoursPerDay, focus, costs });
    const years = [];
    for (let y = Math.max(first || thisYear, thisYear - 9); y <= thisYear + 1; y++) years.push(y);
    if (!years.includes(year)) years.push(year);
    years.sort((a, b) => b - a);
    return res.json({
      ok: true, year, years, today, focus, costs,
      period: per, hoursPerDay: settings.hoursPerDay, canEditSettings: isCompanyAdmin(payload),
      labels: M.LABELS, registerCount: units.length,
      machines: report.machines, fleet: report.fleet, byDivision: report.byDivision,
      trucking: focus === 'all' || focus === 'trucking' ? trucking : null,
      dust: focus === 'all' || focus === 'dust' ? dust : null,
    });
  } catch (err) {
    console.error('[equipment-utilization]', err.message);
    return res.status(500).json({ ok: false, error: `Could not read the equipment figures: ${err.message}` });
  }
};

module.exports._test = { canSeeCosts };
