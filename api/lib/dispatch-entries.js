'use strict';
/**
 * The two dispatch boards (Truck Tracking's trucking board and labor board),
 * written only on the version read (api/lib/blob-entries.js), by three ways in:
 *
 *   handleOp      POST /api/scheduler/trucking { rid?, key, op, date, id,
 *                 row | fields, expect? }: one haul at a time (add, set,
 *                 remove, restore). No page sends one yet.
 *   saveCall      POST /api/scheduler/trucking { key, base, rows }: the crew
 *                 Scheduler's own save of the hauls it shows (scheduler.html
 *                 flushTrucking and its keepalive), as today: the rows as it
 *                 read them and as they stand, replayed by id onto the board
 *                 as it is now.
 *   saveWhole     PUT /api/data/fct_trucking_schedule (and the labor board)
 *                 { value }: trucking.html's whole saves (schedFlush and its
 *                 keepalive), merged onto the stored board by haul id.
 *
 * Each runs under casBlob: a write that lands between this one's read and its
 * write sends it round again on the board as it now is, so nothing another
 * person saved in between is lost. A whole save, or the Scheduler's, is never
 * answered Busy (past six misses it takes the key's five-second lease).
 *
 * The board as stored (its shape kept, so every reader reads it as before):
 *   { version: 1, assignments: { <date>: [haul] }, hidden: [driver],
 *     deleted: { <haul id>: { the haul's non-empty fields, _d, removedAt,
 *     removedBy } } }
 * `deleted` is the board's archive, which the Records view and its CSV read:
 * always an object keyed by haul id, never written as anything else.
 *
 * Deletes stay deleted. Every removal from now on also leaves a dispatch_haul
 * tombstone (record_tombstones: the server's time, the login, `via` op, mathis
 * or whole-save), and every way in reads them: a haul deleted is not put back
 * by an old tab's save, a keepalive or the Scheduler's save, whoever's tab it
 * is (answered in `deleted`, and the copy kept in record_tombstone_rejects).
 * The one way back is the same login's own Undo within 24 hours: an op
 * `restore` of its own remove, or the Scheduler's next save carrying back a
 * haul its own save removed (scheduler.html's Ctrl+Z). trucking.html has no
 * Undo of a haul's delete, so its whole saves never put one back, not even
 * the same login's (an older tab of that login is not an Undo). An archive
 * entry with no tombstone, for a haul not on the board (a delete made before
 * this change), blocks a re-add by anyone and is never lifted: its removedBy
 * and removedAt were written by a browser. An archive entry for a haul that
 * is on the board is ignored.
 *
 * A haul added since a copy was read is kept by that copy's save, whoever
 * added it (the same login's other tab or device included): trucking.html
 * takes a haul off only with its Delete button, which archives it in the same
 * save (an explicit delete, below). Hauls carry no login: who added one is
 * never stored (`_ab` is dropped on every write), so no answer carries it.
 * When the copy was read is told by the hauls it read back (those carrying
 * `_l`): the tab's own adds, saved since with no read between, tell nothing.
 *
 * Changes to a haul: every write that changes a haul's fields or day leaves
 * a 48-hour history note of what it changed (ops, the Scheduler's save, and
 * whole saves too), and a whole save's copy of a haul is weighed against the
 * notes since that haul was read (spec 2.4, by haul): a field, or the day,
 * the copy holds at the value it had when read is stale and the board's
 * stands; any other value is the tab's change and is taken.
 *
 * Who may change what (the owner's answer of 2026-12-25: level 1 changes no
 * haul, level 2 only hauls dated today onward, on the crew Scheduler and on
 * Truck Tracking; "today" is the office's day, America/New_York). One reach
 * per way in (reachOf): 'any' date, 'from' the office's day on (a haul's old
 * date and any new one), or 'none'.
 *   whole PUTs    by the Truck Tracking level (levelFor: a login with no role
 *                 map by its account role, as the page and api/data read
 *                 it). Level 3, admin, platform admin: any. Level 2: from.
 *                 Level 1, sales, no access: none.
 *   the call      by the Scheduler level, with an explicit role map (the
 *                 page opens only with one). Level 3, admin, platform admin:
 *                 any, as before. Level 2: from. Anyone else: none. A stored
 *                 haul dated before the office's day is, to a level 2, an id
 *                 the board never held (answered as not saved, no date).
 *   ops           (no page sends one) the wider of the two divisions, each
 *                 by an explicit role map: Truck Tracking level 3 or admin,
 *                 or a platform admin, any date; Truck Tracking level 2, or
 *                 Scheduler level 2, 3 or admin, from the office's day (a
 *                 Scheduler-only login is answered about a haul dated before
 *                 that day as about an id the board never held; a Truck
 *                 Tracking level 2 gets the date refusal). Level 1 in both,
 *                 sales, no access and a login with no role map: 403.
 * A whole save or the call is never refused for the level: what is in reach
 * is stored, and each change out of reach is left as stored (a refused add
 * is not stored, a refused delete leaves the haul, so a driver's report keeps
 * it) and answered in `notSaved` (ids only, never a date) with the `reach`
 * the save was weighed at ('none' or 'from'); a refused add's id also comes
 * back in `deleted`, so a page opened before this change drops it.
 * A refused change leaves no tombstone, archive entry or history note. Below
 * level 3 a whole save's new archive entry is taken only with a delete taken
 * in that save (level 2: also a tab's add-then-delete dated from the office's
 * day); never for a haul live on the board or in the copy. Level 1 does not
 * change which drivers are hidden. A whole save's change out of reach that
 * only renames a driver, customer or unit is taken when it is a Manage Lists
 * merge or unit rename of the whole name, saved after its lists save: the
 * company's stored Truck Tracking lists hold the new name, not the old, and
 * record the old as renamed into the new or as removed, and the copy renames
 * every haul the board holds on the old name (fencedWhole). Refusals go to
 * the server log.
 * No haul carries money; nothing here is redacted.
 */

const BE = require('./blob-entries');
const { hasDivisionAccess, levelFor } = require('./auth');
const { MATHIS_RID_RE, opsPrint } = require('./list-entries');
const { todayIn } = require('./equipment-metrics');
const { syncForKey } = require('./sync-normalized');

const KEYS = Object.freeze(['fct_trucking_schedule', 'fct_trucking_labor_schedule']);
const KEY_RE = /^fct_trucking_(?:labor_)?schedule$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFFICE_TZ = 'America/New_York';
// The fields of a haul an op may write: the dispatch editor's
// (trucking.html schedSaveEditor). `date` moves it (set only).
const OP_FIELDS = Object.freeze(['driver', 'division', 'project_id', 'project', 'material', 'customer',
  'unit', 'location', 'address', 'start', 'end', 'notes']);
const MAX_TEXT = 1000;
const MAX_ID = 200;
const EDIT_LEVELS = Object.freeze(['level2', 'level3', 'admin']);
// The levels whose changes to a haul reach every date.
const ANY_LEVELS = Object.freeze(['level3', 'admin']);
// The fields a Manage Lists merge or unit rename changes on a haul, and the
// Truck Tracking list each is checked against.
const RENAME_FIELDS = Object.freeze({ driver: 'drivers', customer: 'customers', unit: 'units' });
// A Mathis card's request is marked in-process by the action layer
// (api/lib/mathis-actions/invoke.js); a card's rid from anywhere else is not
// the card's (list-entries.js does the same).
const MATHIS_CALL = Symbol.for('fct.mathis-call');
// The history-note field that records a haul's move to another date.
const DATE_NOTE = '_date';
// What the Scheduler's save files its changes under, in the history notes
// (an old tab's whole save weighs every note, whoever wrote it).
const VIA_SCHEDULER = 'scheduler';
// An archive entry with no tombstone row, as a tombstone: never lifted.
const VIA_ARCHIVE = 'archive';
// The login a whole save's merge is told it is (never a real one): the
// engine's two same-login rules then treat the caller as anyone else, so an
// older tab of the same login neither drops that login's new haul nor puts
// back a haul it deleted. Never stored (`_ab` is dropped on every write).
const NO_LOGIN = `@@dispatch-${require('crypto').randomBytes(9).toString('hex')}@@`;
const { VIA, STAMPS, PH, UNDO_HOURS } = BE;

// The store. Defined once per process (a test that loads this file again
// reuses it).
const STORE_SYM = Symbol.for('fct.blob-store.dispatch_haul');
function defineOnce() {
  try {
    globalThis[STORE_SYM] = BE.defineStore({
      kind: 'dispatch_haul', key: KEY_RE, division: 'trucking', shape: 'map-of-arrays', path: ['assignments'], id: 'id',
    });
  } catch (err) {
    if (!globalThis[STORE_SYM]) throw err;
  }
  return globalThis[STORE_SYM];
}
const STORE = defineOnce();

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const canon = v => (Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const sameValue = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));
const withoutStamps = e => {
  if (!isObj(e)) return e;
  const o = {};
  for (const k of Object.keys(e)) if (!STAMPS.includes(k)) o[k] = e[k];
  return o;
};
const tombAgeOk = t => t && Number.isFinite(Number(t.age_ms)) && Number(t.age_ms) < UNDO_HOURS * 3600 * 1000;
const notBefore = (a, b) => BE.sameVersion(a, b) || BE.later(a, b);

// ── Answers ───────────────────────────────────────────────────────────────
const NOT_A_BOARD = Object.freeze({ error: 'Invalid', detail: 'A dispatch board is saved as an object of dates, so nothing was saved.' });
const PATCH_REFUSED = Object.freeze({
  error: 'Refused',
  detail: 'A dispatch board is saved whole or changed one haul at a time, not in parts, so nothing was saved.',
});
const NO_ARM = Object.freeze({
  error: 'Forbidden',
  detail: 'Changing a haul one at a time takes level 2 or above in Truck Tracking or the Scheduler (level 2: hauls dated today or later).',
});
const OLD_DELETE = Object.freeze({
  error: 'Refused',
  detail: 'This haul was deleted before deletes were kept on the server, so it cannot be put back here.',
});
const MOVED_ONTO = Object.freeze({
  error: 'Conflict',
  detail: 'That date already holds a haul with this id, so it was not moved.',
});
// A haul id already used by a haul outside what this login's Scheduler
// window shows: refused without saying whether it is on the board, deleted,
// or when.
const ID_TAKEN = Object.freeze({
  error: 'Refused',
  detail: 'That haul id is already used, so nothing was saved.',
});

// ── The board ─────────────────────────────────────────────────────────────
/**
 * A board as every reader reads it: a value that is not an object, or an
 * `assignments` that is not one, holds no hauls; a day that is not a list
 * holds none (driver/schedule.js rowsOn, board.js, trucking.html's loader).
 * The archive is an object keyed by id, else empty; `hidden` a list.
 */
function boardOf(v) {
  const raw = isObj(v) ? v : {};
  const a = isObj(raw.assignments) ? raw.assignments : {};
  const assignments = {};
  for (const d of Object.keys(a)) if (Array.isArray(a[d])) assignments[d] = a[d];
  return {
    raw, value: Object.assign({}, raw, { assignments }),
    deleted: isObj(raw.deleted) ? raw.deleted : {},
    hidden: Array.isArray(raw.hidden) ? raw.hidden : [],
  };
}
/** The board's hauls by id: Map id → { entry, group }. */
function liveOf(value) {
  const got = BE.listEntries(STORE, value);
  return new Map(got.list.map(x => [x.id, x]));
}
/** `value` with its hauls replaced by `items` and its empty days left out. */
function withItems(value, items) {
  const out = BE.rebuild(STORE, value, items.map(x => ({ entry: x.entry, group: x.group })));
  return withoutAb(withoutEmptyDays(out));
}
function withoutEmptyDays(value) {
  if (!isObj(value) || !isObj(value.assignments)) return value;
  const a = {};
  for (const d of Object.keys(value.assignments)) if (!Array.isArray(value.assignments[d]) || value.assignments[d].length) a[d] = value.assignments[d];
  return Object.assign({}, value, { assignments: a });
}
const withoutLatest = value => {
  if (!isObj(value) || !isObj(value.assignments)) return value;
  const a = {};
  for (const d of Object.keys(value.assignments)) {
    a[d] = Array.isArray(value.assignments[d])
      ? value.assignments[d].map(e => { if (!isObj(e)) return e; const o = Object.assign({}, e); delete o._l; return o; })
      : value.assignments[d];
  }
  return Object.assign({}, value, { assignments: a });
};

/** `value` with no haul carrying `_ab` (who added it): never stored on a board. */
function withoutAb(value) {
  if (!isObj(value) || !isObj(value.assignments)) return value;
  let any = false;
  const a = {};
  for (const d of Object.keys(value.assignments)) {
    a[d] = Array.isArray(value.assignments[d])
      ? value.assignments[d].map(e => { if (!isObj(e) || !has(e, '_ab')) return e; any = true; const o = Object.assign({}, e); delete o._ab; return o; })
      : value.assignments[d];
  }
  return any ? Object.assign({}, value, { assignments: a }) : value;
}

/** The record a removed haul leaves in the archive: the row as it stood, its day, when (the server's clock) and who. As trucking.js has always written it, and as trucking.html's Delete button does. */
function archiveEntry(row, date, username) {
  const lean = {};
  Object.keys(isObj(row) ? row : {}).forEach(k => { const v = row[k]; if (v !== '' && v != null && k !== '_d') lean[k] = v; });
  lean._d = date;
  lean.removedAt = new Date().toISOString();
  lean.removedBy = username || '';
  return lean;
}
/** An archive entry as the haul it was (its own fields, without the archive's). */
function archivedHaul(entry) {
  const o = {};
  for (const k of Object.keys(isObj(entry) ? entry : {})) if (!['_d', 'removedAt', 'removedBy'].includes(k)) o[k] = entry[k];
  return o;
}
/**
 * The tombstones a write weighs: the tombstone rows read (ctx.tombs), and an
 * archive entry with no row, for a haul not on the board (a delete made
 * before this change), counted as one no save lifts. A row wins over an
 * archive entry for the same id.
 */
function tombsOf(ctxTombs, board, live) {
  const tombs = new Map(ctxTombs);
  for (const id of Object.keys(board.deleted)) {
    const e = board.deleted[id];
    if (tombs.has(id) || live.has(id) || !isObj(e)) continue;
    tombs.set(id, { id, via: VIA_ARCHIVE, by: null, reason: 'deleted', snapshot: { entry: archivedHaul(e), group: e._d === undefined ? null : e._d }, age_ms: null });
  }
  return tombs;
}
const snapOf = t => (isObj(t.snapshot) && has(t.snapshot, 'entry') ? t.snapshot : { entry: t.snapshot, group: null });

// ── Who ───────────────────────────────────────────────────────────────────
/**
 * What this login may change one haul at a time: per division, 'edit' (level
 * 2, 3 or admin, with an explicit role there), 'view', or null; `truckingAny`
 * where its Truck Tracking edit reaches every date (level 3 or admin). A
 * platform admin edits both, on any date.
 */
function armsOf(payload) {
  if (!payload) return { trucking: null, scheduler: null };
  if (payload.isPlatformAdmin) return { trucking: 'edit', scheduler: 'edit', platform: true, truckingAny: true };
  const level = division => {
    const dr = payload.divisionRoles;
    const own = isObj(dr) ? dr[division] : null;
    if (!own || own === 'no_access' || !hasDivisionAccess(payload, division)) return null;
    return levelFor(payload, division);
  };
  const t = level('trucking'), s = level('scheduler');
  const arm = l => (l === null ? null : EDIT_LEVELS.includes(l) ? 'edit' : 'view');
  return { trucking: arm(t), scheduler: arm(s), truckingAny: ANY_LEVELS.includes(t) };
}
const canEditSome = arms => arms.trucking === 'edit' || arms.scheduler === 'edit';
/**
 * How far this login's changes to a haul reach on one way in: 'any' date,
 * 'from' the office's day on, or 'none' (the header).
 *   'whole'  trucking.html's whole saves: the Truck Tracking level, read as
 *            the page and api/data read it (a login with no role map by its
 *            account role);
 *   'call'   the crew Scheduler's save: the Scheduler level, with a role map;
 *   'op'     the wider of the two, each by a role map (armsOf).
 */
function reachOf(payload, path) {
  if (!payload) return 'none';
  if (payload.isPlatformAdmin) return 'any';
  if (path === 'op') {
    const arms = armsOf(payload);
    return arms.truckingAny ? 'any' : canEditSome(arms) ? 'from' : 'none';
  }
  const division = path === 'call' ? 'scheduler' : 'trucking';
  if (!hasDivisionAccess(payload, division)) return 'none';
  if (path === 'call' && !isObj(payload.divisionRoles)) return 'none';
  const level = levelFor(payload, division);
  return ANY_LEVELS.includes(level) ? 'any' : level === 'level2' ? 'from' : 'none';
}
/** Whether a reach takes a haul dated `date` (an old date or a new one). */
const inReach = (reach, today) => date => reach === 'any'
  || (reach === 'from' && typeof date === 'string' && DATE_RE.test(date) && date >= today);
/** The office's day now. */
const officeDay = () => todayIn(OFFICE_TZ, new Date(Date.now()));
/**
 * Null where `arms` may change a haul on every one of `dates`, else the
 * answer. Only ever given dates the caller may see: its own (an add's, a
 * move's new one), or a stored haul's where its Truck Tracking level shows
 * the whole board; a stored haul outside a Scheduler-only login's window is
 * answered as not there (opMutate), never with its date.
 */
function dateRefusal(arms, dates, today) {
  if (arms.truckingAny) return null;
  if (!canEditSome(arms)) return { status: 403, body: NO_ARM };
  const early = dates.filter(d => typeof d !== 'string' || d < today);
  if (!early.length) return null;
  return {
    status: 403,
    body: { error: 'Forbidden', detail: `Your level changes hauls dated today (${today}) or later; this change reaches ${early[0]}, so it was not saved.` },
  };
}

// ── The ops ───────────────────────────────────────────────────────────────
function text(v, field) {
  if (typeof v !== 'string') return `${field} is text.`;
  if (v.length > MAX_TEXT) return `${field} is ${MAX_TEXT} characters at most.`;
  return null;
}
/** The request as the ops take it, or { error }. */
function readOp(body) {
  const b = isObj(body) ? body : {};
  const out = { key: String(b.key || ''), op: b.op };
  if (!KEYS.includes(out.key)) return { error: 'Unknown trucking schedule key' };
  if (!['add', 'set', 'remove', 'restore'].includes(out.op)) return { error: 'op is add, set, remove or restore.' };
  if (b.rid !== undefined && b.rid !== null) {
    if (typeof b.rid !== 'string' || !b.rid || b.rid.length > MAX_ID) return { error: `rid is text of 1 to ${MAX_ID} characters.` };
    out.rid = b.rid;
  }
  const row = out.op === 'add' ? b.row : undefined;
  const idGiven = b.id !== undefined && b.id !== null && b.id !== '' ? b.id : (isObj(row) ? row.id : undefined);
  if (typeof idGiven !== 'string' || !idGiven || idGiven.length > MAX_ID || idGiven.trim() !== idGiven) {
    return { error: `Name the haul (id): text of 1 to ${MAX_ID} characters.` };
  }
  out.id = idGiven;
  if (b.date !== undefined && b.date !== null && (typeof b.date !== 'string' || !DATE_RE.test(b.date))) return { error: 'date is YYYY-MM-DD.' };
  if (out.op === 'add') {
    if (typeof b.date !== 'string') return { error: 'An add names its date (YYYY-MM-DD).' };
    out.date = b.date;
    if (!isObj(row)) return { error: 'An add carries the haul (row).' };
    if (row.id !== undefined && row.id !== out.id) return { error: 'The haul carries another id than the one named.' };
    const entry = {};
    for (const f of Object.keys(row)) {
      if (f === 'id') continue;
      if (!OP_FIELDS.includes(f)) return { error: `${f} is not a field of a haul.` };
      const why = text(row[f], f);
      if (why) return { error: why };
      entry[f] = row[f];
    }
    if (!String(entry.driver || '').trim()) return { error: 'A haul names its driver.' };
    out.row = entry;
  }
  if (out.op === 'set') {
    if (!isObj(b.fields) || !Object.keys(b.fields).length) return { error: 'A set carries the fields it changes.' };
    const fields = {};
    for (const f of Object.keys(b.fields)) {
      if (f === 'date') {
        if (typeof b.fields.date !== 'string' || !DATE_RE.test(b.fields.date)) return { error: 'date is YYYY-MM-DD.' };
      } else {
        if (!OP_FIELDS.includes(f)) return { error: `${f} is not a field of a haul.` };
        const why = text(b.fields[f], f);
        if (why) return { error: why };
        if (f === 'driver' && !b.fields.driver.trim()) return { error: 'A haul names its driver.' };
      }
      fields[f] = b.fields[f];
    }
    out.fields = fields;
  }
  if (b.expect !== undefined) {
    if (!['set', 'remove'].includes(out.op)) return { error: `A ${out.op} carries no expect.` };
    if (!isObj(b.expect)) return { error: 'expect is the haul as read.' };
    out.expect = b.expect;
  }
  return out;
}

/**
 * The mutate of one op on the stored board (a server-built base: never one
 * the caller sends). The date rule is weighed on the haul as stored.
 *
 * A login whose only way to change a haul is the Scheduler's (level 2 and up,
 * hauls from the office's day on) is answered about a haul dated before that
 * day, live or deleted, exactly as about an id the board never held (409
 * Gone), before anything else is weighed: the Scheduler board does not show
 * those hauls, so no answer says whether one is there, deleted, or when. The
 * 403 of the date rule names only dates the caller sent (an add's, a move's).
 */
function opMutate(req, { who, arms, today }) {
  const id = req.id;
  // The Scheduler's window bounds what this login may learn of the board.
  const windowed = arms.trucking !== 'edit';
  const unseen = date => windowed && (typeof date !== 'string' || date < today);
  return (stored, ctx) => {
    const board = boardOf(stored);
    const got = BE.listEntries(STORE, board.value);
    const items = got.all.map(x => ({ id: x.id, entry: x.entry, group: x.group }));
    const at = items.findIndex(x => x.id === id);
    const cur = at >= 0 ? items[at] : null;
    const tomb = ctx.tombs.get(id);
    const archive = Object.assign({}, board.deleted);
    const next = list => Object.assign(withItems(board.value, list), { hidden: board.hidden, deleted: archive });
    // The date first, then `expect`: a Conflict shows the haul as stored,
    // which the date rule may not let this login see.
    const expectMiss = () => {
      if (req.expect === undefined) return null;
      if (BE.printOf(STORE, cur.entry) !== BE.printOf(STORE, req.expect)) {
        return { status: 409, body: { error: 'Conflict', detail: 'That haul was changed by someone else since it was read, so nothing was saved.', entry: cur.entry, date: cur.group } };
      }
      return null;
    };
    const snapDate = t => { const g = snapOf(t).group; return typeof g === 'string' ? g : null; };
    const archivedDate = e => (isObj(e) && typeof e._d === 'string' ? e._d : null);
    if (req.op === 'add') {
      const why = dateRefusal(arms, [req.date], today);
      if (why) return why;
      const raw = items.find(x => x.id === null && isObj(x.entry) && String(x.entry.id) === id);
      const taken = cur || raw;
      if (taken) return { status: 409, body: unseen(taken.group) ? ID_TAKEN : BE.ALREADY_THERE };
      if (tomb) return { status: 409, body: unseen(snapDate(tomb)) ? ID_TAKEN : BE.WAS_REMOVED };
      if (isObj(board.deleted[id])) return { status: 409, body: unseen(archivedDate(board.deleted[id])) ? ID_TAKEN : BE.WAS_REMOVED };
      const entry = Object.assign({ id }, req.row, { _c: PH, _t: PH });
      return { value: next(items.concat([{ id, entry, group: req.date }])), answer: { op: 'add', id, date: req.date, entry } };
    }
    if (req.op === 'set') {
      if (!cur || unseen(cur.group)) return { status: 409, body: BE.GONE };
      const to = has(req.fields, 'date') ? req.fields.date : cur.group;
      const why = dateRefusal(arms, to === cur.group ? [cur.group] : [cur.group, to], today);
      if (why) return why;
      const miss = expectMiss();
      if (miss) return miss;
      if (to !== cur.group && items.some(x => x !== cur && x.group === to && isObj(x.entry) && String(x.entry.id) === id)) {
        return { status: 409, body: MOVED_ONTO };
      }
      const entry = Object.assign({}, cur.entry);
      const before = {}, after = {};
      for (const f of Object.keys(req.fields)) {
        if (f === 'date') continue;
        if (sameValue(entry[f], req.fields[f])) continue;
        before[f] = has(entry, f) ? entry[f] : null;
        after[f] = req.fields[f];
        entry[f] = req.fields[f];
      }
      if (to !== cur.group) { before[DATE_NOTE] = cur.group; after[DATE_NOTE] = to; }
      if (!Object.keys(after).length) return { write: false, answer: { op: 'set', id, date: cur.group, entry: cur.entry } };
      entry._t = PH;
      // A move keeps the id: the driver's report filed against it
      // (trucking_driver_reports) is not touched.
      const list = to === cur.group
        ? items.map(x => (x === cur ? { id, entry, group: cur.group } : x))
        : items.filter(x => x !== cur).concat([{ id, entry, group: to }]);
      return { value: next(list), notes: [{ id, op: 'set', before, after }], answer: { op: 'set', id, date: to, entry } };
    }
    if (req.op === 'remove') {
      if (!cur || unseen(cur.group)) return { status: 409, body: BE.GONE };
      const why = dateRefusal(arms, [cur.group], today);
      if (why) return why;
      const miss = expectMiss();
      if (miss) return miss;
      // The archive's entry for this delete, in place of any older one (left
      // from before a restore).
      archive[id] = archiveEntry(cur.entry, cur.group, who);
      return {
        value: next(items.filter(x => x !== cur)),
        tombs: [{ id, snapshot: { entry: cur.entry, group: cur.group }, reason: 'deleted' }],
        answer: { op: 'remove', id, date: cur.group },
      };
    }
    // restore: the same login's own delete, within 24 hours (the tombstone).
    if (cur) return { status: 409, body: unseen(cur.group) ? BE.GONE : BE.ALREADY_THERE };
    if (!tomb) {
      const e = board.deleted[id];
      return { status: 409, body: isObj(e) && !unseen(archivedDate(e)) ? OLD_DELETE : BE.GONE };
    }
    if (unseen(snapDate(tomb))) return { status: 409, body: BE.GONE };
    if (snapDate(tomb) !== null) {
      const why = dateRefusal(arms, [snapDate(tomb)], today);
      if (why) return why;
    }
    if (tomb.by !== who || !tombAgeOk(tomb)) return { status: 409, body: BE.NOT_YOURS };
    const snap = snapOf(tomb);
    if (!isObj(snap.entry) || typeof snap.group !== 'string') return { status: 409, body: BE.REFUSED };
    // The archive entry stays: an entry whose haul is on the board is read as
    // nothing, and a tab still holding it must not read as a new delete.
    const entry = Object.assign({}, snap.entry, { id, _r: PH, _t: PH });
    return { value: next(items.concat([{ id, entry, group: snap.group }])), lifts: [id], answer: { op: 'restore', id, date: snap.group, entry } };
  };
}

/** POST /api/scheduler/trucking with an `op`: one haul, on the stored board. */
async function handleOp(sql, req, res, payload) {
  // Who first: a login that may change no haul learns nothing of the board.
  const arms = armsOf(payload);
  if (!canEditSome(arms)) return res.status(403).json(NO_ARM);
  const r = readOp(req.body);
  if (r.error) return res.status(400).json({ error: 'Invalid', detail: r.error });
  const marked = Boolean(req && req[MATHIS_CALL] === true);
  if (r.rid && /^mathis\./i.test(r.rid) && !marked) {
    console.warn(`[dispatch-entries] refused ${r.key}: a Mathis card's rid sent by a page (user ${payload.username || payload.userId})`);
    return res.status(400).json({ error: 'Invalid', detail: 'rid must not begin "mathis.": those are a Mathis card\'s own.' });
  }
  const who = String(payload.username || '') || null;
  try {
    const print = opsPrint([{ key: r.key, op: r.op, id: r.id, date: r.date, row: r.row, fields: r.fields }]);
    const out = await BE.casBlob(sql, `${payload.companyCode}:${r.key}`, opMutate(r, { who, arms, today: officeDay() }), {
      store: STORE, mode: 'op', rid: r.rid, print, who, userId: Number.isInteger(payload.userId) ? payload.userId : null,
      via: r.rid && MATHIS_RID_RE.test(r.rid) && marked ? VIA.mathis : VIA.op, ids: [r.id],
    });
    return res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[dispatch-entries] op', r.key, err.message);
    return res.status(500).json({ error: 'Failed to save to the trucking schedule', detail: err.message });
  }
}

// ── The Scheduler's save (the existing call) ──────────────────────────────
/** date → [row] as { id → { row (no stamps), date } }. */
function flatRows(map) {
  const m = new Map();
  for (const d of Object.keys(map || {})) for (const r of map[d] || []) m.set(String(r.id), { row: withoutStamps(r), date: d });
  return m;
}
const fieldsOf = row => Object.keys(row).filter(f => f !== 'id' && !STAMPS.includes(f));

/**
 * The mutate of the Scheduler's save: its adds, edits and removals, by id,
 * onto the board as it is now (each attempt reads it again).
 *   - stamps the page sent are never taken (a haul copied from another
 *     carries that one's); the server stamps;
 *   - an add is stored with _c, unless its id is tombstoned (the same login's
 *     whole-save remove of the last 24 hours is put back: its Ctrl+Z);
 *   - an edit takes only the fields the Scheduler changed from what it read,
 *     and a move only where the Scheduler moved it; a haul no longer on the
 *     board is not put back;
 *   - a removal takes off only a haul on the board, archives it (in place of
 *     any older entry for it, left from before a restore: the Records view
 *     shows this delete's who, when and haul) and leaves a whole-save
 *     tombstone.
 */
function callMutate({ base, rows, who, reach = 'any', today = officeDay() }) {
  const B = flatRows(base), R = flatRows(rows);
  // The Scheduler level's reach (reachOf 'call'), weighed per haul on the
  // board as stored: a change out of it is left as stored and named in
  // `notSaved` (a refused add also in `deleted`); nothing of it is written.
  const ok = inReach(reach, today);
  return (stored, ctx) => {
    const board = boardOf(stored);
    const got = BE.listEntries(STORE, board.value);
    const items = got.all.map(x => ({ id: x.id, entry: x.entry, group: x.group }));
    const byId = new Map(items.filter(x => x.id !== null).map(x => [x.id, x]));
    const tombs = tombsOf(ctx.tombs, board, byId);
    const archive = Object.assign({}, board.deleted);
    const out = { tombs: [], lifts: [], notes: [], rejects: [], deleted: [], notSaved: [] };
    let changed = false;
    const setAside = (id, r) => {
      out.deleted.push(id);
      out.rejects.push({ id, answer: 'deleted', payload: Object.assign({}, r.row, { _d: r.date }) });
    };
    const refuse = (id, add) => {
      out.notSaved.push(id);
      if (add) out.deleted.push(id);
    };
    for (const [id, r] of R) {
      const b = B.get(id);
      const cur = byId.get(id);
      if (cur) {
        const was = b ? b.row : {};
        const entry = Object.assign({}, cur.entry);
        const before = {}, after = {};
        for (const f of new Set(fieldsOf(r.row).concat(fieldsOf(was)))) {
          const inR = has(r.row, f), inB = has(was, f);
          if (inR && inB && sameValue(r.row[f], was[f])) continue;
          if (inR ? sameValue(entry[f], r.row[f]) : !has(entry, f)) continue;
          before[f] = has(entry, f) ? entry[f] : null;
          after[f] = inR ? r.row[f] : null;
          if (inR) entry[f] = r.row[f]; else delete entry[f];
        }
        let group = cur.group;
        if ((!b || b.date !== r.date) && r.date !== cur.group) { before[DATE_NOTE] = cur.group; after[DATE_NOTE] = r.date; group = r.date; }
        if (!Object.keys(after).length) continue;
        if (!ok(cur.group) || !ok(group)) { refuse(id); continue; }
        entry._t = PH;
        const i = items.indexOf(cur);
        items.splice(i, 1);
        if (group === cur.group) items.splice(i, 0, { id, entry, group });
        else items.push({ id, entry, group });
        byId.set(id, items.find(x => x.id === id));
        out.notes.push({ id, op: 'scheduler', before, after, via: VIA_SCHEDULER });
        changed = true;
        continue;
      }
      if (b) {
        // An edit of a haul no longer on the board: not put back.
        if (!sameValue(b.row, r.row) || b.date !== r.date) {
          if (!ok(b.date) || !ok(r.date)) refuse(id); else setAside(id, r);
        }
        continue;
      }
      const tomb = tombs.get(id);
      if (!ok(r.date) || (tomb && !ok(snapOf(tomb).group))) { refuse(id, true); continue; }
      if (tomb) {
        if (tomb.via === VIA.whole && tomb.by === who && tombAgeOk(tomb)) {
          const was = snapOf(tomb).entry;
          const keep = {};
          if (isObj(was)) for (const k of ['_c', '_a']) if (has(was, k)) keep[k] = was[k];
          const entry = Object.assign({}, withoutStamps(isObj(was) ? was : {}), r.row, keep, { id, _r: PH, _t: PH });
          items.push({ id, entry, group: r.date });
          out.lifts.push(id);
          changed = true;
        } else setAside(id, r);
        continue;
      }
      items.push({ id, entry: Object.assign({}, r.row, { id, _c: PH, _t: PH }), group: r.date });
      byId.set(id, items[items.length - 1]);
      changed = true;
    }
    for (const [id] of B) {
      if (R.has(id)) continue;
      const cur = byId.get(id);
      if (!cur) continue;
      if (!ok(cur.group)) { refuse(id); continue; }
      items.splice(items.indexOf(cur), 1);
      byId.delete(id);
      out.tombs.push({ id, snapshot: { entry: cur.entry, group: cur.group }, reason: 'deleted', via: VIA.whole });
      // The haul is on the board, so any entry the archive holds for it is
      // an older delete's (one put back since): this delete's replaces it.
      archive[id] = archiveEntry(cur.entry, cur.group, who);
      changed = true;
    }
    const value = Object.assign(withItems(board.value, items), { version: 1, hidden: board.hidden, deleted: archive });
    const answer = Object.assign({ assignments: value.assignments }, out.deleted.length ? { deleted: out.deleted } : {},
      out.notSaved.length ? { notSaved: out.notSaved } : {});
    if (!changed && !out.rejects.length) return { write: false, answer };
    return { value, tombs: out.tombs, lifts: out.lifts, notes: out.notes, rejects: out.rejects, answer };
  };
}

/**
 * The Scheduler's save of one board ({ key, base, rows }, each a date-keyed
 * map read by trucking.js readMap). Answers { status, body } with body
 * { ok, assignments, deleted? } as before (`deleted` only where it set a
 * haul aside). `assignments` holds the board's days from the office's day
 * on, which is what the Scheduler board shows (no page reads it; the days
 * before are not any Scheduler level's to see).
 */
async function saveCall(sql, payload, key, base, rows) {
  const who = String(payload.username || '') || null;
  const ids = [...new Set([...flatRows(base).keys(), ...flatRows(rows).keys()])];
  const reach = reachOf(payload, 'call');
  const out = await BE.casBlob(sql, `${payload.companyCode}:${key}`, callMutate({ base, rows, who, reach, today: officeDay() }), {
    store: STORE, mode: 'whole', who, userId: Number.isInteger(payload.userId) ? payload.userId : null, via: VIA.whole, ids,
  });
  if (out.status !== 200) return { status: out.status, body: out.body };
  if (out.landed) await mirror(sql, payload.companyCode, key, out.value);
  const all = out.value ? out.value.assignments : out.body.assignments;
  const today = officeDay();
  const assignments = {};
  for (const d of Object.keys(isObj(all) ? all : {})) if (DATE_RE.test(d) && d >= today) assignments[d] = all[d];
  const body = { ok: true, assignments };
  if (Array.isArray(out.body.deleted) && out.body.deleted.length) body.deleted = out.body.deleted;
  if (Array.isArray(out.body.notSaved) && out.body.notSaved.length) {
    body.notSaved = out.body.notSaved;
    // The reach the save was weighed at ('none' or 'from'): a page whose
    // login's level was lowered since it opened offers and says what is so.
    body.reach = reach;
    logRefused(key, payload, 'call', reach, body.notSaved);
  }
  return { status: 200, body };
}
/** A save's changes out of the login's reach, to the server log (not the reject log). */
function logRefused(key, payload, path, reach, ids) {
  console.warn(`[dispatch-entries] ${key}: ${ids.length} haul change${ids.length === 1 ? '' : 's'} not saved at the level of `
    + `${payload.username || payload.userId} (${path}, reach ${reach}): ${ids.slice(0, 50).join(', ')}`);
}

// ── trucking.html's whole saves ───────────────────────────────────────────
/** Null where `value` is a board's shape, else the 400 answer's body. */
function boardShapeRefusal(value) {
  if (!isObj(value) || !isObj(value.assignments)) return NOT_A_BOARD;
  return null;
}

/**
 * An archive entry the copy carries for a haul that was put back after the
 * entry was made: an older delete's, which a tab still holds, not a new
 * delete. trucking.html's Delete builds its entry from the haul as the tab
 * holds it, at that moment (`removedAt`, the browser's clock); the haul's
 * last restore is its `_r` (the server's). An entry holding a read of the
 * haul at or after the restore is new. Otherwise an entry made at or before
 * the restore is an older delete's, and one made after it is the tab's own
 * new Delete, however long ago the tab last read the board. (A browser clock
 * off by more than the time between the restore and the Delete is misread;
 * an entry with no readable time is a new delete: a Delete sticks.)
 */
function madeBeforeRestore(row, entry) {
  if (!isObj(row) || !row._r) return false;
  const e = isObj(entry) ? entry : {};
  if (BE.sameVersion(e._r, row._r) || notBefore(e._l, row._r)) return false;
  const back = BE.canonVersion(row._r);
  const made = Date.parse(typeof e.removedAt === 'string' ? e.removedAt : '');
  if (!back || !Number.isFinite(made)) return false;
  return made <= Date.parse(back.slice(0, 23) + 'Z');
}

/** The board's history notes by haul id, oldest first. */
function notesById(notes) {
  const m = new Map();
  for (const n of notes || []) {
    if (!n || !isObj(n.snapshot) || BE.canonVersion(n.snapshot.version) === null) continue;
    if (!m.has(n.id)) m.set(n.id, []);
    m.get(n.id).push(n);
  }
  const order = (a, b) => (BE.later(a.snapshot.version, b.snapshot.version) ? 1 : BE.later(b.snapshot.version, a.snapshot.version) ? -1 : 0);
  for (const list of m.values()) list.sort(order);
  return m;
}
const notePart = (n, side) => (isObj(n.snapshot[side]) ? n.snapshot[side] : {});
const touches = (n, f) => has(notePart(n, 'before'), f) || has(notePart(n, 'after'), f);
// A haul's field as the notes write it: null where the haul has none.
const fieldOf = (row, f) => (has(row, f) ? row[f] : null);

/**
 * A whole save's copy with each haul it shares with the board weighed on its
 * own read (spec 2.4, by haul), every write that changes a haul's fields or
 * day leaving a 48-hour note (ops, the Scheduler's save, whole saves):
 *   - a haul the copy carries with its `_l` (as the tab read it: the dispatch
 *     editor rebuilds a haul it saves without stamps, so this is a haul the
 *     tab has not edited since, or renamed in place) was read at that `_l`.
 *     A field it holds at the value the first note since found there is
 *     stale (the board's stands); any other value is the tab's change.
 *     Read before the notes kept and changed since: the board's stands.
 *   - a haul the copy carries with no stamps (the editor rebuilt it, or a
 *     board stored before this change) was changed by the tab, read no later
 *     than the copy's marker: a field it holds at a value the field had in a
 *     note since that marker (in any note kept, where the marker is older
 *     than those) is stale; any other value is the tab's change.
 * The day is weighed as a field is (`_date` in the notes). Returns
 * { value, rejects } (the stale values go to the reject log as 'stale').
 */
function weighShared(copyValue, live, notes, marker, horizon) {
  const byId = notesById(notes);
  const since = (list, at) => (at ? list.filter(n => BE.later(n.snapshot.version, at)) : list);
  const got = BE.listEntries(STORE, copyValue);
  const rejects = [];
  let touched = false;
  const items = got.all.map(c => {
    const s = c.id === null ? null : live.get(c.id);
    if (!s || !isObj(c.entry) || !isObj(s.entry)) return c;
    // The fields the copy carries: the engine keeps a field only the board has.
    const differ = fieldsOf(c.entry).filter(f => !sameValue(c.entry[f], fieldOf(s.entry, f)));
    const moved = c.group !== s.group;
    if (!differ.length && !moved) return c;
    const all = byId.get(c.id) || [];
    const read = BE.canonVersion(c.entry._l);
    const stale = {};
    let staleDay = false;
    if (read && BE.later(read, horizon)) {
      const ns = since(all, read);
      const first = f => ns.find(n => touches(n, f));
      for (const f of differ) {
        const n = first(f);
        if (n && sameValue(fieldOf(c.entry, f), notePart(n, 'before')[f])) stale[f] = fieldOf(c.entry, f);
      }
      const n = moved ? first(DATE_NOTE) : null;
      staleDay = Boolean(n) && c.group === notePart(n, 'before')[DATE_NOTE];
    } else if (read) {
      if (BE.later(s.entry._t, read)) {
        for (const f of differ) stale[f] = fieldOf(c.entry, f);
        staleDay = moved;
      }
    } else {
      const ns = since(all, marker.kind !== 'none' && BE.later(marker.at, horizon) ? marker.at : null);
      const held = f => {
        const t = ns.filter(n => touches(n, f));
        return t.length ? [notePart(t[0], 'before')[f]].concat(t.map(n => notePart(n, 'after')[f])) : [];
      };
      for (const f of differ) if (held(f).some(h => sameValue(fieldOf(c.entry, f), h))) stale[f] = fieldOf(c.entry, f);
      staleDay = moved && held(DATE_NOTE).includes(c.group);
    }
    if (!Object.keys(stale).length && !staleDay) return c;
    touched = true;
    const entry = Object.assign({}, c.entry);
    for (const f of Object.keys(stale)) { if (has(s.entry, f)) entry[f] = s.entry[f]; else delete entry[f]; }
    rejects.push({ id: c.id, answer: 'stale', payload: { stale: Object.assign({}, stale, staleDay ? { date: c.group } : {}) } });
    return { id: c.id, entry, group: staleDay ? s.group : c.group };
  });
  return { value: touched ? BE.rebuild(STORE, copyValue, items) : copyValue, rejects };
}

/** The history notes of a whole save: what it changed of each haul the board held (fields, and `_date` for its day). */
function changeNotes(live, value) {
  const notes = [];
  for (const x of BE.listEntries(STORE, value).list) {
    const s = live.get(x.id);
    if (!s || !isObj(s.entry) || !isObj(x.entry)) continue;
    const before = {}, after = {};
    for (const f of new Set(fieldsOf(s.entry).concat(fieldsOf(x.entry)))) {
      if (sameValue(fieldOf(s.entry, f), fieldOf(x.entry, f))) continue;
      before[f] = fieldOf(s.entry, f);
      after[f] = fieldOf(x.entry, f);
    }
    if (s.group !== x.group) { before[DATE_NOTE] = s.group; after[DATE_NOTE] = x.group; }
    if (Object.keys(after).length) notes.push({ id: x.id, op: 'whole-save', before, after, via: VIA.whole });
  }
  return notes;
}

/**
 * The mutate of a whole save of a board (trucking.html's PUT and keepalive
 * PUT): the engine's merge by id for what the copy adds and drops (what was
 * added since the copy's read kept, whoever added it; what was deleted not
 * put back, whoever's tab it is), the hauls both hold weighed by haul
 * (weighShared), and what the merge does not see:
 *   - an explicit delete: the copy carries an archive entry, new or differing
 *     from the stored one, for a haul on the board that it no longer holds
 *     (trucking.html writes one only from its Delete button, in the same save
 *     that drops the haul). Removed, whatever the copy's read marker, with a
 *     whole-save tombstone by the caller, and its entry archived;
 *   - the archive: the stored entries kept, the copy's new ids added, an
 *     entry replaced only by the caller's explicit delete;
 *   - `hidden`: the copy's, as today (the stored one where the copy has none);
 *   - a history note of what it changed of each haul.
 */
function wholeMutate(copy, fence) {
  const raw = boardOf(copy);
  return (stored, ctx) => (fence && fence.reach !== 'any'
    ? fencedWhole(raw, stored, ctx, fence)
    : mergeWhole(raw, stored, ctx));
}
/** The merge of a whole save's copy (`C`, a boardOf) onto the stored board, as above. */
function mergeWhole(C, stored, ctx) {
  const S = boardOf(stored);
  const live = liveOf(S.value);
  const copyLive = liveOf(C.value);
  const explicit = [];
  for (const id of Object.keys(C.deleted)) {
    const e = C.deleted[id];
    if (!isObj(e) || !live.has(id) || copyLive.has(id)) continue;
    if (has(S.deleted, id) && sameValue(S.deleted[id], e)) continue;
    if (madeBeforeRestore(live.get(id).entry, e)) continue;
    explicit.push(id);
  }
  const kept = BE.listEntries(STORE, S.value).all.filter(x => !(x.id !== null && explicit.includes(x.id)));
  const storedForMerge = explicit.length ? BE.rebuild(STORE, S.value, kept) : S.value;
  const liveForMerge = liveOf(storedForMerge);
  const tombs = tombsOf(ctx.tombs, S, live);
  // The copy's read, from the hauls it read back only. A haul it holds with
  // no `_l` is the tab's own add (saved since with no read between: a hidden
  // tab saving on its way out twice) or the editor's rebuild, and the stamps
  // the board gave it date no read of this tab's. Counted, a tab's own add
  // moved its read past a colleague's add made before it, which the next
  // such save then dropped as seen and deleted (tombstoned, so it could not
  // be changed or added again), and weighed an edited haul against too few
  // notes. The engine's merge is given the same read.
  const readBack = [...copyLive.values()].filter(x => isObj(x.entry) && BE.later(x.entry._l, null));
  const marker = BE.markerOf(STORE, [...liveForMerge.values()], readBack, {});
  const weighed = weighShared(C.value, liveForMerge, ctx.notes, marker, ctx.horizon);
  // The hauls both hold are weighed above, so the engine is given no notes
  // or horizon to weigh them again; and no login of the caller's: its two
  // same-login rules (a haul that login added dropped by its older tab, a
  // whole-save delete of its own put back by one) do not hold on a board
  // whose only removal is an explicit Delete and that has no Undo of one.
  const m = BE.mergeEntries(STORE, storedForMerge, weighed.value, { who: NO_LOGIN, tombs, notes: [], horizon: null, marker });
  for (const id of explicit) {
    const s = live.get(id);
    m.tombs.push({ id, snapshot: { entry: s.entry, group: s.group }, reason: 'deleted', via: VIA.whole });
  }
  const archive = Object.assign({}, S.deleted);
  for (const id of Object.keys(C.deleted)) if (!has(archive, id) && isObj(C.deleted[id])) archive[id] = C.deleted[id];
  for (const id of explicit) archive[id] = C.deleted[id];
  const value = Object.assign(withoutAb(withoutEmptyDays(m.value)), {
    hidden: Array.isArray(C.raw.hidden) ? C.raw.hidden : S.hidden,
    deleted: archive,
  });
  const notes = changeNotes(live, value);
  const rejects = weighed.rejects.concat(m.rejects);
  const answer = m.deleted.length ? { deleted: m.deleted } : {};
  if (!m.tombs.length && !m.lifts.length && !notes.length && !rejects.length
    && sameValue(withoutLatest(value), withoutLatest(S.raw))) return { write: false, answer, value };
  return { value, tombs: m.tombs, lifts: m.lifts, notes, rejects, answer };
}

/**
 * A whole save from a login whose reach is less than every date (reachOf
 * 'whole'; fence = { reach, today, lists }): the copy merged as above, and
 * every change that merge would make to a haul out of reach (an add, a
 * delete, a change of fields, a move: its old date and its new one) taken
 * back out of the copy, then merged again, until the merge makes none. A
 * refused add is left out of the copy; a refused delete or change has the
 * haul as stored put back in it (with the copy's own read of it, so the
 * merge's idea of when the copy read the board does not move). What lands is
 * the copy's changes in reach, merged exactly as any whole save's are; the
 * refused ones write no tombstone, archive entry or history note. Named in
 * the answer's `notSaved` (ids only); a refused add's id also in `deleted`.
 *
 * A change out of reach that only renames a driver, customer or unit is
 * taken where it is a Manage Lists merge or unit rename of the whole name,
 * saved after its lists: the company's stored Truck Tracking lists hold the
 * new name and not the old, and record the old one as renamed into the new
 * (lists.renamed, which trucking.html notes with each merge and rename) or
 * as removed (lists.removed: what a merge has always noted, which is how
 * pages opened before lists.renamed send theirs); and every haul the board
 * holds on the old name is on the new one in the copy, which holds none on
 * the old. A name that was never on the list (a crew Scheduler roster name,
 * a job's label, a unit typed in), a name still on it, or one haul of a name
 * is no list rename, and stays as stored.
 */
function fencedWhole(raw, stored, ctx, fence) {
  const S = boardOf(stored);
  const live = liveOf(S.value);
  const ok = inReach(fence.reach, fence.today);
  const refused = new Set(), refusedAdds = new Set();
  // The copy as sent: the list rename below is weighed on it, every round.
  const copyLive = liveOf(raw.value);
  // Whether the lists record `was` as renamed into `now`, or as removed.
  const recorded = (k, was, now) => {
    const ren = fence.lists.renamed && fence.lists.renamed[k];
    if (ren && ren.get(was) === now) return true;
    const rem = fence.lists.removed && fence.lists.removed[k];
    return Boolean(rem && rem.has(was));
  };
  // Every haul the board holds on `was` is on `now` in the copy, and no haul
  // of the copy is left on `was`: the whole name renamed, as a merge does.
  const whole = new Map();
  const wholeName = (f, was, now) => {
    const key = JSON.stringify([f, was, now]);
    if (whole.has(key)) return whole.get(key);
    let all = true;
    for (const [id, s] of live) {
      if (!isObj(s.entry) || trimName(s.entry[f]) !== was) continue;
      const x = copyLive.get(id);
      if (!x || !isObj(x.entry) || trimName(x.entry[f]) !== now) { all = false; break; }
    }
    if (all) for (const x of copyLive.values()) if (isObj(x.entry) && trimName(x.entry[f]) === was) { all = false; break; }
    whole.set(key, all);
    return all;
  };
  const renameOnly = (s, x) => {
    if (!fence.lists || s.group !== x.group || !isObj(s.entry) || !isObj(x.entry)) return false;
    const diff = [...new Set(fieldsOf(s.entry).concat(fieldsOf(x.entry)))]
      .filter(f => !sameValue(fieldOf(s.entry, f), fieldOf(x.entry, f)));
    return diff.length > 0 && diff.every(f => {
      if (!has(RENAME_FIELDS, f)) return false;
      const k = RENAME_FIELDS[f], list = fence.lists[k];
      const was = trimName(s.entry[f]), now = trimName(x.entry[f]);
      return Boolean(list && was && now && !list.has(was) && list.has(now)
        && recorded(k, was, now) && wholeName(f, was, now));
    });
  };
  // Each change the merge's value makes to a haul out of reach.
  const outOfReach = value => {
    const after = liveOf(value);
    const bad = [];
    for (const [id, x] of after) {
      const s = live.get(id);
      if (!s) { if (!ok(x.group)) bad.push({ id, add: true }); continue; }
      const moved = s.group !== x.group;
      const changed = moved || !isObj(s.entry) || !isObj(x.entry)
        || [...new Set(fieldsOf(s.entry).concat(fieldsOf(x.entry)))].some(f => !sameValue(fieldOf(s.entry, f), fieldOf(x.entry, f)));
      if (!changed || (ok(s.group) && ok(x.group)) || renameOnly(s, x)) continue;
      bad.push({ id });
    }
    for (const [id, s] of live) if (!after.has(id) && !ok(s.group)) bad.push({ id });
    return bad;
  };
  // The copy with `bad` taken back out of it.
  const fenceItems = (C, bad) => {
    let items = BE.listEntries(STORE, C.value).all.map(x => ({ id: x.id, entry: x.entry, group: x.group }));
    for (const b of bad) {
      refused.add(b.id);
      const prev = items.find(x => x.id === b.id);
      items = items.filter(x => x.id !== b.id);
      if (b.add) { refusedAdds.add(b.id); continue; }
      const s = live.get(b.id);
      const entry = Object.assign({}, s.entry);
      delete entry._l;
      if (prev && isObj(prev.entry) && has(prev.entry, '_l')) entry._l = prev.entry._l;
      items.push({ id: b.id, entry, group: s.group });
    }
    return withCopyItems(C, items);
  };
  // Rows with no id are not this save's to change below level 3: the board's stand.
  const withStoredRows = C => {
    const own = BE.listEntries(STORE, C.value).all;
    const keep = BE.listEntries(STORE, S.value).all.filter(x => x.id === null);
    const mine = own.filter(x => x.id === null);
    if (sameValue(mine.map(x => [x.group, x.entry]), keep.map(x => [x.group, x.entry]))) return C;
    return withCopyItems(C, own.filter(x => x.id !== null).concat(keep).map(x => ({ id: x.id, entry: x.entry, group: x.group })));
  };
  // The copy's archive: a new entry only with a delete in reach (the merge's
  // value then weighs that delete's date), or at level 2 a tab's
  // add-then-delete dated from the office's day; the hidden drivers as
  // stored at level 1.
  const fenceArchive = C => {
    const copyLive = liveOf(C.value);
    const deleted = {};
    for (const id of Object.keys(C.deleted)) {
      const e = C.deleted[id];
      if (!isObj(e)) continue;
      const same = has(S.deleted, id) && sameValue(S.deleted[id], e);
      const take = same || (!copyLive.has(id) && (live.has(id)
        ? fence.reach !== 'none'
        : fence.reach === 'from' && !has(S.deleted, id) && ok(e._d)));
      if (take) deleted[id] = e;
      else if (has(S.deleted, id)) deleted[id] = S.deleted[id];
    }
    const raw2 = Object.assign({}, C.raw, { assignments: C.value.assignments, deleted });
    if (fence.reach === 'none') raw2.hidden = S.hidden;
    return boardOf(raw2);
  };
  let C = fenceArchive(withStoredRows(raw));
  for (let round = 0; round < 6; round++) {
    let out = mergeWhole(C, structuredClone(stored), ctx);
    const bad = outOfReach(out.value);
    if (!bad.length) {
      // No new archive entry for a haul the board still holds live.
      if (out.write !== false && isObj(out.value) && isObj(out.value.deleted)) {
        const after = liveOf(out.value);
        for (const id of Object.keys(out.value.deleted)) {
          if (!after.has(id) || (has(S.deleted, id) && sameValue(S.deleted[id], out.value.deleted[id]))) continue;
          if (has(S.deleted, id)) out.value.deleted[id] = S.deleted[id]; else delete out.value.deleted[id];
        }
        if (!out.tombs.length && !out.lifts.length && !out.notes.length && !out.rejects.length
          && sameValue(withoutLatest(out.value), withoutLatest(S.raw))) out = { write: false, answer: out.answer, value: out.value };
      }
      const deleted = [...new Set([].concat((out.answer && out.answer.deleted) || [], [...refusedAdds]))];
      const notSaved = [...refused];
      const answer = Object.assign({}, deleted.length ? { deleted } : {}, notSaved.length ? { notSaved } : {});
      return Object.assign({}, out, { answer });
    }
    C = fenceArchive(fenceItems(C, bad));
  }
  // Never settled (not expected): nothing written, every haul it held named.
  return { write: false, answer: { notSaved: [...new Set([...refused, ...liveOf(raw.value).keys()])] } };
}
const trimName = v => String(v == null ? '' : v).trim();
/** A boardOf with its hauls replaced by `items` (rows of any day, ids or none). */
function withCopyItems(C, items) {
  const value = BE.rebuild(STORE, C.value, items.map(x => ({ entry: x.entry, group: x.group })));
  return boardOf(Object.assign({}, C.raw, { assignments: value.assignments }));
}
/**
 * The company's stored Truck Tracking lists, as sets of trimmed names (the
 * list-rename rule above): api/lib/own-records.js readOwn where this build
 * has it, else what api/truck-division.js serves (the company's own record,
 * else the one saved before companies were separated). Null when unreadable.
 */
let ownRecords;
async function readTruckLists(sql, co) {
  try {
    if (ownRecords === undefined) {
      try { ownRecords = require('./own-records'); }
      catch (err) { if (err && err.code === 'MODULE_NOT_FOUND' && /own-records/.test(String(err.message))) ownRecords = null; else throw err; }
    }
    let rows;
    if (ownRecords && typeof ownRecords.readOwn === 'function') rows = await ownRecords.readOwn(sql, co, 'fct_truck_division_lists');
    else {
      rows = await sql`SELECT value FROM app_data WHERE key = ${co + ':fct_truck_division_lists'}`;
      if (!rows.length || !isObj(rows[0].value)) rows = await sql`SELECT value FROM app_data WHERE key = 'fct_truck_division_lists'`;
    }
    const v = rows.length && isObj(rows[0].value) ? rows[0].value : {};
    const set = (list, nameOf) => new Set((Array.isArray(list) ? list : []).map(nameOf).map(trimName).filter(Boolean));
    const removed = isObj(v.removed) ? v.removed : {};
    const renamed = isObj(v.renamed) ? v.renamed : {};
    const map = m => new Map(Object.keys(isObj(m) ? m : {}).map(w => [trimName(w), trimName(m[w])]).filter(([w, n]) => w && n));
    return {
      drivers: set(v.drivers, x => x),
      customers: set(v.customers, x => x),
      units: set(v.units, u => (isObj(u) ? u.name : u)),
      // The record of names taken off each list (a merge, a delete) and of
      // names renamed into another (trucking.html _noteRenamed).
      removed: { drivers: set(removed.drivers, x => x), customers: set(removed.customers, x => x), units: set(removed.units, x => x) },
      renamed: { drivers: map(renamed.drivers), customers: map(renamed.customers), units: map(renamed.units) },
    };
  } catch (err) {
    console.error('[dispatch-entries] lists', co, err.message);
    return null;
  }
}

/**
 * PUT /api/data/<a board's key> { value }, routed here from api/data/[key].js
 * (after its division check and the equipment rename): merged onto the
 * stored board. Answered { ok: true } as before, plus `deleted: [ids]` where
 * it set hauls aside. A value that is not a board is refused (400), nothing
 * stored.
 */
async function saveWhole(sql, req, res, payload, key, scopedKey, value) {
  const why = boardShapeRefusal(value);
  if (why) return res.status(400).json(why);
  const reach = reachOf(payload, 'whole');
  const fence = reach === 'any' ? null
    : { reach, today: officeDay(), lists: await readTruckLists(sql, payload.companyCode) };
  const out = await mergeWholeBoard(sql, scopedKey, value, payload, fence);
  if (out.status !== 200) return res.status(out.status).json(out.body);
  if (out.landed) await mirror(sql, payload.companyCode, key, out.value);
  const notSaved = Array.isArray(out.body.notSaved) && out.body.notSaved.length ? out.body.notSaved : null;
  if (notSaved) logRefused(key, payload, 'whole', reach, notSaved);
  return res.json(Object.assign({ ok: true }, Array.isArray(out.body.deleted) && out.body.deleted.length ? { deleted: out.body.deleted } : {},
    notSaved ? { notSaved, reach } : {}));
}
function mergeWholeBoard(sql, scopedKey, value, payload, fence) {
  const who = String(payload.username || '') || null;
  return BE.casBlob(sql, scopedKey, wholeMutate(value, fence), {
    store: STORE, mode: 'whole', who, userId: Number.isInteger(payload.userId) ? payload.userId : null, via: VIA.whole,
    ids: [...liveOf(boardOf(value).value).keys()], notes: true,
  });
}
/** The normalized tables' copy, as every save of a key keeps it (none for these keys today). */
async function mirror(sql, co, key, value) {
  try { await syncForKey(sql, co, key, value); }
  catch (err) { console.error('[sync-normalized] dispatch', key, err.message); }
}
/** A PATCH of a board (no page sends one): refused, nothing written. */
function refusePatch(res) {
  return res.status(403).json(PATCH_REFUSED);
}

module.exports = {
  STORE, KEYS, KEY_RE, OP_FIELDS, OFFICE_TZ,
  isBoardKey: key => KEY_RE.test(String(key || '')),
  handleOp, saveCall, saveWhole, refusePatch, mergeWholeBoard,
  readOp, armsOf, reachOf, dateRefusal, officeDay, archiveEntry, boardOf,
  opMutate, callMutate, wholeMutate, weighShared, madeBeforeRestore,
};
