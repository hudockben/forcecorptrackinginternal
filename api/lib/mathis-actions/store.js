'use strict';
/**
 * The rows behind a change card (PLAN 1.7, 1.15, 1.16): mathis_actions (one
 * per card or open question), mathis_action_items (one per record it
 * changes) and the append-only mathis_action_log.
 *
 *   - One proposal per typed message: turn_id is unique per company and user,
 *     so a re-sent turn (the widget's JSON retry) gets the card it already
 *     made instead of a second one.
 *   - A newer card supersedes an older open card in the same thread that is a
 *     create of the same kind or targets the same record.
 *   - The confirm is ONE statement that checks the company, the user who
 *     asked AND the action's own thread, and flips proposed (or interrupted)
 *     to executing. A double click or a network retry never runs twice.
 *   - Rate limits are counted from the log.
 *   - A row left executing (the function died) is looked at once it is older
 *     than twice the endpoint's maxDuration.
 */

const crypto = require('crypto');

const CARD_TTL_MS  = 30 * 60 * 1000;
const NEEDS_TTL_MS = 30 * 60 * 1000;
const UNDO_MS      = 24 * 60 * 60 * 1000;
// api/ai/mathis-actions.js runs for at most 60 s (vercel.json); a row still
// executing after twice that was left by a function that died.
const STUCK_MS     = 120 * 1000;
// An interrupted create nobody confirmed again or cancelled is cleaned up by
// the sweep after this long: its rows charge the job meanwhile.
const RELEASE_MS   = 60 * 60 * 1000;

// 'releasing': an interrupted card claimed by Cancel or the sweep while the
// cost rows its attempt raised are taken off. No confirm can claim it, so a
// "Confirm again" can never write rows the clean-up is deleting.
// 'partial' (PR 1F): a file card that filed some of its files and not the
// rest; the card lists exactly which are filed where. G6: a card of several
// records some of which could not be put back after one failed; the card
// lists exactly which, and Retry undo (claimRetry) tries them again.
const STATUSES = ['proposed', 'needs', 'answered', 'executing', 'releasing', 'done', 'interrupted', 'stale', 'refused',
  'expired', 'cancelled', 'superseded', 'partial'];
const OPEN = ['proposed', 'needs'];

// Every kind whose confirm raises cost rows under the action's own ids
// (req.mathis.rowSeed): an interrupted one may have left rows behind, which
// Cancel and the sweep take off (PLAN 1.7: "an orphan row charges the job").
const RELEASE_KINDS = ['po.create', 'po.create.from_daily', 'po.restore', 'po.edit', 'po.delivery', 'po.move',
  'po.delivery.delete', 'po.delivery.restore',
  // A card that makes the order (or delivery) and attaches its file: its PO item raises the rows.
  'po.create.files', 'po.delivery.files'];

// The file kinds whose interrupted cards may hold stored bytes no document
// claims yet (PR 1F): Cancel and the sweep drop them (./files.js).
const FILE_RELEASE_KINDS = ['po.attach', 'po.delivery.attach', 'docs.file', 'safety.document.post', 'po.create.files', 'po.delivery.files'];

const LIMITS = {
  // D12: files filed per user, on top of the card limits below.
  filesHour: 100, fileBytesDay: 1024 * 1024 * 1024,
  proposalsHour: 60, proposalsDay: 300,
  confirmsHour: 60,
  deletesHour: 20, deletesDay: 100,
  refusedHour: 20, lockoutMs: 15 * 60 * 1000,
  recordsPerCard: 25,
};

/** 128 random bits, hex: the action id the confirm names. */
function newActionId() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * A new order or delivery id: the page's uid() shape (time in base 36 first,
 * so the page decodes when it was raised, purchase-orders.html _poCreatedMs)
 * with 128 random bits after it instead of Math.random's.
 */
function newRecordId() {
  return Date.now().toString(36) + crypto.randomBytes(16).toString('hex');
}

function isActionId(v) {
  return typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
}

function threadNum(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function rowsOf(r) {
  return Array.isArray(r) ? r : [];
}

async function findByTurn(sql, { companyCode, userId, turnId }) {
  if (!turnId) return null;
  const r = await sql`
    SELECT * FROM mathis_actions
    WHERE company_code = ${companyCode} AND user_id = ${userId} AND turn_id = ${turnId}
    LIMIT 1
  `;
  return rowsOf(r)[0] || null;
}

async function getItems(sql, actionId) {
  const r = await sql`SELECT * FROM mathis_action_items WHERE action_id = ${actionId} ORDER BY seq`;
  return rowsOf(r);
}

async function writeItems(sql, actionId, items) {
  await sql`DELETE FROM mathis_action_items WHERE action_id = ${actionId}`;
  let seq = 0;
  for (const it of (items || [])) {
    seq += 1;
    await sql`
      INSERT INTO mathis_action_items (action_id, seq, kind, division, record_id, base_print, request, before, after, after_print, status)
      VALUES (${actionId}, ${seq}, ${it.kind}, ${it.division}, ${String(it.recordId)}, ${it.basePrint || null},
              ${JSON.stringify(it.request || {})}::jsonb,
              ${it.before == null ? null : JSON.stringify(it.before)}::jsonb,
              ${it.after == null ? null : JSON.stringify(it.after)}::jsonb,
              ${it.afterPrint || null}, ${it.status || 'proposed'})
    `;
  }
}

/**
 * Store a card or an open question for this turn. A turn already holding a
 * card keeps it (returned as { existing }); a turn holding only a question
 * has it replaced by what this run made.
 *   a: { id, companyCode, userId, username, threadId, turnId, sourceText, kind, verb, division,
 *        status, card, ttlMs, undoOf }
 */
async function saveForTurn(sql, a, items) {
  const prior = await findByTurn(sql, a);
  if (prior && prior.status !== 'needs') return { existing: prior, items: await getItems(sql, prior.id) };
  const ttl = a.ttlMs || (a.status === 'needs' ? NEEDS_TTL_MS : CARD_TTL_MS);
  const expires = new Date(Date.now() + ttl).toISOString();
  if (prior) {
    const card = Object.assign({}, a.card, { id: prior.id });
    const r = await sql`
      UPDATE mathis_actions
      SET kind = ${a.kind}, verb = ${a.verb}, division = ${a.division}, status = ${a.status},
          card = ${JSON.stringify(card)}::jsonb, expires_at = ${expires}, source_text = ${a.sourceText}
      WHERE id = ${prior.id} AND status = 'needs'
      RETURNING *
    `;
    const row = rowsOf(r)[0];
    if (!row) {
      const again = await findByTurn(sql, a);
      return { existing: again, items: again ? await getItems(sql, again.id) : [] };
    }
    await writeItems(sql, row.id, items);
    return { row, items: await getItems(sql, row.id) };
  }
  const r = await sql`
    INSERT INTO mathis_actions (id, company_code, user_id, username, thread_id, turn_id, source_text, kind, verb,
                                division, status, card, expires_at, undo_of)
    VALUES (${a.id}, ${a.companyCode}, ${a.userId}, ${a.username}, ${a.threadId}, ${a.turnId || null},
            ${a.sourceText}, ${a.kind}, ${a.verb}, ${a.division}, ${a.status}, ${JSON.stringify(a.card)}::jsonb,
            ${expires}, ${a.undoOf || null})
    ON CONFLICT (company_code, user_id, turn_id) WHERE turn_id IS NOT NULL DO NOTHING
    RETURNING *
  `;
  const row = rowsOf(r)[0];
  if (!row) {
    const again = await findByTurn(sql, a);
    return { existing: again, items: again ? await getItems(sql, again.id) : [] };
  }
  await writeItems(sql, row.id, items);
  return { row, items: await getItems(sql, row.id) };
}

/** The newest open question for this user in this thread, or null. */
async function openNeeds(sql, { companyCode, userId, threadId }) {
  if (!threadId) return null;
  const r = await sql`
    SELECT * FROM mathis_actions
    WHERE company_code = ${companyCode} AND user_id = ${userId} AND thread_id = ${threadId}
      AND status = 'needs' AND expires_at > NOW()
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rowsOf(r)[0] || null;
}

/** Open questions of this thread, answered by the card just made. */
async function closeNeeds(sql, { companyCode, userId, threadId, exceptId }) {
  const r = await sql`
    UPDATE mathis_actions SET status = 'answered', finished_at = NOW()
    WHERE company_code = ${companyCode} AND user_id = ${userId} AND thread_id = ${threadId}
      AND status = 'needs' AND id <> ${exceptId || ''}
    RETURNING id
  `;
  return rowsOf(r).map(x => x.id);
}

/**
 * Older open cards this one replaces: a create of the same kind in the same
 * thread (or of one of `kinds`, a family of creates), or any card targeting
 * the same record.
 */
async function supersede(sql, { companyCode, userId, threadId, kind, kinds, recordId, recordIds, isCreate, exceptId }) {
  // Every record the new card names (G6: a card of several records), or the one.
  const ids = (Array.isArray(recordIds) && recordIds.length ? recordIds : [recordId]).map(x => String(x == null ? '' : x)).filter(Boolean);
  const sameKinds = Array.isArray(kinds) && kinds.length ? kinds.map(String) : [String(kind)];
  const r = await sql`
    UPDATE mathis_actions a SET status = 'superseded', finished_at = NOW()
    WHERE a.company_code = ${companyCode} AND a.user_id = ${userId} AND a.thread_id = ${threadId}
      AND a.status = 'proposed' AND a.id <> ${exceptId}
      AND ((${Boolean(isCreate)} AND a.kind = ANY(${sameKinds}::text[]))
           OR EXISTS (SELECT 1 FROM mathis_action_items i
                      WHERE i.action_id = a.id AND i.record_id = ANY(${ids.length ? ids : ['']}::text[])))
    RETURNING a.id, a.division
  `;
  return rowsOf(r);
}

/**
 * The confirm (PLAN 1.7): one statement, scoped to the company, the user who
 * asked and the action's own thread. Proposed and unexpired, or interrupted
 * (Confirm again), flips to executing. Zero rows: the caller reads the row and
 * answers from its state.
 */
async function claimConfirm(sql, { id, companyCode, userId, threadId }) {
  const r = await sql`
    UPDATE mathis_actions
       SET status = 'executing', confirmed_by = ${userId}, confirmed_at = NOW(), attempts = attempts + 1
     WHERE id = ${id} AND company_code = ${companyCode} AND user_id = ${userId} AND thread_id = ${threadId}
       AND (status = 'interrupted' OR (status = 'proposed' AND expires_at > NOW()))
    RETURNING *
  `;
  return rowsOf(r)[0] || null;
}

/**
 * Claim an interrupted card for its clean-up (Cancel, or the sweep): ONE
 * statement, interrupted to releasing. Only the caller whose claim returns the
 * row releases anything, and claimConfirm never takes a releasing card, so a
 * "Confirm again" and a clean-up can never run over each other: whichever
 * claimed first goes ahead and the other answers from the row's state.
 *   scope   { companyCode, userId, threadId } for a user's Cancel; omitted by
 *           the sweep, which may also take over a releasing row left by a
 *           clean-up that died (older than STUCK_MS).
 * finished_at holds when the clean-up started until the card's final state.
 */
async function claimRelease(sql, { id, companyCode, userId, threadId, sweep }) {
  const r = await sql`
    UPDATE mathis_actions SET status = 'releasing', finished_at = NOW()
     WHERE id = ${id}
       AND (${companyCode || null}::text IS NULL OR company_code = ${companyCode || ''})
       AND (${userId == null ? null : userId}::int IS NULL OR user_id = ${userId == null ? 0 : userId})
       AND (${threadId || null}::bigint IS NULL OR thread_id = ${threadId || 0})
       AND ((status = 'interrupted'
             AND (NOT ${Boolean(sweep)}
                  OR COALESCE(confirmed_at, created_at) < NOW() - (${RELEASE_MS / 1000}::int * INTERVAL '1 second')))
            OR (${Boolean(sweep)} AND status = 'releasing'
                AND COALESCE(finished_at, confirmed_at, created_at) < NOW() - (${STUCK_MS / 1000}::int * INTERVAL '1 second')))
    RETURNING *
  `;
  return rowsOf(r)[0] || null;
}

/**
 * Retry undo (G6): a partial card of several records flips back to executing
 * in ONE statement, in the confirm's scope, so two presses put nothing back
 * twice. confirmed_at restarts the stuck clock (stuckRows).
 */
async function claimRetry(sql, { id, companyCode, userId, threadId }) {
  const r = await sql`
    UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW()
     WHERE id = ${id} AND company_code = ${companyCode} AND user_id = ${userId} AND thread_id = ${threadId}
       AND status = 'partial'
    RETURNING *
  `;
  return rowsOf(r)[0] || null;
}

/** Cancel, in the same scope as the confirm. */
async function claimCancel(sql, { id, companyCode, userId, threadId }) {
  const r = await sql`
    UPDATE mathis_actions SET status = 'cancelled', finished_at = NOW()
     WHERE id = ${id} AND company_code = ${companyCode} AND user_id = ${userId} AND thread_id = ${threadId}
       AND status IN ('proposed', 'needs')
    RETURNING *
  `;
  return rowsOf(r)[0] || null;
}

/** One action of this user's (the thread is checked by the caller). */
async function getAction(sql, { id, companyCode, userId }) {
  if (!isActionId(id)) return null;
  const r = await sql`
    SELECT * FROM mathis_actions WHERE id = ${id} AND company_code = ${companyCode} AND user_id = ${userId} LIMIT 1
  `;
  return rowsOf(r)[0] || null;
}

async function setState(sql, id, { status, card, result, finished, fromStatus }) {
  const r = await sql`
    UPDATE mathis_actions
       SET status = ${status},
           card = COALESCE(${card ? JSON.stringify(card) : null}::jsonb, card),
           result = COALESCE(${result ? JSON.stringify(result) : null}::jsonb, result),
           finished_at = CASE WHEN ${Boolean(finished)} THEN NOW() ELSE finished_at END
     WHERE id = ${id} AND (${fromStatus || null}::text IS NULL OR status = ${fromStatus || ''})
    RETURNING *
  `;
  return rowsOf(r)[0] || null;
}

async function setItem(sql, actionId, seq, { status, after, afterPrint, result }) {
  await sql`
    UPDATE mathis_action_items
       SET status = ${status},
           after = COALESCE(${after == null ? null : JSON.stringify(after)}::jsonb, after),
           after_print = COALESCE(${afterPrint || null}, after_print),
           result = COALESCE(${result == null ? null : JSON.stringify(result)}::jsonb, result)
     WHERE action_id = ${actionId} AND seq = ${seq}
  `;
}

/**
 * Merge into one item's per-file state, result.file (PR 1F). Never replaces:
 * every other key of result, and every key of result.file not in `file`, is
 * kept. `status`, when given, sets the item's status too.
 */
async function patchItem(sql, actionId, seq, { status, file } = {}) {
  await sql`
    UPDATE mathis_action_items
       SET status = COALESCE(${status || null}, status),
           result = COALESCE(result, '{}'::jsonb)
                    || jsonb_build_object('file', COALESCE(result->'file', '{}'::jsonb) || ${JSON.stringify(file || {})}::jsonb)
     WHERE action_id = ${actionId} AND seq = ${seq}
  `;
}

/** D12: files and bytes this user filed through Mathis, counted from the log's 'filed' events. */
async function fileUsage(sql, { companyCode, userId }) {
  const r = await sql`
    SELECT
      COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour') AS files_hour,
      COALESCE(SUM(COALESCE((detail->>'size')::bigint, 0)), 0)       AS bytes_day
    FROM mathis_action_log
    WHERE company_code = ${companyCode} AND user_id = ${userId} AND event = 'filed'
      AND created_at > NOW() - INTERVAL '1 day'
  `;
  const x = rowsOf(r)[0] || {};
  return { filesHour: Number(x.files_hour) || 0, bytesDay: Number(x.bytes_day) || 0 };
}

/** A sentence when filing `files` more files of `bytes` would go over D12, else null. */
function fileLimit(u, files, bytes) {
  if (u.filesHour + (files || 0) > LIMITS.filesHour) return `You have filed a lot of files in the last hour (the limit is ${LIMITS.filesHour}). Try again later.`;
  if (u.bytesDay + (bytes || 0) > LIMITS.fileBytesDay) return 'You have filed a lot of data today (the limit is 1 GB a day). Try again tomorrow.';
  return null;
}

/** Append one event. Never throws: the change it describes has been answered. */
async function log(sql, { companyCode, actionId, seq, event, userId, username, division, detail }) {
  try {
    await sql`
      INSERT INTO mathis_action_log (company_code, action_id, seq, event, user_id, username, division, detail)
      VALUES (${companyCode}, ${actionId}, ${seq == null ? null : seq}, ${event}, ${userId == null ? null : userId},
              ${username || null}, ${division || null}, ${detail == null ? null : JSON.stringify(detail)}::jsonb)
    `;
  } catch (err) {
    console.error('[mathis-actions] log write failed:', err.message);
  }
}

/** Counts for the rate limits (PLAN 1.15), from the log. */
async function usage(sql, { companyCode, userId }) {
  const r = await sql`
    SELECT
      COUNT(*) FILTER (WHERE event = 'proposed' AND created_at > NOW() - INTERVAL '1 hour')  AS proposals_hour,
      COUNT(*) FILTER (WHERE event = 'proposed' AND created_at > NOW() - INTERVAL '1 day')   AS proposals_day,
      COUNT(*) FILTER (WHERE event = 'confirmed' AND created_at > NOW() - INTERVAL '1 hour') AS confirms_hour,
      COUNT(*) FILTER (WHERE event = 'proposed' AND detail->>'danger' = 'true'
                         AND created_at > NOW() - INTERVAL '1 hour')                         AS deletes_hour,
      COUNT(*) FILTER (WHERE event = 'proposed' AND detail->>'danger' = 'true'
                         AND created_at > NOW() - INTERVAL '1 day')                          AS deletes_day,
      COUNT(*) FILTER (WHERE event IN ('refused', 'stale') AND created_at > NOW() - INTERVAL '1 hour') AS refused_hour,
      MAX(created_at) FILTER (WHERE event IN ('refused', 'stale'))                           AS last_refused
    FROM mathis_action_log
    WHERE company_code = ${companyCode} AND user_id = ${userId} AND created_at > NOW() - INTERVAL '1 day'
  `;
  const x = rowsOf(r)[0] || {};
  const n = k => Number(x[k]) || 0;
  return {
    proposalsHour: n('proposals_hour'), proposalsDay: n('proposals_day'), confirmsHour: n('confirms_hour'),
    deletesHour: n('deletes_hour'), deletesDay: n('deletes_day'), refusedHour: n('refused_hour'),
    lastRefused: x.last_refused ? new Date(x.last_refused).getTime() : null,
  };
}

/** A sentence when a proposal would go over a limit, else null. */
function proposalLimit(u, danger) {
  if (u.proposalsHour >= LIMITS.proposalsHour || u.proposalsDay >= LIMITS.proposalsDay) {
    return 'You have asked for a lot of change cards in a short time. Try again later.';
  }
  if (danger && (u.deletesHour >= LIMITS.deletesHour || u.deletesDay >= LIMITS.deletesDay)) {
    return 'You have asked for a lot of deletes in a short time. Try again later.';
  }
  return null;
}

/** A sentence when a confirm would go over a limit, else null. */
function confirmLimit(u, now) {
  if (u.confirmsHour >= LIMITS.confirmsHour) return 'You have confirmed a lot of changes in a short time. Try again later.';
  if (u.refusedHour >= LIMITS.refusedHour && u.lastRefused && (now || Date.now()) - u.lastRefused < LIMITS.lockoutMs) {
    return 'Too many confirms were refused in the last hour. Wait 15 minutes and try again.';
  }
  return null;
}

/** This user's cards in one thread, oldest first. */
async function threadRows(sql, { companyCode, userId, threadId, limit }) {
  const r = await sql`
    SELECT * FROM mathis_actions
    WHERE company_code = ${companyCode} AND user_id = ${userId} AND thread_id = ${threadId}
    ORDER BY created_at ASC
    LIMIT ${Math.max(1, Math.min(Number(limit) || 50, 200))}
  `;
  return rowsOf(r);
}

/** Open rows past their time become expired. */
async function expireOld(sql, { companyCode, userId, threadId } = {}) {
  const r = await sql`
    UPDATE mathis_actions SET status = 'expired', finished_at = NOW()
    WHERE status IN ('proposed', 'needs') AND expires_at <= NOW()
      AND (${companyCode || null}::text IS NULL OR company_code = ${companyCode || ''})
      AND (${userId == null ? null : userId}::int IS NULL OR user_id = ${userId == null ? 0 : userId})
      AND (${threadId || null}::bigint IS NULL OR thread_id = ${threadId || 0})
    RETURNING id, company_code, user_id, division
  `;
  return rowsOf(r);
}

/** Rows left executing longer than STUCK_MS, optionally for one user or one thread. */
async function stuckRows(sql, { companyCode, userId, threadId, id } = {}) {
  const r = await sql`
    SELECT * FROM mathis_actions
    WHERE status = 'executing' AND confirmed_at < NOW() - (${STUCK_MS / 1000}::int * INTERVAL '1 second')
      AND (${companyCode || null}::text IS NULL OR company_code = ${companyCode || ''})
      AND (${userId == null ? null : userId}::int IS NULL OR user_id = ${userId == null ? 0 : userId})
      AND (${threadId || null}::bigint IS NULL OR thread_id = ${threadId || 0})
      AND (${id || null}::text IS NULL OR id = ${id || ''})
    ORDER BY confirmed_at
    LIMIT 200
  `;
  return rowsOf(r);
}

/**
 * Interrupted cards that raise rows (RELEASE_KINDS) nobody confirmed again or
 * cancelled within RELEASE_MS, and clean-ups that died part way (releasing
 * for longer than STUCK_MS). A snapshot only: the sweep claims each one
 * (claimRelease) before it touches a row.
 */
async function releasableRows(sql) {
  const r = await sql`
    SELECT * FROM mathis_actions
    WHERE kind = ANY(${RELEASE_KINDS.concat(FILE_RELEASE_KINDS)})
      AND ((status = 'interrupted'
            AND COALESCE(confirmed_at, created_at) < NOW() - (${RELEASE_MS / 1000}::int * INTERVAL '1 second'))
        OR (status = 'releasing'
            AND COALESCE(finished_at, confirmed_at, created_at) < NOW() - (${STUCK_MS / 1000}::int * INTERVAL '1 second')))
    ORDER BY confirmed_at
    LIMIT 100
  `;
  return rowsOf(r);
}

module.exports = {
  CARD_TTL_MS, NEEDS_TTL_MS, UNDO_MS, STUCK_MS, RELEASE_MS, STATUSES, OPEN, LIMITS, RELEASE_KINDS, FILE_RELEASE_KINDS,
  patchItem, fileUsage, fileLimit,
  newActionId, newRecordId, isActionId, threadNum,
  findByTurn, getItems, writeItems, saveForTurn, openNeeds, closeNeeds, supersede,
  claimConfirm, claimRelease, claimCancel, claimRetry, getAction, setState, setItem, log, usage, proposalLimit, confirmLimit,
  threadRows, expireOld, stuckRows, releasableRows,
};
