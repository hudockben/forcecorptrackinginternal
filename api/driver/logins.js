'use strict';
/**
 * GET  /api/driver/logins  → { users: [{ id, username }], map: { username: driverName }, version }
 * PUT  /api/driver/logins    { map: { username: driverName }, base? }  → { ok, count, version, deleted?, kept? }
 * POST /api/driver/logins    { rid?, op: 'link', username, driver, expect? }
 *                            { rid?, op: 'unlink', username, expect? }   → { ok, version, op, username, driver }
 *
 * The username → driver-name link the driver app resolves identity through.
 *
 * It exists because the two halves of the system name people differently: the
 * Scheduler works in the trucking office's own driver list ("Kirk, Dan", which
 * is what the board and the printed dispatch sheets are written against),
 * while a login is a username. Nothing in the schema joins them — the fuel
 * workflow sidesteps the same gap by identifying people by username alone,
 * which is how office usernames ended up in the drivers list in the first
 * place. So the office states the link, once, and everything else reads it.
 *
 * The company's usernames come back with it so the office picks from a list
 * rather than typing one: a typo here is silent — the driver signs in and sees
 * an empty schedule with nothing to explain why.
 *
 * Trucking access only. Drivers never call this; /api/driver/schedule resolves
 * their name server-side and hands back only their own hauls.
 *
 * The page's PUT of its whole map is no longer written over the stored one:
 * it is merged (api/lib/driver-logins.js), so a panel opened before someone
 * else's change can neither drop a link made one at a time since it read nor
 * link again a login unlinked one at a time since. It is checked and answered
 * as before, for every Truck Tracking level. The POST changes one link at a
 * time and is for Truck Tracking level 3 and admins with a Truck Tracking
 * role of their own (and platform admins); no page sends it yet.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess, levelFor } = require('../lib/auth');

const LOGINS_KEY = 'fct_trucking_driver_logins';
const MAX_PAIRS  = 500;
const MAX_LEN    = 200;

// The mark the action layer sets on its in-process requests
// (api/lib/mathis-actions/invoke.js): only such a request may use a Mathis
// card's rid.
const MATHIS_CALL = Symbol.for('fct.mathis-call');

const UNAVAILABLE = Object.freeze({
  error: 'Unavailable',
  detail: 'The server could not save this change, so nothing was saved. Try again in a moment.',
});

// The write engine, loaded when a save needs it: a failure to load it then
// refuses saves (nothing is written over the stored map) and leaves reads be.
function engine() {
  try { return require('../lib/driver-logins'); } catch (err) {
    console.error('[driver/logins] the merge could not load:', err.message);
    return null;
  }
}

/** Why this login may not link or unlink one at a time, or null. */
function opRefusal(payload) {
  if (payload.isPlatformAdmin) return null;
  const own = payload.divisionRoles && typeof payload.divisionRoles === 'object' ? payload.divisionRoles.trucking : null;
  if (!own || own === 'no_access') {
    return { error: 'Refused', detail: 'This login has no Truck Tracking role of its own, so it cannot link or unlink driver logins one at a time.' };
  }
  const level = levelFor(payload, 'trucking');
  if (level !== 'level3' && level !== 'admin') {
    return { error: 'Refused', detail: 'Linking or unlinking a driver login one at a time is for Truck Tracking level 3 and admins.' };
  }
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;
  if (!hasDivisionAccess(payload, 'trucking')) {
    return res.status(403).json({ error: 'You do not have access to this division\'s data' });
  }

  const { companyCode } = payload;
  const scoped = companyCode + ':' + LOGINS_KEY;
  const sql = neon(process.env.DATABASE_URL);
  const who = payload.username === undefined || payload.username === null ? null : String(payload.username);
  const opts = {
    who,
    userId: Number.isInteger(payload.userId) ? payload.userId : null,
    tier: payload.isPlatformAdmin ? 'platform' : levelFor(payload, 'trucking'),
  };

  try {
    if (req.method === 'GET') {
      const [blobRows, userRows] = await Promise.all([
        sql`SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
              FROM app_data WHERE key = ${scoped}`,
        // LOWER() in the sort key so "andy" and "Andy" can't land at opposite
        // ends of the list — usernames are created by hand and their casing
        // wanders. Same reason api/fuel-employees.js sorts this way.
        sql`SELECT id, username FROM users
             WHERE company_code = ${companyCode}
             ORDER BY LOWER(username) ASC`,
      ]);
      const blob = blobRows && blobRows[0] && blobRows[0].value;
      const map  = blob && typeof blob === 'object' && blob.map && typeof blob.map === 'object' ? blob.map : {};
      return res.json({
        map,
        users: (userRows || []).map(r => ({ id: Number(r.id), username: r.username })),
        // The version read: a later page sends it back as `base` with its map.
        version: (blobRows && blobRows[0] && blobRows[0].version) || null,
      });
    }

    if (req.method === 'PUT') {
      const raw = (req.body || {}).map;
      if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
        return res.status(400).json({ error: 'map must be an object of username → driver name' });
      }
      const entries = Object.entries(raw);
      if (entries.length > MAX_PAIRS) {
        return res.status(400).json({ error: `Too many links (max ${MAX_PAIRS})` });
      }
      const clean = {};
      for (const [u, d] of entries) {
        const un = String(u || '').trim().slice(0, MAX_LEN);
        const dn = String(d == null ? '' : d).trim().slice(0, MAX_LEN);
        // An empty driver is how the office unlinks a login; drop the pair
        // rather than storing a link to nobody.
        if (!un || !dn || un === '__proto__') continue;
        clean[un] = dn;
      }
      const DL = engine();
      if (!DL) return res.status(503).json(UNAVAILABLE);
      const base = (req.body || {}).base;
      const r = await DL.saveMap(sql, scoped, clean, Object.assign({ base: typeof base === 'string' ? base : null }, opts));
      return res.status(r.status).json(r.body);
    }

    if (req.method === 'POST') {
      const refusal = opRefusal(payload);
      if (refusal) {
        console.warn(`[driver/logins] refused a change one at a time: user ${payload.username || payload.userId}`);
        return res.status(403).json(refusal);
      }
      const DL = engine();
      if (!DL) return res.status(503).json(UNAVAILABLE);
      const read = DL.readOp(req.body);
      if (read.status) return res.status(read.status).json(read.body);
      // A card's rid is the card's own: from a page it would file the page's
      // change as the card's, and its receipt would stand in the card's way.
      if (DL.looksMathisRid(read.body.rid) && req[MATHIS_CALL] !== true) {
        console.warn(`[driver/logins] refused a Mathis card's rid sent by a page (user ${payload.username || payload.userId})`);
        return res.status(400).json({ error: 'Invalid', detail: 'rid must not begin "mathis.": those are a Mathis card\'s own.' });
      }
      const r = await DL.loginOp(sql, companyCode, read.body, opts);
      return res.status(r.status).json(r.body);
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[driver/logins]', err.message);
    return res.status(500).json({ error: 'Could not load driver logins' });
  }
};
