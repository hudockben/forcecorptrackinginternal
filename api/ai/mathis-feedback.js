'use strict';
/**
 * POST /api/ai/mathis-feedback
 *
 * "That answer was wrong." Recorded rather than felt.
 *
 * Body: { verdict: 'up' | 'down', threadId?, messageId?, division?, asked,
 *         answered, digests?, note?, reason?, kind?, renders? }
 * (the widget's "What went wrong?" box sends its reasons as `reason` codes
 * and, with its note, as `note`; an older page sends neither `messageId`,
 * `reason` nor `renders`)
 *
 * mathis_gaps already records what Mathis could not answer. This is the harder
 * half: a wrong answer looks exactly like a right one until somebody who knows
 * the jobs says otherwise, and without somewhere to put that, "the answers
 * aren't great" stays an impression and every prompt change is a guess.
 *
 * The digests are stored beside the reply deliberately. On its own, a
 * thumbs-down says almost nothing — what makes it fixable is whether the
 * FIGURES were wrong (a digest problem: the wrong rows, the wrong window, a
 * bad port) or the figures were right and the answer described them badly (a
 * prompt problem). Those have different fixes, and the reply alone cannot tell
 * them apart.
 *
 * Tied to the exact answer (learning plan, part 8). A message id is a claim:
 * one statement checks it is an answer in the caller's own chat, and reads
 * back, in the same statement, that answer's words, its question's words
 * (the question of the same turn) and the keys both were stored with
 * (mathis_turn_sources). An id that does not check out is dropped, never
 * refused: the thumb is kept, pointing at nothing. An older page sends no id:
 * the newest answer in the caller's own chat (threadId, checked) whose words
 * are the words it sent is taken instead; none leaves the thumb untied. A
 * tied thumb stores the words read back (from_server), not the ones sent,
 * the division the answer was stored with, and the keys, copied only by a
 * production server (share_.tracksHere()). An answer given earlier answers
 * of its chat (their inhref: markers) carries their keys too, and their
 * questions' attachments, followed back to the first; one that is not
 * there, not in the same chat or stored without keys leaves an owner-only
 * key in their place (the judge of a shared chat holds such an answer back
 * the same way). A preview deploy, which uses the live database, reads the
 * answer the same way but never ties the thumb to it (and stores no keys):
 * nothing it writes lands on, or rewrites, a row the live site wrote, and
 * nothing it writes can widen who a later reader is. One thumb per person
 * per answer: a second press, or the other thumb, updates the row.
 *
 * The digests are what the page says its screen showed, sent by the page
 * and never checked here: a later reader (part 9a) treats them as the
 * page's claim, and judges access by the keys alone.
 *
 * Everything here is the caller's own words about their own conversation, so
 * this writes and never reads feedback back out: there is no GET, and no way
 * for one user to see another's feedback through this endpoint. Company
 * admins read it later (part 9a), each judged against the keys kept here.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, normalizeDivision } = require('../lib/auth');
const mathis = require('../lib/mathis-context');
const share_ = require('../lib/mathis-share');

// A question and a reply, whole: the thumbs-down box tells the person that
// flagged answers keep their words (part 1a), so a question of up to 12,000
// characters (MAX_MESSAGE_CHARS in ./mathis.js) and a long answer are kept as
// they were, not cut at 4,000.
const MAX_TEXT    = 64 * 1024;
const MAX_NOTE    = 1000;
const MAX_DIGESTS = 64 * 1024;

// The values the new columns take, checked here (no CHECK list in the
// schema: a preview deploy runs it against the live database).
const KINDS   = Object.freeze(['thumb', 'correction']);
// "What went wrong?" (mathis.js WHY_REASONS, in the same order), and other.
const REASONS = Object.freeze(['wrong_figure', 'wrong_record', 'not_asked', 'too_much', 'missing', 'other']);
// What the asking page says it can draw: short names, at most as many as
// the question endpoint reads (api/lib/mathis-tools.js MAX_RENDERS).
const MAX_RENDERS = 20;
const RENDER_NAME = /^[a-z][a-z0-9-]{0,23}$/;

const clip = (v, n) => {
  const s = String(v == null ? '' : v);
  return s.length > n ? s.slice(0, n) : s;
};
const posId = v => {
  const n = typeof v === 'string' && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : v;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** 'thumb' unless the body asks for a correction. */
function kindOf(v) {
  const k = String(v == null ? '' : v).trim().toLowerCase();
  return KINDS.includes(k) ? k : 'thumb';
}

/**
 * The reasons, as a comma list of REASONS in their own order: one code or a
 * list of them; anything not on the list is 'other'. null when there are
 * none, and always on a thumbs-up.
 */
function reasonOf(v, verdict) {
  if (verdict !== 'down' || v == null) return null;
  const list = (Array.isArray(v) ? v : [v]).slice(0, 12);
  const got = new Set();
  for (const r of list) {
    const k = String(r == null ? '' : r).trim().toLowerCase();
    if (!k) continue;
    got.add(REASONS.includes(k) ? k : 'other');
  }
  const out = REASONS.filter(r => got.has(r));
  return out.length ? out.join(',') : null;
}

/** The page's render claims as a list of short names; null when it sent none. */
function rendersOf(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const r of v.slice(0, MAX_RENDERS)) {
    if (typeof r !== 'string') continue;
    const k = r.trim().toLowerCase();
    if (RENDER_NAME.test(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

// Markers kept beside the keys (api/lib/mathis-share.js MARKERS): never access.
const isMarker = key => key.startsWith(share_.MARKERS.inhref) || key.startsWith(share_.MARKERS.ver);

// The most earlier answers an answer's keys are followed back through; a
// longer chain is held to its owner (an owner-only key) past that point.
const MAX_INHERITED = 500;

/**
 * The keys an answer was given through earlier answers of its chat: each
 * inhref:<id> marker in `keys` followed, in the same chat, to that answer's
 * own keys (markers aside) and its question's attachments (ref a), and on
 * through its own markers. An answer that is not there, not an answer of
 * this chat, or stored without its keys (sources_recorded FALSE) gives an
 * owner-only key in their place. Each key comes back as { m: 'i', from,
 * ref, key, doc, detail }. Throws when the read fails (findAnswer leaves
 * the thumb untied).
 */
async function inheritedKeys(sql, authz, threadId, keys) {
  const refsOf = list => (Array.isArray(list) ? list : [])
    .filter(k => k && typeof k.key === 'string' && k.key.startsWith(share_.MARKERS.inhref))
    .map(k => posId(k.key.slice(share_.MARKERS.inhref.length)));
  const out = [];
  const seen = new Set();
  let held = false;
  const holdBack = () => {
    if (held) return;
    held = true;
    out.push({ m: 'i', from: null, ref: 'inh', key: share_.onlyKey(authz.userId).key, doc: null, detail: null });
  };
  let next = refsOf(keys);
  while (next.length) {
    if (next.some(id => id == null)) holdBack();
    const ids = [...new Set(next.filter(id => id != null && !seen.has(id)))];
    next = [];
    if (!ids.length) break;
    if (seen.size + ids.length > MAX_INHERITED) { holdBack(); break; }
    ids.forEach(id => seen.add(id));
    const rows = await sql`
      SELECT a.id, a.sources_recorded AS tracked,
             (SELECT jsonb_agg(jsonb_build_object('m', CASE WHEN s.message_id = a.id THEN 'a' ELSE 'q' END,
                               'ref', s.ref, 'key', s.source_key, 'doc', s.source_doc_id, 'detail', s.detail)
                               ORDER BY s.message_id <> a.id, s.ref, s.source_key)
                FROM mathis_turn_sources s WHERE s.message_id IN (a.id, q.id)) AS keys
      FROM mathis_messages a
      LEFT JOIN LATERAL (
        SELECT u.id, u.sources_recorded FROM mathis_messages u
         WHERE u.thread_id = a.thread_id AND u.role = 'user' AND u.id < a.id
         ORDER BY (u.turn_no IS NOT DISTINCT FROM a.turn_no) DESC, u.id DESC
         LIMIT 1
      ) q ON TRUE
      WHERE a.id = ANY(${ids}::bigint[]) AND a.thread_id = ${threadId} AND a.role = 'assistant'
    `;
    const byId = new Map((Array.isArray(rows) ? rows : []).map(r => [posId(r.id), r]));
    for (const id of ids) {
      const r = byId.get(id);
      if (!r || r.tracked !== true) { holdBack(); continue; }
      let list = r.keys;
      if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = null; } }
      if (!Array.isArray(list)) list = [];
      for (const k of list) {
        if (!k || typeof k.key !== 'string') continue;
        if (k.m === 'a' && k.key.startsWith(share_.MARKERS.inhref)) { next.push(posId(k.key.slice(share_.MARKERS.inhref.length))); continue; }
        if (isMarker(k.key)) continue;
        // Of its question, the attachments only (as the shared chat's judge reads it).
        if (k.m === 'q' && k.ref !== 'a') continue;
        out.push({ m: 'i', from: id, ref: k.ref, key: k.key, doc: k.doc == null ? null : k.doc, detail: k.detail == null ? null : k.detail });
      }
    }
  }
  return out;
}

/**
 * The answer a thumb is about, read as the caller: an answer in one of their
 * own chats, its words, its question's words (the user message of the same
 * turn, else the one just before it), the division it was stored with and
 * the keys both were stored with, with those of the earlier answers it was
 * given (inheritedKeys).
 * `byId` is a message id (a claim); else `inThread` and `text` find the
 * newest answer in that chat with exactly those words. → the row or null.
 * Never throws: a failed read leaves the thumb untied.
 */
async function findAnswer(sql, authz, { byId, inThread, text }) {
  try {
    const rows = byId
      ? await sql`
          SELECT a.id, a.thread_id, a.content AS answered, a.sources_recorded AS tracked,
                 a.division, q.content AS asked,
                 (SELECT jsonb_agg(jsonb_build_object('m', CASE WHEN s.message_id = a.id THEN 'a' ELSE 'q' END,
                                   'ref', s.ref, 'key', s.source_key, 'doc', s.source_doc_id, 'detail', s.detail)
                                   ORDER BY s.message_id <> a.id, s.ref, s.source_key)
                    FROM mathis_turn_sources s WHERE s.message_id IN (a.id, q.id)) AS keys
          FROM mathis_messages a
          JOIN mathis_threads t ON t.id = a.thread_id
          LEFT JOIN LATERAL (
            SELECT u.id, u.content FROM mathis_messages u
             WHERE u.thread_id = a.thread_id AND u.role = 'user' AND u.id < a.id
             ORDER BY (u.turn_no IS NOT DISTINCT FROM a.turn_no) DESC, u.id DESC
             LIMIT 1
          ) q ON TRUE
          WHERE a.id = ${byId} AND a.role = 'assistant'
            AND t.company_code = ${authz.companyCode} AND t.user_id = ${authz.userId}
          LIMIT 1
        `
      : await sql`
          SELECT a.id, a.thread_id, a.content AS answered, a.sources_recorded AS tracked,
                 a.division, q.content AS asked,
                 (SELECT jsonb_agg(jsonb_build_object('m', CASE WHEN s.message_id = a.id THEN 'a' ELSE 'q' END,
                                   'ref', s.ref, 'key', s.source_key, 'doc', s.source_doc_id, 'detail', s.detail)
                                   ORDER BY s.message_id <> a.id, s.ref, s.source_key)
                    FROM mathis_turn_sources s WHERE s.message_id IN (a.id, q.id)) AS keys
          FROM mathis_messages a
          JOIN mathis_threads t ON t.id = a.thread_id
          LEFT JOIN LATERAL (
            SELECT u.id, u.content FROM mathis_messages u
             WHERE u.thread_id = a.thread_id AND u.role = 'user' AND u.id < a.id
             ORDER BY (u.turn_no IS NOT DISTINCT FROM a.turn_no) DESC, u.id DESC
             LIMIT 1
          ) q ON TRUE
          WHERE a.thread_id = ${inThread} AND a.role = 'assistant' AND a.content = ${text}
            AND t.company_code = ${authz.companyCode} AND t.user_id = ${authz.userId}
          ORDER BY a.id DESC
          LIMIT 1
        `;
    const r = Array.isArray(rows) ? rows[0] : null;
    const id = r ? posId(r.id) : null;
    if (!id) return null;
    let keys = r.keys;
    if (typeof keys === 'string') { try { keys = JSON.parse(keys); } catch { keys = null; } }
    keys = Array.isArray(keys) ? keys : [];
    const threadId = posId(r.thread_id);
    const tracked = r.tracked === true;
    // What it was given of earlier answers: read only where the keys will be kept.
    if (tracked && keys.length && share_.tracksHere()) keys = keys.concat(await inheritedKeys(sql, authz, threadId, keys));
    return {
      id,
      threadId,
      asked: r.asked == null ? null : String(r.asked),
      answered: String(r.answered == null ? '' : r.answered),
      division: r.division == null ? null : String(r.division),
      tracked,
      keys,
    };
  } catch (err) {
    console.error('[mathis-feedback] answer check failed:', err.message);
    return null;
  }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')    return res.status(405).json({ error: 'Method not allowed' });

  // requireAuth reads the account through DATABASE_URL, and answers 503 itself
  // when it cannot, so there is no separate check for it here.
  const payload = await requireAuth(req, res);
  if (!payload) return;

  const body    = req.body || {};
  const verdict = body.verdict === 'up' ? 'up' : body.verdict === 'down' ? 'down' : null;
  if (!verdict) return res.status(400).json({ error: "verdict must be 'up' or 'down'" });

  const sql = neon(process.env.DATABASE_URL);

  // Re-read rather than trusted, like every other Mathis path: a token lasts
  // 30 days, and feedback rows carry a user id that had better be real.
  // requireAuth read the account on this request — a deleted one is already
  // refused — so this is its access now.
  const authz = mathis.authzFrom(payload);
  if (!authz) return res.status(401).json({ error: 'Your access could not be verified — please log in again.' });

  // A thread id from the client is a claim of ownership. Unverified, it is
  // dropped rather than refused — the feedback is still worth keeping, it just
  // does not get to point at a conversation that may not be theirs.
  let threadId = Number.isFinite(Number(body.threadId)) ? Number(body.threadId) : null;
  if (threadId) {
    try {
      const own = await sql`
        SELECT id FROM mathis_threads
        WHERE id = ${threadId} AND company_code = ${authz.companyCode} AND user_id = ${authz.userId}
        LIMIT 1
      `;
      if (!own.length) threadId = null;
    } catch (err) {
      console.error('[mathis-feedback] thread check failed:', err.message);
      threadId = null;
    }
  }

  // The answer it is about (part 8): the message id the page sent, checked;
  // or, from a page that sends none, the newest answer in this (checked)
  // chat with the same words. An id that does not check out is dropped, and
  // the words are not then looked for: that page had the answer's id.
  const sentId = posId(body.messageId);
  const sentWords = clip(body.answered, MAX_TEXT);
  let found = null;
  if (sentId) found = await findAnswer(sql, authz, { byId: sentId });
  else if (threadId && sentWords.trim()) found = await findAnswer(sql, authz, { inThread: threadId, text: sentWords });
  if (found && found.threadId) threadId = found.threadId;
  // A preview reads the answer as the live site does, and never ties the
  // thumb to it: tied, it would land on the live site's row for that answer
  // (one per person) and rewrite it.
  const tied = found && share_.tracksHere() ? found : null;

  // Keys only where this server's keys are trusted, and only for an answer
  // stored with its own (sources_recorded): anything else is counts only.
  const keys = found && found.tracked && found.keys.length && share_.tracksHere() ? found.keys : null;

  // Normalised against the canonical list, so this column stays groupable
  // rather than collecting whatever a client felt like sending.
  // 'all' is the Mathis page, kept as itself so feedback from it can be told
  // apart from feedback with no division at all. Found, it is the one the
  // answer was stored with, the page's never mixed in.
  const divisionOf = v => (String(v == null ? '' : v).trim().toLowerCase() === 'all' ? 'all' : normalizeDivision(v));
  const division = found && found.division != null ? divisionOf(found.division) : divisionOf(body.division);

  // Bounded before it is stored. A digest is already bounded, but a bounded
  // thing kept forever is not, and this table has no natural ceiling.
  let digests = null;
  if (body.digests != null) {
    try {
      const s = JSON.stringify(body.digests);
      digests = s.length <= MAX_DIGESTS ? JSON.parse(s) : { truncated: true, bytes: s.length };
    } catch { digests = null; }
  }

  const kind = kindOf(body.kind);
  const reason = reasonOf(body.reason, verdict);
  const renders = rendersOf(body.renders);
  // Tied, the words are the stored ones, the page's never mixed in.
  const asked = found ? (found.asked == null ? null : clip(found.asked, MAX_TEXT)) : clip(body.asked, MAX_TEXT);
  const answered = found ? clip(found.answered, MAX_TEXT) : sentWords;

  // A thumb on an answer it is tied to is one row per person: pressing again,
  // or pressing the other thumb, replaces what it says (the unique index
  // uq_mathis_feedback_thumb). A correction, or a thumb tied to nothing, is a
  // row of its own.
  try {
    await sql`
      INSERT INTO mathis_feedback
        (company_code, user_id, thread_id, verdict, division, asked, answered, digests, note,
         message_id, kind, reason, keys, renders, from_server)
      VALUES
        (${authz.companyCode}, ${authz.userId}, ${threadId}, ${verdict}, ${division},
         ${asked}, ${answered},
         ${digests ? JSON.stringify(digests) : null}, ${clip(body.note, MAX_NOTE) || null},
         ${tied ? tied.id : null}, ${kind}, ${reason},
         ${keys ? JSON.stringify(keys) : null}, ${renders ? JSON.stringify(renders) : null}, ${Boolean(found)})
      ON CONFLICT (message_id, user_id) WHERE kind = 'thumb' AND message_id IS NOT NULL
      DO UPDATE SET verdict = EXCLUDED.verdict, thread_id = EXCLUDED.thread_id, division = EXCLUDED.division,
        asked = EXCLUDED.asked, answered = EXCLUDED.answered, digests = EXCLUDED.digests, note = EXCLUDED.note,
        reason = EXCLUDED.reason, keys = EXCLUDED.keys, renders = EXCLUDED.renders,
        from_server = EXCLUDED.from_server, updated_at = NOW()
    `;
  } catch (err) {
    console.error('[mathis-feedback] write failed:', err.message);
    return res.status(503).json({ error: 'Could not record that just now.' });
  }

  return res.status(200).json({ ok: true });
};

module.exports.MAX_TEXT    = MAX_TEXT;
module.exports.MAX_NOTE    = MAX_NOTE;
module.exports.MAX_DIGESTS = MAX_DIGESTS;
module.exports.KINDS       = KINDS;
module.exports.REASONS     = REASONS;
module.exports.reasonOf    = reasonOf;
module.exports.rendersOf   = rendersOf;
module.exports.MAX_INHERITED = MAX_INHERITED;
