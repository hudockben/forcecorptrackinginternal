'use strict';
/**
 * GET /api/ai/mathis-browse — one place of Mathis's folder and file list,
 * opened right where the list is drawn.
 *
 * The owner's call (2026-12-20, "Open in the list"): tapping a folder row in
 * the list under one of Mathis's answers — a library folder, a job Documents
 * folder, a job, a division's place, General / Non-Job — opens it in place,
 * and a cut listing's "Show more" loads its next part the same way. There is
 * no new question to Mathis and no model call: the console and the floating
 * panel (mathis.js) ask here, and this answers with browse_files' own listing
 * (api/lib/mathis-browse.js openForPage → run), by the same read rules, for
 * the places this login may look as worked out on this request
 * (api/lib/mathis-tools.js browseReach, the tool's own).
 *
 *   ?where=library[&folder=<id>]                  the library's top, or a folder
 *   ?where=job_documents&folder=<id>              a job Documents folder
 *   ?where=job_documents&division=<key>&job=<id>  a job's Documents tab
 *   ?where=job_documents&division=<key>&general=1 a division's General / Non-Job files
 *   ?where=job_documents&division=<key>           a division's places
 *   [&after=<sealed>]                             the next part of a cut listing:
 *                                                 the `after` its digest's next gave
 *
 *   → 200 { digest }: the 'list' digest browse_files gives this login for the
 *     same place (its model guidance, `limits`, left out), at most
 *     BROWSE_DEFAULT folders and files each; `next` where it was cut.
 *   → 404 { error }: the ONE answer for an id this login may not open, one
 *     that does not exist, one of another company, a division it does not
 *     hold and a request that names nothing. Nothing tells them apart.
 *   → 409 { error }: an `after` this place's listing did not give (decided
 *     from the request alone, before anything is read).
 *   → 429 { error }: more than RATE_MAX opens a minute from one login.
 *   → 503 { error }: the read failed, or this company's library cannot be
 *     read at all just now (the library's own sentence); nothing was listed.
 *
 * Nothing the page sends is taken but the item's id (with, for a job or a
 * division's place, the division the id is in) and the sealed `after` of a
 * cut listing, which only says where its next part starts: no limit, no
 * job named by words, no tree of its choosing beyond where it says to look.
 * Who is asking is re-read from the account on every request (requireAuth),
 * so a level taken away this morning is gone from the next tap.
 *
 * Nothing is logged about what was listed: no folder, file or job name, no
 * id; a failed read logs only the error's own message.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth } = require('../lib/auth');
const mathis = require('../lib/mathis-context');
const tools_ = require('../lib/mathis-tools');
const browse = require('../lib/mathis-browse');

const NOT_HERE = 'That folder isn\u2019t available. It may have been moved or removed, or it isn\u2019t open to you.';
const TOO_MANY = 'Too many folders opened at once. Wait a moment, then try again.';
const STALE = 'The rest of this list could not be loaded. Open the folder again to see it.';
const NOT_NOW = 'That folder could not be opened just now. Try again in a moment.';

// A login opens at most RATE_MAX places a minute. Counted in this server
// instance's memory (no table, no schema change): a cap on a runaway tab or
// a held-down key, not an exact count across instances. Every open is
// bounded anyway: at most BROWSE_DEFAULT folders and files each, each part
// read from just after the last row of the one before.
const RATE_MAX = 60;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_KEYS = 5000;            // logins remembered at once; the oldest windows go first
const clock = { now: () => Date.now() };
const windows = new Map();         // "<company>|<user>" -> { start, n }

/** Whether this login may open one more place now; counts it when it may. */
function allow(authz) {
  const now = clock.now();
  const key = `${authz.companyCode}|${authz.userId}`;
  let w = windows.get(key);
  if (!w || now - w.start >= RATE_WINDOW_MS) {
    windows.delete(key);
    if (windows.size >= RATE_KEYS) {
      for (const [k, v] of windows) if (now - v.start >= RATE_WINDOW_MS) windows.delete(k);
      // Still full: the oldest windows go (a Map keeps the order they began in).
      while (windows.size >= RATE_KEYS) windows.delete(windows.keys().next().value);
    }
    w = { start: now, n: 0 };
    windows.set(key, w);
  }
  if (w.n >= RATE_MAX) return false;
  w.n += 1;
  return true;
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const payload = await requireAuth(req, res);
  if (!payload) return;
  const authz = mathis.authzFrom(payload);
  if (!authz) return res.status(401).json({ error: 'Your access could not be verified \u2014 please log in again.' });

  if (!allow(authz)) return res.status(429).json({ error: TOO_MANY });

  let out;
  try {
    const c = { sql: neon(process.env.DATABASE_URL), companyCode: authz.companyCode, authz, division: null };
    out = await browse.openForPage(c, req.query || {}, tools_.browseReach(authz));
  } catch (err) {
    console.error('[mathis-browse] open failed:', err && err.message);
    return res.status(503).json({ error: NOT_NOW });
  }
  if (out && out.stale) return res.status(409).json({ error: STALE });
  // The whole library cannot be read just now: said as such, never "not here".
  if (out && out.unavailable) return res.status(503).json({ error: typeof out.unavailable === 'string' ? out.unavailable : NOT_NOW });
  if (!out || !out.digest) return res.status(404).json({ error: NOT_HERE });
  // `limits` is guidance addressed to the model, as the chat leaves it out
  // of what the widget is sent (api/ai/mathis.js clientDigest).
  const { limits, ...digest } = out.digest;
  return res.status(200).json({ digest });
}

module.exports = handler;
module.exports.RATE_MAX = RATE_MAX;
module.exports.RATE_WINDOW_MS = RATE_WINDOW_MS;
module.exports.NOT_HERE = NOT_HERE;
module.exports.STALE = STALE;
module.exports._test = { clock, windows, allow };
