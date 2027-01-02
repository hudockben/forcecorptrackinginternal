'use strict';
/**
 * The shared write engine of the stored lists the pages save whole (PR 7):
 * every write of such a list lands only on the version it was read at.
 *
 * Quarry, Dust Control, Intercompany, Truck Tracking, the dispatch boards and
 * the crew Scheduler each keep their records as one stored value (app_data),
 * which the pages save whole and which payroll and the scale house write
 * into. A write that lands between another's read and its write is lost.
 * This module is the one way later groups write those values: nothing calls
 * it yet but the sweep (api/cron/mathis-actions-sweep.js), which tidies what
 * it leaves behind.
 *
 *   casBlob(sql, scopedKey, mutate, opts)
 *       Read the value with its version (job-version.js readVersioned, to the
 *       microsecond), let `mutate` work out the next value and what goes with
 *       it (tombstones, lifts, history notes, the receipt, rejects), and write
 *       it in ONE statement only on the version read (an insert only while the
 *       row is missing) and only while no other holder has a live write lease
 *       on the key. Everything that goes with the value is a data-modifying
 *       part of that same statement, gated on the write, so it exists exactly
 *       when the write landed. A miss waits a short random while and goes
 *       round a fresh read:
 *         an op         six misses: 409 Busy, nothing written;
 *         a whole save  six misses: it takes the key's write lease (five
 *                       seconds), merges once more on a fresh read, writes and
 *                       drops the lease in the same statement. Never Busy;
 *         an injection  (or a remover) up to eight seconds, then it fails.
 *       Given up after misses only: 503 "nothing was saved"; after a write
 *       that was sent and then threw: 503 "may not have been saved", never
 *       tried again (list-entries.js's two answers).
 *   runOp, saveWhole    an op on one entry, and the merge of a whole save
 *                       (built on casBlob).
 *   runOps              several ops on one key, all or nothing, in one
 *                       casBlob (7B-1).
 *   defineStore(cfg)    what one stored list is: its key, where its entries
 *                       sit, their id, their fields by tier, the injected
 *                       rows, its mirror, its tombstone kind.
 *   syncMirror          a store's mirror tables, each statement only on the
 *                       version written.
 *   sweepBlobEntries    receipts after 2 days, history notes after 48 hours,
 *                       leases past their time.
 *
 * Versions. Every version this writes is whole milliseconds (MS_STAMP_SQL)
 * and later than the stored one at the millisecond, so two versions of one
 * key always differ at the precision the pages hold. The write compares
 * exactly on the microsecond version it read (`updated_at = $v::timestamptz`,
 * as list-entries.js does), never truncating the stored side. A page's
 * millisecond base names the stored version only when the two are equal
 * exactly: a version last written by an older writer (NOW(), with
 * microseconds) is never named by one, and such a save takes the merge's
 * path for a copy that is not at the stored version.
 *
 * Stamps on each entry, all versions this writes (the statement puts the
 * version it computes into the value): `_c` the write of an op or an
 * injection that added the entry; `_t` the write that last changed it; `_l`
 * the latest write of the value, on every entry; `_r` a restore; `_a` and
 * `_ab` the whole save that added the entry, and its login. They are the
 * server's own: never taken from what a page or a request sends.
 *
 * Rows it keeps in record_tombstones, each kind its store's own and each
 * scoped to the key without its company prefix (one store over several keys
 * never mixes them):
 *   <kind>        a removed entry: scope the key, record_id the entry's id,
 *                 snapshot the entry as removed, `via` the writer (op,
 *                 mathis, whole-save, inject, remover, sweep) and deleted_by
 *                 its login. Written again on a second remove.
 *   <kind>_was    a history note: scope '<key>@<version>', record_id the
 *                 entry's id (a path of a map, a name of a list), snapshot
 *                 { key, version, op, before, after } of the fields the
 *                 write changed. Kept 48 hours.
 *   <kind>_req    a request's receipt: scope the key, record_id its rid,
 *                 snapshot { print, read, version, answer } (the answer
 *                 unredacted), reason 'applied' or, between the steps of a
 *                 two-step action, 'pending'. Kept 2 days, a Mathis card's
 *                 while the card is interrupted or executing.
 * and in record_tombstone_rejects what a whole save carried that was not
 * taken ('deleted', 'stale'), in the same statement as the write.
 *
 * Nothing here runs a statement when it is required.
 */

const crypto = require('crypto');
const { readVersioned } = require('./job-version');
const { CAS_ATTEMPTS } = require('./po-sync');
const { MATHIS_RID_RE, UNAVAILABLE, UNAVAILABLE_MAYBE, opsPrint } = require('./list-entries');

// ── Versions ─────────────────────────────────────────────────────────────
// The stamp every write here takes, as text (the driver takes values, not
// SQL, so each statement writes it out in full; this is what a check of the
// statements looks for). Whole milliseconds, and at least one millisecond
// past the stored stamp's millisecond: two versions of one key differ at the
// precision a page holds, even after a clock that ran ahead or a stored
// stamp with microseconds. A missing row: the clock's millisecond.
const MS_STAMP_SQL = "GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', app_data.updated_at) + interval '1 millisecond')";

// A version as text: any ISO time in UTC with up to six decimals, read as
// the fixed form VERSION_SQL writes (six decimals). Null for anything else.
const ISO_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/;
function canonVersion(v) {
  if (typeof v !== 'string') return null;
  const m = ISO_RE.exec(v);
  if (!m) return null;
  const d = new Date(m[1] + 'Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 19) !== m[1]) return null;
  return `${m[1]}.${(m[2] || '').padEnd(6, '0')}Z`;
}
/** Whether two versions are the same instant, to the microsecond (a millisecond base names only a version equal to it). */
const sameVersion = (a, b) => {
  const x = canonVersion(a), y = canonVersion(b);
  return x !== null && x === y;
};
/** Whether `a` is later than `b`; a missing or unreadable version is older than every other. */
function later(a, b) {
  const x = canonVersion(a), y = canonVersion(b);
  if (x === null) return false;
  if (y === null) return true;
  return x > y;
}
const newest = list => list.reduce((best, v) => (later(v, best) ? canonVersion(v) : best), null);
const isWholeMs = v => { const c = canonVersion(v); return c !== null && c.slice(23, 26) === '000'; };

// The statement puts its version into the value where this stands (as a
// JSON string). Random per process: no value a page sends holds it.
const PH = `@@blob-version-${crypto.randomBytes(12).toString('hex')}@@`;
const PH_JSON = JSON.stringify(PH);
function unPH(v, version) {
  if (v === PH) return version;
  if (Array.isArray(v)) return v.map(x => unPH(x, version));
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = unPH(v[k], version);
    return o;
  }
  return v;
}

// ── Windows and answers ──────────────────────────────────────────────────
const LEASE_SECONDS = 5;
const LONG_WAIT_MS = 8000;      // a whole save past six misses, an injection, a remover
const NOTE_HOURS = 48;          // history notes
const UNDO_HOURS = 24;          // a restore, and a whole save's put-back of its own remove
const RECEIPT_DAYS = 2;
const REJECT_PAYLOAD_MAX = 65536;
const RETRY_BASE_MS = 15;
const RETRY_CAP_MS = 250;

const STAMPS = Object.freeze(['_c', '_t', '_l', '_r', '_a', '_ab']);
const VIA = Object.freeze({ op: 'op', mathis: 'mathis', whole: 'whole-save', inject: 'inject', remover: 'remover', sweep: 'sweep' });

const BUSY = Object.freeze({
  error: 'Busy',
  detail: 'Someone else is saving this list right now. Try again in a moment.',
});
const GONE = Object.freeze({
  error: 'Gone',
  detail: 'That entry was removed since it was read, so nothing was changed.',
});
const CONFLICT_DETAIL = 'That entry was changed by someone else since it was read, so nothing was saved.';
const REFUSED = Object.freeze({
  error: 'Refused',
  detail: 'This change could not be saved as it stands. Read the list again, then make the change again.',
});
const RID_TAKEN = Object.freeze({
  error: 'Refused',
  detail: 'This request was already used for another change, so nothing was saved.',
});
const NOT_YOURS = Object.freeze({
  error: 'Refused',
  detail: 'Only the person who removed this entry can put it back, and only within a day of removing it.',
});
const ALREADY_THERE = Object.freeze({
  error: 'Refused',
  detail: 'That entry is already in the list, so nothing was added.',
});
const WAS_REMOVED = Object.freeze({
  error: 'Refused',
  detail: 'That entry was removed, so it was not added again.',
});
const UNREADABLE_SHAPE = Object.freeze({
  error: 'Refused',
  detail: 'This list is stored in a form this change cannot read, so nothing was saved.',
});
const forbidden = what => ({ error: 'Forbidden', detail: `This login cannot change ${what} here.` });

// Test hooks: run between an attempt's read and its write; make the
// tombstones' part of the write fail; the wait before an attempt after a
// miss (`_retryWait(ms, attempt, info)`, in place of the timer).
const hooks = { _beforeWrite: null, _breakTombstone: false, _retryWait: null };

function waitBeforeAttempt(attempt, info) {
  const ms = Math.floor(Math.random() * Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 10)));
  if (typeof hooks._retryWait === 'function') return hooks._retryWait(ms, attempt, info);
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ── Kinds ────────────────────────────────────────────────────────────────
// Every kind in record_tombstones in use, or planned by PR 6 and PR 7: a
// store may take none of them, none ending _req or _was (its own receipts
// and notes), and none whose receipts or notes would be one of them.
const RESERVED_KINDS = Object.freeze([
  'po', 'po_line', 'daily_row', 'list_entry', 'list_req', 'unit_was',
  'daily_req', 'trucking_req', 'trucking_was', 'inventory_req', 'inventory_was', 'rate_was',
  'payroll_req', 'qsales_req',
]);
// The stores later groups declare, by kind: each group adds its row here in
// the commit that adds the store, so the sweep tidies every store's rows
// whichever modules are loaded.
const STORES = Object.freeze({
  driver_login: 'fct_trucking_driver_logins',
  dispatch_haul: 'fct_trucking_schedule, fct_trucking_labor_schedule',
  sched_booking: 'fct_scheduler_assignments',
  sched_crew: 'fct_scheduler_crews',
  sched_time: 'fct_scheduler_assignments',
  trucking_ticket: 'fct_trucking:<division>',
  inventory_entry: 'fct_inventory',
  // The rows payroll and the scale house put into four tabs' lists
  // (api/lib/injected-stores.js).
  quarry_row: 'fct_quarry_daily, fct_quarry_crushing',
  quarry_sale: 'fct_quarry_sales',
  truck_entry: 'fct_truck_division',
  ic_billing: 'fct_intercompany_billing_entries',
});
// The stores whose receipts and notes take a reserved kind of PR 6 rather
// than <kind>_req / <kind>_was (defineStore's sideKinds, and the sweep):
// only these, only these pairs.
const SIDE_KINDS = Object.freeze({
  trucking_ticket: Object.freeze({ reqKind: 'trucking_req', wasKind: 'trucking_was' }),
  inventory_entry: Object.freeze({ reqKind: 'inventory_req', wasKind: 'inventory_was' }),
});

const KIND_RE = /^[a-z][a-z0-9_]{0,39}$/;
function kindRefusal(kind) {
  if (typeof kind !== 'string' || !KIND_RE.test(kind)) return `kind "${kind}" is not lower-case letters, digits and _ (up to 40)`;
  if (/_(?:req|was)$/.test(kind)) return `kind "${kind}" ends in _req or _was, which are a store's receipts and notes`;
  if (RESERVED_KINDS.includes(kind)) return `kind "${kind}" is in use`;
  if (RESERVED_KINDS.includes(`${kind}_req`) || RESERVED_KINDS.includes(`${kind}_was`)) {
    return `kind "${kind}" would write receipts or notes of a kind in use`;
  }
  return null;
}

// ── Stores ───────────────────────────────────────────────────────────────
const SHAPES = Object.freeze(['array', 'object-array', 'map-of-arrays', 'scalar-map', 'name-list']);
const ENTRY_SHAPES = Object.freeze(['array', 'object-array', 'map-of-arrays']);
const defined = new Map();
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const pathOf = p => (p === undefined || p === null ? [] : Array.isArray(p) ? p.map(String) : [String(p)]);

// A mirror's every statement carries this, so a sync overtaken by a later
// write does nothing (syncMirror).
const MIRROR_GUARD_RE = /EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+app_data\s+WHERE\s+key\s*=\s*\$\{[^}]+\}\s+AND\s+updated_at\s*=\s*\$\{[^}]+\}::timestamptz\s*\)/i;
/** Null where every sql`...` statement of `fn`'s source carries the version guard, else why not. */
function mirrorGuardRefusal(fn) {
  if (typeof fn !== 'function') return 'mirror.sync is not a function';
  const src = String(fn);
  const starts = [];
  const re = /\bsql\s*`/g;
  let m;
  while ((m = re.exec(src))) starts.push(m.index + m[0].length);
  if (!starts.length) return 'mirror.sync writes no sql`...` statement the guard can be checked in';
  for (const at of starts) {
    let end = at;
    while (end < src.length && !(src[end] === '`' && src[end - 1] !== '\\')) end++;
    const text = src.slice(at, end);
    if (!MIRROR_GUARD_RE.test(text)) {
      return `a mirror statement lacks AND EXISTS (SELECT 1 FROM app_data WHERE key = \${...} AND updated_at = \${...}::timestamptz): ${text.trim().slice(0, 80)}`;
    }
  }
  return null;
}

/**
 * A stored list, as the engine reads and writes it:
 *   kind        its tombstones' kind; its notes are <kind>_was, its receipts
 *               <kind>_req (kindRefusal)
 *   key         the key without the company prefix, or a RegExp of keys
 *   division    written on its rows (record_tombstones.division)
 *   shape       'array'          the value is the entries
 *               'object-array'   the entries are value[path]
 *               'map-of-arrays'  value[path] (or the value) maps a group to
 *                                its entries (a board's assignments[date])
 *               'scalar-map'     value[path] (or the value) maps paths to
 *                                values (nested objects are paths a/b)
 *               'name-list'      value[path] is a list of names; removedPath
 *                                where the page keeps the names it removed
 *   id          an entry's id: a field name or a function (entry shapes)
 *   pageFields  (tier) => the fields a page of that tier sends and an op may
 *               write; or a list; default every field but the stamps and
 *               serverOnly
 *   serverOnly  fields only the server writes (kept as stored on any save)
 *   injected    { prefixes, tabFields }: entries whose id starts with one of
 *               the prefixes are written only by injections; a whole save or
 *               an op changes only their tabFields
 *   redact      (entry, tier) => the entry as that tier may see it (every
 *               answer, replay and Conflict body)
 *   normName    a name list's key of a name (default: trimmed, trucking.html
 *               _remKey)
 *   addAt       'end' (default) or 'start': where an op adds an entry
 *   mirror      { sync(sql, { co, key, version, value }) }: every sql`...`
 *               statement of it carries the version guard (MIRROR_GUARD_RE)
 *   sideKinds   true: its receipts and notes are the PR 6 kinds SIDE_KINDS
 *               names for it (only a kind the table holds)
 *   pr6Merge    true: the merge of PR 6's stores (tickets): no Undo of a
 *               whole save's remove by a later whole save of the same login,
 *               and a base gone only where an endpoint write since the
 *               marker is known (its _e)
 */
function defineStore(cfg) {
  if (!isObj(cfg)) throw new Error('defineStore: a store is an object');
  const refusal = kindRefusal(cfg.kind);
  if (refusal) throw new Error(`defineStore: ${refusal}`);
  if (defined.has(cfg.kind)) throw new Error(`defineStore: kind "${cfg.kind}" is another store's`);
  if (!(typeof cfg.key === 'string' && cfg.key && !cfg.key.includes(':')) && !(cfg.key instanceof RegExp)) {
    throw new Error('defineStore: key is a key without its company prefix, or a RegExp');
  }
  if (!SHAPES.includes(cfg.shape)) throw new Error(`defineStore: shape is one of ${SHAPES.join(', ')}`);
  const path = pathOf(cfg.path);
  if ((cfg.shape === 'object-array' || cfg.shape === 'name-list') && !path.length) throw new Error(`defineStore: a ${cfg.shape} store names its path`);
  const entryShape = ENTRY_SHAPES.includes(cfg.shape);
  if (entryShape && !(typeof cfg.id === 'string' && cfg.id) && typeof cfg.id !== 'function') throw new Error('defineStore: an entry store names its id');
  const injected = cfg.injected || { prefixes: [], tabFields: [] };
  if (!Array.isArray(injected.prefixes) || injected.prefixes.some(p => typeof p !== 'string' || !p)
    || !Array.isArray(injected.tabFields || [])) throw new Error('defineStore: injected is { prefixes: [text], tabFields: [field] }');
  if (cfg.mirror !== undefined && cfg.mirror !== null) {
    const why = mirrorGuardRefusal(cfg.mirror && cfg.mirror.sync);
    if (why) throw new Error(`defineStore: ${why}`);
  }
  for (const f of ['redact', 'normName']) if (cfg[f] !== undefined && typeof cfg[f] !== 'function') throw new Error(`defineStore: ${f} is a function`);
  if (cfg.pageFields !== undefined && typeof cfg.pageFields !== 'function' && !Array.isArray(cfg.pageFields)) {
    throw new Error('defineStore: pageFields is a function of the tier, or a list');
  }
  if (cfg.sideKinds !== undefined && cfg.sideKinds !== true) throw new Error('defineStore: sideKinds is true or left out');
  if (cfg.sideKinds === true && !has(SIDE_KINDS, cfg.kind)) throw new Error(`defineStore: kind "${cfg.kind}" has no side kinds (SIDE_KINDS)`);
  const side = cfg.sideKinds === true ? SIDE_KINDS[cfg.kind] : null;
  const store = Object.freeze({
    kind: cfg.kind, wasKind: side ? side.wasKind : `${cfg.kind}_was`, reqKind: side ? side.reqKind : `${cfg.kind}_req`,
    pr6Merge: cfg.pr6Merge === true,
    key: cfg.key, division: cfg.division == null ? null : String(cfg.division),
    shape: cfg.shape, path, removedPath: pathOf(cfg.removedPath), entryShape,
    id: cfg.id, serverOnly: Object.freeze((cfg.serverOnly || []).map(String)),
    injected: Object.freeze({ prefixes: Object.freeze(injected.prefixes.slice()), tabFields: Object.freeze((injected.tabFields || []).map(String)) }),
    pageFields: cfg.pageFields, redact: cfg.redact || ((entry) => entry),
    normName: cfg.normName || (v => String(v == null ? '' : v).trim()),
    addAt: cfg.addAt === 'start' ? 'start' : 'end',
    mirror: cfg.mirror ? Object.freeze({ sync: cfg.mirror.sync }) : null,
  });
  defined.set(cfg.kind, store);
  return store;
}
const keyFits = (store, key) => (store.key instanceof RegExp ? store.key.test(key) : store.key === key);

// ── Entries ──────────────────────────────────────────────────────────────
const getAt = (v, path) => path.reduce((o, k) => (isObj(o) ? o[k] : undefined), v);
function setAt(v, path, x) {
  if (!path.length) return x;
  const out = isObj(v) ? Object.assign({}, v) : {};
  out[path[0]] = setAt(out[path[0]], path.slice(1), x);
  return out;
}
const idOf = (store, entry) => {
  if (!isObj(entry)) return null;
  const v = typeof store.id === 'function' ? store.id(entry) : entry[store.id];
  return v === undefined || v === null || v === '' ? null : String(v);
};
const isInjected = (store, id) => typeof id === 'string' && store.injected.prefixes.some(p => id.startsWith(p));

/**
 * The entries of a stored value: { ok, list: [{ id, entry, group }], all }
 * (`all` every entry in its order, those without an id, or with an id met
 * before, as { id: null, entry, group }: kept as they are). `ok` false where
 * the value is there but not of the store's shape; a missing value is empty.
 */
function listEntries(store, value) {
  const out = { ok: true, list: [], all: [] };
  if (value === null || value === undefined) return out;
  const seen = new Set();
  const push = (entry, group) => {
    const id = idOf(store, entry);
    if (id === null || seen.has(id)) { out.all.push({ id: null, entry, group }); return; }
    seen.add(id);
    const item = { id, entry, group };
    out.list.push(item);
    out.all.push(item);
  };
  if (store.shape === 'array') {
    if (!Array.isArray(value)) return Object.assign(out, { ok: false });
    value.forEach(e => push(e, null));
  } else if (store.shape === 'object-array') {
    if (!isObj(value)) return Object.assign(out, { ok: false });
    const arr = getAt(value, store.path);
    if (arr === undefined || arr === null) return out;
    if (!Array.isArray(arr)) return Object.assign(out, { ok: false });
    arr.forEach(e => push(e, null));
  } else if (store.shape === 'map-of-arrays') {
    if (store.path.length && !isObj(value)) return Object.assign(out, { ok: false });
    const map = store.path.length ? getAt(value, store.path) : value;
    if (map === undefined || map === null) return out;
    if (!isObj(map) || Object.values(map).some(a => !Array.isArray(a))) return Object.assign(out, { ok: false });
    for (const g of Object.keys(map)) map[g].forEach(e => push(e, g));
  }
  return out;
}
/** `base` (the copy, or the stored value) with its entries replaced by `items` ([{ entry, group }]). */
function rebuild(store, base, items) {
  if (store.shape === 'array') return items.map(x => x.entry);
  if (store.shape === 'object-array') return setAt(isObj(base) ? base : {}, store.path, items.map(x => x.entry));
  const before = store.path.length ? getAt(base, store.path) : base;
  const map = {};
  if (isObj(before)) for (const g of Object.keys(before)) map[g] = [];
  for (const x of items) {
    const g = x.group == null ? '' : String(x.group);
    if (!has(map, g)) map[g] = [];
    map[g].push(x.entry);
  }
  return store.path.length ? setAt(isObj(base) ? base : {}, store.path, map) : map;
}
/** `_l` on every entry: the version of the write (entry shapes). */
function stampLatest(store, value) {
  if (!store.entryShape) return value;
  const got = listEntries(store, value);
  return rebuild(store, value, got.all.map(x => ({ entry: isObj(x.entry) ? Object.assign({}, x.entry, { _l: PH }) : x.entry, group: x.group })));
}

const canon = v => (Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const sameValue = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));
const withoutStamps = e => {
  if (!isObj(e)) return e;
  const o = {};
  for (const k of Object.keys(e)) if (!STAMPS.includes(k)) o[k] = e[k];
  return o;
};
/** The fields of an entry a page of `tier` sends (and an op may write). */
function pageFieldsOf(store, tier, entry) {
  if (Array.isArray(store.pageFields)) return store.pageFields.slice();
  if (typeof store.pageFields === 'function') return (store.pageFields(tier) || []).slice();
  return Object.keys(isObj(entry) ? entry : {}).filter(k => !STAMPS.includes(k) && !store.serverOnly.includes(k) && k !== '__proto__');
}
/** What `expect` is compared with: the entry as `tier` sees it, without its stamps. */
const printOf = (store, entry, tier) => JSON.stringify(canon(withoutStamps(store.redact(entry, tier))));
function redactAnswer(store, answer, tier) {
  if (!isObj(answer)) return answer;
  const out = Object.assign({}, answer);
  if (isObj(out.entry)) out.entry = store.redact(out.entry, tier);
  if (Array.isArray(out.entries)) out.entries = out.entries.map(e => (isObj(e) ? store.redact(e, tier) : e));
  // Several ops' answers (runOps): each redacted as one op's.
  if (Array.isArray(out.results)) out.results = out.results.map(r => redactAnswer(store, r, tier));
  return out;
}

// ── Reject payloads ──────────────────────────────────────────────────────
// What a reject keeps must never fail the write it rides on: no lone half
// of a surrogate pair and no U+0000 (jsonb refuses both), capped at 64 KB on
// whole characters, and {unreadable: true} for what cannot be written at all.
const BAD_TEXT_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|\u0000/g;
const cleanText = s => s.replace(BAD_TEXT_RE, '\ufffd');
function cleanDeep(v, depth = 0) {
  if (depth > 200) throw new Error('too deep');
  if (typeof v === 'string') return cleanText(v);
  if (Array.isArray(v)) return v.map(x => cleanDeep(x, depth + 1));
  if (isObj(v)) {
    const o = {};
    for (const k of Object.keys(v)) o[cleanText(k)] = cleanDeep(v[k], depth + 1);
    return o;
  }
  return v;
}
// A value's JSON text, and the value it is of: as it is, or, where the text
// holds U+0000 or half of a surrogate pair (JSON.stringify writes both as
// escapes, and a whole pair as itself), with those written as U+FFFD.
const BAD_JSON_RE = /\\u0000|\\ud[89a-f][0-9a-f]{2}/i;
function jsonSafe(v) {
  const text = JSON.stringify(v);
  if (text === undefined || !BAD_JSON_RE.test(text)) return { v, text };
  try { const clean = cleanDeep(v); return { v: clean, text: JSON.stringify(clean) }; }
  catch { return { v, text }; }
}
function safePayload(p) {
  let clean, text;
  try {
    clean = cleanDeep(p === undefined ? null : p);
    text = JSON.stringify(clean);
  } catch { return { unreadable: true }; }
  if (text === undefined) return null;
  if (text.length <= REJECT_PAYLOAD_MAX) return clean;
  let head = text.slice(0, REJECT_PAYLOAD_MAX - 4096);
  if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1);
  return { truncated: true, size: text.length, head: cleanText(head) };
}
/** Rejects as written: deduplicated (kind, scope, record, user and payload are the write's, so record and payload here). */
function rejectRows(rejects) {
  const seen = new Set();
  const rows = [];
  for (const r of rejects || []) {
    if (!r || r.id === undefined || r.id === null || r.id === '') continue;
    // 'not-added': an entry a login that may not add one sent in a whole
    // save (mergeEntries' noAdds), kept here as it came, never stored.
    const answer = r.answer === 'stale' || r.answer === 'not-added' ? r.answer : 'deleted';
    const row = { id: cleanText(String(r.id)), answer, payload: safePayload(r.payload) };
    const k = JSON.stringify([row.id, row.answer, row.payload]);
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push(row);
  }
  return rows;
}

// ── Reads and the write ──────────────────────────────────────────────────
const VERSION_FMT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';
function splitKey(scopedKey) {
  const at = String(scopedKey || '').indexOf(':');
  if (at <= 0) throw new Error(`blob-entries: "${scopedKey}" is not a company's key`);
  return { co: scopedKey.slice(0, at), bare: scopedKey.slice(at + 1) };
}

// What one attempt reads besides the value, after it (anything that moved
// since the value was read moved the version too): the request's receipt,
// a live lease, the tombstones of the ids named, and (for a merge) the
// history notes of the key from the last 48 hours.
function sideRead(sql, p) {
  return sql`
    SELECT
      (SELECT jsonb_build_object('reason', r.reason, 'snapshot', r.snapshot, 'by', r.deleted_by)
         FROM record_tombstones r
        WHERE r.company_code = ${p.co} AND r.kind = ${p.reqKind} AND r.scope = ${p.bare}
          AND r.record_id = ${p.rid}::text) AS receipt,
      (SELECT l.holder FROM blob_write_leases l
        WHERE l.key = ${p.scopedKey} AND l.until > clock_timestamp()) AS lease_holder,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', t.record_id, 'via', t.via, 'by', t.deleted_by, 'reason', t.reason,
                'snapshot', t.snapshot,
                'at', to_char(t.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                'age_ms', FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - t.deleted_at)) * 1000)::float8)), '[]'::jsonb)
         FROM record_tombstones t
        WHERE t.company_code = ${p.co} AND t.kind = ${p.kind} AND t.scope = ${p.bare}
          AND t.record_id = ANY(${p.ids}::text[])) AS tombs,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', n.record_id, 'via', n.via, 'snapshot', n.snapshot)
                ORDER BY n.deleted_at), '[]'::jsonb)
         FROM record_tombstones n
        WHERE ${p.withNotes}::boolean AND n.company_code = ${p.co} AND n.kind = ${p.wasKind}
          AND left(n.scope, char_length(${p.notePrefix}::text)) = ${p.notePrefix}::text
          AND n.deleted_at > clock_timestamp() - interval '48 hours') AS notes,
      to_char((clock_timestamp() - interval '48 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS horizon`;
}

// The write, one statement: the value on the version read (or made where
// there is none) while no other holder's lease is live, stamped MS_STAMP_SQL,
// and only with it the tombstones written and lifted, the history notes, the
// receipt, the rejects and the drop of this request's own lease. Nothing of
// it lands without the rest. `blocked` says a live lease refused it.
function writeStatement(sql, p) {
  return sql`
    WITH s AS (
      SELECT GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', app_data.updated_at) + interval '1 millisecond') AS at
        FROM (SELECT 1) AS one LEFT JOIN app_data ON app_data.key = ${p.scopedKey}
    ), v AS (
      SELECT at, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
             to_json(to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text AS vjson
        FROM s
    ), free AS (
      SELECT NOT EXISTS (SELECT 1 FROM blob_write_leases l
                          WHERE l.key = ${p.scopedKey} AND l.holder <> ${p.holder} AND l.until > clock_timestamp()) AS ok
    ), wu AS (
      UPDATE app_data a
         SET value = replace(${p.value}::text, ${PH_JSON}::text, v.vjson)::jsonb, updated_at = v.at
        FROM v, free
       WHERE a.key = ${p.scopedKey} AND ${p.base}::timestamptz IS NOT NULL AND a.updated_at = ${p.base}::timestamptz AND free.ok
      RETURNING to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), wi AS (
      INSERT INTO app_data (key, value, updated_at)
      SELECT ${p.scopedKey}, replace(${p.value}::text, ${PH_JSON}::text, v.vjson)::jsonb, v.at
        FROM v, free
       WHERE ${p.base}::timestamptz IS NULL AND free.ok
      ON CONFLICT (key) DO NOTHING
      RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    ), w AS (
      SELECT version FROM wu UNION ALL SELECT version FROM wi
    ), t AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}, ${p.kind}, ${p.bare}, x.id, ${p.division}, x.reason,
             replace(x.snapshot::text, ${PH_JSON}::text, v.vjson)::jsonb, v.at, x.who, x.via
        FROM jsonb_to_recordset(${p.tombs}::jsonb) AS x(id text, reason text, snapshot jsonb, who text, via text), v
       WHERE EXISTS (SELECT 1 FROM w) AND 1 / ${p.divisor}::int = 1
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
        SET deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via,
            snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason, division = EXCLUDED.division
      RETURNING 1
    ), l AS (
      DELETE FROM record_tombstones d
       USING jsonb_array_elements_text(${p.lifts}::jsonb) AS y(id)
       WHERE d.company_code = ${p.co} AND d.kind = ${p.kind} AND d.scope = ${p.bare} AND d.record_id = y.id
         AND EXISTS (SELECT 1 FROM w)
      RETURNING 1
    ), n AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}, ${p.wasKind}, ${p.bare} || '@' || v.version, x.id, ${p.division}, 'changed',
             jsonb_build_object('key', ${p.bare}::text, 'version', v.version, 'op', x.op, 'before', x.before, 'after', x.after),
             v.at, ${p.who}, x.via
        FROM jsonb_to_recordset(${p.notes}::jsonb) AS x(id text, op text, before jsonb, after jsonb, via text), v
       WHERE EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING 1
    ), r AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      SELECT ${p.co}, ${p.reqKind}, ${p.bare}, ${p.rid}::text, ${p.division}, 'applied',
             jsonb_build_object('print', ${p.print}::text, 'read', ${p.read}::text, 'version', v.version,
                                'answer', replace(${p.answer}::text, ${PH_JSON}::text, v.vjson)::jsonb),
             v.at, ${p.who}, ${p.via}
        FROM v
       WHERE ${p.rid}::text IS NOT NULL AND EXISTS (SELECT 1 FROM w)
      ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
        SET reason = 'applied', snapshot = EXCLUDED.snapshot, deleted_at = EXCLUDED.deleted_at
        WHERE record_tombstones.reason = 'pending' AND record_tombstones.deleted_by IS NOT DISTINCT FROM EXCLUDED.deleted_by
      RETURNING 1
    ), j AS (
      INSERT INTO record_tombstone_rejects (company_code, kind, scope, record_id, division, answer, user_id, username, via, payload)
      SELECT ${p.co}, ${p.kind}, ${p.bare}, x.id, ${p.division}, x.answer, ${p.userId}::int, ${p.who}, ${p.via}, x.payload
        FROM jsonb_to_recordset(${p.rejects}::jsonb) AS x(id text, answer text, payload jsonb)
       WHERE EXISTS (SELECT 1 FROM w)
         AND NOT EXISTS (SELECT 1 FROM record_tombstone_rejects o
                          WHERE o.company_code = ${p.co} AND o.kind = ${p.kind} AND o.scope = ${p.bare} AND o.record_id = x.id
                            AND o.user_id IS NOT DISTINCT FROM ${p.userId}::int AND o.payload IS NOT DISTINCT FROM x.payload)
      RETURNING 1
    ), d AS (
      DELETE FROM blob_write_leases
       WHERE key = ${p.scopedKey} AND holder = ${p.holder} AND EXISTS (SELECT 1 FROM w)
      RETURNING 1
    )
    SELECT (SELECT version FROM w LIMIT 1) AS version, NOT (SELECT ok FROM free) AS blocked`;
}

// The key's write lease: taken (or renewed, or taken over where it lapsed)
// for five seconds; answers whether this holder has it.
async function takeLease(sql, scopedKey, holder) {
  const rows = await sql`
    INSERT INTO blob_write_leases (key, holder, until)
    VALUES (${scopedKey}, ${holder}, clock_timestamp() + interval '5 seconds')
    ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until
     WHERE blob_write_leases.holder = EXCLUDED.holder OR blob_write_leases.until <= clock_timestamp()
    RETURNING holder`;
  return rows.length > 0;
}
async function dropLease(sql, scopedKey, holder) {
  try { await sql`DELETE FROM blob_write_leases WHERE key = ${scopedKey} AND holder = ${holder}`; }
  catch (err) { console.error('[blob-entries] lease not dropped:', scopedKey, err.message); }
}

/**
 * Write `scopedKey` ('<company>:<key>') on the version read.
 *
 * `mutate(value, ctx)` gets the stored value (a copy; null where there is
 * none) and ctx { exists, version, tombs (Map id → tombstone: via, by,
 * reason, snapshot, age_ms), notes ([{ id, via, snapshot }], the key's last
 * 48 hours, with opts.notes), horizon (the version 48 hours ago), receipt (a
 * pending one of this request), attempt }. It returns one of
 *   { status, body }       answered as it is, nothing written
 *   { write: false, answer }  nothing to write: 200 with the answer
 *   { value, tombs?, lifts?, notes?, rejects?, answer? }
 *       tombs   [{ id, snapshot, reason?, via? }]
 *       lifts   [id]       tombstones lifted
 *       notes   [{ id, op?, before, after, via? }]
 *       rejects [{ id, answer: 'deleted'|'stale', payload }]
 *       answer  what the request is answered (kept whole in its receipt;
 *               its `entry`/`entries` redacted for the caller's tier)
 * Stamps are written as PH (the version the statement computes); `_l` goes
 * on every entry of an entry store.
 *
 * opts: { store, mode: 'op'|'whole'|'inject', rid?, print?, who?, userId?,
 * via?, tier?, ids? (the ids whose tombstones to read, or a function of the
 * stored value), notes? (read the history notes), deadline? (an injection's or
 * a whole save's last moment to try, as Date.now(); default eight seconds from
 * the start) }.
 *
 * Answers { status, body, landed, version?, value? }.
 */
async function casBlob(sql, scopedKey, mutate, opts = {}) {
  const store = opts.store;
  if (!store || !store.kind) throw new Error('casBlob: opts.store is a store (defineStore)');
  const { co, bare } = splitKey(scopedKey);
  if (opts.co !== undefined && opts.co !== co) throw new Error(`casBlob: ${scopedKey} is not company ${opts.co}'s`);
  if (!keyFits(store, bare)) throw new Error(`casBlob: ${bare} is not a key of the ${store.kind} store`);
  const mode = opts.mode === 'whole' || opts.mode === 'inject' ? opts.mode : 'op';
  const rid = opts.rid === undefined || opts.rid === null || opts.rid === '' ? null : String(opts.rid);
  const who = opts.who === undefined || opts.who === null ? null : String(opts.who);
  const via = String(opts.via || (rid && MATHIS_RID_RE.test(rid) ? VIA.mathis : mode === 'whole' ? VIA.whole : mode === 'inject' ? VIA.inject : VIA.op));
  const holder = `${rid || 'req'}#${crypto.randomBytes(6).toString('hex')}`;
  const started = Date.now();
  const deadline = Number.isFinite(opts.deadline) ? opts.deadline : started + LONG_WAIT_MS;
  const log = (...a) => console.warn(`[blob-entries] ${scopedKey} ${mode}:`, ...a);
  let writeSent = false;
  let holding = false;
  let missedAt;       // the version the last write missed on (undefined: none yet)
  let lastBlocked = false;
  try {
    for (let attempt = 0; ; attempt++) {
      if (mode === 'op' && attempt >= CAS_ATTEMPTS) {
        log(`Busy after ${CAS_ATTEMPTS} misses`);
        return { status: 409, body: BUSY, landed: false };
      }
      if (mode !== 'op' && attempt > 0 && Date.now() >= deadline) {
        log(`gave up after ${attempt} attempts (${Date.now() - started} ms); nothing was saved`);
        if (holding) await dropLease(sql, scopedKey, holder);
        return { status: 503, body: UNAVAILABLE, landed: false };
      }
      const phase = mode === 'whole' && attempt >= CAS_ATTEMPTS ? 'lease' : 'race';
      if (attempt > 0) await waitBeforeAttempt(attempt, { mode, phase, scopedKey, holder });
      if (phase === 'lease') {
        const had = holding;
        holding = await takeLease(sql, scopedKey, holder);
        if (holding && !had) log(`write lease taken by ${holder} after ${attempt} misses`);
      }
      const read = await readVersioned(sql, scopedKey);
      const ids = typeof opts.ids === 'function' ? opts.ids(read.value) : (opts.ids || []);
      const [side] = await sideRead(sql, {
        co, bare, scopedKey, rid, kind: store.kind, reqKind: store.reqKind, wasKind: store.wasKind,
        ids: (ids || []).map(String), withNotes: opts.notes === true, notePrefix: `${bare}@`,
      });
      const receipt = side.receipt;
      let pending = null;
      if (receipt) {
        // A lease this request holds goes with its answer, as on every
        // other way out: left, it would make the list Busy for five seconds.
        if ((receipt.by === undefined ? null : receipt.by) !== who) {
          log(`rid ${rid} is another login's`);
          if (holding) await dropLease(sql, scopedKey, holder);
          return { status: 409, body: RID_TAKEN, landed: false };
        }
        const snap = isObj(receipt.snapshot) ? receipt.snapshot : {};
        if (opts.print !== undefined && snap.print !== undefined && snap.print !== null && snap.print !== opts.print) {
          log(`rid ${rid} was used for another change`);
          if (holding) await dropLease(sql, scopedKey, holder);
          return { status: 409, body: RID_TAKEN, landed: false };
        }
        if (receipt.reason === 'applied') {
          if (holding) await dropLease(sql, scopedKey, holder);
          const body = Object.assign({}, redactAnswer(store, snap.answer, opts.tier), { ok: true, replayed: true, version: snap.version || null });
          return { status: 200, body, landed: false, replayed: true, version: snap.version || null };
        }
        pending = snap;
      }
      // Missed with nothing written since and no lease in the way: something
      // the read does not show refused it (an op is told so; the others go
      // round until their time is up).
      if (mode === 'op' && missedAt !== undefined && !lastBlocked && read.version === missedAt
        && !(side.lease_holder && side.lease_holder !== holder)) {
        return { status: 409, body: REFUSED, landed: false };
      }
      const tombs = new Map((Array.isArray(side.tombs) ? side.tombs : []).map(t => [t.id, t]));
      const ctx = {
        exists: read.exists, version: read.exists ? read.version : null, tombs,
        notes: Array.isArray(side.notes) ? side.notes : [], horizon: side.horizon, receipt: pending, attempt, phase,
      };
      const out = await mutate(read.exists ? structuredClone(read.value) : null, ctx);
      if (!out || out.status) {
        if (holding) await dropLease(sql, scopedKey, holder);
        return Object.assign({ landed: false }, out || { status: 409, body: REFUSED });
      }
      if (out.write === false) {
        if (holding) await dropLease(sql, scopedKey, holder);
        const body = Object.assign({}, redactAnswer(store, unPH(out.answer || {}, ctx.version), opts.tier), { ok: true, version: ctx.version });
        return { status: 200, body, landed: false, version: ctx.version };
      }
      // Text jsonb refuses (U+0000, half of a surrogate pair) is written as
      // U+FFFD, as a reject payload is, so such a save lands instead of
      // failing every time it is tried.
      const safe = jsonSafe(stampLatest(store, out.value));
      const value = safe.v;
      const answer = jsonSafe(out.answer === undefined ? {} : out.answer);
      if (typeof hooks._beforeWrite === 'function') {
        await hooks._beforeWrite({ attempt, phase, mode, read: ctx.version, key: bare, scopedKey, holder, holding });
      }
      const p = {
        scopedKey, co, bare, kind: store.kind, wasKind: store.wasKind, reqKind: store.reqKind,
        division: opts.division !== undefined ? opts.division : store.division,
        base: ctx.version, holder, who, via, rid, userId: Number.isInteger(opts.userId) ? opts.userId : null,
        print: opts.print === undefined ? null : String(opts.print), read: ctx.version,
        value: safe.text,
        tombs: jsonSafe((out.tombs || []).map(t => ({
          id: String(t.id), reason: t.reason || 'deleted', snapshot: t.snapshot === undefined ? null : t.snapshot,
          who: t.who === undefined ? who : t.who, via: t.via || via,
        }))).text,
        lifts: jsonSafe((out.lifts || []).map(String)).text,
        notes: jsonSafe((out.notes || []).map(n => ({
          id: String(n.id), op: n.op || null, before: n.before === undefined ? null : n.before,
          after: n.after === undefined ? null : n.after, via: n.via || via,
        }))).text,
        answer: answer.text,
        rejects: JSON.stringify(rejectRows(out.rejects)),
        divisor: hooks._breakTombstone ? 0 : 1,
      };
      writeSent = true;
      const [row] = await writeStatement(sql, p);
      writeSent = false;
      if (row && row.version) {
        if (holding) log(`landed under the lease at ${row.version}`);
        const written = unPH(value, row.version);
        if (store.mirror) {
          try { await syncMirror(sql, store, { co, key: bare, version: row.version, value: written }); }
          catch (err) { console.error('[blob-entries] mirror', scopedKey, err.message); }
        }
        const body = Object.assign({}, redactAnswer(store, unPH(answer.v || {}, row.version), opts.tier), { ok: true, version: row.version });
        return { status: 200, body, landed: true, version: row.version, value: written };
      }
      missedAt = ctx.version;
      lastBlocked = Boolean(row && row.blocked);
    }
  } catch (err) {
    console.error(`[blob-entries] ${scopedKey}:`, err.message);
    if (holding) await dropLease(sql, scopedKey, holder);
    return { status: 503, body: writeSent ? UNAVAILABLE_MAYBE : UNAVAILABLE, landed: false };
  }
}

// ── Two-step receipts ────────────────────────────────────────────────────
/**
 * The first step of a request whose work is more than one write: its
 * receipt, 'pending', before anything is written. Answers
 *   { state: 'started' }      made now
 *   { state: 'resume' }       this login's own pending receipt: the steps
 *                             already done are to be run again (each is
 *                             idempotent), and the last one finishes it
 *   { state: 'applied', answer, version }  done before: answer from it
 *   { state: 'refused' }      another login's rid, or one used for other work
 */
async function startReceipt(sql, store, { scopedKey, rid, who, print, via }) {
  const { co, bare } = splitKey(scopedKey);
  const by = who === undefined ? null : who;
  const [row] = await sql`
    WITH i AS (
      INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
      VALUES (${co}, ${store.reqKind}, ${bare}, ${String(rid)}, ${store.division}, 'pending',
              jsonb_build_object('print', ${print === undefined ? null : String(print)}::text), clock_timestamp(), ${by}, ${via || null})
      ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM i)::int AS made, r.reason, r.snapshot, r.deleted_by
      FROM (SELECT 1) AS one
      LEFT JOIN record_tombstones r
        ON r.company_code = ${co} AND r.kind = ${store.reqKind} AND r.scope = ${bare} AND r.record_id = ${String(rid)}`;
  if (row.made > 0) return { state: 'started' };
  if (row.deleted_by !== by) return { state: 'refused' };
  const snap = isObj(row.snapshot) ? row.snapshot : {};
  if (print !== undefined && snap.print !== undefined && snap.print !== null && snap.print !== String(print)) return { state: 'refused' };
  if (row.reason === 'applied') return { state: 'applied', answer: snap.answer, version: snap.version || null };
  return { state: 'resume' };
}
/** The last step of a two-step request where it writes no blob here: its receipt marked applied, with its answer. */
async function finishReceipt(sql, store, { scopedKey, rid, who, answer, version }) {
  const { co, bare } = splitKey(scopedKey);
  const rows = await sql`
    UPDATE record_tombstones
       SET reason = 'applied',
           snapshot = COALESCE(snapshot, '{}'::jsonb) || jsonb_build_object('answer', ${JSON.stringify(answer === undefined ? {} : answer)}::jsonb,
                                                                            'version', ${version || null}::text),
           deleted_at = clock_timestamp()
     WHERE company_code = ${co} AND kind = ${store.reqKind} AND scope = ${bare} AND record_id = ${String(rid)}
       AND reason = 'pending' AND deleted_by IS NOT DISTINCT FROM ${who === undefined ? null : who}::text
    RETURNING 1`;
  return rows.length > 0;
}

// ── Ops on one entry ─────────────────────────────────────────────────────
const tombAgeOk = (t, hours) => t && Number.isFinite(Number(t.age_ms)) && Number(t.age_ms) < hours * 3600 * 1000;
const entryAnswer = (store, op, id, entry) => (entry === undefined ? { op, id } : { op, id, entry });

/**
 * The mutate of one op ({ op, id, entry?, fields?, expect?, group?, reason? })
 * on an entry store:
 *   add      a new entry (its id given or its own): stamped _c and _t; an id
 *            that is there, tombstoned or injected is refused
 *   set      the fields named, each one the tier may write (an injected
 *            entry: its tab fields only); stamped _t; a history note of what
 *            changed
 *   remove   gone, with a tombstone (via the writer, its login); an injected
 *            entry is refused (removers are injections)
 *   restore  put back from its tombstone, only by the login that removed it
 *            within 24 hours; keeps _c, stamped _r and _t; the tombstone
 *            lifted. Never an injected entry, in any store (7B-1): such an
 *            entry comes back only through its injector (injectBlob lifts
 *            the tombstone itself), whoever's login the removal's tombstone
 *            carries (a scale-house removal by the office, a payroll
 *            un-approve). `tombAt` (the version of the remove this restore
 *            undoes, its receipt's): refused once the tombstone is another
 *            remove's.
 * `expect` (set, remove): the entry as read; another entry now: Conflict
 * with it as the tier may see it; none: Gone.
 * `serverSet` (add, set; 7B-1, used from 7B-5): fields the server itself
 * writes with the op, whatever the tier may write (a rate a lower level's
 * change re-prices, the before-values of an Undo). Never from a request's
 * body: a handler builds it. Not on an injected entry, nor a stamp or the id.
 * Its fields go into the op's history note with the op's own.
 */
function entryOpMutate(store, req, { who, tier, via }) {
  const op = req.op;
  return (value, ctx) => {
    const got = listEntries(store, value);
    if (!got.ok) return { status: 409, body: UNREADABLE_SHAPE };
    const given = req.id === undefined || req.id === null || req.id === '' ? null : String(req.id);
    const own = op === 'add' && isObj(req.entry) ? idOf(store, req.entry) : null;
    if (given !== null && own !== null && given !== own) return { status: 400, body: { error: 'Invalid', detail: 'The entry carries another id than the one named.' } };
    const id = given !== null ? given : own;
    if (id === null) return { status: 400, body: { error: 'Invalid', detail: 'Name the entry (id).' } };
    const items = got.all.map(x => ({ id: x.id, entry: x.entry, group: x.group }));
    const at = items.findIndex(x => x.id === id);
    const cur = at >= 0 ? items[at] : null;
    const tomb = ctx.tombs.get(id);
    const writable = f => (isInjected(store, id) ? store.injected.tabFields.includes(f)
      : pageFieldsOf(store, tier, cur ? cur.entry : req.entry).includes(f) && !store.serverOnly.includes(f) && !STAMPS.includes(f));
    const expectMiss = () => {
      if (req.expect === undefined) return null;
      if (!cur) return { status: 409, body: GONE };
      if (printOf(store, cur.entry, tier) !== printOf(store, req.expect, tier)) {
        return { status: 409, body: { error: 'Conflict', detail: CONFLICT_DETAIL, entry: store.redact(cur.entry, tier) } };
      }
      return null;
    };
    const place = item => (store.addAt === 'start' ? [item].concat(items) : items.concat([item]));
    const serverSet = isObj(req.serverSet) ? req.serverSet : null;
    if (serverSet) {
      if (isInjected(store, id)) return { status: 403, body: forbidden('an entry another program adds') };
      for (const f of Object.keys(serverSet)) {
        if (STAMPS.includes(f) || f === '__proto__' || (typeof store.id === 'string' && f === store.id)) {
          return { status: 400, body: { error: 'Invalid', detail: `The server cannot set ${f} on an entry.` } };
        }
      }
    }
    if (op === 'add') {
      if (!isObj(req.entry)) return { status: 400, body: { error: 'Invalid', detail: 'An add carries the entry.' } };
      if (isInjected(store, id)) return { status: 403, body: forbidden('an entry another program adds') };
      if (cur) return { status: 409, body: ALREADY_THERE };
      if (tomb) return { status: 409, body: WAS_REMOVED };
      const entry = {};
      for (const f of Object.keys(req.entry)) {
        if (STAMPS.includes(f) || f === '__proto__') continue;
        if (!writable(f) && !(typeof store.id === 'string' && f === store.id)) return { status: 403, body: forbidden(`the field ${f}`) };
        entry[f] = req.entry[f];
      }
      if (serverSet) Object.assign(entry, serverSet);
      if (typeof store.id === 'string') entry[store.id] = own !== null ? req.entry[store.id] : id;
      else if (own === null) return { status: 400, body: { error: 'Invalid', detail: 'The entry carries no id.' } };
      Object.assign(entry, { _c: PH, _t: PH });
      const item = { id, entry, group: req.group === undefined || req.group === null ? null : String(req.group) };
      if (store.shape === 'map-of-arrays' && item.group === null) return { status: 400, body: { error: 'Invalid', detail: 'Name the group the entry goes in.' } };
      return { value: rebuild(store, value, place(item)), answer: entryAnswer(store, op, id, entry) };
    }
    if (op === 'set') {
      const miss = expectMiss();
      if (miss) return miss;
      if (!cur) return { status: 409, body: GONE };
      if (!isObj(req.fields)) return { status: 400, body: { error: 'Invalid', detail: 'A set carries the fields it changes.' } };
      const before = {}, after = {};
      const entry = Object.assign({}, cur.entry);
      for (const f of Object.keys(req.fields)) {
        if (!writable(f)) return { status: 403, body: forbidden(`the field ${f}`) };
      }
      for (const [f, v] of Object.entries(Object.assign({}, req.fields, serverSet || {}))) {
        if (sameValue(entry[f], v)) continue;
        before[f] = entry[f] === undefined ? null : entry[f];
        after[f] = v;
        entry[f] = v;
      }
      if (!Object.keys(after).length) return { write: false, answer: entryAnswer(store, op, id, cur.entry) };
      entry._t = PH;
      items[at] = { id, entry, group: cur.group };
      return { value: rebuild(store, value, items), notes: [{ id, op, before, after }], answer: entryAnswer(store, op, id, entry) };
    }
    if (op === 'remove') {
      const miss = expectMiss();
      if (miss) return miss;
      if (!cur) return { status: 409, body: GONE };
      if (isInjected(store, id)) return { status: 403, body: forbidden('an entry another program adds') };
      items.splice(at, 1);
      const snapshot = store.shape === 'map-of-arrays' ? { entry: cur.entry, group: cur.group } : cur.entry;
      return { value: rebuild(store, value, items), tombs: [{ id, snapshot, reason: req.reason || 'deleted', via }], answer: { op, id } };
    }
    if (op === 'restore') {
      if (isInjected(store, id)) return { status: 403, body: forbidden('an entry another program adds') };
      if (cur) return { status: 409, body: ALREADY_THERE };
      if (!tomb) return { status: 409, body: GONE };
      if (tomb.by !== who || !tombAgeOk(tomb, UNDO_HOURS)) return { status: 409, body: NOT_YOURS };
      if (req.tombAt !== undefined && !sameVersion(tomb.at, req.tombAt)) return { status: 409, body: NOT_YOURS };
      const snap = store.shape === 'map-of-arrays' && isObj(tomb.snapshot) && has(tomb.snapshot, 'entry') ? tomb.snapshot : { entry: tomb.snapshot, group: null };
      if (!isObj(snap.entry)) return { status: 409, body: REFUSED };
      const entry = Object.assign({}, snap.entry, { _r: PH, _t: PH });
      const item = { id, entry, group: snap.group === undefined ? null : snap.group };
      return { value: rebuild(store, value, place(item)), lifts: [id], answer: entryAnswer(store, op, id, entry) };
    }
    return { status: 400, body: { error: 'Invalid', detail: `Unknown op "${op}".` } };
  };
}

// ── Ops on a map of values, and on a list of names ───────────────────────
const PATH_SEP = '/';
const escSeg = s => String(s).replace(/~/g, '~0').replace(/\//g, '~1');
const unescSeg = s => s.replace(/~1/g, '/').replace(/~0/g, '~');
function flatten(map, prefix = '', out = {}) {
  if (!isObj(map)) return out;
  for (const k of Object.keys(map)) {
    const p = prefix ? `${prefix}${PATH_SEP}${escSeg(k)}` : escSeg(k);
    if (isObj(map[k]) && Object.keys(map[k]).length) flatten(map[k], p, out);
    else out[p] = map[k];
  }
  return out;
}
function unflatten(flat) {
  let out = {};
  for (const p of Object.keys(flat)) out = setAt(out, p.split(PATH_SEP).map(unescSeg), flat[p]);
  return out;
}
const mapOf = (store, value) => (store.path.length ? getAt(value, store.path) : value);
const withMap = (store, value, map) => (store.path.length ? setAt(isObj(value) ? value : {}, store.path, map) : map);
const isBlank = v => v === undefined || v === null || v === '';

function scalarOpMutate(store, req, { tier }) {
  return (value) => {
    const map = mapOf(store, value);
    if (map !== undefined && map !== null && !isObj(map)) return { status: 409, body: UNREADABLE_SHAPE };
    const flat = flatten(map || {});
    const path = typeof req.path === 'string' ? req.path : null;
    if (!path) return { status: 400, body: { error: 'Invalid', detail: 'Name the value (path).' } };
    const fields = pageFieldsOf(store, tier, null);
    if (Array.isArray(store.pageFields) || typeof store.pageFields === 'function') {
      if (!fields.includes(path.split(PATH_SEP)[0]) && !fields.includes(path)) return { status: 403, body: forbidden(`the value ${path}`) };
    }
    const now = has(flat, path) ? flat[path] : undefined;
    if (req.expect !== undefined && !sameValue(now === undefined ? null : now, req.expect)) {
      return { status: 409, body: { error: 'Conflict', detail: CONFLICT_DETAIL, path, value: now === undefined ? null : now } };
    }
    let next;
    if (req.op === 'set') next = req.value;
    else if (req.op === 'clear') next = undefined;
    else return { status: 400, body: { error: 'Invalid', detail: `Unknown op "${req.op}".` } };
    if (sameValue(now, next) || (now === undefined && next === undefined)) return { write: false, answer: { op: req.op, path, value: now === undefined ? null : now } };
    if (next === undefined) delete flat[path]; else flat[path] = next;
    return {
      value: withMap(store, value, unflatten(flat)),
      notes: [{ id: path, op: req.op, before: now === undefined ? null : now, after: next === undefined ? null : next }],
      answer: { op: req.op, path, value: next === undefined ? null : next },
    };
  };
}

function namesOpMutate(store, req) {
  return (value) => {
    const list = getAt(value, store.path);
    if (list !== undefined && list !== null && !Array.isArray(list)) return { status: 409, body: UNREADABLE_SHAPE };
    const names = Array.isArray(list) ? list.slice() : [];
    const k = store.normName(req.name);
    if (!k) return { status: 400, body: { error: 'Invalid', detail: 'Name the name.' } };
    const at = names.findIndex(n => store.normName(n) === k);
    let next = value;
    let was = null;
    let removed = store.removedPath.length ? getAt(value, store.removedPath) : undefined;
    removed = Array.isArray(removed) ? removed.slice() : [];
    if (req.op === 'add' || req.op === 'restore') {
      if (at >= 0) return { write: false, answer: { op: req.op, name: names[at] } };
      names.push(String(req.name).trim());
      if (store.removedPath.length) removed = removed.filter(n => store.normName(n) !== k);
    } else if (req.op === 'remove') {
      if (at < 0) return { status: 409, body: GONE };
      was = names[at];
      names.splice(at, 1);
      if (store.removedPath.length && !removed.some(n => store.normName(n) === k)) removed.push(String(req.name).trim());
    } else return { status: 400, body: { error: 'Invalid', detail: `Unknown op "${req.op}".` } };
    next = setAt(isObj(value) ? value : {}, store.path, names);
    if (store.removedPath.length) next = setAt(next, store.removedPath, removed);
    const present = req.op !== 'remove';
    return {
      value: next,
      notes: [{ id: k, op: req.op, before: present ? null : k, after: present ? k : null }],
      answer: { op: req.op, name: present ? names[names.length - 1] : was },
    };
  };
}

/**
 * One op on one key ({ op, ... } as entryOpMutate, scalarOpMutate or
 * namesOpMutate take it), under casBlob as an op: answered Busy after six
 * misses. opts as casBlob's (rid, who, userId, via, tier), and `precheck`
 * (value, ctx) => an answer ({ status, body }) that stops the op before it
 * is worked out, or nothing (7B-1: the quarry lines' id heal).
 */
function opMutateOf(store, req, ctx) {
  return store.entryShape ? entryOpMutate(store, req, ctx)
    : store.shape === 'scalar-map' ? scalarOpMutate(store, req, ctx) : namesOpMutate(store, req, ctx);
}
// The id whose tombstone an op weighs: the one named, else (an add) the entry's own.
function namedIdOf(store, req) {
  const named = req.id !== undefined && req.id !== null && req.id !== '' ? String(req.id)
    : store.entryShape && isObj(req.entry) ? idOf(store, req.entry) : null;
  return store.entryShape ? named : null;
}
const withPrecheck = (mutate, precheck) => (typeof precheck !== 'function' ? mutate
  : async (value, ctx) => (await precheck(value, ctx)) || mutate(value, ctx));
function runOp(sql, scopedKey, store, req, opts = {}) {
  const ctx = { who: opts.who === undefined ? null : opts.who, tier: opts.tier, via: opts.via };
  const mutate = withPrecheck(opMutateOf(store, req, ctx), opts.precheck);
  const named = namedIdOf(store, req);
  const ids = named !== null ? [named] : [];
  return casBlob(sql, scopedKey, mutate, Object.assign({}, opts, {
    store, mode: 'op', ids, print: opts.print === undefined ? opsPrint([req]) : opts.print,
  }));
}

// Several ops leaving none of the list's own entries (runOps without confirmAll).
const ALL_GONE = Object.freeze({
  error: 'Refused',
  detail: 'This change would leave the list with none of its own entries, so nothing was saved. Send it again with confirmAll if that is meant.',
  confirmAll: true,
});
const changedSinceRead = n => ({
  error: 'Conflict',
  detail: `${n} ${n === 1 ? 'entry was' : 'entries were'} changed since this list was read, so nothing was saved. Read the list again, then make the change again.`,
});

/**
 * Several ops on one key, all or nothing (7B-1): each op's mutate applied in
 * turn to the one value read, inside ONE casBlob, so there is one rid and one
 * receipt, every op's tombstones, lifts and history notes are written with
 * the value in the one statement, and the tombstones of every id named are
 * read. An op refused (403, Gone, Conflict, already there, removed, not
 * yours, invalid) refuses the whole request and nothing is written: the
 * answer is that op's, with `at` (its place, from 0) and `id`. Every id is
 * named by one op at most (400 otherwise): an op never weighs what another op
 * of the same request did. `reqs` as runOp's; entry or scalar-map stores.
 * opts as runOp's, and
 *   read        the version the caller's copy of the list was read at: a set
 *               or remove of an entry whose _t, _c or _r is later is a
 *               Conflict naming every such entry (`ids`), nothing written, so
 *               a confirm counted on one read never touches an entry changed
 *               after it
 *   confirmAll  true lets the ops leave none of the list's own (not
 *               injected) entries where it held more than one of them;
 *               otherwise that is refused (ALL_GONE), as a whole save of an
 *               empty list is ([key].js refuseEmptyList)
 * Answers as casBlob's: the body's `results`, each op's answer in order.
 */
function runOps(sql, scopedKey, store, reqs, opts = {}) {
  if (!store.entryShape && store.shape !== 'scalar-map') throw new Error('runOps: an entry or scalar-map store');
  const list = Array.isArray(reqs) ? reqs : [];
  const bad = detail => Promise.resolve({ status: 400, body: { error: 'Invalid', detail }, landed: false });
  if (!list.length || list.some(r => !isObj(r))) return bad('Send one op or more.');
  const ctx = { who: opts.who === undefined ? null : opts.who, tier: opts.tier, via: opts.via };
  const named = list.map(r => (store.entryShape ? namedIdOf(store, r) : (typeof r.path === 'string' ? r.path : null)));
  const seen = new Set();
  for (const n of named) {
    if (n === null) continue;
    if (seen.has(n)) return bad(`${store.entryShape ? 'An entry' : 'A value'} is named by more than one op (${String(n).slice(0, 80)}).`);
    seen.add(n);
  }
  const readAt = opts.read === undefined || opts.read === null || opts.read === '' ? null : canonVersion(String(opts.read));
  if (opts.read !== undefined && opts.read !== null && opts.read !== '' && readAt === null) return bad('read is the version the list was read at.');
  const mutates = list.map(r => opMutateOf(store, r, ctx));
  const ownCount = got => got.all.filter(x => isObj(x.entry) && !isInjected(store, idOf(store, x.entry))).length;
  const mutate = async (value, c) => {
    let cur = value;
    const results = [], tombs = [], lifts = [], notes = [];
    let wrote = false;
    if (readAt && store.entryShape) {
      const got = listEntries(store, value);
      if (!got.ok) return { status: 409, body: UNREADABLE_SHAPE };
      const byId = new Map(got.list.map(x => [x.id, x.entry]));
      const changed = [];
      list.forEach((r, i) => {
        if (r.op !== 'set' && r.op !== 'remove') return;
        const e = byId.get(named[i]);
        if (isObj(e) && ['_t', '_c', '_r'].some(k => typeof e[k] === 'string' && later(e[k], readAt))) changed.push(named[i]);
      });
      if (changed.length) return { status: 409, body: Object.assign(changedSinceRead(changed.length), { ids: changed }) };
    }
    for (let i = 0; i < list.length; i++) {
      const out = await mutates[i](cur, c);
      if (!out || out.status) {
        const o = out || { status: 409, body: REFUSED };
        return Object.assign({}, o, { body: Object.assign({}, o.body, { at: i, id: named[i] }) });
      }
      if (out.write === false) { results.push(out.answer); continue; }
      wrote = true;
      cur = out.value;
      tombs.push(...(out.tombs || []));
      lifts.push(...(out.lifts || []));
      notes.push(...(out.notes || []));
      results.push(out.answer);
    }
    if (!wrote) return { write: false, answer: { results } };
    if (store.entryShape && opts.confirmAll !== true) {
      const before = listEntries(store, value), after = listEntries(store, cur);
      if (before.ok && after.ok && ownCount(before) > 1 && ownCount(after) === 0) return { status: 409, body: ALL_GONE };
    }
    return { value: cur, tombs, lifts, notes, answer: { results } };
  };
  const ids = named.filter(n => n !== null && store.entryShape);
  return casBlob(sql, scopedKey, withPrecheck(mutate, opts.precheck), Object.assign({}, opts, {
    store, mode: 'op', ids, print: opts.print === undefined ? opsPrint(list) : opts.print,
  }));
}

// ── The merge of a whole save (spec 2.4) ─────────────────────────────────
/**
 * The copy's read marker: the newest of
 *   - `_l` among the entries the copy sends (exact: a page that keeps the
 *     stamps it read), and the page's base where it names the stored
 *     version exactly;
 *   - `_c` or `_a` among the STORED entries whose ids the copy carries (a
 *     lower bound: the copy could hold the id only once it was added). Not
 *     `_r`: a restore keeps `_c`, so a copy read before the remove still
 *     dates its read where it did.
 * A store's caller may add `read`, the version the copy says it was read at
 * (as an `_l` it holds: a page whose copy no longer holds an entry of that
 * read), and `own`, the login sending the copy: then an `_a` of that login
 * is no lower bound, since the copy may hold the entry because it added it,
 * not because it read anything since (the Scheduler's saves and the trucking
 * tickets' whole saves; without `own`, as before).
 * { at, kind: 'exact' | 'lower' | 'none' }; 'none' is older than every stamp.
 */
function markerOf(store, storedList, copyList, { base, readVersion, read, own } = {}) {
  let exact = newest(copyList.map(x => (isObj(x.entry) ? x.entry._l : null)).concat([read === undefined ? null : read]));
  if (base !== undefined && base !== null && readVersion && sameVersion(base, readVersion) && later(readVersion, exact)) exact = canonVersion(readVersion);
  const byId = new Map(storedList.map(x => [x.id, x.entry]));
  const mine = e => own !== undefined && own !== null && e._ab === own;
  const lower = newest(copyList.filter(x => byId.has(x.id)).flatMap(x => [byId.get(x.id)._c, mine(byId.get(x.id)) ? null : byId.get(x.id)._a]));
  if (exact && !later(lower, exact)) return { at: exact, kind: 'exact' };
  if (lower) return { at: lower, kind: 'lower' };
  return { at: null, kind: 'none' };
}
const notePart = (n, side) => (isObj(n.snapshot) && isObj(n.snapshot[side]) ? n.snapshot[side] : {});
const noteVersion = n => (isObj(n.snapshot) ? canonVersion(n.snapshot.version) : null);
// Notes of an endpoint's writes (an op or an injection), not a whole save's.
const endpointNote = n => n.via !== VIA.whole;

/**
 * A whole save of an entry store merged onto the stored value. ctx: { who,
 * tier, tombs, notes, horizon, base, readVersion, read?, ownAddsUnread?,
 * marker?, keepAll? } (read and ownAddsUnread as markerOf's `read` and `own`;
 * `marker`, a markerOf answer the store worked out itself, one that knows
 * which of the copy's entries it never read back, in place of markerOf's on
 * the whole copy; `keepAll`, a copy from a login that may not remove an
 * entry: every stored entry it leaves out is kept; `noAdds`, a copy from a
 * login that may not add an entry: an entry only the copy holds, with no
 * tombstone, is not added, it is answered in `deleted` (the page drops it as
 * deleted on another screen) and kept in the reject log as 'not-added'; one
 * with no id of its own is not taken at all, and with keepAll a stored one
 * with no id stays where it is).
 * Returns { value, tombs, lifts, notes, rejects, deleted, changed, marker }.
 */
function mergeEntries(store, stored, copy, ctx) {
  const S = listEntries(store, stored);
  const C = listEntries(store, copy);
  const who = ctx.who === undefined ? null : ctx.who;
  const marker = ctx.marker || markerOf(store, S.list, C.list, { base: ctx.base, readVersion: ctx.readVersion, read: ctx.read,
    own: ctx.ownAddsUnread ? who : undefined });
  const storedBy = new Map(S.list.map(x => [x.id, x]));
  const copyIds = new Set(C.list.map(x => x.id));
  const notesFor = new Map();
  for (const n of ctx.notes || []) {
    if (!endpointNote(n) || !later(noteVersion(n), marker.at)) continue;
    if (!notesFor.has(n.id)) notesFor.set(n.id, []);
    notesFor.get(n.id).push(n);
  }
  for (const list of notesFor.values()) list.sort((a, b) => (later(noteVersion(a), noteVersion(b)) ? 1 : -1));
  // A read older than the notes kept: what changed between it and the
  // oldest note kept is not known.
  const oldMarker = marker.kind === 'none' || !later(marker.at, ctx.horizon);
  const out = { tombs: [], lifts: [], notes: [], rejects: [], deleted: [], changed: false, marker };
  const items = [];
  const fieldsTaken = entry => {
    const f = pageFieldsOf(store, ctx.tier, entry).filter(k => !STAMPS.includes(k) && !store.serverOnly.includes(k) && k !== '__proto__');
    if (typeof store.id === 'string' && !f.includes(store.id)) f.push(store.id);
    return f;
  };
  const pick = entry => {
    const o = {};
    for (const f of fieldsTaken(entry)) if (has(entry, f)) o[f] = entry[f];
    return o;
  };
  const snapEntry = t => (isObj(t.snapshot) && store.shape === 'map-of-arrays' && has(t.snapshot, 'entry') ? t.snapshot.entry : t.snapshot);

  for (const c of C.all) {
    // An entry with no id of its own (none, an empty one, or one met before
    // in the copy) is taken as it comes; under noAdds it would be an add, so
    // it is not taken (nothing to answer it by: no id, or the id of another).
    if (c.id === null) { if (!ctx.noAdds) items.push({ id: null, entry: c.entry, group: c.group }); continue; }
    const s = storedBy.get(c.id);
    if (s) {
      // In both: the copy's fields, unless a write since its read says
      // otherwise (spec 2.4).
      const fields = isInjected(store, c.id) ? store.injected.tabFields.slice() : fieldsTaken(c.entry);
      const differ = fields.filter(f => has(c.entry, f) && !sameValue(c.entry[f], s.entry[f]));
      const entry = Object.assign({}, s.entry);
      const notes = notesFor.get(c.id) || [];
      const baseGone = later(store.pr6Merge ? s.entry._e : s.entry._t, marker.at) && oldMarker && (marker.kind === 'exact' || !notes.length);
      const stale = {};
      const taken = [];
      for (const f of differ) {
        const touching = notes.filter(n => has(notePart(n, 'after'), f) || has(notePart(n, 'before'), f));
        if (baseGone) {
          if (marker.kind === 'exact') stale[f] = c.entry[f];
          else taken.push(f);
        } else if (!touching.length) {
          taken.push(f);
        } else if (marker.kind === 'exact') {
          // The base: the field as it was before the first write after the read.
          if (!sameValue(c.entry[f], notePart(touching[0], 'before')[f])) taken.push(f);
        } else {
          // A lower bound: changed only where it differs from every value the
          // field has held since.
          const held = [notePart(touching[0], 'before')[f]].concat(touching.map(n => notePart(n, 'after')[f]), [s.entry[f]]);
          if (held.some(h => sameValue(c.entry[f], h))) stale[f] = c.entry[f];
          else taken.push(f);
        }
      }
      for (const f of taken) entry[f] = c.entry[f];
      const moved = store.shape === 'map-of-arrays' && c.group !== s.group;
      if (taken.length || moved) { entry._t = PH; out.changed = true; }
      if (Object.keys(stale).length) out.rejects.push({ id: c.id, answer: 'stale', payload: { stale } });
      if (baseGone && marker.kind !== 'exact' && taken.length) {
        const before = {}, after = {};
        for (const f of taken) { before[f] = s.entry[f] === undefined ? null : s.entry[f]; after[f] = c.entry[f]; }
        out.notes.push({ id: c.id, op: 'whole-save', before, after, via: VIA.whole });
      }
      items.push({ id: c.id, entry, group: moved ? c.group : s.group });
      continue;
    }
    // Only in the copy.
    if (isInjected(store, c.id)) { out.changed = true; continue; }
    const tomb = ctx.tombs && ctx.tombs.get(c.id);
    if (tomb) {
      const was = snapEntry(tomb);
      if (tomb.via === VIA.whole && tomb.by === who && tombAgeOk(tomb, UNDO_HOURS) && !store.pr6Merge) {
        // The page's own Undo of its own whole save's remove.
        const keep = {};
        if (isObj(was)) for (const k of ['_c', '_a', '_ab']) if (has(was, k)) keep[k] = was[k];
        const entry = Object.assign({}, isObj(was) ? withoutStamps(was) : {}, pick(c.entry), keep, { _r: PH, _t: PH });
        items.push({ id: c.id, entry, group: c.group });
        out.lifts.push(c.id);
        out.changed = true;
        continue;
      }
      if (!sameValue(withoutStamps(was), withoutStamps(c.entry))) out.rejects.push({ id: c.id, answer: 'deleted', payload: c.entry });
      out.deleted.push(c.id);
      out.changed = true;
      continue;
    }
    if (ctx.noAdds) {
      // A login that may not add an entry (its page offers no add, and the
      // one-entry add refuses it): not added; the rest of the save lands.
      out.rejects.push({ id: c.id, answer: 'not-added', payload: c.entry });
      out.deleted.push(c.id);
      out.changed = true;
      continue;
    }
    items.push({ id: c.id, entry: Object.assign(pick(c.entry), { _t: PH, _a: PH, _ab: who }), group: c.group });
    out.changed = true;
  }

  // Only stored: kept where the copy never saw it, else removed (with a
  // tombstone only where the copy saw it as it stands).
  // pr6Merge: an empty copy (let through only where the save's own guards
  // allow it: one entry stored, or a wipe asked for) removes what is stored
  // (not another program's entries), each with its tombstone, as its delete
  // of the last entry; and an entry no write of the engine has changed (no
  // `_t`) stands as every copy saw it, so a copy that dates its read nowhere
  // ('none') still leaves its tombstone.
  // keepAll: the login may not remove an entry, so whatever the copy leaves
  // out is kept, an empty copy's too. With noAdds as well (the copy's entries
  // with no id of their own not taken), a stored entry with no id of its own
  // is kept where it stands: no copy can name it to keep or remove it.
  const emptied = store.pr6Merge && !C.all.length;
  const keepNoId = Boolean(ctx.keepAll && ctx.noAdds);
  const kept = [];
  S.all.forEach((s, idx) => {
    if (s.id === null) {
      if (keepNoId) kept.push({ idx, item: { id: null, entry: s.entry, group: s.group } });
      return;
    }
    if (copyIds.has(s.id)) return;
    const e = s.entry;
    const keep = isInjected(store, s.id) || later(e._c, marker.at) || later(e._r, marker.at)
      || (later(e._a, marker.at) && e._ab !== who);
    if (ctx.keepAll || (keep && !(emptied && !isInjected(store, s.id)))) { kept.push({ idx, item: { id: s.id, entry: e, group: s.group } }); return; }
    out.changed = true;
    if (emptied || ((marker.kind !== 'none' || store.pr6Merge) && !later(e._t, marker.at))) {
      const snapshot = store.shape === 'map-of-arrays' ? { entry: e, group: s.group } : e;
      out.tombs.push({ id: s.id, snapshot, reason: 'deleted', via: VIA.whole });
    }
  });
  // Each kept entry goes after the nearest stored entry before it that is in
  // the result (first where there is none), so the list keeps its order; one
  // with no id is found as the item kept for it.
  const placed = new Map();
  for (const k of kept) {
    let at = -1;
    for (let i = k.idx - 1; i >= 0 && at < 0; i--) {
      const prevId = S.all[i].id;
      if (prevId !== null) at = items.findIndex(x => x.id === prevId);
      else if (placed.has(i)) at = items.indexOf(placed.get(i));
    }
    items.splice(at + 1, 0, k.item);
    placed.set(k.idx, k.item);
  }
  const base = copy === null || copy === undefined ? stored : copy;
  out.value = rebuild(store, base, items.map(x => ({ entry: x.entry, group: x.group })));
  if (!out.changed && !sameValue(stripLatest(store, out.value), stripLatest(store, stored))) out.changed = true;
  return out;
}
function stripLatest(store, value) {
  if (!store.entryShape) return value;
  const got = listEntries(store, value);
  return got.list.map(x => { const e = Object.assign({}, x.entry); delete e._l; return [x.group, e]; });
}

/**
 * A whole save of a map of values: a path the copy holds at a value an
 * endpoint write replaced in the last 48 hours is stale (stored kept, the
 * copy's value to the reject log); a path an endpoint added in that time and
 * the copy lacks is kept; any other difference is taken, as today. Every
 * path the save blanks is kept as a history note.
 */
function mergeScalars(store, stored, copy, ctx) {
  const S = flatten(mapOf(store, stored) || {});
  const C = flatten(mapOf(store, copy) || {});
  const out = { tombs: [], lifts: [], notes: [], rejects: [], deleted: [], changed: false, marker: { at: null, kind: 'none' } };
  const replaced = new Map(), added = new Set();
  for (const n of ctx.notes || []) {
    if (!endpointNote(n) || !isObj(n.snapshot)) continue;
    const before = n.snapshot.before, after = n.snapshot.after;
    if (!isBlank(before)) {
      if (!replaced.has(n.id)) replaced.set(n.id, []);
      replaced.get(n.id).push(before);
    }
    if (isBlank(before) && !isBlank(after)) added.add(n.id);
  }
  const next = {};
  for (const p of new Set(Object.keys(S).concat(Object.keys(C)))) {
    const s = has(S, p) ? S[p] : undefined, c = has(C, p) ? C[p] : undefined;
    if (c === undefined) {
      if (s === undefined) continue;
      if (added.has(p)) { next[p] = s; continue; }
      out.notes.push({ id: p, op: 'whole-save', before: s, after: null, via: VIA.whole });
      out.changed = true;
      continue;
    }
    if (sameValue(s, c)) { next[p] = c; continue; }
    if ((replaced.get(p) || []).some(v => sameValue(v, c))) {
      if (s !== undefined) next[p] = s;
      out.rejects.push({ id: p, answer: 'stale', payload: { path: p, sent: c } });
      out.changed = true;
      continue;
    }
    next[p] = c;
    out.changed = true;
    if (isBlank(c) && !isBlank(s)) out.notes.push({ id: p, op: 'whole-save', before: s, after: c === undefined ? null : c, via: VIA.whole });
  }
  const base = copy === null || copy === undefined ? stored : copy;
  out.value = withMap(store, base, unflatten(next));
  return out;
}

/**
 * A whole save of a list of names, by normalized name: a name an op added
 * in the last 48 hours and the copy lacks is kept; a name an op removed in
 * that time and the copy still holds is not put back ('deleted' to the
 * reject log); else the copy's list, as today. The page's record of removed
 * names (removedPath) is the union of both, less the names an op restored
 * since the copy's read. No tombstone for a name.
 */
function mergeNames(store, stored, copy, ctx) {
  const norm = store.normName;
  const S = Array.isArray(getAt(stored, store.path)) ? getAt(stored, store.path) : [];
  const C = Array.isArray(getAt(copy, store.path)) ? getAt(copy, store.path) : [];
  const out = { tombs: [], lifts: [], notes: [], rejects: [], deleted: [], changed: false, marker: { at: null, kind: 'none' } };
  const marker = ctx.base && ctx.readVersion && sameVersion(ctx.base, ctx.readVersion) ? canonVersion(ctx.readVersion) : null;
  out.marker = marker ? { at: marker, kind: 'exact' } : out.marker;
  const lastOp = new Map(), restoredSince = new Set();
  for (const n of (ctx.notes || []).filter(endpointNote).sort((a, b) => (later(noteVersion(a), noteVersion(b)) ? 1 : -1))) {
    lastOp.set(n.id, isObj(n.snapshot) ? n.snapshot.op : null);
    if (isObj(n.snapshot) && n.snapshot.op === 'restore' && later(noteVersion(n), marker)) restoredSince.add(n.id);
  }
  const inCopy = new Set(C.map(norm)), inStored = new Set(S.map(norm));
  const names = [];
  for (const name of C) {
    const k = norm(name);
    if (!inStored.has(k) && lastOp.get(k) === 'remove') {
      out.rejects.push({ id: k, answer: 'deleted', payload: { name } });
      out.deleted.push(k);
      continue;
    }
    names.push(name);
  }
  for (const name of S) {
    const k = norm(name);
    if (!inCopy.has(k) && ['add', 'restore'].includes(lastOp.get(k))) names.push(name);
  }
  let value = setAt(isObj(copy) ? copy : {}, store.path, names);
  if (store.removedPath.length) {
    const rs = Array.isArray(getAt(stored, store.removedPath)) ? getAt(stored, store.removedPath) : [];
    const rc = Array.isArray(getAt(copy, store.removedPath)) ? getAt(copy, store.removedPath) : [];
    const union = [];
    for (const n of rc.concat(rs)) {
      const k = norm(n);
      if (!k || restoredSince.has(k) || union.some(u => norm(u) === k)) continue;
      union.push(n);
    }
    value = setAt(value, store.removedPath, union);
  }
  out.value = value;
  out.changed = !sameValue(value, stored);
  return out;
}

/** The merge of `copy` onto `stored`, by the store's shape. */
function mergeWhole(store, stored, copy, ctx) {
  if (store.entryShape) return mergeEntries(store, stored, copy, ctx);
  if (store.shape === 'scalar-map') return mergeScalars(store, stored, copy, ctx);
  return mergeNames(store, stored, copy, ctx);
}

/**
 * A whole save (a page's copy of the whole value) merged onto the stored
 * value under casBlob as a whole save: never Busy (past six misses it takes
 * the write lease). opts as casBlob's, and `base`: the version the page read
 * (a millisecond base names the stored version only when equal to it).
 * Answers 200 { ok, version, deleted? }.
 */
function saveWhole(sql, scopedKey, store, copy, opts = {}) {
  const C = store.entryShape ? listEntries(store, copy) : null;
  if (C && !C.ok) return Promise.resolve({ status: 400, body: { error: 'Invalid', detail: 'This save is not of the list\'s shape.' }, landed: false });
  const ids = C ? C.list.map(x => x.id) : [];
  const mutate = (value, ctx) => {
    if (store.entryShape && !listEntries(store, value).ok) return { status: 409, body: UNREADABLE_SHAPE };
    const m = mergeWhole(store, value, copy, {
      who: opts.who === undefined ? null : opts.who, tier: opts.tier, tombs: ctx.tombs, notes: ctx.notes,
      horizon: ctx.horizon, base: opts.base, readVersion: ctx.version,
    });
    const answer = m.deleted.length ? { deleted: m.deleted } : {};
    if (!m.changed && !m.tombs.length && !m.lifts.length && !m.notes.length && !m.rejects.length) return { write: false, answer };
    return { value: m.value, tombs: m.tombs, lifts: m.lifts, notes: m.notes, rejects: m.rejects, answer };
  };
  return casBlob(sql, scopedKey, mutate, Object.assign({}, opts, { store, mode: 'whole', ids, notes: true }));
}

/**
 * An injection's mutate for an entry store: the entries whose id starts
 * with `prefix` replaced by `rows` (one replace per write, as the injectors
 * do today), tab fields kept from the stored rows; new ones stamped _c,
 * changed ones _t with a history note; the ones it drops tombstoned
 * (reason as given); the tombstones of the ids it writes lifted.
 */
function injectMutate(store, { prefix, rows, reason }) {
  return (value) => {
    const got = listEntries(store, value);
    if (!got.ok) return { status: 409, body: UNREADABLE_SHAPE };
    const storedBy = new Map(got.list.map(x => [x.id, x]));
    const ids = new Set();
    const fresh = [];
    const notes = [];
    for (const row of rows || []) {
      const id = idOf(store, row);
      if (id === null || !id.startsWith(prefix) || ids.has(id)) continue;
      ids.add(id);
      const was = storedBy.get(id);
      const entry = Object.assign({}, withoutStamps(row));
      if (was) {
        for (const f of store.injected.tabFields) if (has(was.entry, f)) entry[f] = was.entry[f];
        for (const k of ['_c', '_a', '_ab', '_r']) if (has(was.entry, k)) entry[k] = was.entry[k];
        const before = {}, after = {};
        for (const f of new Set(Object.keys(withoutStamps(was.entry)).concat(Object.keys(withoutStamps(entry))))) {
          if (!sameValue(was.entry[f], entry[f])) { before[f] = was.entry[f] === undefined ? null : was.entry[f]; after[f] = entry[f] === undefined ? null : entry[f]; }
        }
        if (Object.keys(after).length) { entry._t = PH; notes.push({ id, op: 'inject', before, after }); }
        else if (has(was.entry, '_t')) entry._t = was.entry._t;
      } else Object.assign(entry, { _c: PH, _t: PH });
      fresh.push({ entry, group: was ? was.group : null });
    }
    const tombs = [];
    const items = [];
    let placed = false;
    for (const x of got.all) {
      if (x.id === null || !x.id.startsWith(prefix)) { items.push({ entry: x.entry, group: x.group }); continue; }
      if (!placed) { items.push(...fresh); placed = true; }
      if (!ids.has(x.id)) tombs.push({ id: x.id, snapshot: x.entry, reason: reason || 'removed', via: VIA.remover });
    }
    if (!placed) items.push(...fresh);
    return {
      value: rebuild(store, value, items), tombs, notes,
      lifts: [...ids],
      answer: { ids: [...ids], removed: tombs.map(t => t.id) },
    };
  };
}

// ── Mirrors ──────────────────────────────────────────────────────────────
/**
 * A store's mirror tables after a write: its sync is passed { co, key,
 * version, value } (the version written) and each of its statements carries
 * AND EXISTS (SELECT 1 FROM app_data WHERE key = $k AND updated_at =
 * $v::timestamptz), so a sync a later write has overtaken does nothing, and
 * the later write's own sync stands.
 */
async function syncMirror(sql, store, ctx) {
  if (!store || !store.mirror) return null;
  return store.mirror.sync(sql, { co: ctx.co, key: ctx.key, version: ctx.version, value: ctx.value });
}

// ── The sweep (api/cron/mathis-actions-sweep.js) ─────────────────────────
// A Mathis card's rid, as a pattern the database reads (list-entries.js's own).
const MATHIS_RID_SQL = MATHIS_RID_RE.source;
const missingTable = (err, table) => new RegExp(`${table}.*does not exist`, 'i').test(String(err && err.message));

/**
 * The rows the stores leave: receipts 2 days after they were written (a
 * Mathis card's while the card is interrupted or executing, and 2 days after
 * it finished; every Mathis receipt where there is no table of cards yet),
 * history notes after 48 hours, leases past their time. Over the kinds of
 * STORES and `kinds` (each named; an empty list deletes no record_tombstones
 * row). Tombstones are kept.
 */
async function sweepBlobEntries(sql, { kinds } = {}) {
  const all = [...new Set(Object.keys(STORES).concat(Array.isArray(kinds) ? kinds : []))].filter(k => kindRefusal(k) === null);
  const side = k => (has(SIDE_KINDS, k) ? SIDE_KINDS[k] : { reqKind: `${k}_req`, wasKind: `${k}_was` });
  const reqKinds = all.map(k => side(k).reqKind), wasKinds = all.map(k => side(k).wasKind);
  let receipts = [], notes = [], leases = [];
  if (all.length) {
    try {
      receipts = await sql`
        DELETE FROM record_tombstones r
         WHERE r.kind = ANY(${reqKinds}::text[]) AND r.deleted_at < NOW() - interval '2 days'
           AND NOT EXISTS (
             SELECT 1 FROM mathis_actions a
              WHERE a.company_code = r.company_code
                AND a.id = substring(r.record_id from ${MATHIS_RID_SQL}::text)
                AND (a.status IN ('interrupted', 'executing') OR a.finished_at > NOW() - interval '2 days'))
        RETURNING 1 AS gone`;
    } catch (err) {
      if (!missingTable(err, 'mathis_actions')) throw err;
      receipts = await sql`
        DELETE FROM record_tombstones r
         WHERE r.kind = ANY(${reqKinds}::text[]) AND r.deleted_at < NOW() - interval '2 days'
           AND r.record_id !~ ${MATHIS_RID_SQL}::text
        RETURNING 1 AS gone`;
    }
    notes = await sql`
      DELETE FROM record_tombstones
       WHERE kind = ANY(${wasKinds}::text[]) AND deleted_at < NOW() - interval '48 hours'
      RETURNING 1 AS gone`;
  }
  try {
    leases = await sql`DELETE FROM blob_write_leases WHERE until < clock_timestamp() RETURNING 1 AS gone`;
  } catch (err) {
    if (!missingTable(err, 'blob_write_leases')) throw err;
  }
  return { blobReceiptsSwept: receipts.length, blobNotesSwept: notes.length, blobLeasesSwept: leases.length };
}

module.exports = {
  MS_STAMP_SQL, canonVersion, sameVersion, later, isWholeMs, PH,
  LEASE_SECONDS, LONG_WAIT_MS, NOTE_HOURS, UNDO_HOURS, RECEIPT_DAYS, REJECT_PAYLOAD_MAX, STAMPS, VIA,
  RESERVED_KINDS, STORES, kindRefusal, defineStore, mirrorGuardRefusal, MIRROR_GUARD_RE,
  listEntries, rebuild, idOf, isInjected, printOf, redactAnswer, safePayload, rejectRows,
  casBlob, runOp, runOps, ALL_GONE, saveWhole, startReceipt, finishReceipt,
  entryOpMutate, scalarOpMutate, namesOpMutate, injectMutate,
  markerOf, mergeEntries, mergeScalars, mergeNames, mergeWhole, flatten, unflatten,
  syncMirror, sweepBlobEntries,
  BUSY, GONE, REFUSED, RID_TAKEN, NOT_YOURS, ALREADY_THERE, WAS_REMOVED, UNREADABLE_SHAPE, UNAVAILABLE, UNAVAILABLE_MAYBE,
  hooks,
  SIDE_KINDS, PH_JSON, jsonSafe, stampLatest, sideRead, waitBeforeAttempt,
};
