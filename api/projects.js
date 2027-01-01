'use strict';
/**
 * GET    /api/projects           — all projects with nested bidItems (no dailyRows);
 *                                   a line's unit_cost to Turf admin and level 3 only,
 *                                   the contract and retention to Turf level 1 and up;
 *                                   the sales level a job's identity and bid lines, each
 *                                   line's change orders as their net quantity alone; a
 *                                   login without Turf access no job at all
 * PUT    /api/projects[?id=X]    — refused: no page saves the jobs table (below)
 * DELETE /api/projects?id=X      — delete project + cascade (bid_items; daily_tracking in the
 *                                   job divisions the caller may delete a job of, each row
 *                                   tombstoned)
 *
 * Frontend uses kebab-case keys ('project-name', 'job-number', etc.).
 * This file maps the snake_case DB columns to those.
 */
const { neon }        = require('@neondatabase/serverless');
const { requireAuth, levelFor, hasDivisionAccess, mayPriceBid, isSalesIn } = require('./lib/auth');
// An answer that depends on who asks is not kept by the browser.
const { noStore, SALES_HIDDEN_JOB_KEYS, salesBidLineShown } = require('./lib/money-redact');
// What a job page left open since before the current build may still do.
const { isCurrentPage, refuseOldPage } = require('./lib/page-rev');

// Who deletes a job: admin and level 3 of the job page's division
// (perm.canDeleteProject in tracker.html, paving.html, kiewit-pinetree.html
// and kiewit-mansio.html), from its Delete Project button or the archive's
// Delete for Good. The page's request names no division, so the caller must be
// one of those in at least one of the four, and hold that division: levelFor
// falls back to users.role for a division the caller has no role in, and
// users.role is the highest role held anywhere when there is no Turf role
// (api/company/users.js), so a trucking or dust admin read as a Turf admin.
const JOB_DIVISIONS     = ['turf', 'paving', 'kiewit', 'mansio'];
const JOB_DELETE_LEVELS = ['admin', 'level3'];

function safeDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return s.length === 10 ? s : null;
}

// Map a DB row → frontend project object (kebab-case keys)
function dbToProj(r, bidItems) {
  return {
    id:                  r.id,
    'project-name':      r.name              || '',
    'job-number':        r.job_number        || '',
    status:              r.status            || '',
    'contract-type':     r.contract_type     || '',
    client:              r.client            || '',
    gc:                  r.gc                || '',
    pm:                  r.pm                || '',
    super:               r.superintendent    || '',
    estimator:           r.estimator         || '',
    'client-contact':    r.client_contact    || '',
    address:             r.address           || '',
    'city-state':        r.city_state        || '',
    'start-date':        safeDate(r.start_date)  || '',
    'end-date':          safeDate(r.end_date)    || '',
    'contract-days':     r.contract_days     || '',
    'contract-amount':   r.contract_amount   || '',
    'revised-amount':    r.revised_amount    || '',
    retention:           r.retention         || '',
    scope:               r.scope             || '',
    notes:               r.notes             || '',
    sqft:                r.sqft              || '',
    prevailing_wage:     r.prevailing_wage   === true,
    assigned_employees:  Array.isArray(r.assigned_employees)  ? r.assigned_employees  : [],
    assigned_equipment:  Array.isArray(r.assigned_equipment)   ? r.assigned_equipment   : [],
    pinned:              r.pinned            === true,
    bidItems:            bidItems            || [],
    // dailyRows intentionally omitted — loaded separately via /api/daily-rows
  };
}

// Map a DB bid item row → frontend bid item object
function dbToBid(r) {
  return {
    id:            r.id,
    cost_code:     r.cost_code    || '',
    sub_code:      r.sub_code     || '',
    description:   r.description  || '',
    quantity:      r.quantity     != null ? String(r.quantity)   : '',
    unit:          r.unit         || '',
    unit_cost:     r.unit_cost    != null ? String(r.unit_cost)  : '',
    status:        r.status       || 'Active',
    target_date:   safeDate(r.target_date)  || '',
    start_date:    safeDate(r.start_date)   || '',
    is_complete:   r.is_complete  === true,
    change_orders: Array.isArray(r.change_orders) ? r.change_orders : [],
  };
}

module.exports = async (req, res) => {
  const payload = await requireAuth(req, res);
  if (!payload) return;

  const { companyCode } = payload;
  const sql = neon(process.env.DATABASE_URL);

  try {
    // ── GET ──────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      // Who is sent what depends on who asks (below): not kept.
      noStore(res);
      // The jobs table holds Turf's jobs. A caller without Turf access is
      // sent none of them: the one page that reads this list, Intercompany,
      // reads it for the names and numbers of the jobs in the Turf daily
      // entries it is sent, and such a caller is sent none of those
      // (api/daily-rows.js asks for the division).
      if (!hasDivisionAccess(payload, 'turf')) return res.json({ projects: [] });
      const projRows = await sql`
        SELECT * FROM projects
        WHERE  company_code = ${companyCode}
        ORDER  BY sort_order ASC, created_at ASC
      `;
      if (!projRows.length) return res.json({ projects: [] });

      const projIds = projRows.map(r => r.id);
      // This company's lines only: the line key is the id alone, so another
      // company's line can name one of these jobs (a mirror write of that
      // company's own record, before it checked whose job it was).
      const bidRows = await sql`
        SELECT * FROM bid_items
        WHERE  project_id = ANY(${projIds}) AND company_code = ${companyCode}
        ORDER  BY project_id, created_at ASC
      `;

      // Group bid items by project
      const bidsByProj = {};
      for (const b of bidRows) {
        if (!bidsByProj[b.project_id]) bidsByProj[b.project_id] = [];
        bidsByProj[b.project_id].push(dbToBid(b));
      }

      // A bid line's price is level 3 and admin's (api/lib/money-redact.js):
      // the jobs table holds Turf's jobs, so it goes only to a caller who may
      // price Turf's bid (mayPriceBid, which checks Turf access first). The
      // only page that reads this list, Intercompany, reads the jobs' names
      // and ids.
      const priced = mayPriceBid(payload, 'turf');
      // A job's contract and retention, and the job card's people, terms,
      // crew and details (the GC, PM, superintendent, estimator, client
      // contact, contract type and days, prevailing wage, the crew and
      // machines assigned, the address, scope, notes and square footage), go
      // to those the Turf job pages show them to: level 1 and up (Turf access
      // checked above: levelFor falls back to the account's role). The sales
      // level is sent a job's identity alone, as from the job records
      // (api/lib/money-redact.js salesJobShown, SALES_HIDDEN_JOB_KEYS); and
      // the keys are left out, not sent blank, as there. Its bid lines carry
      // their change orders as one net entry, as there too
      // (salesBidLineShown), so the two copies agree.
      const contractShown = !isSalesIn(payload, 'turf');
      const projects = projRows.map(r => {
        const proj = dbToProj(r, (bidsByProj[r.id] || []).map(b => {
          let line = b;
          if (!priced) { const { unit_cost, ...rest } = b; line = rest; }   // eslint-disable-line no-unused-vars
          return contractShown ? line : salesBidLineShown(line);
        }));
        if (!contractShown) for (const k of SALES_HIDDEN_JOB_KEYS) delete proj[k];
        return proj;
      });
      return res.json({ projects });
    }

    // A PUT from a job page that is out of date (api/lib/page-rev.js) is
    // told to reload, as its job saves are. No page has sent one in a long
    // while — the jobs table is kept from the job records now — and the
    // whole-list form deleted every job the list it sent left out.
    if (req.method === 'PUT' && !isCurrentPage(req, payload, 'turf')) {
      return refuseOldPage(res, req, payload, req.query.id ? `a save of job ${req.query.id} to the jobs table` : 'a save of the jobs table');
    }
    // Nor from a current one: no page of the current builds saves the jobs
    // table at all (Turf's jobs reach it from their records, through
    // api/data/[key].js), and either form of the PUT asked nothing of the
    // caller but a sign-in. Its writes name a job and its bid lines by id
    // alone, and those ids are keys across companies, so one company's login
    // renamed another's job here and deleted its bid lines; and the whole-list
    // form emptied the caller's own company's table. Refused, 403.
    if (req.method === 'PUT') {
      return res.status(403).json({ error: 'The jobs table is kept from the job records and is not saved here.' });
    }

    // ── DELETE ────────────────────────────────────────────────────────────
    if (req.method === 'DELETE') {
      const { id } = req.query;
      if (!id) return res.status(400).json({ error: 'id required' });
      // Not for a job page that is out of date (api/lib/page-rev.js): it
      // cannot delete the job's record, so the job's rows stay with it. Its
      // build is weighed in each division the caller may delete a job of.
      if (!JOB_DIVISIONS.some(d => isCurrentPage(req, payload, d))) return refuseOldPage(res, req, payload, `a delete of job ${id}`);
      // Only from someone a job page lets delete a job (JOB_DELETE_LEVELS).
      // The page sends this beside its own deletes of the record and the
      // entries, and does not wait on the answer.
      const allowed = JOB_DIVISIONS.filter(d => hasDivisionAccess(payload, d) && JOB_DELETE_LEVELS.includes(levelFor(payload, d)));
      if (!allowed.length) {
        return res.status(403).json({ error: 'Only admin and level 3 users can delete a job.' });
      }
      // bid_items cascade via FK; daily_tracking rows need explicit delete.
      // The job's daily entries go with it in each job division where the
      // caller may delete a job (`allowed`): a job page offers Delete Project
      // only by its own division's level, and the rows of a job are in that
      // job's own division. Each row deleted is tombstoned in the statement
      // (a payroll row's too), so a tab still holding one cannot put it back.
      try {
        await sql`
          WITH d AS (
            DELETE FROM daily_tracking
            WHERE project_id = ${id} AND company_code = ${companyCode} AND division = ANY(${allowed})
            RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap
          ), t AS (
            INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason,
                                           po_number, snapshot, deleted_by, via)
            SELECT ${companyCode}::text, 'daily_row', d.division, d.row_id, d.division, 'deleted',
                   d.po_num, d.snap, ${payload.username || null}::text, 'job-delete'
            FROM d
            WHERE d.row_id IS NOT NULL
            ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET
              deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason,
              po_number = EXCLUDED.po_number, parent_id = EXCLUDED.parent_id,
              deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via
            RETURNING record_tombstones.record_id
          )
          SELECT row_id FROM d
        `;
      } catch (err) {
        // The tombstone table not there yet (a schema not applied): the plain
        // delete it always was. Anything else deletes nothing.
        const msg = String((err && err.message) || '');
        if (!(err && (err.code === '42P01' || /relation "record_tombstone/i.test(msg)))) throw err;
        await sql`DELETE FROM daily_tracking WHERE project_id = ${id} AND company_code = ${companyCode} AND division = ANY(${allowed})`;
      }
      await sql`DELETE FROM projects       WHERE id = ${id}          AND company_code = ${companyCode}`;
      return res.json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[projects]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};
