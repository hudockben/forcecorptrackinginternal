'use strict';
/**
 * Labor analytics for the whole company (api/lib/labor-metrics.js holds the
 * rules): the Executive division's Labor tab. Executive access only, as the
 * Executive page lets in (auth.js mapOnlyHeld) — it carries every employee's
 * pay rates.
 *
 *   GET ?year=2026 | ?from=YYYY-MM-DD&to=YYYY-MM-DD | (neither: all time)
 *     → { ok, today, period, years, company, divisions }
 *       each division: its totals and its employees; each employee: their
 *       totals, jobs, cost codes, job classes and months.
 *
 *   GET ?entries=1&division=turf&job=<id>&employee=<name> (+ the period)
 *     → { ok, entries, more }: that employee's daily entries on that job.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, mapOnlyHeld } = require('./lib/auth');
const L = require('./lib/labor-metrics');

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method not allowed' });
  const payload = await requireAuth(req, res);
  if (!payload) return;
  const co = payload.companyCode;
  if (!co) return res.status(400).json({ ok: false, error: 'No company on this login' });
  if (!mapOnlyHeld(payload, 'executive')) return res.status(403).json({ ok: false, error: 'You do not have access to the Executive Division' });
  res.setHeader('Cache-Control', 'no-store');
  const sql = neon(process.env.DATABASE_URL);

  const q = req.query || {};
  const today = L.todayIn(L.TZ);
  const per = L.periodFrom(q, today);
  if (per.error) return res.status(400).json({ ok: false, error: per.error });

  if (q.entries === '1' || q.entries === 'true') {
    const division = String(q.division || '');
    if (!L.LABOR_DIVISIONS.some(d => d.key === division)) return res.status(400).json({ ok: false, error: 'Unknown division' });
    const job = String(q.job || '');
    const name = String(q.employee || '').trim();
    if (!job || !name) return res.status(400).json({ ok: false, error: 'Name a job and an employee.' });
    try {
      // Only a job the division lists: the figures count no other.
      const { jobs, failed } = await L.readJobs(sql, co, [division]);
      if (failed.length) throw new Error(failed[0].error);
      if (!(jobs.get(division) || new Map()).has(job)) return res.status(404).json({ ok: false, error: 'That job is not on the division\'s job list.' });
      const rows = await L.readEntries(sql, co, division, job, name, per);
      const more = rows.length > L.ENTRY_LIMIT;
      return res.json({ ok: true, period: per, entries: rows.slice(0, L.ENTRY_LIMIT), more });
    } catch (err) {
      console.error('[labor-analytics] entries', err.message);
      return res.status(500).json({ ok: false, error: `Could not read the entries: ${err.message}` });
    }
  }

  try {
    const [{ jobs, failed }, first] = await Promise.all([L.readJobs(sql, co), L.firstYear(sql, co)]);
    const rows = await L.readFigures(sql, co, jobs, per);
    const r = L.buildReport(rows, jobs, failed);
    const thisYear = Number(today.slice(0, 4));
    const years = [];
    for (let y = thisYear; y >= Math.max(first || thisYear, thisYear - 14); y--) years.push(y);
    return res.json({ ok: true, today, period: per, years, company: r.company, divisions: r.divisions });
  } catch (err) {
    console.error('[labor-analytics]', err.message);
    return res.status(500).json({ ok: false, error: `Could not read the labor figures: ${err.message}` });
  }
};
