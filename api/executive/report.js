'use strict';

// GET /api/executive/report
//
// The Executive Division's roll-up: the Turf and Paving Home tabs'
// Completed, In Progress, Awarded, Cost Booked and Invoiced vs Cost, for
// every division that runs jobs — Turf, Paving, Kiewit Pinetree and Kiewit
// Mansio — a division a row. The page (executive.html, executive-tiers.js)
// runs the Home tab's own code on the jobs this sends: see buildExecutiveTiers.
// Access: platform admins, or any user whose divisionRoles.executive
// is not 'no_access' (gated by hasDivisionAccess below).
//
// Each division is read from live SQL scoped to the caller's company_code,
// and on its own: one that cannot be read is sent marked so, and the others
// stand.
//
// The module also lends its job readers and cost arithmetic to the nightly
// job history (api/cron), the Intercompany financials and Mathis
// (buildFinancials, the read*Projects readers, gpEarnedToDate and the other
// exports at the end).

const { neon }                          = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('../lib/auth');
const { zonedToUtc, DEFAULT_TZ }        = require('../lib/report-schedule-time');

// ── Blob readers ─────────────────────────────────────────────────────
// The Turf and Paving home pages persist their project state to
// app_data JSONB blobs (one per project, keyed by
// "{companyCode}:{prefix}{projectId}", with a lightweight index at
// "{companyCode}:{indexKey}"). The legacy single-array blob at
// "{companyCode}:fct_projects" / "fct_paving_projects" is also still
// written as a backup. The normalized `projects` table is incomplete:
// syncProjects only writes id/name/job_number/start_date/pinned (no
// status, no contract_amount, no end_date), so reading from there
// would leave the executive tile blank for any company whose schema
// pre-dates those columns. Reading the blob is what the home pages do
// and is therefore the only source guaranteed to match what the user
// sees on screen.
// `opts.limit` caps how many projects are read. The index is maintained
// pinned-first / most-recent-first by the home pages, so the first N are the
// N most recently worked jobs — which is what "the last 5 projects" means to
// the people who maintain that list. Without it every caller pays for every
// project blob a company has ever had, and a five-row answer would read four
// hundred blobs to build itself. Omitting it reads everything, unchanged.
async function readProjectBlobs(sql, companyCode, indexKey, projKeyPrefix, legacyArrayKey, opts) {
  const rawLimit = opts && opts.limit;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : null;
  const idxRow = await sql`
    SELECT value FROM app_data WHERE key = ${`${companyCode}:${indexKey}`}
  `;
  const idx = idxRow[0]?.value;
  // An index that is there and empty is an index: the division has no job,
  // every one deleted. The old single list below is read only when there is
  // no index at all, as the pages read it (loadProjects). Read for an empty
  // one, a deleted job's old copy went into this report, Mathis's digests and
  // the job history filed each night, while the page showed no job.
  const hasIndex = Array.isArray(idx) || Boolean(idx && Array.isArray(idx.ids));
  const allIds = Array.isArray(idx)
    ? idx
    : (idx && Array.isArray(idx.ids) ? idx.ids : []);

  // The index is written as `projectsList.map(p => p.id)` and projectsList is
  // APPENDED to — on load, on create, on legacy recovery — so index order is
  // creation order: oldest first. Every page reverses it to display (the home
  // cards do `.slice().reverse()`, the dashboard floats pinned to the front).
  //
  // So slicing from the FRONT returned the oldest N, which is the opposite of
  // what any caller asking for a window wants. Mathis asked for twelve and got
  // twelve long-closed jobs, then told the model they were "the most recent" —
  // wrong figures delivered with a claim of correctness. Take from the end.
  //
  // Only the limited path changes. Callers that pass no limit (the executive
  // report) still get the index in its stored order, byte for byte.
  const ids = limit ? allIds.slice(-limit).reverse() : allIds;

  if (ids.length) {
    const keys = ids.map(id => `${companyCode}:${projKeyPrefix}${id}`);
    const rows = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
    const byKey = new Map(rows.map(r => [r.key, r.value]));
    // Preserve index order (pinned-first / most-recent-first depending on
    // how the home page maintains it) so the executive surfaces the same
    // ordering users see in the tracker.
    // Not an archived job (tracker.html's archive): it is off the job list,
    // and so out of this report, Mathis's digests and the nightly job
    // history, even while an index written by a page that had not read the
    // archive still names it. Its entries stay for Cost Tracking alone.
    const found = ids
      .map(id => byKey.get(`${companyCode}:${projKeyPrefix}${id}`))
      .filter(v => v && typeof v === 'object' && v.archived !== true);
    // Pinned first inside the window, the way the dashboard orders the same
    // list. Only within what was read: a pinned job older than the window is
    // still outside it, which is why callers that need a job BY NAME must
    // search unlimited rather than hope it landed in the slice.
    return limit
      ? [...found.filter(p => p.pinned), ...found.filter(p => !p.pinned)]
      : found;
  }

  if (legacyArrayKey && !hasIndex) {
    const r = await sql`
      SELECT value FROM app_data WHERE key = ${`${companyCode}:${legacyArrayKey}`}
    `;
    const v = r[0]?.value;
    const list = Array.isArray(v) ? v.filter(p => p && typeof p === 'object') : [];
    // Same end of the same list, for the legacy single-blob layout.
    return limit
      ? [...list].reverse().slice(0, limit)
      : list;
  }
  return [];
}

// The job divisions' project blob namespaces, written down once. Anything that needs
// the index itself — counting how many projects a company has without reading
// every one of their blobs — derives the key from here rather than repeating
// the string and drifting from the reader that uses it.
const PROJECT_KEYS = {
  turf:   { index: 'fct_projects_index',        prefix: 'fct_project_',        legacy: 'fct_projects'        },
  paving: { index: 'fct_paving_projects_index', prefix: 'fct_paving_project_', legacy: 'fct_paving_projects' },
  kiewit: { index: 'fct_kiewit_projects_index', prefix: 'fct_kiewit_project_', legacy: 'fct_kiewit_projects' },
  mansio: { index: 'fct_mansio_projects_index', prefix: 'fct_mansio_project_', legacy: 'fct_mansio_projects' },
};
const projectReaderFor = div => (sql, cc, opts) =>
  readProjectBlobs(sql, cc, PROJECT_KEYS[div].index, PROJECT_KEYS[div].prefix, PROJECT_KEYS[div].legacy, opts);

const readTurfProjects   = projectReaderFor('turf');
const readPavingProjects = projectReaderFor('paving');
const readKiewitProjects = projectReaderFor('kiewit');
const readMansioProjects = projectReaderFor('mansio');

// Rubber inventory blob — same shape as the home page's `inventoryEntries`.
// Entries with project_id are treated as "used by a project", entries without
// project_id are stock-add (produced). Mirrors tracker.html ~line 3756.
async function readInventoryEntries(sql, companyCode) {
  const rows = await sql`
    SELECT value FROM app_data WHERE key = ${`${companyCode}:fct_inventory`}
  `;
  const v = rows[0]?.value;
  return Array.isArray(v) ? v.filter(e => e && typeof e === 'object') : [];
}

// Project-shape helpers (turf and paving blobs share the same dashed-key
// naming convention — 'project-name', 'job-number', 'contract-amount',
// 'start-date', 'end-date'/'target-completion'). Paving uses 'Complete'/'Active';
// turf uses tracker.html's status taxonomy ('In Progress', 'Complete',
// 'Closed', 'On Hold', 'Bidding', 'Awarded', 'Substantially Complete'),
// matching home page isDone() inverse.
const projName = p => String(p['project-name'] || p.name || '').trim() || 'Untitled';
const projJob  = p => String(p['job-number']   || p.job_number || '').trim();
const projStatus = p => String(p['status'] || p.status || '').trim();
const projIsComplete = p => ['complete','closed'].includes(projStatus(p).toLowerCase());

// Per-project opt-out toggle set in tracker.html / paving.html
// ("Executive Report" select on the project info card). It is the one thing
// that keeps a job its page lists out of the roll-up. Until 2026-12-15 a job
// numbered below 25019, or with no job number, was left out too; the jobs
// keyed in since from the years before are real, and the divisions' Home tabs
// count them, so the report does.
const projExcludedFromExec = p =>
  p && (p['exclude-from-executive'] === true || p.exclude_from_executive === true);
function projNum(v) {
  if (v == null || v === '') return 0;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}
// Read order mirrors tracker.html / paving.html (line 3911 / 3773):
// revised contract amount > original contract amount > contract value.
// `contract-value` is the field shown in the project header info card,
// which many users fill in without ever opening the secondary
// "Contract & Financials" panel that holds contract-amount / revised-amount.
const projContract = p => projNum(
  p['revised-amount']  || p.revised_amount  ||
  p['contract-amount'] || p.contract_amount ||
  p['contract-value']  || p.contract_value
);

// Bid totals per project. Each bid item carries quantity + unit_cost
// (paving uses bid_item_cost as an alias). Returns the total bid dollars
// AND a per-(cost_code, sub_code) breakdown for finer projection scaling
// when daily actuals are joined back.
//
// Quantity is the EFFECTIVE quantity — the bid quantity plus every change
// order booked against the line. The division pages have always read it that
// way (their _effQty helper), so leaving change orders out here reported a
// smaller bid budget than the page the number came from.
function projBidLines(p) {
  const items = Array.isArray(p.bidItems) ? p.bidItems : [];
  const coQty = b => (Array.isArray(b.change_orders) ? b.change_orders : [])
    .reduce((s, co) => s + projNum(co && co.qty_delta), 0);
  return items.map(b => ({
    cost_code: String(b.cost_code || b.costCode || ''),
    sub_code:  String(b.sub_code  || b.subCode  || ''),
    quantity:  projNum(b.quantity) + coQty(b),
    unit_cost: projNum(b.unit_cost ?? b.unitCost ?? b.bid_item_cost ?? b.bidItemCost),
    start_date:  b.start_date  || b.startDate  || null,
    target_date: b.target_date || b.targetDate || null,
    description: b.description || '',
    unit:        b.unit || '',
    status:      b.status || 'Active',
    // Drives the projection: a completed line's actual IS its final cost. Only
    // the Schedule-tab flag travels in the blob — the division pages also treat
    // a sub code as done when the Construction Schedule says so, which lives in
    // a separate key: buildFinancials reads that itself (readCsComplete),
    // unless a caller that has read it already hands it in (opts.csComplete).
    is_complete: !!(b.is_complete || b.isComplete),
  }));
}
// Smoke-test the live SQL surface area when ?debug=1 is set. Returns
// pass/fail per probe with a sample row so we can see what's happening
// without server logs. Read-only — runs simple queries that don't touch
// the main report.
async function runDiagnostics(sql, companyCode) {
  const probes = [
    {
      label: 'projects.count_all',
      fn: async () => {
        const r = await sql`SELECT COUNT(*)::int AS n FROM projects WHERE company_code = ${companyCode}`;
        return { count: r[0]?.n };
      },
    },
    {
      label: 'projects.count_active',
      fn: async () => {
        const r = await sql`
          SELECT COUNT(*)::int AS n
            FROM projects
           WHERE company_code = ${companyCode}
             AND LOWER(COALESCE(status, '')) NOT IN ('complete', 'closed')
        `;
        return { count: r[0]?.n };
      },
    },
    {
      label: 'projects.distinct_statuses',
      fn: async () => {
        const r = await sql`
          SELECT COALESCE(status, '<null>') AS status, COUNT(*)::int AS n
            FROM projects
           WHERE company_code = ${companyCode}
           GROUP BY status
           ORDER BY n DESC
           LIMIT 20
        `;
        return { statuses: r };
      },
    },
    {
      label: 'projects.sample_columns',
      fn: async () => {
        // Confirm the columns the report relies on actually exist.
        const r = await sql`
          SELECT id, name, job_number, status, contract_amount,
                 start_date, end_date, pinned, updated_at
            FROM projects
           WHERE company_code = ${companyCode}
           ORDER BY updated_at DESC NULLS LAST
           LIMIT 1
        `;
        return { sample: r[0] || null };
      },
    },
    {
      label: 'projects.pinned_count',
      fn: async () => {
        const r = await sql`SELECT COUNT(*)::int AS n FROM projects WHERE company_code = ${companyCode} AND pinned = TRUE`;
        return { count: r[0]?.n };
      },
    },
    {
      label: 'bid_items.count',
      fn: async () => {
        const r = await sql`SELECT COUNT(*)::int AS n FROM bid_items WHERE company_code = ${companyCode}`;
        return { count: r[0]?.n };
      },
    },
    {
      label: 'daily_tracking.count',
      fn: async () => {
        const r = await sql`SELECT COUNT(*)::int AS n FROM daily_tracking WHERE company_code = ${companyCode}`;
        return { count: r[0]?.n };
      },
    },
  ];

  const out = [];
  for (const p of probes) {
    try {
      const data = await p.fn();
      out.push({ label: p.label, ok: true, ...data });
    } catch (err) {
      out.push({ label: p.label, ok: false, error: err.message, code: err.code });
    }
  }
  return out;
}

// ── Division tile builders ────────────────────────────────────────────
// Each builder returns the full tile object the front-end expects (key,
// name, accent, status, statusKind, kpis). Project-driven tiles (Turf,
// Paving) read their state from JSONB blobs and join actuals from
// daily_tracking by project_id + division. The other tiles
// (Trucking / Dust / IC) read from their own normalized tables.

// A cost code or sub code as a bid line matches it — the division pages'
// _codeKey(), restated so the Executive report puts every daily group on the
// bid line the Bid Items page puts it on. Capitals, spaces at either end or
// doubled up (non-breaking ones included), zero-width characters, and which
// dash or quote was typed don't make two codes different: compared exactly, a
// timesheet day booked to a trimmed copy of a bid line's sub code was reported
// off-bid. Whether a code is blank, and so a wildcard, is still read off the
// code as saved.
const _codeKeyMemo = new Map();
function codeKey(v) {
  if (v == null || v === '') return '';
  let k = _codeKeyMemo.get(v);
  if (k === undefined) {
    k = String(v)
      .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
      .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
      .replace(/\s+/g, ' ').trim().toLowerCase();
    if (_codeKeyMemo.size >= 10000) _codeKeyMemo.clear();
    _codeKeyMemo.set(v, k);
  }
  return k;
}

// The pages' wildcard rule (actualForBidItem / _bidLineMatcher): a bid line
// takes codes when its cost code is blank or reads the same, and its sub code
// is blank or reads the same.
function lineMatchesCodes(b, cc, sc) {
  return (b.cost_code ? codeKey(cc) === codeKey(b.cost_code) : true) &&
         (b.sub_code  ? codeKey(sc) === codeKey(b.sub_code)  : true);
}

// Paving bids a cost code's equipment on a line of its own ("… - Equipment"),
// but an approved timesheet books the man and the machine he ran onto one job
// row under the Labor sub code. Mirrors _bidEachCostPiece() in paving.html: a
// Labor group's equipment moves to the Equipment bid line of the same cost
// code, so each line projects off the same actual the Bid Items page shows.
// Both have to say what they are — "Labor" in the group's sub code, "Equip" in
// the bid line's (the first such line under the cost code) — and without an
// Equipment line nothing moves. Travel rows never move (see SQL_TRAVEL_*).
// Money only moves within one cost code, so the project's actual is unchanged.
// The windowed figures stay where they were: they are only ever summed for the
// whole project. Returns new group objects; the inputs are not touched.
const PAVING_LABOR_RE = /\blabou?r\b/i;
const PAVING_EQUIP_RE = /\bequip/i;
// Travel is never split — the pickup stays with the travel — by the test
// payroll prices travel by (isTravelSplitRow / the 'Travel' stamp in
// api/timesheet-entries.js). Field type is not a group key, so the query
// leaves travel rows out of equip_actual itself. Spelled character for
// character as the page's TRAVEL_FIELD / TRAVEL_CODE in _bidEachCostPiece:
// ASCII spaces only, and a word edge is anything but an ASCII letter, digit or
// underscore — Postgres's \s, \m and \M follow the locale, and would call a
// row travel that the page does not. Passed as parameters: a backslash written
// into the sql`` template is not the one Postgres would see.
const SQL_TRAVEL_FIELD_RE = '^ *travel *$';
const SQL_TRAVEL_CODE_RE  = '(^|[^a-z0-9_])travel([^a-z0-9_]|$)';
function pavingEquipToEquipLine(groups, bidLines) {
  const lines = bidLines.filter(b => b.cost_code || b.sub_code);
  const equipLine = new Map();   // cost code (as codeKey reads it) → the sub code of its Equipment line
  for (const b of lines) {
    if (b.cost_code && b.sub_code && !equipLine.has(codeKey(b.cost_code))
        && PAVING_EQUIP_RE.test(b.sub_code) && !PAVING_LABOR_RE.test(b.sub_code)) {
      equipLine.set(codeKey(b.cost_code), b.sub_code);
    }
  }
  if (!equipLine.size) return groups;
  // A move never counts the machine more times than where it was booked: only
  // when no more bid lines take the Equipment sub code than take the Labor
  // one, a group on no line counting once (off-bid). A cost-code-only line
  // beside an Equipment line, with no Labor line, would otherwise count the
  // machine twice. Same wildcard rule as lineMatchesGroup below.
  const reachOf = (cc, sc) => lines.filter(b => lineMatchesCodes(b, cc, sc)).length || 1;
  const keyOf = (cc, sc) => codeKey(cc) + '\u0000' + codeKey(sc);
  const out   = groups.map(g => ({ ...g }));
  const byKey = new Map();
  for (const g of out) { const k = keyOf(g.cost_code, g.sub_code); if (!byKey.has(k)) byKey.set(k, g); }
  const n = out.length;
  for (let i = 0; i < n; i++) {
    const g  = out[i];
    const to = g.cost_code ? equipLine.get(codeKey(g.cost_code)) : undefined;
    if (to === undefined || codeKey(g.sub_code) === codeKey(to) || !(g.equipActual > 0)
        || !PAVING_LABOR_RE.test(g.sub_code) || PAVING_EQUIP_RE.test(g.sub_code)
        || reachOf(g.cost_code, to) > reachOf(g.cost_code, g.sub_code)) continue;
    const key = keyOf(g.cost_code, to);
    let e = byKey.get(key);
    if (!e) {
      e = { cost_code: g.cost_code, sub_code: to, actual: 0, rangeActual: 0, rangeRows: 0, rqty: 0, equipActual: 0 };
      out.push(e);
      byKey.set(key, e);
    }
    g.actual -= g.equipActual;
    e.actual += g.equipActual;
  }
  return out;
}

// Aggregate per-bid-item projection that mirrors tracker.html's
// projForBidItem(): if the item has start/target dates and any actuals,
// scale by elapsed-vs-total time; else if a running quantity exists,
// scale by qty burn rate; else fall back to the bid total. Inputs:
//   projects: array of blob objects (already filtered to "active")
//   division: a job division's key — scopes daily_tracking, and says where
//             its jobs' Construction Schedules are kept
//   range:    optional { start, end } 'YYYY-MM-DD' window. Adds a windowed
//             spend figure alongside the lifetime one; it does NOT narrow the
//             lifetime figures, because a bid budget and a projection describe
//             a whole job and mean nothing clipped to a month.
//   opts:     optional { csComplete: Map of project id → Set of bidCsKey()s }:
//             the sub codes each job's Construction Schedule has complete
//             (readCsComplete), for a caller that has read them already (the
//             tiers). A line so marked settles at its actual, as the page's
//             bidItemComplete() settles it. Without it they are read here, so
//             every caller projects a job as its page does. Until 2026-12 they
//             were read only when handed in, and Mathis's digests, the nightly
//             job history and the Intercompany financials, which handed none,
//             projected a line finished on the schedule alone as unfinished.
async function buildFinancials(sql, companyCode, division, projects, range, opts) {
  const ids = projects.map(p => p.id).filter(Boolean);
  const csComplete = (opts && opts.csComplete)
    || await readCsComplete(sql, companyCode, csPrefixFor(division), ids.map(String));
  const rStart = (range && range.start) || null;
  const rEnd   = (range && range.end)   || null;
  // Daily cost groups (cost_code/sub_code) per project. The per-row cost mirrors
  // tracker.html's dailyRowCost/calcDaily EXACTLY so the Executive reconciles
  // with the home page: total_cost_override wins when it is above zero
  // (dailyRowCost's `importedCost > 0`: a negative one is costed from its
  // hours, as the page costs it), else
  // labor*rate + (equip_total_override || equip_hours*equip_unit_cost) + material.
  // NULLIF(...,0) reproduces calcDaily's `override || computed` short-circuit;
  // the previous formula ignored equip_total_override and understated actuals.
  // In Kiewit Pinetree and Mansio the entry that carries a machine-day's
  // 4-hour minimum adds its top-up (the view daily_equip_minimum, joined on
  // the row: api/lib/equipment-day-minimum.js), as the page's calcDaily does;
  // every other division's rows join nothing.
  //
  // The formula is written once, in the subquery, and aggregated twice — once
  // over everything and once over the window. Writing it out a second time for
  // the windowed sum is exactly how the per-division copies of this logic
  // drifted apart, so the two sums are held to one expression by construction.
  const groupsByProject = new Map();
  if (ids.length) {
    // Two CTEs rather than one nested SELECT, so the scoping predicates keep
    // their place as the first three bind parameters. Anything that reads this
    // query positionally — scripts/test-executive-report.js dispatches its fake
    // rows off values[1]/values[2] — breaks silently if company/division/ids
    // stop coming first, and a windowing change has no business moving them.
    const rows = await sql`
      WITH src AS (
        SELECT
          project_id,
          cost_code,
          COALESCE(sub_code, '') AS sub_code,
          CASE WHEN total_cost_override > 0 THEN total_cost_override ELSE
            COALESCE(labor_hours, 0) * COALESCE(rate, 0)
            + COALESCE(NULLIF(equip_total_override, 0),
                       COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))
            + COALESCE(material_cost, 0)
          END
          + COALESCE(dem.dem_min_hours, 0) * COALESCE(equip_unit_cost, 0) AS row_cost,
          COALESCE(NULLIF(equip_total_override, 0),
                   COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))
          + COALESCE(dem.dem_min_hours, 0) * COALESCE(equip_unit_cost, 0) AS equip_cost,
          COALESCE(quantity, 0)  AS qty,
          date,
          field_type
        FROM daily_tracking
        LEFT JOIN daily_equip_minimum dem
               ON dem.dem_row_id = daily_tracking.row_id AND dem.dem_company_code = daily_tracking.company_code
              AND dem.dem_division = daily_tracking.division
        WHERE company_code = ${companyCode}
          AND division     = ${division}
          AND project_id   = ANY(${ids})
      ), flagged AS (
        SELECT src.*,
               (${rStart}::date IS NULL OR date >= ${rStart}::date)
           AND (${rEnd}::date   IS NULL OR date <= ${rEnd}::date) AS in_range,
               (COALESCE(field_type, '') ~* ${SQL_TRAVEL_FIELD_RE}
                OR sub_code ~* ${SQL_TRAVEL_CODE_RE}
                OR COALESCE(cost_code, '') ~* ${SQL_TRAVEL_CODE_RE})                AS is_travel
        FROM src
      )
      SELECT
        project_id,
        cost_code,
        sub_code,
        SUM(row_cost)::float                                        AS actual,
        COALESCE(SUM(row_cost) FILTER (WHERE in_range), 0)::float    AS range_actual,
        (COUNT(*) FILTER (WHERE in_range))::int                      AS range_rows,
        SUM(qty)::float                                              AS rqty,
        -- The equipment a Labor row carries, capped at the row's own cost:
        -- what paving moves onto the Equipment line. Travel rows keep their
        -- pickup, so they are left out. See pavingEquipToEquipLine.
        COALESCE(SUM(GREATEST(0, LEAST(equip_cost, row_cost)))
                 FILTER (WHERE NOT is_travel), 0)::float              AS equip_actual
      FROM flagged
      GROUP BY project_id, cost_code, sub_code
    `;
    for (const r of rows) {
      const list = groupsByProject.get(r.project_id) || [];
      list.push({
        cost_code:   r.cost_code || '',
        sub_code:    r.sub_code  || '',
        actual:      Number(r.actual)       || 0,
        rangeActual: Number(r.range_actual) || 0,
        rangeRows:   Number(r.range_rows)   || 0,
        rqty:        Number(r.rqty)         || 0,
        equipActual: Number(r.equip_actual) || 0,
      });
      groupsByProject.set(r.project_id, list);
    }
  }

  const today = Date.now();
  // A bid line's start and target are days on the office's calendar, and the
  // page reads each as midnight where it is open (projForBidItem:
  // new Date(date + 'T00:00:00')). The office keeps Eastern time, as its
  // report schedules do (DEFAULT_TZ). Read as UTC midnight, a line starting
  // tomorrow was already hours under way from 7 or 8 pm the evening before,
  // and its spend so far was projected over the whole line.
  const midnights = new Map();
  const officeMidnight = s => {
    if (!s) return null;
    const key = String(s);
    if (!midnights.has(key)) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
      midnights.set(key, m ? zonedToUtc(+m[1], +m[2], +m[3], 0, 0, DEFAULT_TZ).getTime() : NaN);
    }
    return midnights.get(key);
  };
  const perProject = new Map();
  let contract_total = 0, bid_total = 0, actual_total = 0, projected_total = 0;

  // Wildcard match — mirrors tracker.html actualForBidItem(): a bid line matches
  // a daily group when the line's cost_code is blank OR equal AND its sub_code
  // is blank OR equal. A blank bid sub_code therefore catches every sub_code
  // under that cost code (the home page treats it as a wildcard, so we must too
  // or on-bid spend gets falsely flagged as off-bid).
  // Codes compared as codeKey() reads them, as the page's _bidLineMatcher().
  const lineMatchesGroup = (b, g) => lineMatchesCodes(b, g.cost_code, g.sub_code);
  // tracker skips bid lines with neither code (actualForBidItem returns 0).
  const lineHasKey = b => !!(b.cost_code || b.sub_code);

  for (const p of projects) {
    contract_total += projContract(p);
    const bidLines = projBidLines(p);
    const groups   = division === 'paving'
      ? pavingEquipToEquipLine(groupsByProject.get(p.id) || [], bidLines)
      : (groupsByProject.get(p.id) || []);

    // Project actual = every daily group (matches the home page's all-rows sum).
    // Off-bid spend is included here, then surfaced separately below, so the
    // headline figure never silently drops money.
    const actual = groups.reduce((s, g) => s + g.actual, 0);
    // Spend booked inside the window, and how many daily rows carried it — the
    // count is what tells "no work in this period" apart from "work that cost
    // nothing".
    const rangeActual = groups.reduce((s, g) => s + (g.rangeActual || 0), 0);
    const rangeRows   = groups.reduce((s, g) => s + (g.rangeRows   || 0), 0);

    // Per-bid-item projection — mirrors projectedCostForProject(): scale each
    // bid item by its own wildcard-matched actuals/quantities.
    let bid = 0, projected = 0;
    const projDone = projIsComplete(p);
    // The page's bidItemComplete(): the Schedule tab's flag, or every
    // Construction Schedule task on the line's sub code complete.
    const csSet = csComplete ? csComplete.get(String(p.id)) : null;
    const lineDone = b => b.is_complete
      || Boolean(csSet && b.sub_code.trim() && csSet.has(_bidCsKey(b.cost_code, b.sub_code)));
    for (const b of bidLines) {
      const itemBid = b.quantity * b.unit_cost;
      bid += itemBid;

      let a = 0, rq = 0;
      if (lineHasKey(b)) {
        for (const g of groups) {
          if (lineMatchesGroup(b, g)) { a += g.actual; rq += g.rqty; }
        }
      }

      // Mirrors projForBidItem(): spend already booked is a floor, so no branch
      // may project a line below its own actual cost. A completed line settles
      // at its actual first — $0 included: its work was booked elsewhere (or
      // never needed), and projecting the bid on top counted it twice.
      let proj;
      const startMs  = officeMidnight(b.start_date);
      const targetMs = officeMidnight(b.target_date);
      if (projDone || lineDone(b)) {
        proj = a > 0 ? a : 0;
      } else if (!(a > 0)) {
        proj = itemBid;
      } else if (startMs != null && targetMs != null && today > startMs && targetMs > startMs) {
        const total   = targetMs - startMs;
        const elapsed = today - startMs;
        proj = Math.max(a, a * (total / elapsed));
      } else if (rq > 0 && b.quantity > 0) {
        // rq > quantity means the line overran its bid qty; scaling back down to
        // the bid qty would project less than we have spent, hence the floor.
        proj = Math.max(a, (a / rq) * b.quantity);
      } else {
        proj = Math.max(a, itemBid);
      }
      projected += proj;
    }

    // Off-bid: daily groups that match NO bid line (wildcard-aware). They are
    // included in `actual` above but attributed to no bid item. Flag them with
    // the offending codes + amounts. By construction actual === on-bid + offBid.
    let offBid = 0;
    const offBidByKey = new Map();
    for (const g of groups) {
      if (bidLines.some(b => lineHasKey(b) && lineMatchesGroup(b, g))) continue;
      offBid += g.actual;
      // One entry per code as matched, under the first spelling met, as the
      // page's off-bid list has them: two spellings of one code are one code.
      const k = codeKey(g.cost_code) + '\u0000' + codeKey(g.sub_code);
      const e = offBidByKey.get(k);
      if (e) e.actual += g.actual;
      else offBidByKey.set(k, { cost_code: g.cost_code, sub_code: g.sub_code, actual: g.actual });
    }
    const offBidCodes = [...offBidByKey.values()].sort((a, b) => b.actual - a.actual);

    // A finished project cost what it cost. Otherwise off-bid spend belongs to
    // no bid line's projection, so it adds ON TOP of the line sum — and the
    // result still may not undercut what has already gone out the door.
    projected = projDone ? actual : Math.max(projected + offBid, actual);

    bid_total       += bid;
    actual_total    += actual;
    projected_total += projected;
    perProject.set(p.id, { contract: projContract(p), bid, actual, projected, offBid, offBidCodes,
                           rangeActual, rangeRows });
  }
  return { contract_total, bid_total, actual_total, projected_total, perProject };
}

// ── The Executive's tiers ────────────────────────────────────────────
// The report is the Turf and Paving Home tabs' Completed, In Progress,
// Awarded, Cost Booked and Invoiced vs Cost, for every job division at once,
// a division a row (executive-tiers.js). The page runs the Home tab's own
// code on each division's jobs; this sends the jobs as the division page
// lists them, with the four things that page works out from what it has
// loaded and the Executive does not: each daily entry's cost, whether it is
// a material delivery, the job's contract and its projected final cost —
// each worked out the way that page works it out.

// The divisions that run jobs, in the report's order, coloured as the
// Divisions page colours their cards. `cs`: where each job's Construction
// Schedule is kept (the page's _csKey), for a division that has one.
const TIER_DIVISIONS = [
  { key: 'turf',   name: 'Turf Management', color: '#22c55e', read: readTurfProjects,   cs: 'fct_conschedule_'        },
  { key: 'paving', name: 'Paving',          color: '#60a5fa', read: readPavingProjects, cs: null                      },
  { key: 'kiewit', name: 'Kiewit Pinetree', color: '#FDB913', read: readKiewitProjects, cs: 'fct_kiewit_conschedule_' },
  { key: 'mansio', name: 'Kiewit Mansio',   color: '#FDB913', read: readMansioProjects, cs: 'fct_mansio_conschedule_' },
];

// A Construction Schedule's complete sub codes — word for word the pages'
// _bidCsKey() and _csCompletionSet() (tracker.html, kiewit-pinetree.html and
// kiewit-mansio.html).
function _bidCsKey(cc, sc) {
  return (cc || '').trim().toLowerCase() + '||' + (sc || '').trim().toLowerCase();
}
function _csCompletionSet(data) {
  // A sub code counts as complete only when every construction task carrying it
  // is Complete (or 100%) — a half-finished second task on the same sub code
  // keeps it open. Tasks without a sub code are ignored.
  const seen = new Map();   // key -> all-tasks-complete-so-far
  if (data && Array.isArray(data.rows)) {
    data.rows.forEach(r => {
      if (!r || r.kind !== 'task') return;
      const sc = (r.subcode || '').trim();
      if (!sc) return;
      const key  = _bidCsKey(r.code, sc);
      const done = r.status === 'Complete' || (parseFloat(r.pct) || 0) >= 100;
      seen.set(key, seen.has(key) ? (seen.get(key) && done) : done);
    });
  }
  const set = new Set();
  seen.forEach((allDone, key) => { if (allDone) set.add(key); });
  return set;
}

// Each job's complete sub codes, as the page reads them for its projected
// cost (_loadAllBidCsCompletion): a Map of job id → Set, for buildFinancials.
// A job with no schedule saved has an empty set, as on the page.
async function readCsComplete(sql, companyCode, prefix, ids) {
  const out = new Map();
  if (!prefix || !ids.length) return out;
  const keys = ids.map(id => `${companyCode}:${prefix}${id}`);
  const rows = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
  const byKey = new Map(rows.map(r => [r.key, r.value]));
  ids.forEach(id => out.set(String(id), _csCompletionSet(byKey.get(`${companyCode}:${prefix}${id}`))));
  return out;
}

// Where a job division keeps each job's Construction Schedule — TIER_DIVISIONS'
// `cs`, the page's _csKey — or null for one that keeps none (Paving), whose
// projection is then the Schedule tab's flag alone, as on its page.
function csPrefixFor(division) {
  const d = TIER_DIVISIONS.find(x => x.key === division);
  return (d && d.cs) || null;
}

// Material alone, by the pages' _homeDeliveryRow(): no labor or equipment
// hours, and a Field Type of "Material" (any case, spaces round it), a
// material cost or units bought at a price. Passed as a parameter (see
// SQL_TRAVEL_FIELD_RE), the spaces round it written out as the characters
// themselves: every one the page's trim() takes off — a no-break space
// included — and nothing else, where Postgres's own \s follows the locale.
const SQL_TRIM_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const SQL_MATERIAL_FIELD_RE = `^[${SQL_TRIM_CHARS}]*material[${SQL_TRIM_CHARS}]*$`;

// Each job's daily entries, a day at a time: [date, cost, entries,
// delivery], the day's entries of one kind added up — the page lays them out
// again one a record (execTierJobs). Every entry is costed as the job's
// Actual Cost costs it (dailyRowCost/calcDaily): its imported total where
// that is above nothing, else labor hours × rate, equipment (its imported
// total, else hours × rate) and material; and a Kiewit 4-hour minimum's
// top-up on the entry that carries it. The date is the one the page reads
// off /api/daily-rows (_isoDate there). Oldest first.
async function readTierDays(sql, companyCode, division, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await sql`
    SELECT project_id,
           to_char(date, 'YYYY-MM-DD') AS day,
           COALESCE(labor_hours, 0) <= 0 AND COALESCE(equip_hours, 0) <= 0
             AND (COALESCE(field_type, '') ~* ${SQL_MATERIAL_FIELD_RE}
                  OR COALESCE(material_cost, 0) > 0
                  OR COALESCE(units_purchased, 0) * COALESCE(unit_cost, 0) > 0) AS delivery,
           SUM(CASE WHEN COALESCE(total_cost_override, 0) > 0 THEN total_cost_override
                    ELSE COALESCE(labor_hours, 0) * COALESCE(rate, 0)
                         + COALESCE(NULLIF(equip_total_override, 0),
                                    COALESCE(equip_hours, 0) * COALESCE(equip_unit_cost, 0))
                         + COALESCE(material_cost, 0)
               END
               + COALESCE(dem.dem_min_hours, 0) * COALESCE(equip_unit_cost, 0))::float AS cost,
           COUNT(*)::int AS entries
    FROM daily_tracking
    LEFT JOIN daily_equip_minimum dem
           ON dem.dem_row_id = daily_tracking.row_id AND dem.dem_company_code = daily_tracking.company_code
          AND dem.dem_division = daily_tracking.division
    WHERE company_code = ${companyCode}
      AND division     = ${division}
      AND project_id   = ANY(${ids})
    GROUP BY project_id, day, delivery
    ORDER BY project_id, day, delivery
  `;
  for (const r of rows) {
    const list = out.get(String(r.project_id)) || [];
    list.push([r.day || '', Number(r.cost) || 0, Number(r.entries) || 0, r.delivery ? 1 : 0]);
    out.set(String(r.project_id), list);
  }
  return out;
}

// Paving's contract, word for word paving.html's: with change orders on the
// job, the original contract and the change orders added up; else the
// revised amount, the contract amount or the contract value.
function contractCOs(p) {
  return Array.isArray(p && p['contract-cos']) ? p['contract-cos'] : [];
}
function contractCOTotal(p) {
  return contractCOs(p).reduce((s, co) => s + (parseFloat(co.amount) || 0), 0);
}
function originalContract(p) {
  return parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0;
}
function revisedContract(p) {
  return originalContract(p) + contractCOTotal(p);
}
function projectContract(p) {
  if (!p) return 0;
  if (contractCOs(p).length) return revisedContract(p);
  return parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0;
}
// The job's contract as its own page's Home tab reads it: Paving's above;
// Turf's — and Kiewit's (Pinetree and Mansio), whose pages read it the same way — the revised
// amount, the contract amount or the contract value, change orders aside.
function tierContract(division, p) {
  if (division === 'paving') return projectContract(p);
  return parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0;
}

// What the page's Home tab reads of a job, and nothing else: the job record
// carries its notes, documents and crew, which the tiers never read.
function tierJob(division, p, days, fin) {
  const job = {
    id: String(p.id),
    'project-name': p['project-name'],
    status: p['status'],
    'start-date': p['start-date'],
    'end-date': p['end-date'],
    'home-year': p['home-year'],
    'contract-years': p['contract-years'],
    // As the page reads a line for the bid budget: its quantity, its unit
    // cost and its change orders' quantities, each as keyed.
    bidItems: (Array.isArray(p.bidItems) ? p.bidItems : []).filter(b => b && typeof b === 'object').map(b => ({
      quantity: b.quantity, unit_cost: b.unit_cost, status: b.status,
      change_orders: (Array.isArray(b.change_orders) ? b.change_orders : []).filter(co => co && typeof co === 'object')
        .map(co => ({ qty_delta: co.qty_delta })),
    })),
    contract: tierContract(division, p),
    projected: fin ? fin.projected : 0,
    rows: days || [],
  };
  // Its invoices, each with its date, its amount and the combined invoice it
  // is a share of; or, for a job keyed in before invoices were lines, its
  // Invoiced to Date (_invLines on the page reads one or the other).
  if (Array.isArray(p.invoices)) {
    job.invoices = p.invoices.filter(l => l && typeof l === 'object').map(l => ({
      date: l.date, amount: l.amount,
      ...(l.combo && typeof l.combo === 'object' && l.combo.id != null ? { combo: { id: l.combo.id } } : {}),
    }));
  } else if (p['invoiced'] != null) {
    job.invoiced = p['invoiced'];
  }
  return job;
}

// One division's jobs for the tiers: every one its page lists (and so its
// Home tab counts), less those hidden from the roll-up on the job's card
// ("Hide from rollup"), which are counted in `left` so the report can say so.
async function buildTierDivision(sql, companyCode, div) {
  const listed = await div.read(sql, companyCode);
  const jobs   = listed.filter(p => p && p.id != null && String(p.id) !== '');
  const kept   = jobs.filter(p => !projExcludedFromExec(p));
  const hidden = jobs.length - kept.length;
  const ids    = kept.map(p => String(p.id));
  const csComplete = await readCsComplete(sql, companyCode, div.cs, ids);
  const [days, fin] = await Promise.all([
    readTierDays(sql, companyCode, div.key, ids),
    buildFinancials(sql, companyCode, div.key, kept, null, { csComplete }),
  ]);
  return {
    key: div.key, name: div.name, color: div.color,
    jobs: kept.map(p => tierJob(div.key, p, days.get(String(p.id)), fin.perProject.get(p.id))),
    left: { hidden },
  };
}

// Every division's, in order. One that cannot be read is sent with `failed`
// and no jobs: the page says so on its rows and counts it in no total, and
// the others stand.
async function buildExecutiveTiers(sql, companyCode) {
  return Promise.all(TIER_DIVISIONS.map(div => buildTierDivision(sql, companyCode, div).catch(err => {
    console.error(`[executive/report] ${div.key} tiers failed:`, err.message);
    return { key: div.key, name: div.name, color: div.color, jobs: [], failed: 'the jobs could not be read just now' };
  })));
}

/* Gross profit earned to date — the server's copy of gpEarnedToDate() on the
   division pages, and the only one: api/lib/job-financials.js (Intercompany,
   Mathis) and the nightly mathis_job_facts history read it from this
   function. The contract is earned cost-to-cost — cost to date
   over projected final cost is the share complete — and the gross profit so
   far is that earned share less the cost to date. A finished job's projection
   IS its actual, so it settles at contract minus final cost.
   null without a contract (no revenue to earn) or without spend (nothing
   earned yet). { gp, earned, pct }: pct is the share complete, 0 to 1. */
function gpEarnedToDate(contract, actual, projected) {
  const c = Number(contract) || 0, a = Number(actual) || 0, pr = Number(projected) || 0;
  if (!(c > 0) || !(a > 0)) return null;
  // The projection never undercuts actual, but the cap keeps earned revenue
  // from passing the contract regardless.
  const pct    = pr > a ? a / pr : 1;
  const earned = c * pct;
  return { gp: earned - a, earned, pct };
}

// Rubber inventory summary — one row per rubber type with produced / used /
// in_stock / lbs_total. Mirrors the home page's per-type aggregation so
// Mathis (api/lib/mathis-digests.js) reports the numbers users see on the
// tracker.
async function buildRubberInventory(sql, companyCode) {
  const entries = await readInventoryEntries(sql, companyCode);
  const byType = new Map();
  for (const e of entries) {
    const rt = String(e.rubber_type || '').trim() || '(unspecified)';
    if (!byType.has(rt)) byType.set(rt, { produced: 0, used: 0, lbs_total: 0 });
    const row  = byType.get(rt);
    const bags = Number(e.bags_produced) || 0;
    if (e.project_id) {
      row.used += bags;
    } else {
      row.produced += bags;
      row.lbs_total += Number(e.total_poundage) || 0;
    }
  }
  return [...byType.entries()]
    // Push TOTES (non-rubber containers) to the end so the rubber types
    // line up next to each other on the home page.
    .sort(([a], [b]) => Number(/tote/i.test(a)) - Number(/tote/i.test(b)))
    .map(([rubber_type, v]) => ({
      rubber_type,
      produced:  v.produced,
      used:      v.used,
      in_stock:  v.produced - v.used,
      lbs_total: v.lbs_total,
    }));
}

// ── Quarry ───────────────────────────────────────────────────────────
// Quarry state lives entirely in JSONB blobs (no normalized tables yet):
//   fct_quarry_sales         → [{ date, locationName, productName, tons, pricePerTon }]
//   fct_quarry_daily         → [{ date, locationName, hours, rate, fuelGallons, ppg }]
//   fct_quarry_crushing      → [{ date, locationName, hourlyRate, hours, fuelGallons,
//                                 fuelCost, loadsToCrusher, tonsPerLoad, hoursCrushing }]
//   fct_quarry_inventory     → { basis, openings: [...], adjustments: [...] }
//   fct_quarry_loss_pct      → { '<pit>': percent }
//   fct_quarry_monthly_fixed → { '<pit>': { 'YYYY-MM': amount } }
//   fct_quarry_royalty       → { '<pit>': [ { name, rate, floor } ] }
//   fct_quarry_lists         → { product: [ { id, name, royalty } ], … }
//
// Mathis's digests (api/lib/mathis-digests.js) read them by these names.
const QUARRY_BLOBS = {
  sales:        'fct_quarry_sales',
  daily:        'fct_quarry_daily',
  crush:        'fct_quarry_crushing',
  inventory:    'fct_quarry_inventory',
  lossPct:      'fct_quarry_loss_pct',
  monthlyFixed: 'fct_quarry_monthly_fixed',
  royalty:      'fct_quarry_royalty',
  lists:        'fct_quarry_lists',
};

// ── Payroll pay period ───────────────────────────────────────────────
// The current biweekly pay period, for Mathis's digests. The period
// is anchored on the same Sun May 10, 2026 end-date the payroll page
// uses (payroll.html ~line 1259), so cycles roll forward by 14 days and
// always match the "Current Biweekly" button on the payroll review screen.
function biweeklyPayPeriod(today) {
  const DAY_MS = 86400 * 1000;
  // Anchor: Sun May 10, 2026 — the last day of its cycle. Stored as a
  // UTC midnight so day math is safe across DST boundaries.
  const anchor = new Date(Date.UTC(2026, 4, 10));
  const t = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
  const daysSinceAnchor = Math.round((t - anchor) / DAY_MS);
  const n = Math.ceil(daysSinceAnchor / 14);
  const end = new Date(anchor); end.setUTCDate(anchor.getUTCDate() + 14 * n);
  const start = new Date(end);  start.setUTCDate(end.getUTCDate() - 13);
  return {
    startIso: start.toISOString().slice(0, 10),
    endIso:   end.toISOString().slice(0, 10),
  };
}

// The prevailing-wage flag lives on the project blob, not the timesheet row, so
// resolving it needs one app_data read per batch. Same rule and same key scheme
// as attachPrevailingWage in api/timesheet-entries.js: only turf, paving,
// kiewit and mansio keep projects there, and the other divisions have no prevailing-wage
// concept at all.
//   true / false → read from the project blob (false when the blob is gone)
//   null         → division has no such concept, or no job is attached
const PW_PROJECT_PREFIX = {
  turf:   'fct_project_',
  paving: 'fct_paving_project_',
  kiewit: 'fct_kiewit_project_',
  mansio: 'fct_mansio_project_',
};

async function attachPrevailingWage(sql, companyCode, entries) {
  const keyFor = e => {
    const prefix = PW_PROJECT_PREFIX[e.division];
    return prefix && e.job_id ? `${companyCode}:${prefix}${e.job_id}` : null;
  };
  const keys = [...new Set(entries.map(keyFor).filter(Boolean))];

  const pwByKey = new Map();
  if (keys.length) {
    const rows = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
    for (const r of rows) {
      const blob = r.value;
      pwByKey.set(r.key, !!(blob && typeof blob === 'object' && blob.prevailing_wage === true));
    }
  }
  for (const e of entries) {
    const key = keyFor(e);
    e.prevailing_wage = key == null ? null : (pwByKey.has(key) ? pwByKey.get(key) : false);
  }
  return entries;
}

function mockReport() {
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    // The divisions that run jobs, each with its jobs for the tiers: none
    // until the live build below reads them.
    divisions: TIER_DIVISIONS.map(d => ({ key: d.key, name: d.name, color: d.color, jobs: [] })),
  };
}

/* The intercompany Financials report reuses this module's cost logic rather
   than growing a second copy of it. Attached to the handler export so the
   endpoint keeps its default shape. */
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET')     return res.status(405).json({ error: 'Method not allowed' });

  const payload = await requireAuth(req, res);
  if (!payload) return;

  if (!hasDivisionAccess(payload, 'executive')) {
    return res.status(403).json({ error: 'You do not have access to the Executive Division' });
  }

  const report = mockReport();
  const debug  = req.query?.debug === '1' || req.query?.debug === 'true';
  const diag   = debug ? [] : null;

  // The tiers, from the caller's own company. Each division is read on its
  // own (buildExecutiveTiers): one that fails is sent marked so, and the
  // others stand. With no database, the empty divisions above.
  if (payload.companyCode && process.env.DATABASE_URL) {
    const sql     = neon(process.env.DATABASE_URL);
    const company = payload.companyCode;

    report.divisions = await buildExecutiveTiers(sql, company);

    // Diagnostics — only when ?debug=1. Helps identify missing
    // columns, status mismatches, empty tables, etc. without server
    // logs. Returned as report._diag.
    if (debug) {
      report._diag = await runDiagnostics(sql, company);
    }
  }

  report.generatedAt = new Date().toISOString();
  return res.json(report);
};

module.exports.PROJECT_KEYS       = PROJECT_KEYS;
// api/lib/mathis-digests.js reads the quarry's blobs, the rubber inventory,
// the pay period and the prevailing-wage rule through these, rather than a
// second implementation that could drift a day or a flag away from them.
module.exports.QUARRY_BLOBS       = QUARRY_BLOBS;
module.exports.buildRubberInventory = buildRubberInventory;
module.exports.biweeklyPayPeriod  = biweeklyPayPeriod;
module.exports.attachPrevailingWage = attachPrevailingWage;
module.exports.readTurfProjects   = readTurfProjects;
module.exports.readPavingProjects = readPavingProjects;
module.exports.readKiewitProjects = readKiewitProjects;
module.exports.readMansioProjects = readMansioProjects;
module.exports.buildFinancials    = buildFinancials;
module.exports.pavingEquipToEquipLine = pavingEquipToEquipLine;
module.exports.gpEarnedToDate     = gpEarnedToDate;
module.exports.projName           = projName;
module.exports.projJob            = projJob;
module.exports.projStatus         = projStatus;
module.exports.projContract       = projContract;
module.exports.projIsComplete     = projIsComplete;
// The tiers' feed, for scripts/test-executive-tiers.js.
module.exports.TIER_DIVISIONS     = TIER_DIVISIONS;
module.exports.buildExecutiveTiers = buildExecutiveTiers;
module.exports.buildTierDivision  = buildTierDivision;
module.exports.readTierDays       = readTierDays;
module.exports.readCsComplete     = readCsComplete;
module.exports.csPrefixFor        = csPrefixFor;
module.exports.tierJob            = tierJob;
module.exports.tierContract       = tierContract;
module.exports.pavingProjectContract = projectContract;
// The two boxes of Paving's card that projectContract is worked from, for
// Mathis's reading of the card (api/lib/mathis-data/jobs.js contractBoxes).
module.exports.pavingOriginalContract = originalContract;
module.exports.pavingRevisedContract = revisedContract;
module.exports._bidCsKey          = _bidCsKey;
module.exports._csCompletionSet   = _csCompletionSet;
module.exports.SQL_MATERIAL_FIELD_RE = SQL_MATERIAL_FIELD_RE;
