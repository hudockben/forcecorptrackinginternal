'use strict';
/**
 * PUT /api/bid-items?id=<biId>&projectId=<projId>&projectKey=<key>
 *
 * Upserts a single bid item into both:
 *   1. the project blob in app_data (canonical source of truth for the UI)
 *   2. the normalized bid_items table (mirror for analytics / /api/projects)
 *
 * Payload is the single bid item (~500 bytes) instead of the full project
 * blob (which can exceed the 64KB keepalive cap on large projects with
 * 100+ bid items). This is the safe fast-path for field-level edits
 * (start_date, target_date, planned_rate, qty, unit_cost, etc.) — structural changes
 * (add/remove bid item, project metadata) still go through the existing
 * /api/data/<projectKey> full-blob PUT.
 */
const { neon } = require('@neondatabase/serverless');
const {
  requireAuth,
  hasDivisionAccess,
  divisionForKey,
  // Who may change a bid line, by division: the levels each page opens the
  // Bid Items view for (BID_EDIT_LEVELS in lib/auth.js).
  mayEditBid,
  // Who may set its price: admin and level 3 (BID_PRICE_LEVELS).
  mayPriceBid,
  // A login's level in the division (Mark Complete through Mathis, below).
  levelFor,
} = require('./lib/auth');
// A line's price as stored, kept from a save below level 3.
const { PRICE_KEYS, PRICED_LINE_KEYS, hasPrice, samePrice, movesPricedLine, hasReadMarker, hasNetChangeOrder, refuseMoney } = require('./lib/job-money-keep');
// What each line of the bid weighs in percent complete, as it is read below
// level 3 (api/lib/money-redact.js).
const { bidWeightsById } = require('./lib/money-redact');

// Whether the stored line `e` has a price, in SQL, as hasPrice reads one
// (api/lib/job-money-keep.js): any price key holding a number, or a string
// whose figure (its digits, points and minus signs, read as parseFloat reads
// them) is not 0. Blank, null, junk and 0 are no price. The patterns go in as
// parameters, so no backslash depends on how the statement is quoted.
const PRICE_TEXT_JUNK = '[^0-9.\\-]';
const PRICE_TEXT_FIGURE = '^-?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)';
// A stored quantity's figure as normalize() reads it (parseFloat: the number
// a string starts with), for the weighing basis below.
const QTY_TEXT_FIGURE = '^\\s*([-+]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][-+]?[0-9]+)?)';
// A renamed cost code moves the files attached to its Procurement rows (step 5).
const procDocs = require('./lib/procurement-docs');
// …and a renamed cost or sub code renames the job's purchase orders (step 6).
// Called through the module so the tests can stand a failing one in.
const poCodes = require('./lib/bid-po-codes');
// A bid line is saved only by a page of the current build.
const { isCurrentPage, refuseOldBidLine } = require('./lib/page-rev');
// The version of the job's record a line was read at (api/lib/job-version.js):
// a line sent with `baseVersion` is written only into the record at that
// version. Opt-in: a line sent without one is saved as before.
const JV = require('./lib/job-version');
// Mathis's own calls (api/lib/mathis-actions/invoke.js): the knobs below are
// read only on a call it marked that passed a `mathis` object of its own.
const MK = require('./lib/mathis-knobs');

const STATUS_VALUES = new Set(['Active', 'Complete', 'On Hold', 'At Risk']);

function safeDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return s.length === 10 ? s : null;
}

function safeFloat(v) {
  if (v === null || v === undefined || v === '') return null;
  const f = parseFloat(v);
  return isNaN(f) ? null : f;
}

// Planned production per working day, in the item's own unit (Custom
// Reporting's Planned vs Actual reads it). A number of zero or more; blank,
// junk, a negative or an infinite value is no plan at all.
function safeRate(v) {
  const f = safeFloat(v);
  return f === null || !Number.isFinite(f) || f < 0 ? null : f;
}

// Coerce incoming bid item to DB-safe values. Unknown keys are dropped: the
// markers a line is read with in place of its price (`priced`, `pctWeight`,
// api/lib/job-money-keep.js READ_MARKERS) among them, at every level.
// planned_rate lives in the project blob only: the turf mirror below names its
// columns, and bid_items has no column for it, so it never reaches the table.
// Nor does the quantity a line is weighed at in percent complete below level
// 3 (`pctBasis`, api/lib/money-redact.js): kept where a level 3 or admin page
// sends it, as it keeps it on the line until it sets the quantity or a change
// order; never taken where the price is kept (step 1 below).
const isObjVal = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function normalize(bi) {
  return {
    id:            String(bi.id),
    cost_code:     String(bi.cost_code || ''),
    sub_code:      bi.sub_code != null && bi.sub_code !== '' ? String(bi.sub_code) : null,
    description:   bi.description != null && bi.description !== '' ? String(bi.description) : null,
    quantity:      safeFloat(bi.quantity) ?? 0,
    unit:          bi.unit != null && bi.unit !== '' ? String(bi.unit) : null,
    unit_cost:     safeFloat(bi.unit_cost) ?? 0,
    status:        STATUS_VALUES.has(bi.status) ? bi.status : 'Active',
    start_date:    safeDate(bi.start_date),
    target_date:   safeDate(bi.target_date),
    planned_rate:  safeRate(bi.planned_rate),
    is_complete:   bi.is_complete === true,
    change_orders: Array.isArray(bi.change_orders) ? bi.change_orders : [],
    ...(isObjVal(bi.pctBasis) ? { pctBasis: bi.pctBasis } : {}),
  };
}

// ── Mathis's bid line changes (PR 4 G4) ───────────────────────────────────
// Who may mark a line complete on the Schedule tab (toggleBidItemComplete:
// perm.canEdit, level 2 and up in every division). Through Mathis (the
// `markComplete` knob) a line may be marked so where the Bid Items view is
// shut to the login (Paving, Kiewit and Mansio level 2), when the line sent
// differs from the stored line in is_complete alone.
const MARK_LEVELS = Object.freeze(['level2', 'level3', 'admin']);
const BID_LEVEL_REFUSAL = 'Your level in this division cannot change bid lines.';
// A value as the pages and the server keep it: '10' is 10, '' and none are null.
function canonLine(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && /^-?(?:\d+\.?\d*|\.\d+)$/.test(v.trim())) return Number(v.trim());
  if (Array.isArray(v)) return v.map(canonLine);
  if (isObjVal(v)) {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canonLine(v[k]);
    return o;
  }
  return v;
}
/** Does `sent` differ from the stored line `stored` in is_complete alone (or not at all)? */
function completeOnly(sent, stored) {
  if (!isObjVal(sent) || !isObjVal(stored)) return false;
  const keys = new Set(Object.keys(sent).concat(Object.keys(stored)));
  keys.delete('is_complete');
  for (const k of keys) {
    if (JSON.stringify(canonLine(sent[k])) !== JSON.stringify(canonLine(stored[k]))) return false;
  }
  return true;
}
const bidOf = value => (isObjVal(value) && Array.isArray(value.bidItems) ? value.bidItems : []);
/**
 * A line added (`add`, any caller: insert-only) or taken out (`remove`, the
 * Mathis knob bidLine: 'remove') on the version read, the bid computed from
 * the record at that version and written only over it. Answers, and returns
 * { answered: true }, where it cannot go on; else { rows }, as step 1's
 * statement returns them (no line before: no code is renamed).
 *   add:    409 Exists where the bid holds the id. Placed after the line
 *           `after` names (null: first), else after the last line with its
 *           cost code (addBidSubCode), else at the end. Where the price is
 *           kept (`keep`), added with none, as step 1 adds one.
 *   remove: every line of the id; below level 3 (`keep`) a priced one is
 *           refused, as the page's removeBidItem refuses it.
 */
async function placeLine(sql, res, o) {
  const row = await JV.readVersioned(sql, o.scopedKey);
  if (JV.refuseOnBase(res, row, o.weigh)) return { answered: true };
  const bid = bidOf(row.value).slice();
  const at = bid.findIndex(l => isObjVal(l) && String(l.id) === o.id);
  let next, lineAfter = null;
  if (o.remove) {
    if (at < 0) {
      res.status(409).json({ error: 'Refused', detail: 'That bid line is not on this job, so nothing was removed.' });
      return { answered: true };
    }
    if (o.keep && bid.some(l => isObjVal(l) && String(l.id) === o.id && hasPrice(l))) {
      res.status(403).json({ error: 'Refused', detail: 'This line has a price, so only level 3 or admin can remove it.' });
      return { answered: true };
    }
    next = bid.filter(l => !(isObjVal(l) && String(l.id) === o.id));
  } else {
    if (at >= 0) {
      res.status(409).json({ error: 'Exists', detail: 'This job already has a bid line with that id, so nothing was added.' });
      return { answered: true };
    }
    let pos = -1;
    if (o.after === null) pos = 0;
    else if (o.after !== undefined) {
      const a = bid.findIndex(l => isObjVal(l) && String(l.id) === o.after);
      if (a >= 0) pos = a + 1;
    }
    if (pos < 0) {
      const cc = String(o.line.cost_code || '');
      const last = bid.map((l, i) => (isObjVal(l) && String(l.cost_code || '') === cc ? i : -1)).filter(i => i >= 0).pop();
      pos = last == null ? bid.length : last + 1;
    }
    lineAfter = o.line;
    next = bid.slice(0, pos).concat([o.line], bid.slice(pos));
  }
  const rows = await sql`
    UPDATE app_data
    SET value = jsonb_set(value, ARRAY['bidItems'], ${JSON.stringify(next)}::jsonb),
        updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
    WHERE key = ${o.scopedKey}
      AND jsonb_typeof(value) = 'object'
      AND value->'archived' IS DISTINCT FROM 'true'::jsonb
      AND updated_at = ${o.base}::timestamptz
    RETURNING 1 AS found, NULL::jsonb AS line_before, ${JSON.stringify(lineAfter)}::jsonb AS line_after,
              CASE WHEN ${o.keep}::boolean THEN value->'bidItems' END AS bid_after,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
  `;
  return { rows };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-FCT-Page-Rev');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;

  if (req.method !== 'PUT') {
    res.setHeader('Allow', 'PUT');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { id, projectId, projectKey } = req.query;
  if (!id || !projectId || !projectKey) {
    return res.status(400).json({ error: 'id, projectId, and projectKey query params required' });
  }

  // Only known project blob key shapes are accepted — anything else
  // would let a caller probe arbitrary app_data rows.
  if (!/^fct_(project|paving_project|kiewit_project|mansio_project)_[a-zA-Z0-9_-]+$/.test(projectKey)) {
    return res.status(400).json({ error: 'Invalid projectKey' });
  }

  // Division authorization: paving keys require paving access; turf keys
  // (the default) require turf access. Same model as /api/data/[key].js.
  const division = divisionForKey(projectKey) || 'turf';
  if (!hasDivisionAccess(payload, division)) {
    return res.status(403).json({ error: 'You do not have access to this division\'s data' });
  }

  // Not from a job page left open since before the current build
  // (api/lib/page-rev.js): the line it holds is as old as its last read, and
  // a line the server does not hold is added — one a colleague had deleted
  // since came back on the bid. Answered as a job's own save is: reload —
  // in the way the page that sent it will show (refuseOldBidLine).
  if (!isCurrentPage(req, payload, division)) return refuseOldBidLine(res, req, payload, `a bid line of ${projectKey}`);

  // Nor from a level the page does not open the Bid Items view for
  // (BID_EDIT_LEVELS): no page sends one, so a refusal costs no page's user
  // an edit. Before anything touches the database.
  // Mark Complete through Mathis (MARK_LEVELS above): the line itself is
  // weighed once the version is read (below).
  const markOnly = !mayEditBid(payload, division) && MK.knob(req, projectKey, 'markComplete') === true
    && MARK_LEVELS.includes(levelFor(payload, division));
  if (!mayEditBid(payload, division) && !markOnly) {
    return res.status(403).json({ error: BID_LEVEL_REFUSAL });
  }

  const { bidItem, ts: clientTs } = req.body || {};
  if (!bidItem || typeof bidItem !== 'object' || !bidItem.id) {
    return res.status(400).json({ error: 'bidItem object with id required in body' });
  }
  if (bidItem.id !== id) {
    return res.status(400).json({ error: 'bidItem.id must match the query id' });
  }
  // Nor a line read by the sales level, whose change orders it holds as one
  // net entry (api/lib/money-redact.js salesBidLineShown): saved, they would
  // be stored as that entry. No page of a level that edits the bid holds one.
  if (hasNetChangeOrder(bidItem)) {
    return res.status(403).json({
      error: 'Refused',
      detail: 'This bid line was read without its change orders, so it was not saved. Reload the page, then make the change again.',
    });
  }
  // The version of the job's record the line was read at: the line goes into
  // the record only at that version, so a line read before a colleague's
  // save neither overwrites what the colleague changed in it nor brings back
  // a line the colleague deleted (step 1). Its replace-or-append stays: on
  // the version, a line the bid does not hold is the page's own new one. A
  // line that names no version is refused (400): it changes a record that
  // is there, read with its version (versions=1).
  const { base: baseVersion, error: baseError } = JV.readBase(req.body, projectKey);
  if (baseError) return res.status(400).json({ error: baseError });
  if (baseVersion === null) return res.status(400).json({ error: JV.NEEDS_BASE_VERSION });
  // Use the client's ts (Date.now() at edit time) so the caller's own
  // poll doesn't re-trigger loadProjects on its next 60s tick — the
  // client also updates its local _lastProjIndexTs to this same value.
  const indexTs = Number.isFinite(Number(clientTs)) ? Number(clientTs) : Date.now();
  // A line added only where the bid does not hold its id (`add`, with
  // `after`: placeLine), or taken out (Mathis's bidLine: 'remove'). Pages
  // send neither.
  const add = Boolean(req.body && req.body.add === true);
  const after = req.body && Object.prototype.hasOwnProperty.call(req.body, 'after')
    ? (req.body.after === null ? null : String(req.body.after)) : undefined;
  const removing = MK.knob(req, projectKey, 'bidLine') === 'remove';
  if ((add || removing) && markOnly) return res.status(403).json({ error: BID_LEVEL_REFUSAL });
  if (add && removing) return res.status(400).json({ error: 'A line is added or removed, not both' });

  const item = normalize(bidItem);
  const { companyCode } = payload;
  const sql = neon(process.env.DATABASE_URL);
  const scopedProjectKey = `${companyCode}:${projectKey}`;

  // The line's price is kept as stored (api/lib/job-money-keep.js) where the
  // caller may not set prices in this division (mayPriceBid: Turf level 2
  // edits a line's quantity, dates, Plan / Day and change orders, and the
  // codes and unit of a line with no price), or
  // where the page says it draws no job money (`costFree`), whoever sends it.
  // A line the bid does not hold yet is added with no price then. Admin and
  // level 3, on a page that draws the money, save the line as before. The
  // price is kept as stored too where the line comes with the markers it is
  // read with in place of its price (api/lib/job-money-keep.js READ_MARKERS):
  // a copy read without it, by a login moved up since, which saved as sent
  // lost the price.
  const costFree = Boolean(req.body && req.body.costFree === true) || hasReadMarker(bidItem);
  const keep = costFree || !mayPriceBid(payload, division);
  const indexKey = projectKey.startsWith('fct_paving_project_')
    ? 'fct_paving_projects_index'
    : projectKey.startsWith('fct_kiewit_project_')
    ? 'fct_kiewit_projects_index'
    : projectKey.startsWith('fct_mansio_project_')
    ? 'fct_mansio_projects_index'
    : 'fct_projects_index';
  const scopedIndexKey = `${companyCode}:${indexKey}`;

  try {
    // A line added with a price by a login that may not price lines: refused,
    // never added without it (api/lib/job-money-keep.js REFUSALS).
    if (add && keep && hasPrice(bidItem)) return refuseMoney(res, 'add-priced', payload, `a bid line of ${projectKey}`);
    // Mark Complete through Mathis: the stored line at the version read, and
    // the line sent different from it in is_complete alone.
    if (markOnly) {
      const row = await JV.readVersioned(sql, scopedProjectKey);
      if (JV.refuseOnBase(res, row, { base: baseVersion, key: projectKey, archive: { line: true },
        missing: r => r.status(404).json({ error: 'Project blob not found — create the project first' }) })) return;
      const held = bidOf(row.value).filter(l => isObjVal(l) && String(l.id) === id);
      if (!held.length || !held.every(l => completeOnly(bidItem, l))) return res.status(403).json({ error: BID_LEVEL_REFUSAL });
    }

    // 0. A caller below level 3 whose page does not say it draws no money —
    //    a tab opened before the pages drew none, a login moved down since its
    //    page loaded — is told when the line it sends would change the stored
    //    price, rather than have the price it typed dropped unseen: refused
    //    where its price is not the stored line's (each line of that id, where
    //    two share it), or where the bid holds no such line and it brings one.
    //    A job with no record, a deleted one and an archived one are answered
    //    by step 1, as before. A price a level 3 saves after this read is kept
    //    all the same: step 1 keeps the price the line holds then.
    if (keep && !costFree && !add && !removing) {
      //    The version first, read in the same statement as the
      //    line it weighs: a line read before another save is answered
      //    Conflict, not weighed for its price against a record its page did
      //    not read, and a save landing just after this read makes step 1
      //    miss (Conflict too). A record gone or archived is answered by
      //    step 1, as before.
      const had = await sql`
        SELECT jsonb_typeof(a.value) AS kind,
               (a.value->'archived' = 'true'::jsonb) AS archived,
               to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
               COALESCE((SELECT jsonb_agg(e.v ORDER BY e.ord)
                           FROM jsonb_array_elements(
                                  CASE WHEN jsonb_typeof(a.value->'bidItems') = 'array' THEN a.value->'bidItems' ELSE '[]'::jsonb END)
                                  WITH ORDINALITY AS e(v, ord)
                          WHERE e.v->>'id' = ${id}), '[]'::jsonb) AS lines
          FROM app_data a
         WHERE a.key = ${scopedProjectKey}
      `;
      if (had.length && had[0].kind === 'object' && had[0].archived !== true) {
        if (had[0].version !== baseVersion) return JV.answerConflict(res, projectKey);
        const lines = Array.isArray(had[0].lines) ? had[0].lines : [];
        if (lines.length ? lines.some(l => !samePrice(bidItem, l)) : hasPrice(bidItem)) {
          return refuseMoney(res, 'price', payload, `a bid line of ${projectKey}`);
        }
        // Nor a priced line moved to other codes or another unit (step 1
        // keeps them as stored): its price would go with it.
        if (lines.some(l => movesPricedLine(item, l))) {
          return refuseMoney(res, 'priced-line', payload, `a bid line of ${projectKey}`);
        }
      }
    }

    // 1. Update the project blob's bidItems array. The blob is the
    //    source of truth for the UI's read path, so this must succeed.
    //    jsonb_agg rebuilds the array, replacing the matching item by
    //    id, or appending if it doesn't exist yet (so the endpoint is
    //    safe to call before a structural saveProject has registered
    //    the item server-side).
    //    It hands back the line as the blob held it before (`was`, read in
    //    the same statement): step 6 carries a code renamed here to the
    //    job's purchase orders.
    //    Where the price is kept (`keep`), the line takes the sent fields with
    //    the price keys of the line it replaces, read off that line in this
    //    statement — under every name a price has been kept by, as stored —
    //    so a price saved by level 3 a moment before stays; each line of the
    //    id keeps its own. A line that has a price keeps its codes and unit
    //    as stored too (PRICED_LINE_KEYS): moved, its price would go with it.
    //    A line the bid does not hold is added with no price (""). It also
    //    hands back the line as stored after (`line_after`): the mirror and
    //    the answer take it; and, where the price was kept, the bid as stored
    //    after (`bid_after`), which the answer's weights are worked out from.
    //    Where the price is kept, the line's weighing basis too (`pctBasis`,
    //    api/lib/job-money-keep.js keepBid): the stored one; where it has none
    //    and is priced, the quantity and change orders it had, once this save
    //    changes them. One sent is never taken then, nor put on a line added.
    const itemJson = JSON.stringify(item);
    const itemKept = Object.assign({}, item, { unit_cost: '' });
    delete itemKept.pctBasis;
    const addJson = keep ? JSON.stringify(itemKept) : itemJson;
    // On a version (above): the same statement, into the record only at that
    // version, stamped with a version of its own, which it hands back.
    const placed = add || removing ? await placeLine(sql, res, {
      scopedKey: scopedProjectKey, id, base: baseVersion, keep, remove: removing, after, line: keep ? itemKept : item,
      weigh: { base: baseVersion, key: projectKey, archive: { line: true },
        missing: r => r.status(404).json({ error: 'Project blob not found — create the project first' }) },
    }) : null;
    if (placed && placed.answered) return;
    const result = placed ? placed.rows : await sql`
      WITH was AS (
        SELECT e.v AS line
          FROM app_data a
         CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(a.value->'bidItems') = 'array' THEN a.value->'bidItems' ELSE '[]'::jsonb END)
                WITH ORDINALITY AS e(v, ord)
         WHERE a.key = ${scopedProjectKey} AND e.v->>'id' = ${id}
         ORDER BY e.ord DESC
         LIMIT 1
      )
      UPDATE app_data
      SET value = jsonb_set(
            COALESCE(value, '{}'::jsonb),
            ARRAY['bidItems'],
            CASE
              WHEN EXISTS (
                SELECT 1
                FROM jsonb_array_elements(COALESCE(value->'bidItems', '[]'::jsonb)) AS e
                WHERE e->>'id' = ${id}
              )
              THEN (
                SELECT jsonb_agg(
                  CASE WHEN e->>'id' = ${id}
                       THEN CASE WHEN ${keep}::boolean
                                 THEN (${itemJson}::jsonb - 'unit_cost' - 'pctBasis'
                                         - (CASE WHEN pr.priced THEN ${[...PRICED_LINE_KEYS]}::text[] ELSE '{}'::text[] END))
                                      || (SELECT COALESCE(jsonb_object_agg(p.key, p.value), '{}'::jsonb)
                                            FROM jsonb_each(e) AS p
                                           WHERE p.key = ANY(${[...PRICE_KEYS]}::text[])
                                              OR (pr.priced AND p.key = ANY(${[...PRICED_LINE_KEYS]}::text[])))
                                      || CASE WHEN jsonb_typeof(e->'pctBasis') = 'object'
                                              THEN jsonb_build_object('pctBasis', e->'pctBasis')
                                              -- A quantity or change orders that move: compared as
                                              -- normalize() reads them (a stored '800' is the 800 it
                                              -- sends, none is 0, no change orders is []), so a save
                                              -- that leaves them as they were (Mark Complete, a date)
                                              -- gives the line no basis.
                                              WHEN pr.priced
                                               AND (COALESCE(CASE jsonb_typeof(e->'quantity')
                                                               WHEN 'number' THEN (e->>'quantity')::numeric
                                                               WHEN 'string' THEN substring(e->>'quantity' FROM ${QTY_TEXT_FIGURE})::numeric
                                                             END, 0) IS DISTINCT FROM (${itemJson}::jsonb->>'quantity')::numeric
                                                 OR (${itemJson}::jsonb->'change_orders') IS DISTINCT FROM
                                                    (CASE WHEN jsonb_typeof(e->'change_orders') = 'array' THEN e->'change_orders' ELSE '[]'::jsonb END))
                                              THEN jsonb_build_object('pctBasis', jsonb_build_object(
                                                     'quantity', COALESCE(e->'quantity', 'null'::jsonb),
                                                     'change_orders', CASE WHEN jsonb_typeof(e->'change_orders') = 'array'
                                                                           THEN e->'change_orders' ELSE '[]'::jsonb END))
                                              ELSE '{}'::jsonb END
                                 ELSE ${itemJson}::jsonb
                            END
                       ELSE e END
                  ORDER BY el.ord
                )
                FROM jsonb_array_elements(value->'bidItems') WITH ORDINALITY AS el(e, ord)
                CROSS JOIN LATERAL (
                  SELECT EXISTS (
                    SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(e) = 'object' THEN e ELSE '{}'::jsonb END) AS x
                     WHERE x.key = ANY(${[...PRICE_KEYS]}::text[])
                       AND jsonb_typeof(x.value) IN ('number', 'string')
                       AND COALESCE(substring(regexp_replace(x.value #>> '{}', ${PRICE_TEXT_JUNK}, '', 'g')
                                              FROM ${PRICE_TEXT_FIGURE})::numeric, 0) <> 0
                  ) AS priced
                ) AS pr
              )
              ELSE COALESCE(value->'bidItems', '[]'::jsonb) || ${addJson}::jsonb
            END
          ),
          updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')
      WHERE key = ${scopedProjectKey}
        -- Only into a job: not a deleted one (its record is JSON null, which
        -- the jsonb_set above cannot take), and not an archived one, which
        -- stays as it was archived (api/data/[key].js) — a page that read the
        -- job before it was archived changed its bid unseen.
        AND jsonb_typeof(value) = 'object'
        AND value->'archived' IS DISTINCT FROM 'true'::jsonb
        AND updated_at = ${baseVersion}::timestamptz
      RETURNING 1 AS found, (SELECT line FROM was) AS line_before,
                (SELECT e.v FROM jsonb_array_elements(
                                   CASE WHEN jsonb_typeof(value->'bidItems') = 'array' THEN value->'bidItems' ELSE '[]'::jsonb END)
                                   WITH ORDINALITY AS e(v, ord)
                  WHERE e.v->>'id' = ${id}
                  ORDER BY e.ord DESC
                  LIMIT 1) AS line_after,
                CASE WHEN ${keep}::boolean THEN value->'bidItems' END AS bid_after,
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    `;
    // A line that went nowhere: a deleted job, an archived one and one with
    // no record as before, then another version (Conflict), else Refused
    // (api/lib/job-version.js missAnswer).
    if (!result.length) {
      return JV.missAnswer(sql, scopedProjectKey, res, {
        base: baseVersion, key: projectKey, archive: { line: true },
        missing: r => r.status(404).json({ error: 'Project blob not found — create the project first' }),
      });
    }

    // 2. Bump the projects-index _ts so other tabs' 60s poll detects
    //    the change. The client passes its Date.now() so its own poll
    //    sees the same value and skips a redundant loadProjects().
    await sql`
      -- Not a versioned key: the job index, which every daily entry saves.
      UPDATE app_data
      SET value = jsonb_set(
            COALESCE(value, '{"ids": []}'::jsonb),
            '{_ts}',
            to_jsonb(${indexTs}::bigint)
          ),
          updated_at = NOW()
      WHERE key = ${scopedIndexKey}
    `;

    // A line taken out: its Turf mirror row goes too; no code is renamed
    // (steps 4 to 6), and its daily entries and orders keep theirs.
    if (removing) {
      if (projectKey.startsWith('fct_project_')) {
        try {
          await sql`DELETE FROM bid_items WHERE id = ${id} AND company_code = ${companyCode}`;
        } catch (mirrorErr) {
          console.warn(`[bid-items] normalized mirror delete failed for company=${companyCode} project=${projectId} bidItem=${id}: ${mirrorErr.message}`);
        }
      }
      return res.json(Object.assign({ ok: true, removed: true }, JV.wantsVersions(req) ? { version: result[0].version } : {}));
    }

    // 3. Mirror into the normalized bid_items table — turf only.
    //
    //    api/lib/sync-normalized.js routes fct_project_* and fct_projects*
    //    into projects/bid_items and nothing else, so a paving or kiewit
    //    project never gets a projects row. bid_items.project_id is a FK to
    //    projects(id), so mirroring one of their bid items violated the
    //    constraint on every single edit: caught below, logged, and never
    //    reconciled — there is no syncProjects pass for those blobs to fix
    //    it later. The blob is the source of truth the whole app reads, so
    //    skipping the write loses nothing and stops the noise.
    //
    //    If the mirror is ever meant to carry all divisions it needs a
    //    division column first (projects/bid_items have none, unlike
    //    daily_tracking) and syncForKey needs to route the other prefixes.
    const mirrorsToNormalized = projectKey.startsWith('fct_project_');
    // Where the line was kept (step 1), the mirror takes it as stored: its
    // price, read as a whole save's mirror reads one (syncForKey: unit_cost,
    // else unitCost; blank is 0), and on a priced line its codes and unit.
    const lineAfter = result[0] && result[0].line_after;
    const keptAfter = keep && lineAfter && typeof lineAfter === 'object' && !Array.isArray(lineAfter);
    const mirrored = !keep ? item
      : Object.assign(keptAfter ? normalize(lineAfter) : Object.assign({}, item),
        { unit_cost: keptAfter ? (safeFloat(lineAfter.unit_cost ?? lineAfter.unitCost) ?? 0) : 0 });
    if (mirrorsToNormalized) try {
      const mirroredRow = await sql`
        INSERT INTO bid_items (
          id, project_id, company_code, cost_code, sub_code, description,
          quantity, unit, unit_cost, status, start_date, target_date,
          is_complete, change_orders, updated_at
        ) VALUES (
          ${mirrored.id}, ${projectId}, ${companyCode},
          ${mirrored.cost_code}, ${mirrored.sub_code}, ${mirrored.description},
          ${mirrored.quantity}, ${mirrored.unit}, ${mirrored.unit_cost},
          ${mirrored.status}, ${mirrored.start_date}, ${mirrored.target_date},
          ${mirrored.is_complete}, ${JSON.stringify(mirrored.change_orders)}::jsonb, NOW()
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
        -- The key is the line id alone, across companies: another company's
        -- line with this id is never written over (it took these values and
        -- kept its company, so that company's pages showed them). The line
        -- is in this job's record above, which is what this company reads.
        WHERE bid_items.company_code = EXCLUDED.company_code
        RETURNING id
      `;
      // Nothing handed back is the WHERE above refusing it: only logged, so
      // asked of nothing further.
      if (Array.isArray(mirroredRow) && !mirroredRow.length) {
        console.warn(`[bid-items] left bidItem=${item.id} of project=${projectId} out of company=${companyCode}'s mirror: another company's line holds that id`);
      }
    } catch (mirrorErr) {
      // Non-fatal — the blob was updated, and the blob is what the app
      // reads. Log with identifiers so the divergence is traceable; the
      // next full saveProject of this turf project reconciles it through
      // syncProjects.
      console.warn(
        `[bid-items] normalized mirror failed for company=${companyCode} ` +
        `project=${projectId} bidItem=${item.id}: ${mirrorErr.message}`
      );
    }

    // 4. Procurement rows tied to this line keep a copy of its cost and sub
    //    code: it is what they show once the line is gone, and what a later
    //    Procore "Replace all" re-links them by (procurement.js relinkPlan).
    //    A line renamed here ("Perf Drain 15\"" → "Perimeter Drain 15in
    //    Perf") therefore renames that copy in the same request — deleted
    //    rows too, so Send to Procurement can offer one back on the new line.
    //    Left to the Procurement tab, the copy only caught up when someone
    //    opened this job there; a re-import before that left the row "not on
    //    bid" for good, and Send made a second, blank row for the material.
    //    A code blanked half way through a rename is not copied over.
    //    Only the rows of the job whose bid was just written: the job is read
    //    off projectKey (the blob changed above), never off projectId, which
    //    nothing ties to it — a request naming another job there would
    //    rewrite that job's rows while its own bid stayed as it was.
    //    Non-fatal, like the mirror: the bid edit has landed either way.
    //
    //    A row's attached files are filed in the Job Document Vault under its
    //    cost code as well as where they were put (api/lib/procurement-docs.js),
    //    so a cost code renamed here moves them to the new code's folder. The
    //    statement hands back, for each row it changed, the code it stored
    //    before and whether anything is attached, so that costs nothing extra
    //    unless a row with files really changed code. This is the one place
    //    that can do it: once the copy is rewritten here, the Procurement tab
    //    sees nothing to bring up to date and never writes the code itself.
    let changed = [];
    const keyProjectId = projectKey.replace(/^fct_(?:paving_|kiewit_|mansio_)?project_/, '');
    // As Procurement stores text: one line, trimmed.
    const oneLine = v => String(v || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    const cc = oneLine(item.cost_code), sc = oneLine(item.sub_code);
    // Whoever renamed the line changed these rows: the Procurement sheet says
    // so ("Changed by …") rather than naming the row's last editor.
    const who = String(payload.name || payload.username || '').slice(0, 120) || null;
    try {
      changed = await sql`
        WITH was AS (
          SELECT id, cost_code
            FROM procurement_items
           WHERE company_code = ${companyCode} AND division = ${division}
             AND project_id = ${keyProjectId} AND bid_item_id = ${item.id}
             AND ((${cc}::text <> '' AND cost_code <> ${cc}::text) OR (${sc}::text <> '' AND sub_code <> ${sc}::text))
        )
        UPDATE procurement_items p
           SET cost_code  = CASE WHEN ${cc}::text <> '' THEN ${cc}::text ELSE p.cost_code END,
               sub_code   = CASE WHEN ${sc}::text <> '' THEN ${sc}::text ELSE p.sub_code  END,
               version    = p.version + 1,
               updated_at = NOW(),
               updated_by = ${who}
          FROM was
         WHERE p.id = was.id
           -- The same test again on the row being written, not only the
           -- snapshot above, so a row re-tied or re-coded by a save that
           -- landed in between is judged as it is now.
           AND p.bid_item_id = ${item.id}
           AND ((${cc}::text <> '' AND p.cost_code <> ${cc}::text) OR (${sc}::text <> '' AND p.sub_code <> ${sc}::text))
        RETURNING p.id, p.project_id, was.cost_code AS was_code,
                  EXISTS (SELECT 1 FROM document_links l
                           WHERE l.company_code = p.company_code AND l.link_type = 'procurement'
                             AND l.target_id = p.id) AS has_files
      `;
    } catch (procErr) {
      console.warn(
        `[bid-items] procurement code copy failed for company=${companyCode} ` +
        `project=${projectKey} bidItem=${item.id}: ${procErr.message}`
      );
    }

    // 5. The files of the rows just renamed follow the new cost code: from the
    //    code a row stored before to its live code now — the bid line's, read
    //    from the blob written in step 1 — compared ignoring case and the
    //    spaces around it, the same rule api/procurement.js re-files by. A
    //    sub code rename, or a row with nothing attached, stops here.
    //    refileProcurementDocs never throws; the guard is for the read.
    const withFiles = (Array.isArray(changed) ? changed : [])
      .filter(r => r && r.has_files && procDocs.codeKey(r.was_code) !== procDocs.codeKey(cc));
    if (withFiles.length) {
      try {
        const live = await procDocs.liveCostCodes(sql, { companyCode, division, rowIds: withFiles.map(r => r.id) });
        const changes = [];
        for (const r of withFiles) {
          const now = live.get(r.id);
          if (!now || procDocs.codeKey(r.was_code) === procDocs.codeKey(now.code)) continue;
          changes.push({ rowId: r.id, projectId: r.project_id, fromCode: r.was_code == null ? '' : String(r.was_code), toCode: now.rawCode });
        }
        if (changes.length) {
          await procDocs.refileProcurementDocs(sql, {
            companyCode, division, changes,
            username: payload.username || null, userId: payload.userId || null,
          });
        }
      } catch (refileErr) {
        console.warn(
          `[bid-items] re-filing attachments after a cost code rename failed for company=${companyCode} ` +
          `project=${projectKey} bidItem=${item.id}: ${refileErr.message}`
        );
      }
    }

    // 6. The job's purchase orders keep a copy of the codes they were raised
    //    under, and Procurement matches a row to its order by them. A code
    //    renamed here (a sub code goes through this save alone) is carried to
    //    the job's orders still on the old one, read off the line as the blob
    //    held it before step 1 — not off the rows' copy, which an open
    //    Procurement sheet may already have brought up to date. Left on the
    //    old codes, an order read as none: the row Not Ordered and Late, and
    //    Create PO raising a second order (api/lib/bid-po-codes.js). Same job
    //    and division as step 4. Non-fatal, like steps 3-5.
    //    An edit that renamed nothing (a quantity, a date) reads nothing more;
    //    a rename reads the bid as stored now, since an order on codes another
    //    line still has is that line's and stays.
    const lineBefore = result[0] && result[0].line_before;
    if (lineBefore && typeof lineBefore === 'object' && poCodes.bidCodeRenames([lineBefore], [item]).length) {
      try {
        const now = await sql`SELECT value->'bidItems' AS bid FROM app_data WHERE key = ${scopedProjectKey}`;
        await poCodes.carryBidCodeRenames(sql, {
          companyCode, division, projectId: keyProjectId, before: [lineBefore], after: now.length ? now[0].bid : null,
        });
      } catch (poErr) {
        console.warn(
          `[bid-items] renaming purchase-order codes failed for company=${companyCode} ` +
          `project=${projectKey} bidItem=${item.id}: ${poErr.message}`
        );
      }
    }

    // Where the price was kept, the answer says so, and whether the line as
    // stored has a price (`priced`, the marker a line is read with below
    // level 3), never the price itself: a page that draws no job money is
    // not sent it. A page that took the price keys from the answer (`prices`)
    // finds none, and keeps the line as it read it. And what each line of the
    // bid now weighs in percent complete (`weights`, by line id, as the job is
    // read below level 3): the page that saved a quantity or a change order
    // reads its own change without reading the job again.
    // And, asked with versions=1, the version a line on a version wrote.
    const versionWritten = JV.wantsVersions(req) ? { version: result[0].version } : {};
    if (keep) {
      const bidAfter = result[0] && Array.isArray(result[0].bid_after) ? result[0].bid_after : [];
      return res.json(Object.assign({ ok: true, pricesKept: true, priced: hasPrice(lineAfter), weights: bidWeightsById(bidAfter) }, versionWritten));
    }
    return res.json(Object.assign({ ok: true }, versionWritten));
  } catch (err) {
    console.error('[bid-items]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};
