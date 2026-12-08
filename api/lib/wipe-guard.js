'use strict';
/**
 * A save that would wipe a list is refused.
 *
 * Many screens keep a list as one stored value and save it whole: the CRM's
 * contacts, companies and opportunities, a job's construction schedule, the
 * trucking entries, the quarry's sales and lists, the crew scheduler's
 * bookings, the intercompany companies. Each page reads the list when it
 * opens, and many took a read that failed — an error answer, a dropped
 * connection — for an empty list. The screen then showed nothing, someone
 * added one entry, and the page saved its list of one over the stored list:
 * every contact, every booking on every date, gone, and the screen said
 * "Saved". The pages are being fixed, but a tab keeps running the page it
 * loaded, and tabs are left open for days. So the server tells such a save
 * from an ordinary one by what it keeps of what is stored.
 *
 * For each list named in SPECS below, with
 *   T = entries stored (those that count, see `countable`),
 *   K = stored entries the save still holds,
 *   A = entries in the save that are not stored,
 * a save is refused (409) when
 *   - it keeps none of T >= minReplace stored entries, or
 *   - it keeps fewer than half of T >= minHalf stored entries,
 * and, for a list whose screens remove entries in bulk on purpose
 * (requireAdd), it also brings at least one new entry. A page that never read
 * its list sends exactly that: nothing of what is stored, and the one entry
 * just added. Removing entries — deleting rows, several quickly, Delete N
 * Rows, clearing, un-locking a month — brings nothing new, and is let through
 * on those lists. Where a screen can change an entry it is showing after its
 * read failed (a unit that shows a dash, a locked month that shows LOCK
 * MONTH), and on the scheduler, whose re-read before each save emptied the
 * board when it failed, an edit or a delete is the wipe too: requireAdd is
 * off there, and those screens remove entries one at a time.
 *
 * Where the entries that do not count are ones every page drops of its own
 * accord as it saves (`floorAll`: a CRM log's old entries, royalty owners
 * with no rate), they still count toward minReplace and minHalf, as they did
 * before they stopped counting: a page that read the list had them too.
 * Without them, a small list — one owner with a rate beside one without, five
 * recent touches beside two old ones — fell under the floors, and a tab that
 * had not read it could erase what counts. What a save would lose is still
 * counted only in entries that count, and a list with none to lose is never
 * refused.
 *
 * Entries are told apart by their `id`. One stored without an id is matched
 * by everything else it holds, which also matches an entry whose id a page
 * minted at load, or a contact re-imported with a new id but the same fields.
 *
 * A save is let through regardless with ?force=1 — a page's deliberate
 * replace: CSV "Replace all", a schedule template applied over the tasks —
 * or with a baseUpdatedAt that matched the stored value, which proves the
 * page read the list as it stands (the caller checks that before asking).
 *
 * A refusal is answered 409 with error 'Reload', which the job pages show
 * without "Your edits are kept locally" (nothing was kept), and `detail`,
 * which every page shows as it stands: a tab left open is told only that.
 * `wipe` gives the counts, for the pages that act on a refusal. Every
 * refusal is logged ("[wipe-guard] refused ...").
 */

const { pageRev } = require('./page-rev');

// One entry of a stored value: `g` the part of the value it is in (a list's
// name, a date's bookings), `id` where it has one, `el` the entry itself, and
// whether it counts toward T (`countable`; every entry does unless the key
// says otherwise).

/** Every element of an array value. */
function topArray(v) {
  return Array.isArray(v) ? v.map(el => ({ g: '', el })) : [];
}

/** Every element of the arrays an object holds (all of them, or those named). */
function arraysIn(names) {
  return v => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
    const out = [];
    for (const name of names || Object.keys(v)) {
      if (Array.isArray(v[name])) for (const el of v[name]) out.push({ g: name, el });
    }
    return out;
  };
}

/** Each key of an object, as an entry: a locked month, a filed period. */
function topKeys(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  return Object.keys(v).map(k => ({ g: '', id: k }));
}

/** Each key of each object an object holds: a pit's month ({pit: {month: cost}}). */
function keysTwoDeep(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  const out = [];
  for (const k of Object.keys(v)) {
    const inner = v[k];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      for (const k2 of Object.keys(inner)) out.push({ g: '', id: k + '\u0001' + k2 });
    }
  }
  return out;
}

/**
 * Each key of an object with what it holds: a unit set for a cost code. A
 * change of what it holds is one entry dropped and one added, so a page that
 * read nothing and sets one unit — to what it was, or to another — keeps
 * none of the rest.
 */
function keyValuePairs(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  return Object.keys(v).map(k => ({ g: '', id: k + '\u0001' + stable(v[k]) }));
}

/**
 * The crew scheduler's bookings ({ assignments: { date: [booking] } }, by id
 * wherever they are dated) and its site times and notes ({ siteTimes: { date:
 * { job: text } } }, by date and job).
 */
function schedulerEntries(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  const out = [];
  const a = v.assignments;
  if (a && typeof a === 'object' && !Array.isArray(a)) {
    for (const d of Object.keys(a)) if (Array.isArray(a[d])) for (const el of a[d]) out.push({ g: 'a', el });
  }
  const t = v.siteTimes;
  if (t && typeof t === 'object' && !Array.isArray(t)) {
    for (const d of Object.keys(t)) {
      const day = t[d];
      if (day && typeof day === 'object' && !Array.isArray(day)) {
        for (const job of Object.keys(day)) out.push({ g: 't', id: d + '\u0001' + job });
      }
    }
  }
  return out;
}

/**
 * A job's construction schedule ({ header, rows: [task | milestone |
 * divider] }). A row with nothing in it — the empty one a new schedule starts
 * with, one just added — is not counted as stored: a template applied over
 * two of those wipes nothing.
 */
const CS_FIELDS = ['description', 'start', 'end', 'duration', 'deliverable', 'code', 'subcode'];
function scheduleRows(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Array.isArray(v.rows)) return [];
  return v.rows.map(el => ({
    g: '',
    el,
    countable: Boolean(el && typeof el === 'object'
      && (CS_FIELDS.some(f => el[f] != null && String(el[f]).trim() !== '') || Number(el.pct) > 0)),
  }));
}

/** The array a quarry tab owns, less the rows another writer put in it (their ids carry `prefix`). */
function ownRowsOf(prefix) {
  return v => topArray(v).filter(e => !(e.el && typeof e.el === 'object' && String(e.el.id || '').startsWith(prefix)));
}

/**
 * The quarry's royalty owners ({ pit: [owner] }). quarry.html saves a new
 * owner at once with no rate and no floor, but drops every such owner at each
 * read (normalizeOwners: neither above 0 once rounded to four places; none,
 * or not a number, is 0). Counted, those owners made every later add look
 * like a page that had not read the list, and it was refused for good:
 * reloading drops them again. So they are not counted as stored, though they
 * still hold a small list above the floors (floorAll, above).
 */
function royaltyOwners(v) {
  const set = n => Number.isFinite(n) && Math.round(n * 10000) > 0;
  return arraysIn(null)(v).map(e => (set(Number(e.el && e.el.rate)) || set(Number(e.el && e.el.floor))
    ? e : { ...e, countable: false }));
}

/**
 * A CRM log (logged touches, status changes), each entry stamped `at`. The
 * save that adds an entry drops, on purpose, those older than the log keeps
 * (tracker.html: touches 730 days, status changes 400). Those are not counted
 * as stored, so a save that ages most of a log out is not taken for a wipe:
 * it was refused from every tab, every time, and reloading did not help. The
 * age here is 2 days short of the page's, so a computer whose clock runs up
 * to 2 days ahead of the server's drops only entries not counted here. An
 * entry whose time cannot be read counts. Old entries still hold a small log
 * above the floors (floorAll, above). And a log loses nothing else: entries
 * are only ever added, so a save that keeps none of even one recent entry is
 * from a tab that does not have it (minReplace 1) — after a save aged the rest
 * out, a colleague's call is all that is stored, and a tab whose copy is from
 * before it would otherwise erase it.
 */
function crmLog(days) {
  return v => {
    const cutoff = Date.now() - days * 86400000;
    return topArray(v).map(e => {
      const at = e.el && typeof e.el === 'object' ? Date.parse(e.el.at) : NaN;
      return Number.isFinite(at) && at < cutoff ? { ...e, countable: false } : e;
    });
  };
}

// Turf's companies list holds its schools too; Paving and Kiewit have none.
const CRM_NOUNS = {
  people: 'contacts', companies: 'companies', opportunities: 'opportunities',
  fields: 'fields', touches: 'logged touches', status_log: 'status changes',
};
function crmNoun(k) {
  if (k === 'fct_crm_companies') return 'companies and schools';
  return CRM_NOUNS[k.replace(/^fct_(?:paving_|kiewit_)?crm_/, '')];
}

/**
 * The lists guarded, by key (without the company prefix). `what` names the
 * entries for the message, which puts "saved" before it. Defaults:
 * minReplace 2, minHalf 6, requireAdd; floorAll off (a construction
 * schedule's empty rows, for one, are no more than a placeholder).
 */
const SPECS = [
  { test: k => /^fct_(?:paving_|kiewit_)?crm_(people|companies|opportunities|fields)$/.test(k),
    what: crmNoun, entries: topArray },
  { test: k => /^fct_(?:paving_|kiewit_)?crm_touches$/.test(k),    what: crmNoun, entries: crmLog(730 - 2), floorAll: true, minReplace: 1 },
  { test: k => /^fct_(?:paving_|kiewit_)?crm_status_log$/.test(k), what: crmNoun, entries: crmLog(400 - 2), floorAll: true, minReplace: 1 },
  { test: k => /^fct_(?:kiewit_)?conschedule_templates$/.test(k),
    what: () => 'schedule templates', entries: topArray, minReplace: 1 },
  { test: k => /^fct_(?:kiewit_)?conschedule_[a-zA-Z0-9_-]+$/.test(k) && !/_templates$/.test(k),
    what: () => 'schedule rows', entries: scheduleRows },
  { test: k => /^fct_(?:paving_|kiewit_)?scale_manual$/.test(k),
    what: () => 'Scale of Economy entries', entries: topArray },
  { test: k => /^fct_(?:paving_|kiewit_)?soe_units$/.test(k),
    what: () => 'unit settings', entries: keyValuePairs, requireAdd: false },
  { test: k => k === 'fct_quarry_sales',    what: () => 'sales',            entries: ownRowsOf('qss-') },
  { test: k => k === 'fct_quarry_daily',    what: () => 'daily entries',    entries: ownRowsOf('tsq-') },
  { test: k => k === 'fct_quarry_crushing', what: () => 'crushing entries', entries: ownRowsOf('tsq-') },
  { test: k => k === 'fct_quarry_inventory', what: () => 'inventory entries', entries: arraysIn(['openings', 'adjustments']) },
  { test: k => k === 'fct_quarry_lists',    what: () => 'list items',       entries: arraysIn(null) },
  { test: k => k === 'fct_quarry_royalty',  what: () => 'royalty owners',   entries: royaltyOwners, floorAll: true },
  { test: k => k === 'fct_quarry_royalty_periods',  what: () => 'locked royalty months', entries: topKeys, requireAdd: false },
  { test: k => k === 'fct_quarry_salestax_periods', what: () => 'filed sales-tax periods', entries: topKeys, requireAdd: false },
  { test: k => k === 'fct_quarry_monthly_fixed',    what: () => 'monthly fixed costs', entries: keysTwoDeep, requireAdd: false },
  // A booking moved to another job or day is a new one (a new id). A store
  // of fewer than 20 is a company just starting, where moving a crew is most
  // of it; past that, nothing on the board drops half the bookings ever made.
  { test: k => k === 'fct_scheduler_assignments',
    what: () => 'bookings and site times', entries: schedulerEntries, requireAdd: false, minReplace: 20, minHalf: 20 },
  { test: k => k === 'fct_scheduler_crews', what: () => 'crews', entries: arraysIn(['crews']), requireAdd: false },
  { test: k => k === 'fct_intercompany_companies', what: () => 'intercompany companies', entries: topArray },
  { test: k => k === 'fct_lucius_locations', what: () => 'locations', entries: topArray },
];

// The job pages' trucking list, which /api/trucking keeps under
// fct_trucking:<division>.
const TRUCKING_SPEC = { what: () => 'trucking entries', entries: topArray };

/** The rule for a key (company prefix off), or null where it guards nothing. */
function wipeSpecFor(key) {
  const k = String(key || '');
  if (/^fct_trucking:[a-z]+$/.test(k)) return TRUCKING_SPEC;
  return SPECS.find(s => s.test(k)) || null;
}

/** JSON with every object's keys sorted, so the same content reads the same. */
function stable(v) {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
}

// An entry's id, where it has one: its own (`e.id`, for keys and pairs), or
// the `id` of the object it is.
function idOf(e) {
  if (e.id !== undefined) return String(e.id);
  const el = e.el;
  if (el && typeof el === 'object' && !Array.isArray(el) && el.id !== undefined && el.id !== null && el.id !== '') {
    return String(el.id);
  }
  return null;
}

// What an entry holds, less its id: how one without an id is matched.
function contentOf(e) {
  const el = e.el;
  if (el && typeof el === 'object' && !Array.isArray(el)) {
    const { id, ...rest } = el;   // eslint-disable-line no-unused-vars
    return e.g + '\u0002' + stable(rest);
  }
  return e.g + '\u0002' + stable(el);
}

/**
 * T, K and A (above) for a save of `incoming` over `stored`, by `spec`, and
 * `all`, every entry stored, counted or not. Entries are matched by id first;
 * only those left over are compared by content, so the usual save — every id
 * still there — is cheap however long the list.
 */
function census(spec, stored, incoming) {
  const S = spec.entries(stored);
  const I = spec.entries(incoming);
  const inIds = new Set();
  for (const e of I) { const id = idOf(e); if (id !== null) inIds.add(e.g + '\u0001' + id); }
  const stIds = new Set();
  for (const e of S) { const id = idOf(e); if (id !== null) stIds.add(e.g + '\u0001' + id); }

  const counted = S.filter(e => e.countable !== false);
  const T = counted.length;
  const sLeft = [];          // stored entries (any) not found by id
  let K = 0;
  for (const e of S) {
    const id = idOf(e);
    const found = id !== null && inIds.has(e.g + '\u0001' + id);
    if (found) { if (e.countable !== false) K++; }
    else sLeft.push(e);
  }
  const iLeft = [];          // incoming entries not found by id
  for (const e of I) {
    const id = idOf(e);
    if (!(id !== null && stIds.has(e.g + '\u0001' + id))) iLeft.push(e);
  }
  let A = iLeft.length;
  if (sLeft.length && iLeft.length) {
    // Only entries that are objects or plain values can match by content;
    // a key or a pair (e.el undefined) has nothing to compare but its id.
    const comparable = e => e.el !== undefined;
    const inContent = new Map();
    for (const e of iLeft) if (comparable(e)) { const c = contentOf(e); inContent.set(c, (inContent.get(c) || 0) + 1); }
    const stContent = new Set();
    for (const e of sLeft) {
      if (!comparable(e)) continue;
      const c = contentOf(e);
      stContent.add(c);
      if (e.countable !== false && inContent.get(c) > 0) { K++; }
    }
    A = iLeft.filter(e => !(comparable(e) && stContent.has(contentOf(e)))).length;
  }
  return { T, K, A, all: S.length };
}

/**
 * The refusal for a save of `incoming` over `stored` under `key`, or null
 * where it may go through. `exempt` is ?force=1 or a baseUpdatedAt that
 * matched (see above).
 */
function checkWipe(key, stored, incoming, exempt) {
  if (exempt) return null;
  const spec = wipeSpecFor(key);
  if (!spec) return null;
  const { T, K, A, all } = census(spec, stored, incoming);
  const minReplace = spec.minReplace || 2;
  const minHalf = spec.minHalf || 6;
  const requireAdd = spec.requireAdd !== false;
  const adds = A >= 1 || !requireAdd;
  // The size the floors are measured against (floorAll, above). What would
  // be lost is still T - K, so a list with nothing that counts is let through.
  const size = spec.floorAll ? all : T;
  const replaces = T >= 1 && size >= minReplace && K === 0 && adds;
  const halves = size >= minHalf && K * 2 < T && adds;
  if (!replaces && !halves) return null;
  const lost = T - K;
  const what = spec.what(key);
  return {
    T, K, A,
    body: {
      error: 'Reload',
      detail: `Not saved: it would have erased ${lost} saved ${what} that this page does not have — `
        + 'it may not have loaded them. Reload the page, then make the change again.',
      wipe: { stored: T, kept: K, added: A },
    },
  };
}

// One line of the log, whatever it is handed: no line breaks, and not long.
const logText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max);

/**
 * Answer a refusal: logged first, with what would have been lost, the
 * account, the page's build (0: it named none) and the browser — the log is
 * how a tab still doing this is found. Never throws on the log.
 */
function refuseWipe(res, req, who, key, refusal) {
  try {
    const h = (req && req.headers) || {};
    const user = who && (who.username || who.userId);
    console.warn(`[wipe-guard] refused a save of ${logText(key, 120)}: keeps ${refusal.K} of ${refusal.T} stored, ${refusal.A} new`
      + ` — user ${logText(user, 80) || 'unknown'}${who && who.companyCode ? ` (${logText(who.companyCode, 40)})` : ''}`
      + `, page ${logText(h.referer || h.referrer, 120) || 'not named'}, page build ${pageRev(req)}`
      + `, browser ${logText(h['user-agent'], 160) || 'not named'}`);
  } catch { /* the answer below is what matters */ }
  return res.status(409).json(refusal.body);
}

/** The answer when the stored value could not be read to check the save. */
function refuseUnchecked(res, key) {
  console.error(`[wipe-guard] could not read ${logText(key, 120)} to check a save; refused`);
  return res.status(503).json({
    error: 'Unavailable',
    detail: 'The server could not check this save against what is stored, so nothing was saved. Try again in a moment.',
  });
}

module.exports = { wipeSpecFor, checkWipe, refuseWipe, refuseUnchecked, census, stable };
