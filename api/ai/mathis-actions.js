'use strict';
/**
 * /api/ai/mathis-actions — the change cards Mathis proposes in the console
 * (PLAN-actions 1.2 steps 6-8, 1.7, 1.14, 1.16).
 *
 *   POST { op: 'confirm', id, thread, confirmText? }   run the change
 *   POST { op: 'cancel',  id, thread }                 drop the card
 *   POST { op: 'undo',    id, thread }                 a new card that reverses it
 *   GET  ?id=<action id>[&thread=]                     one card
 *   GET  ?thread=<thread id>                           the caller's cards in a thread
 *   GET  ?log=division&division=<d>                    the division's change log
 *                                                      (its admins, platform admins)
 *
 * Every card belongs to the user who asked: a card of another user's, or a
 * confirm sent from another thread, answers exactly as an id that does not
 * exist. The confirm runs the page's own handler in-process with THIS
 * request's Authorization, so requireAuth re-reads the account now and every
 * check the page's request passes through runs again. Cards come back filtered
 * to the reader's level now (a user demoted since sees less).
 */
const { neon } = require('@neondatabase/serverless');
const { requireAuth, forwardedAuthorization } = require('../lib/auth');
const mathis = require('../lib/mathis-context');
const { execute, store } = require('../lib/mathis-actions');

function todayFrom(v) {
  const s = String(v == null ? '' : v);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const payload = await requireAuth(req, res);
  if (!payload) return;
  const authz = mathis.authzFrom(payload);
  if (!authz) return res.status(401).json({ error: 'Your access could not be verified — please log in again.' });
  const sql = neon(process.env.DATABASE_URL);
  const authorization = forwardedAuthorization(req);
  const c = { sql, authz, authorization };

  try {
    let out;
    if (req.method === 'GET') {
      const q = req.query || {};
      if (q.log === 'division') out = await execute.divisionLog(c, { division: q.division });
      else if (q.id) out = await execute.readOne(c, { id: String(q.id), thread: q.thread });
      else if (q.thread) out = await execute.readThread(c, { thread: q.thread });
      else out = { status: 400, body: { error: 'id, thread or log is required' } };
    } else {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const op = String(body.op || '');
      const id = String(body.id || '');
      if (!store.isActionId(id)) out = execute.NOT_FOUND;
      else if (op === 'confirm') out = await execute.confirm(c, { id, thread: body.thread, confirmText: body.confirmText });
      else if (op === 'cancel') out = await execute.cancel(c, { id, thread: body.thread });
      else if (op === 'undo') out = await execute.undo(c, { id, thread: body.thread, today: todayFrom(body.today) });
      else out = { status: 400, body: { error: 'op must be confirm, cancel or undo' } };
    }
    return res.status(out.status).json(out.body);
  } catch (err) {
    // Logged in full, never echoed.
    console.error('[mathis-actions]', err.message);
    return res.status(500).json({ error: 'That could not be done just now. Try again.' });
  }
};
