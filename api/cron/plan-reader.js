'use strict';
/**
 * GET /api/cron/plan-reader — read the plan sheets that are queued, as
 * pictures (api/lib/plan-queue.js does the work).
 *
 * Runs every five minutes. A person queues a set's sheets with "Read every
 * sheet" (api/ai/mathis-library.js, action plan_read); each run here claims a
 * few, draws them in one headless Chromium, keeps about six model calls in
 * flight, starts no new sheet after 150 seconds and has every call it made
 * finished by 270, inside the 300 seconds the function gets. What does not
 * fit waits for the next run.
 *
 * Off unless turned on. Without PLAN_READER_ENABLED set to exactly '1' or
 * 'true' it answers at once, before it opens the database; and a company's
 * sheets are read only while that company's mathis_plan_reader row is on
 * (set by a platform admin: action plan_reader_set). A run that finds nothing
 * queued is one query and opens no browser. With no API key nothing is read
 * and nothing is spent.
 *
 * Money stays on the server: the reader holds what a call may cost before it
 * makes it, against the set's limit and the company's limit for the New York
 * day, and settles it after. Nothing this answers is shown to anyone; the
 * cents are in the log only.
 */
const { neon } = require('@neondatabase/serverless');
const queue = require('../lib/plan-queue');
const lib = require('../lib/mathis-library');

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('[plan-reader] CRON_SECRET is not set — refusing to run');
    return res.status(503).json({ error: 'Not configured.' });
  }
  if (String(req.headers.authorization || '') !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // The switch, before anything touches the database.
  if (!lib.planReaderEnvOn()) return res.status(200).json({ ok: true, off: true });
  if (!process.env.DATABASE_URL) return res.status(503).json({ error: 'Not configured.' });

  const sql = neon(process.env.DATABASE_URL);
  try {
    const out = await queue.runQueue(sql);
    if (out.claimed || out.swept || out.notConfigured || out.reviews || out.matches || out.diffs) {
      console.info(`[plan-reader] run: ${out.claimed} claimed, ${out.read} read, ${out.zoomed} zoomed, `
        + `${out.failed} failed, ${out.retried} to retry, ${out.handedBack} handed back, ${out.paused} paused, `
        + `${out.gone} gone, ${out.swept} swept, ${out.reviews} review(s) written, ${out.matches || 0} match(es) to the bid made, `
        + `${out.diffs || 0} revision comparison(s) written, ${out.cents} cents${out.notConfigured ? ' (no API key)' : ''}.`);
    }
    const { cents, ...counts } = out;   // the cents stay in the log
    void cents;
    return res.status(200).json({ ok: true, ...counts });
  } catch (err) {
    console.error('[plan-reader] run failed:', (err && err.message) || String(err));
    return res.status(500).json({ error: 'Run failed.' });
  }
};

module.exports.runQueue = queue.runQueue;
