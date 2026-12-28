'use strict';
/**
 * Driver logins one at a time, and the merge of the Truck Tracking page's
 * whole-map saves (PR 7D G2), on the shared write engine (blob-entries.js).
 *
 * <co>:fct_trucking_driver_logins holds
 *   { version: 1, map: { <username>: <driver> }, meta: { <username in lower case>: { c?, t } } }
 * `map` keeps exactly today's shape: every reader reads it alone
 * (api/driver/schedule.js resolveDriver, the Truck Tracking page's panel).
 * `meta` sits beside it: `c` the version of the one-at-a-time link that made
 * the link (an op or Mathis, never a page), `t` the version of the last write
 * that changed it. A page link sets `t` only.
 *
 *   loginOp(sql, co, { op: 'link'|'unlink', username, driver?, expect?, rid? }, who)
 *       link: the username must be one of the company's logins and the driver
 *       on the company's own Truck Tracking drivers list (never the unprefixed
 *       list a company without one is shown); both are stored in their own
 *       spelling, any other-case key of the login dropped, a standing unlink
 *       lifted. unlink: a `driver_login` tombstone (the username, its driver),
 *       so an old page's map cannot link it again.
 *   saveMap(sql, scopedKey, clean, { base, who })
 *       the page's whole map merged onto the stored one (below), never Busy.
 *
 * The merge of a whole map, per login (the username folded to lower case):
 *   - with `base` equal to the stored version: the copy is the map; a re-link
 *     lifts its tombstone;
 *   - otherwise:
 *     in both        the copy's driver, unless it is a driver an op or Mathis
 *                    replaced in the last 48 hours after the copy's read
 *                    (then the stored one stays, 'stale' to the reject log);
 *                    a spelling that differs only in case keeps the stored one
 *     only the copy  added, unless an unlink one at a time stands ('deleted'
 *                    to the reject log, the username in `deleted`)
 *     only stored    kept only where it was linked one at a time after the
 *                    copy's read (`meta.c` later than the marker), and named
 *                    in the answer's `kept`; a page link, or one with no meta
 *                    at all, is removed when the copy drops it, as today,
 *                    leaving a 48-hour note and no tombstone
 *   The marker is the newest `meta.c` of the logins the copy carries with the
 *   stored driver (a lower bound of its read); with none, every link made one
 *   at a time is kept and nothing else.
 * Every login is written under one key, so resolveDriver (its first
 * case-insensitive match) reads one driver, the one it read before.
 *
 * Nothing here runs a statement when it is required.
 */

const crypto = require('crypto');
const E = require('./blob-entries');
const { MATHIS_RID_RE } = require('./list-entries');

const LOGINS_KEY = 'fct_trucking_driver_logins';
const LISTS_KEY = 'fct_truck_division_lists';
const MAX_LEN = 200;

const STORE = E.defineStore({ kind: 'driver_login', key: LOGINS_KEY, division: 'trucking', shape: 'scalar-map', path: ['map'] });

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A username as resolveDriver matches it: trimmed, lower case. */
const fold = u => String(u == null ? '' : u).trim().toLowerCase();
const isDriver = d => typeof d === 'string' && d.trim() !== '';
const orNull = v => (v === undefined || v === null || v === '' ? null : String(v));
const canon = v => (Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));

// jsonb's own order of an object's keys (by length in bytes, then bytewise):
// the order a map stored today is read back in.
function jsonbOrder(a, b) {
  const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8');
  return x.length - y.length || Buffer.compare(x, y);
}

const GONE_LOGIN = Object.freeze({
  error: 'Gone',
  detail: 'That login is not linked to a driver now, so nothing was changed.',
});
const conflict = (username, driver) => ({
  status: 409,
  body: { error: 'Conflict', detail: 'That login\'s link was changed by someone else since it was read, so nothing was saved.', username, driver },
});
const invalid = detail => ({ status: 400, body: { error: 'Invalid', detail } });

/** The stored value's parts; `ok` false where it is there but not of this shape. */
function partsOf(value) {
  if (value === null || value === undefined) return { ok: true, map: {}, meta: {}, rest: {} };
  if (!isObj(value)) return { ok: false, map: {}, meta: {}, rest: {} };
  const map = value.map === undefined || value.map === null ? {} : value.map;
  const meta = value.meta === undefined || value.meta === null ? {} : value.meta;
  return { ok: isObj(map) && isObj(meta), map: isObj(map) ? map : {}, meta: isObj(meta) ? meta : {}, rest: value };
}
const metaOf = (parts, l) => (isObj(parts.meta[l]) ? parts.meta[l] : null);

/**
 * The stored logins by folded username, as resolveDriver reads them: the key
 * of its first match with a driver, that driver, and every key of the login.
 */
function storedLogins(map) {
  const out = new Map();
  for (const [u, d] of Object.entries(map)) {
    const l = fold(u);
    if (!l) continue;
    if (!out.has(l)) out.set(l, { key: null, driver: null, keys: [] });
    const g = out.get(l);
    g.keys.push(u);
    if (g.driver === null && isDriver(d)) { g.key = u; g.driver = d; }
  }
  return out;
}
/** The copy's logins by folded username: the driver a map stored as it is would be read as (jsonb's order). */
function copyLogins(clean) {
  const out = new Map();
  for (const u of Object.keys(clean).sort(jsonbOrder)) {
    const l = fold(u);
    if (l && !out.has(l)) out.set(l, { key: u, driver: clean[u] });
  }
  return out;
}
function valueOf(rest, map, meta) {
  const out = Object.assign({}, isObj(rest) ? rest : {});
  out.version = 1;
  out.map = map;
  out.meta = meta;
  return out;
}

// ── One at a time ────────────────────────────────────────────────────────
/**
 * The login (in its own spelling) and the driver (in the drivers list's),
 * or { status, body }: 400 with words where either is not the company's,
 * 503 where they cannot be read. Nothing of another row is answered.
 */
async function companyFacts(sql, co, username, driver) {
  let users, lists;
  try {
    [users, lists] = await Promise.all([
      sql`SELECT username FROM users
           WHERE company_code = ${co} AND LOWER(username) = LOWER(${username})
           ORDER BY (username = ${username}) DESC, id`,
      sql`SELECT value FROM app_data WHERE key = ${co + ':' + LISTS_KEY}`,
    ]);
  } catch (err) {
    console.error('[driver-logins] company logins or drivers list not read:', err.message);
    return { status: 503, body: E.UNAVAILABLE };
  }
  if (!Array.isArray(users) || !Array.isArray(lists)) return { status: 503, body: E.UNAVAILABLE };
  const login = users.map(r => r && r.username).find(u => typeof u === 'string' && fold(u) === fold(username));
  if (!login) return invalid('That login is not one of this company\'s.');
  const value = lists[0] ? lists[0].value : null;
  if (value !== null && value !== undefined && !isObj(value)) return { status: 503, body: E.UNAVAILABLE };
  const names = value && value.drivers !== undefined && value.drivers !== null ? value.drivers : [];
  if (!Array.isArray(names)) return { status: 503, body: E.UNAVAILABLE };
  const want = fold(driver);
  const hit = names.find(n => typeof n === 'string' && n.trim() !== '' && fold(n) === want);
  if (!hit) return invalid(`${driver} is not on the Truck Tracking drivers list.`);
  return { login, driver: hit.trim() };
}

function linkMutate(sql, co, req) {
  let facts = null;
  return async (value, ctx) => {
    if (!facts) facts = await companyFacts(sql, co, req.username, req.driver);
    if (facts.status) return { status: facts.status, body: facts.body };
    const p = partsOf(value);
    if (!p.ok) return { status: 409, body: E.UNREADABLE_SHAPE };
    const l = fold(facts.login);
    const g = storedLogins(p.map).get(l) || { key: null, driver: null, keys: [] };
    if (req.expect !== undefined && orNull(req.expect) !== g.driver) return conflict(g.key || facts.login, g.driver);
    const m = metaOf(p, l);
    const tomb = ctx.tombs.get(l);
    const changed = g.driver !== facts.driver || g.key !== facts.login || g.keys.length !== 1;
    const answer = { op: 'link', username: facts.login, driver: facts.driver };
    if (!changed && m && m.c && !tomb) return { write: false, answer };
    const map = {};
    for (const [u, d] of Object.entries(p.map)) if (!g.keys.includes(u)) map[u] = d;
    map[facts.login] = facts.driver;
    const meta = Object.assign({}, p.meta);
    meta[l] = { c: E.PH, t: changed || !m || !m.t ? E.PH : m.t };
    const out = { value: valueOf(p.rest, map, meta), answer };
    if (tomb) out.lifts = [l];
    if (changed) {
      out.notes = [{
        id: l, op: 'link',
        before: g.driver === null ? null : { username: g.key, driver: g.driver },
        after: { username: facts.login, driver: facts.driver },
      }];
    }
    return out;
  };
}

function unlinkMutate(req) {
  return (value) => {
    const p = partsOf(value);
    if (!p.ok) return { status: 409, body: E.UNREADABLE_SHAPE };
    const l = fold(req.username);
    const g = storedLogins(p.map).get(l);
    if (!g || g.driver === null) return { status: 409, body: GONE_LOGIN };
    if (req.expect !== undefined && orNull(req.expect) !== g.driver) return conflict(g.key, g.driver);
    const map = {};
    for (const [u, d] of Object.entries(p.map)) if (!g.keys.includes(u)) map[u] = d;
    const meta = Object.assign({}, p.meta);
    delete meta[l];
    return {
      value: valueOf(p.rest, map, meta),
      tombs: [{ id: l, snapshot: { username: g.key, driver: g.driver, meta: metaOf(p, l) }, reason: 'unlinked' }],
      notes: [{ id: l, op: 'unlink', before: { username: g.key, driver: g.driver }, after: { username: g.key, driver: null } }],
      answer: { op: 'unlink', username: g.key, driver: null },
    };
  };
}

const RID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const BODY_KEYS = ['rid', 'op', 'username', 'driver', 'expect'];
const cleanText = v => (typeof v === 'string' ? v.trim() : '');

/** The POST body checked: { body } or { status, body }. */
function readOp(raw) {
  let b = raw;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
  if (!isObj(b)) return invalid('The body must be { op, username, driver }.');
  const extra = Object.keys(b).filter(k => !BODY_KEYS.includes(k));
  if (extra.length) return invalid(`The body cannot carry "${extra[0].slice(0, 40)}".`);
  if (b.rid !== undefined && b.rid !== null && (typeof b.rid !== 'string' || !RID_RE.test(b.rid))) {
    return invalid('rid must be 1 to 80 letters, digits, ".", "_", ":" or "-".');
  }
  if (b.op !== 'link' && b.op !== 'unlink') return invalid('op must be link or unlink.');
  const username = cleanText(b.username);
  if (!username || username.length > MAX_LEN) return invalid(`Name the login (username, up to ${MAX_LEN} characters).`);
  let driver;
  if (b.op === 'link') {
    driver = cleanText(b.driver);
    if (!driver || driver.length > MAX_LEN) return invalid(`Name the driver (up to ${MAX_LEN} characters).`);
  } else if (b.driver !== undefined && b.driver !== null) {
    return invalid('An unlink names no driver.');
  }
  let expect;
  if (b.expect !== undefined) {
    if (b.expect !== null && typeof b.expect !== 'string') return invalid('expect is the login\'s driver as read, or null.');
    expect = b.expect === null ? null : b.expect.trim();
    if (expect !== null && expect.length > MAX_LEN) return invalid('expect is the login\'s driver as read, or null.');
  }
  const rid = typeof b.rid === 'string' ? b.rid : null;
  return { body: { rid, op: b.op, username, driver, expect } };
}

/**
 * One link or unlink under the compare-and-set, as an op (Busy after six
 * misses). opts: { who, userId, tier, via }. Answers { status, body }.
 */
function loginOp(sql, co, req, opts = {}) {
  const scopedKey = `${co}:${LOGINS_KEY}`;
  const mutate = req.op === 'link' ? linkMutate(sql, co, req) : unlinkMutate(req);
  const print = crypto.createHash('sha1')
    .update(JSON.stringify([req.op, fold(req.username), req.driver === undefined ? null : fold(req.driver), req.expect === undefined ? '~' : req.expect]))
    .digest('hex').slice(0, 16);
  return E.casBlob(sql, scopedKey, mutate, {
    store: STORE, mode: 'op', rid: req.rid, print, ids: [fold(req.username)],
    who: opts.who, userId: opts.userId, tier: opts.tier, via: opts.via,
  });
}

// ── Whole maps ───────────────────────────────────────────────────────────
/**
 * The page's whole map (`clean`: trimmed, without empty drivers) merged onto
 * the stored value (see the head of this file). ctx is casBlob's. Answers
 * casBlob's result: { value, lifts, notes, rejects, answer } or nothing to write.
 */
function mergeMap(value, clean, ctx, base) {
  const p = partsOf(value);
  const S = storedLogins(p.map);
  const C = copyLogins(clean);
  const exact = typeof base === 'string' && E.sameVersion(base, ctx.version);

  // The copy's read: no earlier than the newest one-at-a-time link it holds
  // as stored (it could hold that link only once it was made).
  let marker = null;
  if (!exact) {
    for (const [l, c] of C) {
      const s = S.get(l), m = metaOf(p, l);
      if (s && s.driver === c.driver && m && E.later(m.c, marker)) marker = E.canonVersion(m.c);
    }
  }
  // The drivers an op or Mathis replaced (or unlinked) in the last 48 hours,
  // by login, with the version of that write.
  const replaced = new Map();
  for (const n of ctx.notes || []) {
    if (!n || n.via === E.VIA.whole || !isObj(n.snapshot)) continue;
    const before = isObj(n.snapshot.before) ? n.snapshot.before : null;
    const after = isObj(n.snapshot.after) ? n.snapshot.after : null;
    if (!before || !isDriver(before.driver) || (after && after.driver === before.driver)) continue;
    if (!replaced.has(n.id)) replaced.set(n.id, []);
    replaced.get(n.id).push({ driver: before.driver, version: n.snapshot.version });
  }

  const map = {}, meta = {};
  const lifts = [], notes = [], rejects = [], deleted = [], kept = [];
  const put = (key, driver, m) => { map[key] = driver; if (m) meta[fold(key)] = m; };
  const removed = (l, s) => notes.push({ id: l, op: 'whole-save', before: { username: s.key, driver: s.driver }, after: { username: s.key, driver: null }, via: E.VIA.whole });

  for (const [l, s] of S) {
    if (s.driver === null) continue;           // a key with no driver: nobody reads it
    const c = C.get(l);
    const m = metaOf(p, l);
    if (c) {
      if (c.driver === s.driver) { put(s.key, s.driver, m); continue; }
      const stale = !exact && (replaced.get(l) || []).some(r => r.driver === c.driver && E.later(r.version, marker));
      if (stale) {
        put(s.key, s.driver, m);
        rejects.push({ id: l, answer: 'stale', payload: { username: c.key, driver: c.driver } });
        continue;
      }
      put(s.key, c.driver, { t: E.PH });
      notes.push({ id: l, op: 'whole-save', before: { username: s.key, driver: s.driver }, after: { username: s.key, driver: c.driver }, via: E.VIA.whole });
      continue;
    }
    if (!exact && m && E.later(m.c, marker)) { put(s.key, s.driver, m); kept.push(s.key); continue; }
    removed(l, s);
  }
  for (const [l, c] of C) {
    const s = S.get(l);
    if (s && s.driver !== null) continue;
    const tomb = ctx.tombs && ctx.tombs.get(l);
    if (tomb && !exact) {
      rejects.push({ id: l, answer: 'deleted', payload: { username: c.key, driver: c.driver } });
      deleted.push(c.key);
      continue;
    }
    if (tomb) lifts.push(l);
    put(c.key, c.driver, { t: E.PH });
  }

  const next = valueOf(p.rest, map, meta);
  const answer = Object.assign({ count: Object.keys(map).length }, deleted.length ? { deleted } : {}, kept.length ? { kept } : {});
  const changed = !p.ok || !isObj(value) || value.version !== 1 || !same(map, p.map) || !same(meta, p.meta);
  if (!changed && !lifts.length && !notes.length && !rejects.length) {
    return { write: false, answer: Object.assign({ count: Object.keys(p.map).length }, kept.length ? { kept } : {}) };
  }
  return { value: next, lifts, notes, rejects, answer };
}

/**
 * The page's whole map saved: merged under the compare-and-set as a whole
 * save (never Busy: past six misses it takes the key's write lease).
 * opts: { base, who, userId, tier }. Answers { status, body } with body
 * { ok, count, version, deleted? }.
 */
function saveMap(sql, scopedKey, clean, opts = {}) {
  const ids = [...new Set(Object.keys(clean).map(fold).filter(Boolean))];
  const base = typeof opts.base === 'string' ? opts.base : null;
  return E.casBlob(sql, scopedKey, (value, ctx) => mergeMap(value, clean, ctx, base), {
    store: STORE, mode: 'whole', ids, notes: true, who: opts.who, userId: opts.userId, tier: opts.tier,
  });
}

/** Whether an rid is a Mathis card's own (only the action layer's in-process requests may send one). */
const isMathisRid = rid => typeof rid === 'string' && MATHIS_RID_RE.test(rid);
/** Whether an rid claims to be a Mathis card's, in any letter case: refused from a page (as list-entries.js and dispatch-entries.js do). */
const looksMathisRid = rid => typeof rid === 'string' && /^mathis\./i.test(rid);

module.exports = {
  LOGINS_KEY, LISTS_KEY, MAX_LEN, STORE, GONE_LOGIN,
  fold, storedLogins, copyLogins, readOp, isMathisRid, looksMathisRid, loginOp, saveMap, mergeMap,
};
