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
 * And it tidies what a list's change one entry at a time leaves
 * (api/lib/list-entries.js sweepListRows): an entry's tombstone after 30
 * days, a request's receipt after 2 (a Mathis card's while the card is
 * interrupted or executing, and for 2 days after it finished).
 *
 * And what a deleted Daily Tracking row leaves (api/lib/daily-row-ops.js
 * sweepDailyRows): its tombstone after 90 days where it named no purchase
 * order and is no longer in its job's stored record, and what open tabs sent
 * for it afterwards (the reject log) after 90 days.
 *
 * And the receipts of Daily Tracking's field edits, deletes and their Undos
 * (api/lib/daily-row-ops.js sweepDailyReceipts) by the lists' rule: after 2
 * days, a Mathis card's while the card is interrupted or executing and for 2
 * days after it finished; with them the markers of a job's or a code's rows
 * deleted whole, after 2 days. They run before the 90-day sweep.
 *
 * And, at the end, the Mathis Library's trash (api/lib/mathis-library.js
 * purgeTrash): a file in the trash more than 30 days is deleted for good,
 * with its original and its text, a bounded batch a run (rows, bytes and a
 * statement time limit), the rest on the next run. Then, last of all, the
 * chat's made drafts past their 24 hours (api/lib/doc-make.js sweepDrafts),
 * stopping at its own time guard.
 *
 * Each part runs whether or not the others finished.
 *
 * Vercel's scheduler calls it with `Authorization: Bearer $CRON_SECRET`.
 * Without the secret set it refuses rather than running open.
 */
const { neon } = require('@neondatabase/serverless');
const { execute } = require('../lib/mathis-actions');
const { sweepListRows } = require('../lib/list-entries');
const { sweepDailyRows, sweepDailyReceipts } = require('../lib/daily-row-ops');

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
  // The function has 60 s; the last part (made drafts) stops well short.
  const sweepStartedAt = Date.now();
  let answer;
  try {
    const out = await execute.sweep(sql);
    console.log('[mathis-actions-sweep]', JSON.stringify(out));
    answer = { status: 200, body: { ok: true, ...out } };
  } catch (err) {
    // A table not there yet (the schema runs at deploy) is not an error worth
    // a page: nothing can have been proposed without it.
    if (err && /relation .*mathis_actions.* does not exist/i.test(String(err.message))) {
      answer = { status: 200, body: { ok: true, expired: 0, stuck: 0, released: 0, note: 'no action table yet' } };
    } else {
      console.error('[mathis-actions-sweep]', err.message);
      answer = { status: 500, body: { ok: false, error: 'The sweep did not finish.' } };
    }
  }
  // What the stored lists' write engine leaves (api/lib/blob-entries.js):
  // receipts, history notes and leases past their time. Loaded here, not at
  // the top, so that a failure to load it stops only this part.
  try {
    const { sweepBlobEntries } = require('../lib/blob-entries');
    const blob = await sweepBlobEntries(sql);
    console.log('[mathis-actions-sweep] blob entries', JSON.stringify(blob));
    Object.assign(answer.body, blob);
  } catch (err) {
    console.error('[mathis-actions-sweep] blob entries', err && err.message);
    answer.body.blobSweep = 'not finished';
  }
  // The trucking tickets' and inventory entries' tombstones after 30 days
  // (api/lib/linked-entries.js; their receipts and notes are the part
  // above's). Loaded here for the same reason.
  try {
    const { sweepLinkedEntries } = require('../lib/linked-entries');
    const linked = await sweepLinkedEntries(sql);
    console.log('[mathis-actions-sweep] linked entries', JSON.stringify(linked));
    Object.assign(answer.body, linked);
  } catch (err) {
    console.error('[mathis-actions-sweep] linked entries', err && err.message);
    answer.body.linkedSweep = 'not finished';
  }
  let lists;
  try {
    lists = await sweepListRows(sql);
    console.log('[mathis-actions-sweep] lists', JSON.stringify(lists));
  } catch (err) {
    console.error('[mathis-actions-sweep] lists', err.message);
    lists = { listSweep: 'not finished' };
  }
  // The receipts before the 90-day sweep: theirs is the short clock (2
  // days), and the longer part should not keep it from running.
  let receipts;
  try {
    receipts = await sweepDailyReceipts(sql);
    console.log('[mathis-actions-sweep] daily receipts', JSON.stringify(receipts));
  } catch (err) {
    console.error('[mathis-actions-sweep] daily receipts', err.message);
    receipts = { dailyReceiptSweep: 'not finished' };
  }
  let daily;
  try {
    daily = await sweepDailyRows(sql);
    console.log('[mathis-actions-sweep] daily rows', JSON.stringify(daily));
  } catch (err) {
    console.error('[mathis-actions-sweep] daily rows', err.message);
    daily = { dailySweep: 'not finished' };
  }
  // The library's trash: the files past their 30 days, deleted for good, in
  // one bounded batch under its own statement timeout. Loaded here, not at
  // the top, so that a failure to load the library stops only this part.
  try {
    const { purgeTrash } = require('../lib/mathis-library');
    const trash = await purgeTrash(sql);
    console.log('[mathis-actions-sweep] library trash', JSON.stringify(trash));
    answer.body.libraryTrash = trash;
  } catch (err) {
    console.error('[mathis-actions-sweep] library trash', err && err.message);
    answer.body.libraryTrash = 'not finished';
  }
  // The chat's made drafts past their 24 hours (api/lib/doc-make.js), with
  // their parts and text: last, in small batches, stopping at its own time
  // guard so a slow part before it cannot run the function out. Loaded here
  // so that a failure to load it stops only this part.
  let drafts;
  try {
    const { sweepDrafts } = require('../lib/doc-make');
    drafts = await sweepDrafts(sql, { stopAt: sweepStartedAt + 50_000 });
    console.log('[mathis-actions-sweep] made drafts', JSON.stringify(drafts));
  } catch (err) {
    console.error('[mathis-actions-sweep] made drafts', err && err.message);
    drafts = { draftSweep: 'not finished' };
  }
  return res.status(answer.status).json({ ...answer.body, ...lists, ...daily, ...receipts, ...drafts });
};
