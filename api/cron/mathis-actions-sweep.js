'use strict';
/**
 * GET /api/cron/mathis-actions-sweep — every 15 minutes (vercel.json).
 *
 * Tidies the change cards Mathis proposes (PLAN-actions 1.7):
 *   - an unconfirmed card or an unanswered question past its 30 minutes is
 *     marked expired;
 *   - a card left "executing" by a function that died is settled: done when
 *     the record shows the change, else interrupted (the owner can confirm
 *     again or cancel);
 *   - an interrupted create nobody confirmed again or cancelled within the
 *     hour has the cost rows its attempt raised under the card's own ids
 *     taken off (poSync.releaseActionRows: only those ids, only when no stored
 *     order names them), because an orphan row charges the job.
 * It never re-runs a change: it holds no user's sign-in.
 *
 * Vercel's scheduler calls it with `Authorization: Bearer $CRON_SECRET`.
 * Without the secret set it refuses rather than running open.
 */
const { neon } = require('@neondatabase/serverless');
const { execute } = require('../lib/mathis-actions');

module.exports = async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('[mathis-actions-sweep] CRON_SECRET is not set — refusing to run');
    return res.status(503).json({ error: 'The sweep is not configured.' });
  }
  const auth = String((req.headers && req.headers.authorization) || '');
  if (auth !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: 'The sweep is not configured.' });
  }
  const sql = neon(process.env.DATABASE_URL);
  try {
    const out = await execute.sweep(sql);
    console.log('[mathis-actions-sweep]', JSON.stringify(out));
    return res.status(200).json({ ok: true, ...out });
  } catch (err) {
    // A table not there yet (the schema runs at deploy) is not an error worth
    // a page: nothing can have been proposed without it.
    if (err && /relation .*mathis_actions.* does not exist/i.test(String(err.message))) {
      return res.status(200).json({ ok: true, expired: 0, stuck: 0, released: 0, note: 'no action table yet' });
    }
    console.error('[mathis-actions-sweep]', err.message);
    return res.status(500).json({ ok: false, error: 'The sweep did not finish.' });
  }
};
