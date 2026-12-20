'use strict';
/**
 * Trucking rates kept on the server: the `rate` PUT /api/trucking stores on
 * each entry, by who is saving (api/trucking.js).
 *
 * A job page's Trucking tab saves its whole list on every edit, each entry
 * with the rate the tab holds. A truck's rate is the hourly cost of the truck
 * to the job: level 1 and 2 see and type it (the owner counts it as trucking
 * money, which their tab shows); the sales level sees job identity only.
 *
 *   sales        the stored rate, whatever is sent. On a new entry, or one
 *                whose truck type changed, the equipment list's rate for the
 *                new type where the list has one: the fill the page makes on
 *                a truck-type pick.
 *   level 1, 2   what is sent, except:
 *                - a blank keeps the stored rate (0 is a rate);
 *                - a resend of the rate the server replaced when it filled
 *                  the entry from the list (`rate_was`) keeps the stored
 *                  one — the copy a tab still holds when its lists carry no
 *                  rates and it filled nothing on screen;
 *                - where the truck type changed and the tab sent no new rate
 *                  (a blank, the stored rate, or that old copy), the list's
 *                  rate for the new type when it is a truck: a type the
 *                  division's entries already carry at its list rate (so
 *                  the fill shows no rate their tab does not show already),
 *                  or a Lowboy or Tri-Axle by name. Not any machine, nor one
 *                  an entry merely names: picking an excavator as a truck
 *                  type must not read out its rate.
 *   admin, L3    as sent (an entry sent with no rate key at all keeps the
 *                stored rate, as for everyone: only a tab that was sent no
 *                rate sends none).
 *
 * `rate_was` is the server's own: a sent one is ignored. It is dropped once
 * the tab sends the stored rate (it has caught up) or a rate of its own.
 *
 * Nothing here reads or writes: api/trucking.js hands in what is stored and
 * the division's lists, and stores what comes back.
 */
const { listEquipmentRate } = require('./division-lists');
const { isTruckName } = require('./equipment-rename');

const blank = v => v == null || String(v).trim() === '';
const text = v => (v == null ? '' : String(v)).trim();

/** The same rate: both blank, or the same number (the page reads parseFloat), or the same text. */
function sameRate(a, b) {
  if (blank(a) || blank(b)) return blank(a) && blank(b);
  const x = parseFloat(a), y = parseFloat(b);
  if (Number.isFinite(x) && Number.isFinite(y)) return x === y;
  return text(a) === text(b);
}

/** Who is saving: 'full' (admin, level 3), 'sales', or 'keeper' (level 1 and 2). */
function rateTier({ mayPrice, isSales }) {
  if (mayPrice) return 'full';
  return isSales ? 'sales' : 'keeper';
}

const isEntry = e => Boolean(e) && typeof e === 'object' && !Array.isArray(e);

function byId(list) {
  const out = new Map();
  for (const e of Array.isArray(list) ? list : []) {
    if (isEntry(e) && e.id != null && !out.has(String(e.id))) out.set(String(e.id), e);
  }
  return out;
}

/** Does any entry need the division's lists (a type picked below level 3)? */
function listNeeded(tier, sent, stored) {
  if (tier === 'full') return false;
  const old = byId(stored);
  return (Array.isArray(sent) ? sent : []).some(e => {
    if (!isEntry(e) || blank(e.truck_type)) return false;
    const was = e.id != null ? old.get(String(e.id)) : undefined;
    return !was || text(e.truck_type) !== text(was.truck_type);
  });
}

/**
 * The list to store, from the list sent and the one stored.
 *
 *   tier     rateTier's answer
 *   sent     the entries sent (machine names already brought up to date)
 *   stored   the entries stored (the same), [] for none
 *   lists    the division's lists, or null when unread or none
 *
 * Returns { list, rates, pushIds }:
 *   list     what to store: the entries sent, each with its rate as kept
 *   rates    { id: rate } where a level 1/2 entry's rate is not what it sent
 *   pushIds  entries whose linked Daily Tracking row should take the rate:
 *            a new link, a rate that moved, or a rate sent below level 3
 *            and not taken (the page writes the rate it holds onto the row
 *            itself). An entry sent with no rate at all is not one: a tab
 *            that was sent none writes none of its own.
 */
function keepTruckingRates({ tier, sent, stored, lists }) {
  const old = byId(stored);
  const listRate = name => listEquipmentRate(lists, name);
  // The division's trucks, for the level 1/2 fill: worked out once, on first need.
  let trucks = null;
  const isTruck = name => {
    if (isTruckName(name)) return true;
    if (!trucks) {
      trucks = new Set();
      for (const e of Array.isArray(stored) ? stored : []) {
        if (!isEntry(e)) continue;
        const t = text(e.truck_type);
        const L = t ? listRate(t) : null;
        if (L != null && sameRate(e.rate, L)) trucks.add(t);
      }
    }
    return trucks.has(name);
  };

  const rates = {};
  const pushIds = [];
  const list = (Array.isArray(sent) ? sent : []).map(raw => {
    if (!isEntry(raw)) return raw;
    const entry = Object.assign({}, raw);
    delete entry.rate_was;
    const id = raw.id != null ? String(raw.id) : null;
    const was = id != null ? old.get(id) : undefined;
    const S = raw.rate;
    const R = was && was.rate != null ? was.rate : '';
    const W = was && !blank(was.rate_was) ? was.rate_was : undefined;
    const type = text(raw.truck_type);
    const typeChanged = !was || type !== text(was.truck_type);

    let rate, rateWas;
    if (tier === 'full') {
      // As sent. An entry sent with no rate at all keeps the stored one: no
      // page leaves the rate off an entry it holds one for (a new entry
      // starts with ''), only a tab that was sent none.
      rate = !('rate' in raw) && was ? was.rate : S;
      // Their own save of the rate the server filled, the type unchanged:
      // a level 1/2 tab may still hold the old one.
      rateWas = W !== undefined && !typeChanged && !blank(rate) && sameRate(rate, R) ? W : undefined;
    } else if (tier === 'sales') {
      rate = R;
      const L = typeChanged && type ? listRate(type) : null;
      if (L != null) rate = L;
      rateWas = W;
    } else {
      const stale = W !== undefined && !blank(S) && sameRate(S, W) && !sameRate(S, R);
      const fillable = blank(S) || sameRate(S, R) || stale;
      const L = typeChanged && fillable && type && isTruck(type) ? listRate(type) : null;
      if (L != null) {
        rate = L;
        // The rate this tab holds, which it will send again with its next
        // edit of the entry; none where it sent a blank (it holds none).
        rateWas = blank(S) ? W : sameRate(S, L) ? undefined : S;
      } else {
        rate = blank(S) || stale ? R : S;
        rateWas = W !== undefined && (blank(S) || stale) ? W : undefined;
      }
    }

    if (tier !== 'full' || rate !== S) entry.rate = rate;
    if (rateWas !== undefined) entry.rate_was = rateWas;
    if (tier === 'keeper' && id != null && String(rate == null ? '' : rate) !== String(S == null ? '' : S)) {
      rates[id] = rate == null ? '' : String(rate);
    }
    if (id != null && !blank(raw.tr_row_id)) {
      const newLink = !was || text(was.tr_row_id) !== text(raw.tr_row_id);
      const moved = !sameRate(rate, R);
      const notTaken = tier !== 'full' && 'rate' in raw && !sameRate(rate, S);
      if (newLink || moved || notTaken) pushIds.push(id);
    }
    return entry;
  });
  return { list, rates, pushIds };
}

// ── Links to Daily Tracking rows ───────────────────────────────────────
// An entry's tr_row_id names the Daily Tracking row the Trucking tab posted
// for it when a job was picked: job class Trucking, no labour hours of its
// own (the driver's hours are the truck's). Only such a row is a truck's row.
// Its machine price is the entry's rate (api/trucking.js pushes it, and
// api/daily-rows.js keeps it), which level 1 and 2 type and the sales level
// has filled from the list. A link to any other row — a labour or machine
// row a level 3 priced — links nothing: its price is not the entry's.
// The same tests in SQL take these as parameters (never written into the
// sql`` text, where a backslash is not the one Postgres would see), on the
// row as stored: COALESCE(job_class, '') ~* SQL_TRUCK_CLASS_RE AND
// COALESCE(labor_hours, 0) = 0, and not a payroll row.
const TRUCK_CLASS_RE = /^\s*trucking\s*$/i;
const SQL_TRUCK_CLASS_RE = '^\\s*trucking\\s*$';
// The number a rate starts with, as the page reads it (parseFloat(rate) || 0).
const SQL_RATE_LEAD_RE = '^\\s*([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)';

/** Is this Daily Tracking row (as sent, or as stored) a truck's own row? */
function isTruckRow(row) {
  if (!row || typeof row !== 'object') return false;
  const hours = parseFloat(row.labor_hours);
  return TRUCK_CLASS_RE.test(row.job_class == null ? '' : String(row.job_class))
    && !(Number.isFinite(hours) && hours !== 0);
}

/** The row ids sent entries link that their stored entries (by id) do not: links new with this save. */
function newLinks(sent, stored) {
  const old = byId(stored);
  const out = new Set();
  for (const e of Array.isArray(sent) ? sent : []) {
    if (!isEntry(e) || blank(e.tr_row_id)) continue;
    const was = e.id != null ? old.get(String(e.id)) : undefined;
    if (!was || text(was.tr_row_id) !== text(e.tr_row_id)) out.add(text(e.tr_row_id));
  }
  return [...out];
}

/**
 * The sent entries with each new link to a row of `refused` set back to the
 * link stored for that entry (none for an entry not stored).
 */
function withLinksKept(sent, stored, refused) {
  const old = byId(stored);
  return (Array.isArray(sent) ? sent : []).map(e => {
    if (!isEntry(e) || blank(e.tr_row_id) || !refused.has(text(e.tr_row_id))) return e;
    const was = e.id != null ? old.get(String(e.id)) : undefined;
    if (was && text(was.tr_row_id) === text(e.tr_row_id)) return e;
    const out = Object.assign({}, e);
    if (was && !blank(was.tr_row_id)) out.tr_row_id = was.tr_row_id;
    else delete out.tr_row_id;
    return out;
  });
}

/**
 * Entries of `list` with a linked row whose rate differs from the one the
 * write replaced (`prev`, the list stored just before it): a save racing
 * another can put a rate back that it never changed itself.
 */
function movedFrom(list, prev) {
  const before = byId(prev);
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!isEntry(e) || e.id == null || blank(e.tr_row_id)) continue;
    const p = before.get(String(e.id));
    if (!p || !sameRate(e.rate, p.rate) || text(p.tr_row_id) !== text(e.tr_row_id)) out.push(String(e.id));
  }
  return out;
}

module.exports = {
  keepTruckingRates, listNeeded, movedFrom, rateTier, sameRate,
  isTruckRow, newLinks, withLinksKept, SQL_TRUCK_CLASS_RE, SQL_RATE_LEAD_RE,
};
