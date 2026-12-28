'use strict';
/**
 * Phone days counted more than once: a review list for level 3 and admin,
 * each day fixed by a person, one at a time, with a confirm.
 *
 * Until the fix of 2026-12-28 (api/lib/qty-once.js) the phone Daily Entry
 * form put a code block's Quantity on every ticked crew member's row, so a
 * crew of 3 putting down 100 SY was stored as 300, and every figure read off
 * the rows (Running Qty, % complete, unit cost, MU / labor hour, pace, the
 * projections) was wrong. Days stored before the fix are never rewritten on
 * their own (the owner's call): this lists them, and a person fixes each one.
 *
 *   GET  ?division=&qtyReview=1[&first=<job id>]          list
 *   POST ?division=&action=qty-fix  { rid, rows, keep }   fix
 *   POST ?division=&action=qty-undo { rid, of }           undo
 *
 * Who: level 3 and admin IN THAT DIVISION (mayPriceBid: the level the
 * division gives the login, not the account's role), in the four job
 * divisions. Anyone else is answered 403, nothing read.
 *
 * A day listed ("a group"): two or more rows of one job, one date, one cost
 * code and sub code (as the pages match codes: _codeKey), holding the same
 * quantity, not 0, each another crew member's; rows of one phone submit: row
 * ids minted by the form's uid() within 100 ms of the submit's first
 * (qty-once's HOLD_MS: the old form mints a submit's ids in one loop, a few
 * ms apart, so another crew's save a moment later is never taken for the
 * same submit; not created_at, which a row the write-ahead log sent again
 * later does not share); plain labour rows (an employee; nothing of a
 * material, an order or a timesheet; no crew size). Each code block of the
 * submit keeps its rows by place, those set to 0 included: a crew member's
 * first row on the code is the first block's, the second the second's (two
 * blocks on one code). Within a block, the rows that still hold one quantity
 * are the group: 100 / 100 / 0 (an old tab's own edit put the copy back) is
 * listed with the two rows that hold it, 100 / 100 / 40 (one row corrected
 * by hand) with the two 100s, and a block fixed already never joins another.
 * The Daily Tracking grid, a copied row, the CSV import and the ticket and
 * inventory rows mint numeric ids; payroll's rows carry their timesheet
 * entry: none of them is ever listed.
 *
 * Fixing a day keeps the quantity on its first row, the row the form put
 * first (qty-once's mintedBefore: the earliest minted, then the crew member
 * first A to Z, as the form made the rows), and sets the others to 0. Only
 * where every row still holds what the list showed (its version, as each
 * row's last write stamped it): one statement locks the rows, checks them
 * all, keeps the receipt and writes the 0s, so either every row is changed
 * or none is. The 0s are stamped as a field edit stamps them (a time later
 * than the row's last), which is what the live rows feed reads, so every
 * open job page takes them without a reload. The receipt (record_tombstones,
 * kind daily_req, as daily-row-ops.js keeps a field edit's, a delete's and
 * its Undo's) says who fixed which rows and what each held; the same request
 * sent again is answered from it, nothing done twice.
 *
 * Undo, for 24 hours, by whoever fixed it (that login and account), as a
 * delete's Undo is: the quantities back on each row, only where none of the
 * day's rows was changed since the fix.
 *
 * A lasting record of each fix (record_tombstones, kind qty_fix_log, never
 * swept, unlike the 48-hour receipts): who confirmed it, the job, day and
 * codes, the row kept and what each zeroed row held, written in the same
 * statement as the 0s; an Undo adds who undid it and when.
 *
 * The list sends no money: each row's employee, hours and quantity, and the
 * job's Running Qty for the code as stored and as it would be counted once.
 * Jobs no longer on the job list, or archived, are left out (their rows are
 * not edited from the pages either).
 */

const { mayPriceBid, PO_JOB_DIVISIONS } = require('./auth');
const { PROJECT_KEY_PREFIX } = require('./procurement-docs');
const { isVersion } = require('./job-version');
const { noStore } = require('./money-redact');
const qtyOnce = require('./qty-once');
const rowOps = require('./daily-row-ops');

const R = rowOps.receipts;
/**
 * One submit's ids lie this close (qty-once's HOLD_MS). The old form mints a
 * submit's ids in one loop with no wait between them; two crews' saves a
 * moment apart (300 ms, the fixed form or the old) are two submits, and
 * neither crew's quantity is ever set to 0 for the other's.
 */
const SAME_SUBMIT_MS = qtyOnce.HOLD_MS;
/** The lasting record of a fix (record_tombstones; no sweep takes it). */
const LOG_KIND = 'qty_fix_log';
/** Days answered at most; the rest are counted ("N more"). */
const GROUP_CAP = 100;
/** Rows read at most for the list (the division's phone rows with a quantity shared on a day). */
const CANDIDATE_CAP = 20000;
/** Rows a fix names at most (a crew of 60). */
const MAX_ROWS = 60;
/** This login's own fixes the list offers to undo. */
const UNDO_CAP = 20;
const OP_FIX = 'qty-fix';
const OP_UNDO = 'qty-undo';
// uid() ids (api/lib/qty-once.js UID_RE), in SQL.
const UID_SQL = '^[a-z][0-9a-z]{7}[0-9a-z]{4,}$';
const VERSION_FMT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

const WORDS = {
  level: 'The phone days list is for level 3 and admin in this division.',
  notJob: 'Not a job division',
  rows: 'rows must name the day\'s rows as the list showed them: 2 to 60, each { id, version }.',
  keep: 'keep must be the id of the row the list keeps the quantity on.',
  of: 'of must be the rid of the fix to undo.',
  stale: 'This day changed since the list was drawn, so nothing was changed. Open the list again to see it as it is now.',
  gone: 'A row of this day was deleted since the list was drawn, so nothing was changed.',
  notCopied: 'This day no longer looks copied, so nothing was changed.',
  archived: 'This job is archived. Restore it on the job page to fix its days.',
  noJob: 'This job is no longer on the job list.',
  notYours: 'Only whoever fixed this day can undo it here, within 24 hours of the fix.',
  tooOld: 'That fix was more than 24 hours ago, so it can no longer be undone here.',
  changedSince: 'A row of this day was changed since the fix, so it cannot be undone here. Nothing was changed.',
  alreadyUndone: 'This fix was already undone. Nothing was changed.',
  unavailable: 'The server could not make this change, so nothing was changed. Try again in a moment.',
};

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => (v == null ? '' : String(v)).trim();
const num = v => { const f = parseFloat(v); return Number.isFinite(f) ? f : 0; };
/** As NUMERIC(14,4) holds it. */
const q4 = v => Math.round(num(v) * 10000) / 10000;

/**
 * A code as the pages compare codes (_codeKey in every job page): case,
 * spaces, zero-width characters, which dash and which quotes don't make two
 * codes different.
 */
function codeKey(s) {
  if (s == null || s === '') return '';
  return String(s)
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * The checks every path here makes first: a division in the query, a job
 * division, level 3 or admin there. True when the request may go on, else
 * answered.
 */
function gate(ctx) {
  const { res, payload, division } = ctx;
  const bad = R.queryDivisionProblem(ctx);
  if (bad) { res.status(400).json({ error: bad }); return false; }
  if (!PO_JOB_DIVISIONS.includes(division)) { res.status(400).json({ error: WORDS.notJob }); return false; }
  if (!mayPriceBid(payload, division)) { res.status(403).json({ error: WORDS.level }); return false; }
  return true;
}

/**
 * The division's phone rows (of one job, and one day, where named) on the
 * days where two or more of them share a quantity that is not 0: plain
 * labour rows with a uid() id, those set to 0 included (each row keeps its
 * place in its submit's block: groupsOf). Answers { rows, partial }; partial:
 * more than CANDIDATE_CAP, the rest not read, and the day the cut fell in
 * left out whole (listed with some of its rows, it could not be fixed).
 */
async function candidates(sql, { companyCode, division, projectId, date }) {
  const pid = projectId != null && projectId !== '' ? String(projectId) : null;
  const day = date ? String(date).slice(0, 10) : null;
  const found = await sql`
    WITH base AS (
      SELECT d.row_id, d.project_id, d.date, d.employee, d.cost_code, d.sub_code, d.labor_hours, d.quantity, d.updated_at
      FROM daily_tracking d
      WHERE d.company_code = ${companyCode} AND d.division = ${division}
        AND (${pid}::text IS NULL OR d.project_id = ${pid}::text)
        AND (${day}::date IS NULL OR d.date = ${day}::date)
        AND d.timesheet_entry_id IS NULL
        AND COALESCE(TRIM(d.employee), '') <> ''
        AND d.row_id ~ ${UID_SQL}
        AND COALESCE(TRIM(d.material), '') = '' AND COALESCE(TRIM(d.supplier), '') = ''
        AND COALESCE(TRIM(d.po_num), '') = ''
        AND d.units_purchased = 0 AND d.unit_cost = 0 AND d.material_cost = 0
        AND COALESCE(d.num_laborers, 0) = 0
    ), days AS (
      SELECT DISTINCT project_id, date FROM base WHERE quantity <> 0
      GROUP BY project_id, date, quantity HAVING count(*) >= 2
    )
    SELECT b.row_id, b.project_id, b.date::text AS date, b.employee, b.cost_code, b.sub_code,
           b.labor_hours::text AS labor_hours, b.quantity::text AS quantity,
           to_char(b.updated_at AT TIME ZONE 'UTC', ${VERSION_FMT}) AS version
    FROM base b JOIN days s ON s.project_id = b.project_id AND s.date = b.date
    ORDER BY b.project_id, b.date, b.row_id
    LIMIT ${CANDIDATE_CAP + 1}
  `;
  const partial = found.length > CANDIDATE_CAP;
  let rows = found;
  if (partial) {
    // The cut can fall inside a day (rows by job, date, id): that day waits
    // for a list read once others are fixed.
    const dayOf = r => `${r.project_id}\u0001${r.date}`;
    const cut = dayOf(found[CANDIDATE_CAP]);
    rows = found.slice(0, CANDIDATE_CAP).filter(r => dayOf(r) !== cut);
  }
  return { rows: rows.filter(r => qtyOnce.uidTime(String(r.row_id)) != null), partial };
}

/**
 * The form's order: earliest minted first, then the crew A to Z, then the id
 * (qty-once's mintedBefore, so the row that keeps the quantity is the one
 * A's rule keeps). A crew member's two rows minted in the same ms (two blocks
 * on one code) go by their hours, so each block's rows stay together where
 * the blocks' hours differ (the ids' random digits say nothing of order).
 */
function byForm(a, b) {
  if (a.t !== b.t) return a.t - b.t;
  const byName = text(a.employee).localeCompare(text(b.employee));
  if (byName !== 0) return byName;
  const byHours = num(a.labor_hours) - num(b.labor_hours);
  if (byHours !== 0) return byHours;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The groups among candidate rows: each an array of rows in the order the
 * form made them, the first the one that keeps the quantity.
 */
function groupsOf(rows) {
  const buckets = new Map();
  for (const r of rows) {
    const t = qtyOnce.uidTime(String(r.row_id));
    if (t == null) continue;
    const k = [String(r.project_id), String(r.date).slice(0, 10), codeKey(r.cost_code), codeKey(r.sub_code)].join('\u0001');
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(Object.assign({}, r, { id: String(r.row_id), t }));
  }
  const out = [];
  for (const list of buckets.values()) {
    list.sort(byForm);
    // One submit's rows: minted within HOLD_MS of its first.
    let i = 0;
    while (i < list.length) {
      let j = i;
      while (j < list.length && list[j].t - list[i].t <= SAME_SUBMIT_MS) j++;
      const submit = list.slice(i, j);
      i = j;
      // Its code blocks by place, rows set to 0 included: a crew member's
      // first row on the code is the first block's, the second the second
      // block's (two blocks on one code), so a block fixed already keeps its
      // rows and never lends one to the next.
      const blocks = [], seen = new Map();
      submit.forEach(r => {
        const who = text(r.employee);
        const n = seen.get(who) || 0;
        seen.set(who, n + 1);
        (blocks[n] = blocks[n] || []).push(r);
      });
      // Within a block, the rows that still hold one quantity (not 0): a
      // row set to 0, or corrected by hand to another figure, is left out.
      blocks.forEach(block => {
        const byQty = new Map();
        block.forEach(r => {
          const qv = q4(r.quantity);
          if (qv === 0) return;
          if (!byQty.has(qv)) byQty.set(qv, []);
          byQty.get(qv).push(r);
        });
        byQty.forEach(g => { if (g.length >= 2) out.push(g); });
      });
    }
  }
  return out;
}

/** The job records of these jobs: Map id → { name, number, archived, bid }. */
async function jobsOf(sql, companyCode, division, ids) {
  const prefix = PROJECT_KEY_PREFIX[division];
  const want = [...new Set(ids.map(String))];
  if (!prefix || !want.length) return new Map();
  const keys = want.map(id => `${companyCode}:${prefix}${id}`);
  const found = await sql`
    SELECT key, value->>'project-name' AS name, value->>'job-number' AS number,
           (value->'archived') = 'true'::jsonb AS archived,
           CASE WHEN jsonb_typeof(value->'bidItems') = 'array' THEN value->'bidItems' ELSE '[]'::jsonb END AS bid
    FROM app_data WHERE key = ANY(${keys}) AND jsonb_typeof(value) = 'object'
  `;
  const head = `${companyCode}:${prefix}`;
  return new Map(found.map(j => [String(j.key).slice(head.length),
    { name: text(j.name), number: text(j.number), archived: j.archived === true, bid: Array.isArray(j.bid) ? j.bid : [] }]));
}

/** The unit of the job's bid line for these codes, or ''. */
function unitOf(job, cc, sc) {
  const ck = codeKey(cc), sk = codeKey(sc);
  const line = (job && job.bid || []).find(b => b && codeKey(b.cost_code) === ck && codeKey(b.sub_code) === sk);
  return line ? text(line.unit) : '';
}

/** Each job's quantity by its codes (as the pages match them): Map `${pid}\u0001${ck}\u0001${sk}` → total. */
async function runningOf(sql, companyCode, division, ids) {
  const want = [...new Set(ids.map(String))];
  if (!want.length) return new Map();
  const found = await sql`
    SELECT project_id, cost_code, sub_code, sum(quantity)::text AS qty
    FROM daily_tracking
    WHERE company_code = ${companyCode} AND division = ${division} AND project_id = ANY(${want})
    GROUP BY project_id, cost_code, sub_code
  `;
  const out = new Map();
  found.forEach(r => {
    const k = [String(r.project_id), codeKey(r.cost_code), codeKey(r.sub_code)].join('\u0001');
    out.set(k, q4((out.get(k) || 0) + num(r.qty)));
  });
  return out;
}
const runKey = (pid, cc, sc) => [String(pid), codeKey(cc), codeKey(sc)].join('\u0001');

/** A group as the list sends it (no money). */
function groupShown(g, job, unit) {
  const first = g[0];
  return {
    key: first.id,
    projectId: String(first.project_id),
    job: { name: job.name, number: job.number },
    date: String(first.date).slice(0, 10),
    costCode: text(first.cost_code),
    subCode: text(first.sub_code),
    unit,
    quantity: q4(first.quantity),
    keep: first.id,
    rows: g.map(r => ({ id: r.id, version: r.version, employee: text(r.employee), hours: q4(r.labor_hours), quantity: q4(r.quantity) })),
  };
}

// ── The list ────────────────────────────────────────────────────────────────

async function list(ctx) {
  const { res, sql, division, companyCode } = ctx;
  if (!gate(ctx)) return undefined;
  noStore(res);
  const { rows, partial } = await candidates(sql, { companyCode, division });
  const groups = groupsOf(rows);
  const jobs = await jobsOf(sql, companyCode, division, groups.map(g => g[0].project_id));
  const open = groups.filter(g => { const j = jobs.get(String(g[0].project_id)); return j && !j.archived; });
  const running = await runningOf(sql, companyCode, division, open.map(g => g[0].project_id));
  // What every listed day of a job's code takes off its Running Qty.
  const off = new Map();
  open.forEach(g => {
    const k = runKey(g[0].project_id, g[0].cost_code, g[0].sub_code);
    off.set(k, q4((off.get(k) || 0) + (g.length - 1) * q4(g[0].quantity)));
  });
  const shown = open.map(g => {
    const job = jobs.get(String(g[0].project_id));
    const k = runKey(g[0].project_id, g[0].cost_code, g[0].sub_code);
    const stored = running.has(k) ? running.get(k) : 0;
    return Object.assign(groupShown(g, job, unitOf(job, g[0].cost_code, g[0].sub_code)), {
      runningQty: { stored, afterThis: q4(stored - (g.length - 1) * q4(g[0].quantity)), once: q4(stored - off.get(k)) },
    });
  });
  // By job (the job named in `first`, the one open on the page, ahead of the
  // rest), then the latest day first.
  const firstJob = typeof ctx.req.query.first === 'string' ? ctx.req.query.first : '';
  shown.sort((a, b) => ((b.projectId === firstJob) - (a.projectId === firstJob))
    || (a.job.name || '').localeCompare(b.job.name || '') || a.projectId.localeCompare(b.projectId)
    || b.date.localeCompare(a.date) || a.costCode.localeCompare(b.costCode) || a.subCode.localeCompare(b.subCode)
    || a.key.localeCompare(b.key));
  const undo = await ownFixes(ctx);
  return res.json({
    total: shown.length, groups: shown.slice(0, GROUP_CAP), more: Math.max(0, shown.length - GROUP_CAP),
    ...(partial ? { partial: true } : {}), undo,
  });
}

/** This login's fixes of the last 24 hours not undone: what the list offers to undo. */
async function ownFixes(ctx) {
  const { sql, payload, division, companyCode } = ctx;
  const found = await sql`
    SELECT record_id, snapshot,
           to_char((deleted_at + make_interval(hours => ${R.UNDO_HOURS}::int)) AT TIME ZONE 'UTC', ${VERSION_FMT}) AS until
    FROM record_tombstones
    WHERE company_code = ${companyCode} AND kind = ${R.RECEIPT_KIND} AND scope = ${R.receiptScope(division)}
      AND deleted_by = ${R.whoOf(payload)} AND snapshot->>'op' = ${OP_FIX}
      AND COALESCE(snapshot->>'uid', '') = ${String(R.uidOf(payload) || '')}
      AND NOT (snapshot ? 'undone') AND snapshot->'results'->>'status' = 'ok'
      AND deleted_at > NOW() - make_interval(hours => ${R.UNDO_HOURS}::int)
    ORDER BY deleted_at DESC
    LIMIT ${UNDO_CAP}
  `;
  return found.map(r => {
    const s = isObj(r.snapshot) ? r.snapshot : {};
    const day = isObj(s.day) ? s.day : {};
    return {
      rid: String(r.record_id), until: r.until, projectId: text(day.projectId), job: isObj(day.job) ? day.job : { name: '', number: '' },
      date: text(day.date), costCode: text(day.costCode), subCode: text(day.subCode), unit: text(day.unit), quantity: q4(day.quantity),
      keptOn: isObj(s.keep) ? text(s.keep.employee) : '',
      zeroed: (Array.isArray(s.rows) ? s.rows : []).map(x => text(x && x.employee)),
    };
  });
}

// ── The fix ─────────────────────────────────────────────────────────────────

/** The day's rows as stored now, with versions, in the form's order: Map id → row. */
async function readRows(sql, companyCode, division, ids) {
  const found = await sql`
    SELECT d.*, d.date::text AS day, to_char(d.updated_at AT TIME ZONE 'UTC', ${VERSION_FMT}) AS version
    FROM daily_tracking d
    WHERE d.company_code = ${companyCode} AND d.division = ${division} AND d.row_id = ANY(${ids})
  `;
  // The date as text (the driver reads a DATE column as a Date at midnight
  // where it runs, which is not the day everywhere).
  return new Map(found.map(r => [String(r.row_id), Object.assign(r, { date: r.day })]));
}

/** The rows of a day, shown as the GET shows them to this level (L3 and admin: whole), for the page's merge. */
async function rowsShown(ctx, ids) {
  const { sql, division, companyCode, kit } = ctx;
  const now = await readRows(sql, companyCode, division, ids);
  return ids.filter(id => now.has(id)).map(id => Object.assign(kit.dbRowToFrontend(now.get(id)), { version: now.get(id).version }));
}

/** The job's Running Qty for the codes, as stored now. */
async function runningNow(sql, companyCode, division, pid, cc, sc) {
  const m = await runningOf(sql, companyCode, division, [pid]);
  return m.get(runKey(pid, cc, sc)) || 0;
}

/** 409 for a day that is not as the list showed it: deleted, changed, or no longer copied. */
async function staleAnswer(ctx, ids) {
  const { res, sql, division, companyCode } = ctx;
  const now = await readRows(sql, companyCode, division, ids);
  return res.status(409).json({ error: 'Conflict', status: 'stale', detail: ids.some(id => !now.has(id)) ? WORDS.gone : WORDS.stale });
}

async function fix(ctx) {
  const { req, res, sql, payload, division, companyCode } = ctx;
  if (!gate(ctx)) return undefined;
  const body = isObj(req.body) ? req.body : {};
  const rid = body.rid;
  const ridBad = R.ridProblem(req, rid);
  if (ridBad) return res.status(400).json({ error: 'Invalid', detail: ridBad });
  const sent = Array.isArray(body.rows) ? body.rows : null;
  if (!sent || sent.length < 2 || sent.length > MAX_ROWS
      || !sent.every(r => isObj(r) && typeof r.id === 'string' && r.id !== '' && r.id.length <= 200 && isVersion(r.version))
      || new Set(sent.map(r => r.id)).size !== sent.length) {
    return res.status(400).json({ error: 'Invalid', detail: WORDS.rows });
  }
  const ids = sent.map(r => r.id);
  if (typeof body.keep !== 'string' || !ids.includes(body.keep)) return res.status(400).json({ error: 'Invalid', detail: WORDS.keep });
  const keep = body.keep;
  const print = R.printOf({ op: OP_FIX, rows: sent.map(r => [r.id, r.version]).sort(), keep });
  const answerOf = async r => Object.assign({ ok: true }, r, { rows: await rowsShown(ctx, Array.isArray(r.ids) ? r.ids : []) });

  const earlier = await R.readReceipt(sql, companyCode, division, rid);
  if (earlier) return R.replay(ctx, earlier, print, answerOf);

  // As the list showed it: every row there, at the version it was read at.
  const now = await readRows(sql, companyCode, division, ids);
  if (ids.some(id => !now.has(id) || now.get(id).version !== sent.find(r => r.id === id).version)) return staleAnswer(ctx, ids);
  const first = now.get(keep);
  // And still one copied day, exactly these rows, keeping the quantity on
  // the row the list said: the day as it is now, read again whole.
  const day = await candidates(sql, { companyCode, division, projectId: first.project_id, date: first.date });
  const group = groupsOf(day.rows).find(g => g.some(r => r.id === keep));
  if (!group) return res.status(409).json({ error: 'Conflict', status: 'stale', detail: WORDS.notCopied });
  if (group.length !== ids.length || !group.every(r => ids.includes(r.id)) || group[0].id !== keep) {
    return res.status(409).json({ error: 'Conflict', status: 'stale', detail: WORDS.stale });
  }
  const job = await R.jobState(sql, companyCode, division, first.project_id);
  if (job !== 'ok') return res.status(409).json(R.refused(job === 'archived' ? WORDS.archived : WORDS.noJob));
  const jobRec = (await jobsOf(sql, companyCode, division, [first.project_id])).get(String(first.project_id)) || { name: '', number: '', bid: [] };

  const qty = q4(first.quantity);
  const zero = group.slice(1).map(r => r.id);
  const who = R.whoOf(payload);
  const dayInfo = {
    projectId: String(first.project_id), job: { name: jobRec.name, number: jobRec.number }, date: String(first.date).slice(0, 10),
    costCode: text(first.cost_code), subCode: text(first.sub_code), unit: unitOf(jobRec, first.cost_code, first.sub_code), quantity: qty,
  };
  const results = { status: 'ok', ids: group.map(r => r.id), keptOn: keep, zeroed: zero };
  const what = {
    day: dayInfo,
    keep: { id: keep, employee: text(first.employee), version: first.version, quantity: qty },
    rows: group.slice(1).map(r => ({ id: r.id, employee: text(r.employee), before: q4(r.quantity) })),
  };
  const receipt = JSON.stringify(Object.assign({ op: OP_FIX, print, uid: R.uidOf(payload) }, what, { results }));
  // The lasting record: who confirmed it and what changed (no print, no answer).
  const record = JSON.stringify(Object.assign({ op: OP_FIX, uid: R.uidOf(payload) }, what));
  const want = JSON.stringify(sent.map(r => ({ id: r.id, version: r.version })));

  if (typeof rowOps.hooks._beforeWrite === 'function') {
    await rowOps.hooks._beforeWrite({ op: OP_FIX, ids, companyCode, division });
  }
  let wrote;
  try {
    wrote = await sql`
      WITH want AS (
        SELECT w.id, w.version FROM jsonb_to_recordset(${want}::jsonb) AS w(id text, version text)
      ), cur AS (
        SELECT d.row_id, d.updated_at FROM daily_tracking d JOIN want w ON w.id = d.row_id
        WHERE d.company_code = ${companyCode} AND d.division = ${division}
          AND to_char(d.updated_at AT TIME ZONE 'UTC', ${VERSION_FMT}) = w.version
          AND d.timesheet_entry_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                          WHERE t.company_code = d.company_code AND t.kind = 'daily_row'
                            AND t.scope = d.division AND t.record_id = d.row_id)
        FOR UPDATE OF d
      ), stamp AS (
        SELECT GREATEST(clock_timestamp(), (SELECT max(updated_at) FROM cur) + interval '1 microsecond') AS at,
               (SELECT count(*) FROM cur) = ${ids.length}::int AS whole
      ), r AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
        SELECT ${companyCode}::text, ${R.RECEIPT_KIND}::text, ${R.receiptScope(division)}::text, ${rid}::text, ${division}::text,
               'applied', ${receipt}::jsonb || jsonb_build_object('at', to_char(stamp.at AT TIME ZONE 'UTC', ${VERSION_FMT})),
               ${who}::text, ${R.viaOf(rid)}::text
        FROM stamp WHERE stamp.whole
        ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
        RETURNING record_id
      ), lg AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
        SELECT ${companyCode}::text, ${LOG_KIND}::text, ${R.receiptScope(division)}::text, ${rid}::text, ${division}::text,
               'fixed', ${record}::jsonb || jsonb_build_object('at', to_char(stamp.at AT TIME ZONE 'UTC', ${VERSION_FMT})),
               ${who}::text, ${R.viaOf(rid)}::text
        FROM stamp WHERE EXISTS (SELECT 1 FROM r)
        ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
        RETURNING record_id
      ), u AS (
        UPDATE daily_tracking SET quantity = 0, updated_at = (SELECT at FROM stamp)
        WHERE daily_tracking.company_code = ${companyCode} AND daily_tracking.division = ${division}
          AND daily_tracking.row_id = ANY(${zero}) AND daily_tracking.row_id IN (SELECT row_id FROM cur)
          AND EXISTS (SELECT 1 FROM r)
        RETURNING daily_tracking.row_id
      )
      SELECT (SELECT count(*) FROM r)::int AS receipt_n, (SELECT whole FROM stamp) AS whole,
             (SELECT count(*) FROM u)::int AS zeroed_n, (SELECT count(*) FROM lg)::int AS logged_n
    `;
  } catch (err) {
    console.error('[qty-review] a fix refused, nothing changed:', err.message);
    return res.status(503).json({ error: 'Unavailable', detail: WORDS.unavailable });
  }
  const out = wrote[0] || {};
  if (!out.receipt_n) {
    // The same request sent twice at once, the other first: its answer.
    const theirs = await R.readReceipt(sql, companyCode, division, rid);
    if (theirs) return R.replay(ctx, theirs, print, answerOf);
    return staleAnswer(ctx, ids);
  }
  console.warn(`[qty-review] a phone day fixed on job ${dayInfo.projectId} (${dayInfo.date}): its quantity kept on row ${keep}, set to 0 on ${zero.length} other row(s) (${zero.join(', ')}); receipt ${rid}`);
  // Stored, the receipt in: whatever fails from here is said in the log, and
  // the answer still says what was done (the page then reads the rows feed).
  return res.json(await afterWrite(ctx, 'fix', results, {
    rid, sweep: zero, ids: results.ids,
    running: async () => {
      const after = await runningNow(sql, companyCode, division, dayInfo.projectId, first.cost_code, first.sub_code);
      return { before: q4(after + zero.length * qty), after };
    },
  }));
}

/**
 * What a fix or an Undo does once it is stored: a delete landing as it wrote
 * goes again (as after every field edit), the job's Running Qty read, the
 * receipt settled, the day's rows read for the page's merge. A failure in any
 * of these is logged and left out of the answer, never answered as an error:
 * the change is stored, and the same request sent again is answered from its
 * receipt.
 */
async function afterWrite(ctx, what, results, { rid, sweep, ids, running }) {
  const { sql, division, companyCode, kit } = ctx;
  const step = async (name, fn) => {
    try { return await fn(); }
    catch (err) { console.error(`[qty-review] the ${what} is stored; ${name} failed:`, err && err.message); return undefined; }
  };
  await step('the deleted rows\' sweep', () => kit.sweepRemoved(sql, companyCode, division, sweep));
  const qty = await step('the Running Qty read', running);
  if (qty) results.runningQty = qty;
  await step('the receipt\'s settle', () => R.settleReceipt(sql, companyCode, division, rid, results));
  const rows = await step('the rows\' read', () => rowsShown(ctx, ids));
  return Object.assign({ ok: true }, results, { rows: Array.isArray(rows) ? rows : [] }, Array.isArray(rows) ? {} : { rowsUnread: true });
}

// ── The Undo ────────────────────────────────────────────────────────────────

async function undo(ctx) {
  const { req, res, sql, payload, division, companyCode } = ctx;
  if (!gate(ctx)) return undefined;
  const body = isObj(req.body) ? req.body : {};
  const rid = body.rid;
  const ridBad = R.ridProblem(req, rid);
  if (ridBad) return res.status(400).json({ error: 'Invalid', detail: ridBad });
  const of = body.of;
  if (typeof of !== 'string' || !R.RID_RE.test(of) || of === rid) return res.status(400).json({ error: 'Invalid', detail: WORDS.of });
  const who = R.whoOf(payload);
  const print = R.printOf({ op: OP_UNDO, of });
  const answerOf = async r => Object.assign({ ok: true }, r, { rows: await rowsShown(ctx, Array.isArray(r.ids) ? r.ids : []) });

  const earlier = await R.readReceipt(sql, companyCode, division, rid);
  if (earlier) return R.replay(ctx, earlier, print, answerOf);

  // The fix being undone: this login's (this account's), under 24 hours old.
  const fixed = await R.readReceipt(sql, companyCode, division, of);
  const snap = fixed && isObj(fixed.snapshot) ? fixed.snapshot : null;
  if (!snap || snap.op !== OP_FIX || fixed.deleted_by !== who || text(snap.uid) !== text(R.uidOf(payload))
      || !isObj(snap.keep) || !Array.isArray(snap.rows) || !isObj(snap.day)) {
    return res.status(409).json(R.refused(WORDS.notYours));
  }
  if (snap.undone) return res.json({ ok: true, status: 'alreadyUndone', detail: WORDS.alreadyUndone });
  if (fixed.fresh !== true) return res.status(409).json(R.refused(WORDS.tooOld));
  const job = await R.jobState(sql, companyCode, division, snap.day.projectId);
  if (job !== 'ok') return res.status(409).json(R.refused(job === 'archived' ? WORDS.archived : WORDS.noJob));

  // Every row of the day as the fix left it: the 0s at the fix's stamp, the
  // kept row as it was.
  const zero = snap.rows.map(x => String(x.id));
  const want = JSON.stringify([{ id: String(snap.keep.id), version: String(snap.keep.version), quantity: q4(snap.keep.quantity), back: q4(snap.keep.quantity) }]
    .concat(snap.rows.map(x => ({ id: String(x.id), version: String(snap.at || ''), quantity: 0, back: q4(x.before) }))));
  const ids = [String(snap.keep.id)].concat(zero);
  const results = { status: 'ok', of, ids, restored: zero };
  const receipt = JSON.stringify({ op: OP_UNDO, print, of, uid: R.uidOf(payload), results });
  if (typeof rowOps.hooks._beforeWrite === 'function') {
    await rowOps.hooks._beforeWrite({ op: OP_UNDO, ids, companyCode, division });
  }
  let wrote;
  try {
    wrote = await sql`
      WITH want AS (
        SELECT w.id, w.version, w.quantity, w.back
        FROM jsonb_to_recordset(${want}::jsonb) AS w(id text, version text, quantity numeric, back numeric)
      ), cur AS (
        SELECT d.row_id, d.updated_at FROM daily_tracking d JOIN want w ON w.id = d.row_id
        WHERE d.company_code = ${companyCode} AND d.division = ${division}
          AND to_char(d.updated_at AT TIME ZONE 'UTC', ${VERSION_FMT}) = w.version
          AND d.quantity = w.quantity
          AND d.timesheet_entry_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM record_tombstones t
                          WHERE t.company_code = d.company_code AND t.kind = 'daily_row'
                            AND t.scope = d.division AND t.record_id = d.row_id)
        FOR UPDATE OF d
      ), stamp AS (
        SELECT GREATEST(clock_timestamp(), (SELECT max(updated_at) FROM cur) + interval '1 microsecond') AS at,
               (SELECT count(*) FROM cur) = ${ids.length}::int AS whole
      ), r AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
        SELECT ${companyCode}::text, ${R.RECEIPT_KIND}::text, ${R.receiptScope(division)}::text, ${rid}::text, ${division}::text,
               'applied', ${receipt}::jsonb, ${who}::text, ${R.viaOf(rid)}::text
        FROM stamp WHERE stamp.whole
        ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
        RETURNING record_id
      ), mark AS (
        UPDATE record_tombstones SET snapshot = snapshot || jsonb_build_object('undone', ${rid}::text)
        WHERE company_code = ${companyCode} AND kind = ${R.RECEIPT_KIND} AND scope = ${R.receiptScope(division)}
          AND record_id = ${of} AND NOT (snapshot ? 'undone') AND EXISTS (SELECT 1 FROM r)
        RETURNING record_id
      ), lm AS (
        UPDATE record_tombstones
           SET snapshot = snapshot || jsonb_build_object('undone', jsonb_build_object(
                 'rid', ${rid}::text, 'by', ${who}::text, 'uid', ${String(R.uidOf(payload) || '')}::text,
                 'at', to_char((SELECT at FROM stamp) AT TIME ZONE 'UTC', ${VERSION_FMT})))
        WHERE company_code = ${companyCode} AND kind = ${LOG_KIND} AND scope = ${R.receiptScope(division)}
          AND record_id = ${of} AND EXISTS (SELECT 1 FROM mark)
        RETURNING record_id
      ), u AS (
        UPDATE daily_tracking d SET quantity = w.back, updated_at = (SELECT at FROM stamp)
        FROM want w
        WHERE d.row_id = w.id AND d.company_code = ${companyCode} AND d.division = ${division}
          AND d.row_id = ANY(${zero}) AND d.row_id IN (SELECT row_id FROM cur)
          AND EXISTS (SELECT 1 FROM mark)
        RETURNING d.row_id
      )
      SELECT (SELECT count(*) FROM r)::int AS receipt_n, (SELECT whole FROM stamp) AS whole,
             (SELECT count(*) FROM mark)::int AS mark_n, (SELECT count(*) FROM u)::int AS restored_n,
             (SELECT count(*) FROM lm)::int AS logged_n
    `;
  } catch (err) {
    console.error('[qty-review] an Undo refused, nothing changed:', err.message);
    return res.status(503).json({ error: 'Unavailable', detail: WORDS.unavailable });
  }
  const out = wrote[0] || {};
  if (out.receipt_n && !out.mark_n) {
    // Undone meanwhile by another request: the receipt this wrote for
    // nothing goes again.
    try {
      await sql`DELETE FROM record_tombstones
                WHERE company_code = ${companyCode} AND kind = ${R.RECEIPT_KIND} AND scope = ${R.receiptScope(division)}
                  AND record_id = ${rid} AND snapshot->>'print' = ${print}`;
    } catch (err) { console.error('[qty-review] could not take back an empty receipt:', err.message); }
    return res.json({ ok: true, status: 'alreadyUndone', detail: WORDS.alreadyUndone });
  }
  if (!out.receipt_n) {
    const theirs = await R.readReceipt(sql, companyCode, division, rid);
    if (theirs) return R.replay(ctx, theirs, print, answerOf);
    const again = await R.readReceipt(sql, companyCode, division, of);
    if (again && isObj(again.snapshot) && again.snapshot.undone) return res.json({ ok: true, status: 'alreadyUndone', detail: WORDS.alreadyUndone });
    return res.status(409).json(R.refused(WORDS.changedSince));
  }
  console.warn(`[qty-review] a phone day's fix undone on job ${snap.day.projectId} (${snap.day.date}): the quantity back on ${zero.length} row(s) (${zero.join(', ')}); receipt ${rid}, of ${of}`);
  return res.json(await afterWrite(ctx, 'Undo', results, {
    rid, sweep: zero, ids,
    running: async () => {
      const after = await runningNow(sql, companyCode, division, snap.day.projectId, snap.day.costCode, snap.day.subCode);
      const back = snap.rows.reduce((t, x) => t + q4(x.before), 0);
      return { before: q4(after - back), after };
    },
  }));
}

/** POST ?action=qty-fix | qty-undo. */
function action(ctx) {
  const a = ctx.req.query.action;
  if (a === OP_FIX) return fix(ctx);
  if (a === OP_UNDO) return undo(ctx);
  return ctx.res.status(400).json({ error: 'Unknown action' });
}

module.exports = { list, fix, undo, action, groupsOf, candidates, codeKey, OP_FIX, OP_UNDO, GROUP_CAP, CANDIDATE_CAP, LOG_KIND, WORDS };
