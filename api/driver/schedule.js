'use strict';
/**
 * GET  /api/driver/schedule?from=YYYY-MM-DD&to=YYYY-MM-DD
 * POST /api/driver/schedule   { assignment_id, tons, loads, actual_start,
 *                               actual_end, tickets, notes, expectUpdatedAt? }
 *   expectUpdatedAt (optional): the report's updated_at as the caller read
 *   it, or null for "no report of mine yet". Sent, and the report changed
 *   since, nothing is written: 409 { error: 'changed', report }.
 *
 * The driver's side of the Trucking Scheduler: the work assigned to whoever is
 * signed in, and what they report back against it.
 *
 * The Scheduler runs two boards under one tab — the trucking board and the
 * labor board — and they are the same tool pointed at two blobs, so a person
 * can be dispatched on either. Both are read here and merged into one day, or
 * a labor call would be scheduled on a board nobody carrying it can see. Each
 * assignment says which board it came from so the phone can label it; nothing
 * else about the shape differs, which is why one merge is all it takes.
 *
 * Everything is resolved server-side on purpose. A driver has the 'driver'
 * division and nothing else, which means no read of either scheduler blob (the
 * whole company's boards, every driver, every customer) and no read of
 * fct_truck_division (the division's rates, invoices and revenue) — all three
 * gate on 'trucking'. This endpoint opens them with the server's credentials
 * and hands back only the rows that name the caller — so the phone never holds
 * anything it should not, whatever the page asks for.
 *
 * Identity comes from the username → driver map the trucking office keeps at
 * fct_trucking_driver_logins. A login the office has not mapped resolves to no
 * driver and is answered with an empty schedule and mapped:false, never with
 * somebody else's day. Matching is case-insensitive on the username because
 * that is what people type at a sign-in box; the driver name is returned
 * exactly as the schedule spells it, since that is the key the board and the
 * printed dispatch sheets are written against.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('../lib/auth');

/* The Scheduler's boards, in the order a day should read. Mirrors
   SCHED_BOARDS in trucking.html — a board added there has to be added here
   too, or its assignments stop at the office. */
const BOARDS = [
  { id: 'trucking', key: 'fct_trucking_schedule'       },
  { id: 'labor',    key: 'fct_trucking_labor_schedule' },
];
const LOGINS_KEY = 'fct_trucking_driver_logins';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const MAX_RANGE_DAYS = 120;   // a driver looking at their own hauls, not an export
const MAX_TEXT       = 500;

function pad(n) { return String(n).padStart(2, '0'); }
function dstr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function addDays(ds, n) { const d = new Date(ds + 'T12:00:00'); d.setDate(d.getDate() + n); return dstr(d); }

// null when nothing is stored: no board yet, nobody linked. Something stored
// that is not a record is a read that failed, and throws: reading it as null
// told a driver "nothing assigned" or "not linked" (and Mathis the same) when
// the board or the login map could not be read at all. The page shows its
// "could not load" line for it instead; Mathis says it could not be read.
async function readBlob(sql, companyCode, key) {
  const rows = await sql`SELECT value FROM app_data WHERE key = ${companyCode + ':' + key}`;
  if (!Array.isArray(rows)) throw new Error(key + ' could not be read');
  const v = rows[0] ? rows[0].value : null;
  if (v == null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(key + ' is not a record');
  return v;
}

/** The driver name this login is mapped to, or null. */
async function resolveDriver(sql, companyCode, username) {
  const blob = await readBlob(sql, companyCode, LOGINS_KEY);
  const map  = blob && blob.map && typeof blob.map === 'object' ? blob.map : {};
  const want = String(username || '').trim().toLowerCase();
  if (!want) return null;
  for (const [u, driver] of Object.entries(map)) {
    if (String(u).trim().toLowerCase() === want && typeof driver === 'string' && driver.trim()) {
      return driver;
    }
  }
  return null;
}

/** Every board's blob, read once, in BOARDS order. */
function readBoards(sql, companyCode) {
  return Promise.all(BOARDS.map(b => readBlob(sql, companyCode, b.key)));
}

/** The assignments a blob holds on one date, as a plain array. */
function rowsOn(blob, date) {
  const all = blob && blob.assignments && typeof blob.assignments === 'object' ? blob.assignments : {};
  return Array.isArray(all[date]) ? all[date] : [];
}

/** { date → [assignment] } for one driver across every board, within
 *  [from, to]. Each row carries the board it was dispatched from.
 *
 *  An id is taken once, from the first board that holds it: the boards are
 *  separate blobs with no shared id space, so a duplicate means the same work
 *  was copied between them, and a driver should be shown one job to report
 *  against rather than two rows that write to the same report. */
async function assignmentsFor(sql, companyCode, driver, from, to) {
  const blobs = await readBoards(sql, companyCode);
  const out   = {};
  const seen  = new Set();
  blobs.forEach((blob, i) => {
    const all = blob && blob.assignments && typeof blob.assignments === 'object' ? blob.assignments : {};
    Object.keys(all).forEach(date => {
      if (!DATE_RE.test(date) || date < from || date > to) return;
      rowsOn(blob, date).forEach(a => {
        if (!a || a.driver !== driver) return;
        const id = String(a.id || '');
        if (!id || seen.has(id)) return;
        seen.add(id);
        (out[date] = out[date] || []).push({ ...a, board: BOARDS[i].id });
      });
    });
  });
  return out;
}

/** Where an assignment id sits: { date, board }, or null when no board has it
 *  under this driver's name. Answering null for an id that exists but belongs
 *  to somebody else is the point — it is what stops one person filing against
 *  another's work. */
async function locateAssignment(sql, companyCode, driver, id) {
  const blobs = await readBoards(sql, companyCode);
  for (let i = 0; i < blobs.length; i++) {
    const blob = blobs[i];
    const all  = blob && blob.assignments && typeof blob.assignments === 'object' ? blob.assignments : {};
    for (const date of Object.keys(all)) {
      if (!DATE_RE.test(date)) continue;
      const hit = rowsOn(blob, date).find(a => a && a.id === id);
      if (hit) return hit.driver === driver ? { date, board: BOARDS[i].id } : null;
    }
  }
  return null;
}

function num(v, { int = false } = {}) {
  if (v === '' || v === null || v === undefined) return null;
  const n = int ? parseInt(v, 10) : parseFloat(v);
  if (!isFinite(n) || n < 0) return null;
  return n;
}
function text(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().slice(0, MAX_TEXT);
  return s || null;
}
function time(v) {
  const s = String(v || '').trim();
  return TIME_RE.test(s) ? s : null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;

  // The trucking office is allowed in too, so the Scheduler can preview what a
  // driver is being shown without a second endpoint.
  if (!hasDivisionAccess(payload, 'driver') && !hasDivisionAccess(payload, 'trucking')) {
    return res.status(403).json({ error: 'You do not have access to driver schedules' });
  }

  const { companyCode, username, userId } = payload;
  const sql = neon(process.env.DATABASE_URL);

  try {
    const driver = await resolveDriver(sql, companyCode, username);

    // ── GET — my hauls, with whatever I have already reported ──────────────
    if (req.method === 'GET') {
      const today = dstr(new Date());
      let from = DATE_RE.test(String(req.query.from || '')) ? req.query.from : today;
      let to   = DATE_RE.test(String(req.query.to   || '')) ? req.query.to   : from;
      if (to < from) { const t = from; from = to; to = t; }
      // Clamp rather than reject: a bad range should show a short schedule,
      // not an error on the one screen a driver opens at 5am.
      if (to > addDays(from, MAX_RANGE_DAYS)) to = addDays(from, MAX_RANGE_DAYS);

      if (!driver) {
        return res.json({ mapped: false, driver: null, username, from, to, days: [] });
      }

      const byDate  = await assignmentsFor(sql, companyCode, driver, from, to);
      const reports = await sql`
        SELECT assignment_id, tons, loads, actual_start, actual_end, tickets, notes,
               submitted_at, updated_at
          FROM trucking_driver_reports
         WHERE company_code = ${companyCode}
           AND driver_name  = ${driver}
           AND work_date BETWEEN ${from}::date AND ${to}::date`;
      const byId = new Map((reports || []).map(r => [r.assignment_id, r]));

      const days = Object.keys(byDate).sort().map(date => ({
        date,
        assignments: byDate[date]
          .slice()
          .sort((a, b) => String(a.start || '~').localeCompare(String(b.start || '~')))
          .map(a => ({
            id:       a.id,
            board:    a.board,
            start:    a.start || '',
            end:      a.end || '',
            // project/division/material are what an assignment says now;
            // customer is what the ones written before them say.
            customer: a.customer || '',
            project:  a.project || a.customer || '',
            division: a.division || '',
            material: a.material || '',
            location: a.location || '',
            address:  a.address || '',
            unit:     a.unit || '',
            notes:    a.notes || '',
            report:   byId.get(a.id) || null,
          })),
      }));

      return res.json({ mapped: true, driver, username, from, to, days });
    }

    // ── POST — report back against one of my hauls ─────────────────────────
    if (req.method === 'POST') {
      if (!driver) {
        return res.status(403).json({
          error: 'This login is not linked to a driver yet. Ask the office to link it in Manage Lists.',
        });
      }
      const body = req.body || {};
      const id   = String(body.assignment_id || '').trim();
      if (!id) return res.status(400).json({ error: 'assignment_id is required' });

      // An optional compare: the report as the caller read it, by its
      // updated_at, or null for "no report of mine yet" (the GET shows a
      // report only under this driver's name). The driver page sends it, and
      // so does a Mathis card, so a report opened before a change made
      // somewhere else never goes over it. Without it (an older open copy of
      // the page) this writes exactly as it always has. Compared to the
      // millisecond: a timestamp read into JS keeps no microseconds.
      const compare = Object.prototype.hasOwnProperty.call(body, 'expectUpdatedAt');
      let expectAt = null;
      if (compare && body.expectUpdatedAt != null && body.expectUpdatedAt !== '') {
        const t = Date.parse(String(body.expectUpdatedAt));
        if (!Number.isFinite(t)) return res.status(400).json({ error: 'expectUpdatedAt must be a timestamp' });
        expectAt = new Date(t).toISOString();
      }

      // The assignment has to exist on one of the boards and be this driver's.
      // Checked against the boards rather than trusting the id in the request,
      // so one driver cannot file tons against another's work.
      const found = await locateAssignment(sql, companyCode, driver, id);
      if (!found) {
        return res.status(404).json({ error: 'That assignment is not on your schedule.' });
      }
      const workDate = found.date;

      const row = {
        tons:   num(body.tons),
        loads:  num(body.loads, { int: true }),
        start:  time(body.actual_start),
        end:    time(body.actual_end),
        tickets: text(body.tickets),
        notes:   text(body.notes),
      };

      // The compare is in the upsert's own WHERE, so a write landing between
      // the caller's read and this one is never gone over: with no compare,
      // always; expecting no report of mine, only over a row that is not
      // mine (a haul moved from another driver); expecting one, only over
      // mine as it was read.
      const wrote = await sql`
        INSERT INTO trucking_driver_reports
          (assignment_id, company_code, work_date, driver_name, user_id, username,
           tons, loads, actual_start, actual_end, tickets, notes, submitted_at, updated_at)
        VALUES
          (${id}, ${companyCode}, ${workDate}::date, ${driver}, ${userId || null}, ${username || null},
           ${row.tons}, ${row.loads}, ${row.start}, ${row.end}, ${row.tickets}, ${row.notes}, NOW(), NOW())
        ON CONFLICT (company_code, assignment_id) DO UPDATE SET
           work_date    = EXCLUDED.work_date,
           driver_name  = EXCLUDED.driver_name,
           user_id      = EXCLUDED.user_id,
           username     = EXCLUDED.username,
           tons         = EXCLUDED.tons,
           loads        = EXCLUDED.loads,
           actual_start = EXCLUDED.actual_start,
           actual_end   = EXCLUDED.actual_end,
           tickets      = EXCLUDED.tickets,
           notes        = EXCLUDED.notes,
           submitted_at = NOW(),
           updated_at   = NOW()
        WHERE NOT ${compare}::boolean
           OR (${expectAt}::timestamptz IS NULL AND trucking_driver_reports.driver_name IS DISTINCT FROM ${driver})
           OR (trucking_driver_reports.driver_name = ${driver}
               AND date_trunc('milliseconds', trucking_driver_reports.updated_at) = date_trunc('milliseconds', ${expectAt}::timestamptz))
        RETURNING updated_at`;

      if (compare && !(Array.isArray(wrote) && wrote.length)) {
        // Changed since the caller read it: nothing was written. The report
        // as it stands now comes back, as the GET would show it (only one
        // under this driver's name).
        const [now] = await sql`
          SELECT tons, loads, actual_start, actual_end, tickets, notes, submitted_at, updated_at, driver_name
            FROM trucking_driver_reports
           WHERE company_code = ${companyCode} AND assignment_id = ${id}`;
        const mine = now && now.driver_name === driver ? now : null;
        if (mine) delete mine.driver_name;
        return res.status(409).json({ error: 'changed', message: 'This haul report changed since it was read. Nothing was sent.', report: mine });
      }

      const at = Array.isArray(wrote) && wrote[0] ? wrote[0].updated_at || null : null;
      return res.json({ ok: true, assignment_id: id, work_date: workDate, board: found.board, driver, updated_at: at });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[driver/schedule]', err.message);
    return res.status(500).json({ error: 'Could not load the schedule' });
  }
};

// Shared with api/lib/mathis-digests.js so a driver asking Mathis what they
// are hauling gets the same answer their own schedule page gives — including
// resolveDriver, which is what maps a login to the name on the board and is
// therefore what keeps one driver out of another's work.
module.exports.assignmentsFor = assignmentsFor;
module.exports.resolveDriver  = resolveDriver;
