'use strict';
/**
 * The rows other parts of the app put into the tabs' stored lists, and the
 * statements that take them out again (PR 7A G2).
 *
 * Payroll writes into five lists the division tabs save whole — Quarry Daily
 * and Crushing (tsq-), Truck Tracking (tst-), Dust Other Billing (tso-) and
 * EES Other (tse-) — and the scale house into Quarry Sales (qss-). The shared
 * Intercompany billing list loses the entries those rows billed when they go.
 * Each of those writes used to read the list, change it and write it back
 * whole, so a tab's save that landed in between was lost, and a tab's save
 * that landed after brought a removed row back.
 *
 * Now:
 *   injectBlob      an injection is a compare-and-set (blob-entries.js
 *                   casBlob, mode 'inject'): its `build` redoes the caller's
 *                   change on each fresh read until the write lands on the
 *                   version it read, or the request's wait budget runs out —
 *                   then it throws, so the caller fails and rolls back as any
 *                   failed approval does. The entries it writes get `_c` and
 *                   `_t`, and their tombstones are lifted in the same
 *                   statement.
 *   removeFromBlob  a remover (or a read-time sweep) is ONE statement: it
 *                   locks the stored row, works out the new value, the removed
 *                   entries and the version from what it locked (a row added
 *                   while it waited for the lock goes too), and writes the
 *                   value, a tombstone per removed entry (when the caller
 *                   names a reason) and the version together, only while no
 *                   write lease is live on the key. A live lease is waited out
 *                   within the same budget.
 *   withWaitBudget  one eight-second budget for everything a payroll request
 *                   writes this way, so an approve that cannot land rolls back
 *                   well inside the function's time limit. The clock starts at
 *                   the request's first list write (a slow start of the
 *                   database does not use it up), and a teardown that has
 *                   begun taking rows out, or an approve rolling back, gets a
 *                   second eight seconds to finish (finishBudget).
 *   waitTeardownFree  before an un-approve, an entry delete or a resplit
 *                   changes anything: waits, within the budget, until no
 *                   other writer holds a list this entry has rows in, so a
 *                   busy tab refuses the whole teardown instead of leaving
 *                   it half done.
 *   droppedTombs    the tombstones of the rows a re-injection drops (a
 *                   resplit that keeps a tab but takes one haul out of it),
 *                   written in the injection's own statement.
 *   withoutStamps   a list as the pages read it: the server's write stamps
 *                   are no page's field (GET /api/truck-division and
 *                   /api/data/<key> serve the lists without them).
 *
 * The stores are defined here once, for the page groups (7B-7D) to extend
 * rather than redefine. dust_row (a dust_control_entries row) is a tombstone
 * kind only: its rows are written by SQL in dust-injected.js.
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const E = require('./blob-entries');
const { TRUCK_TAB_FIELDS } = require('./truck-injected');
const { OB_TAB_FIELDS } = require('./dust-ob-injected');
const { SALES_TAB_FIELDS } = require('./quarry-sales-injected');

// The dust office's own column on an EES Other row (api/timesheet-entries.js
// EES_OTHER_TAB_FIELDS, dust.html EE_TAB_FIELDS).
const EES_TAB_FIELDS = Object.freeze(['rate']);

const KINDS = Object.freeze({
  quarryRow: 'quarry_row',
  quarrySale: 'quarry_sale',
  truckEntry: 'truck_entry',
  dustObRow: 'dust_ob_row',
  dustEesRow: 'dust_ees_row',
  icBilling: 'ic_billing',
  dustRow: 'dust_row',
});
// The scope of a dust_row tombstone: the table, not a key.
const DUST_ROW_SCOPE = 'dust_control_entries';

// An Intercompany billing entry is known by what it bills: its own id is
// random and minted again whenever a page re-creates the entry, so the source
// row is the only key that survives that.
const icBillingId = e => (e && e.source && e.source_id ? `${e.source}:${e.source_id}` : String(e && e.id));

const QUARRY_ROW = E.defineStore({
  kind: KINDS.quarryRow, key: /^fct_quarry_(daily|crushing)$/, division: 'quarry', shape: 'array', id: 'id',
  injected: { prefixes: ['tsq-'], tabFields: [] },
});
// A Sales Tracking line's fields, as the Quarry page keeps them
// (quarry.html normalizeSalesRow): what a one-line op may write (7B-1,
// api/lib/quarry-entries.js). Price / Ton is a sale price, not pay: every
// Quarry level writes it, as on the page.
const SALES_FIELDS = Object.freeze(['id', 'date', 'locationId', 'locationName', 'employeeId', 'employeeName',
  'customerId', 'customerName', 'productId', 'productName', 'tons', 'payment', 'pricePerTon']);
const QUARRY_SALE = E.defineStore({
  kind: KINDS.quarrySale, key: 'fct_quarry_sales', division: 'quarry', shape: 'array', id: 'id',
  injected: { prefixes: ['qss-'], tabFields: SALES_TAB_FIELDS },
  pageFields: SALES_FIELDS,
});
const TRUCK_ENTRY = E.defineStore({
  kind: KINDS.truckEntry, key: 'fct_truck_division', division: 'trucking', shape: 'array', id: 'id',
  injected: { prefixes: ['tst-'], tabFields: TRUCK_TAB_FIELDS },
});
const DUST_OB_ROW = E.defineStore({
  kind: KINDS.dustObRow, key: 'dust_other_billing_rows', division: 'dust', shape: 'array', id: 'id',
  injected: { prefixes: ['tso-'], tabFields: OB_TAB_FIELDS },
});
const DUST_EES_ROW = E.defineStore({
  kind: KINDS.dustEesRow, key: 'dust_ees_other_rows', division: 'dust', shape: 'array', id: 'id',
  injected: { prefixes: ['tse-'], tabFields: EES_TAB_FIELDS },
});
const IC_BILLING = E.defineStore({
  kind: KINDS.icBilling, key: 'fct_intercompany_billing_entries', division: 'intercompany', shape: 'array', id: icBillingId,
});

const STORE_OF_KEY = Object.freeze({
  fct_quarry_daily: QUARRY_ROW,
  fct_quarry_crushing: QUARRY_ROW,
  fct_quarry_sales: QUARRY_SALE,
  fct_truck_division: TRUCK_ENTRY,
  dust_other_billing_rows: DUST_OB_ROW,
  dust_ees_other_rows: DUST_EES_ROW,
  fct_intercompany_billing_entries: IC_BILLING,
});
function storeFor(key) {
  const store = STORE_OF_KEY[key];
  if (!store) throw new Error(`injected-stores: ${key} is not a list payroll or the scale house writes into`);
  return store;
}

// Seams for the race tests: `_afterBlob(info)` runs after an injection's or a
// remover's blob write and before its mirror statements; `_retryWait(ms,
// attempt, info)` stands in for the wait before a remover's next attempt.
const hooks = { _afterBlob: null, _retryWait: null };
async function afterBlob(info) {
  if (typeof hooks._afterBlob === 'function') await hooks._afterBlob(info);
}

// ── The wait budget ──────────────────────────────────────────────────────
const budget = new AsyncLocalStorage();
/**
 * Run `fn` with one budget (`ms`, eight seconds) for every injection and
 * remover inside it. The clock starts at the first of them, not at the
 * request: a request whose first statements were slow (a database waking up)
 * still has the whole budget for the lists.
 */
function withWaitBudget(fn, ms = E.LONG_WAIT_MS) {
  return budget.run({ ms, deadline: null, begun: false }, fn);
}
/**
 * Run `fn` with a short budget of its own (a read's clean-up), unless it runs
 * inside a request's budget already.
 */
function withReadBudget(fn, ms = READ_WAIT_MS) {
  return budget.getStore() ? fn() : withWaitBudget(fn, ms);
}
/** The last moment to try again: the request's budget, or eight seconds from now outside one. */
function waitDeadline() {
  const b = budget.getStore();
  if (!b) return Date.now() + E.LONG_WAIT_MS;
  if (!Number.isFinite(b.deadline)) b.deadline = Date.now() + b.ms;
  return b.deadline;
}
/**
 * A fresh budget to finish what was started: a teardown that has begun taking
 * rows out, or an approve rolling back what it wrote. Without it a teardown
 * that spent its budget waiting to start would stop halfway.
 */
function finishBudget() {
  const b = budget.getStore();
  if (!b) return;
  b.deadline = Math.max(Number.isFinite(b.deadline) ? b.deadline : 0, Date.now() + b.ms);
}
// A read's clean-up waits at most this long on another writer's lease, then
// serves the list as it would be swept and leaves the write to a later read.
const READ_WAIT_MS = 1000;

// The reason payroll's teardown takes the rows out under (un-approve, delete,
// resplit), for every remover it calls: each remover's tombstone defaults to
// it, and outside a teardown (the approve's own rollback) there is none.
const teardown = new AsyncLocalStorage();
/** Run `fn` with `tomb` ({ reason, via, by } or null) the removers' default. */
function withTomb(tomb, fn) {
  return teardown.run({ tomb: tomb || null }, fn);
}
/** The tombstone the teardown running now names, or null. */
function currentTomb() {
  const t = teardown.getStore();
  return t ? t.tomb : null;
}

const BUSY_MESSAGE = 'the list is being saved by someone else; nothing was taken out of it';
function busyError(key) {
  return Object.assign(new Error(`${key}: ${BUSY_MESSAGE}`), { code: 'BLOB_BUSY' });
}

/** The short random wait before a lease-blocked writer's next attempt. */
function waitBeforeRetry(attempt, info) {
  const ms = Math.floor(Math.random() * Math.min(250, 15 * 2 ** Math.min(attempt, 10)));
  if (typeof hooks._retryWait === 'function') return hooks._retryWait(ms, attempt, info);
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ── Injections ───────────────────────────────────────────────────────────
/** The entry as written into the list by an injection: `_c` and `_t` are the write's version. */
const stampInjected = row => Object.assign({}, row, { _c: E.PH, _t: E.PH });
/** An entry already in the list, changed by an injection: `_t` is the write's version, `_c` the one that added it. */
const stampChanged = row => Object.assign({}, row, { _t: E.PH });

/**
 * Write `key` of company `co` through a compare-and-set. `build(arr, ctx)`
 * gets the stored list (an empty one where the value is missing or not a
 * list, as the old read did) and answers `{ value, lifts }` (the new list
 * and the ids whose tombstones to lift) or `{ write: false }` (nothing to
 * do). Answers casBlob's result ({ landed, version, value }); throws when
 * the write could not land within the budget.
 */
async function injectBlob(sql, co, key, build) {
  const store = storeFor(key);
  // casBlob answers a database error (its own statements' or `build`'s) as a
  // 503; it is thrown here as it was thrown before, so the caller's rollback
  // and its answer's detail are what they were.
  let dbError = null;
  const seen = err => { if (!dbError) dbError = err; throw err; };
  const tapped = (...args) => Promise.resolve(sql(...args)).catch(seen);
  const r = await E.casBlob(tapped, `${co}:${key}`, async (value, ctx) => {
    let out;
    try { out = await build(Array.isArray(value) ? value : [], ctx); } catch (err) { seen(err); }
    if (!out || out.write === false) return { write: false, answer: {} };
    return { value: out.value, lifts: out.lifts || [], tombs: out.tombs || [], answer: {} };
  }, { store, co, mode: 'inject', via: E.VIA.inject, deadline: waitDeadline() });
  if (r.status !== 200) {
    if (dbError) throw dbError;
    const why = r.body && (r.body.detail || r.body.error);
    throw Object.assign(new Error(`${key}: the injected rows were not saved (${r.status}${why ? ` ${why}` : ''})`), { code: 'BLOB_NOT_SAVED' });
  }
  if (r.landed) await afterBlob({ key, co, via: E.VIA.inject, version: r.version });
  return r;
}

/**
 * The tombstones of the entries a re-injection takes out of the list (`gone`,
 * each as stored): legs a resplit dropped while the tab itself stays (two
 * hauls corrected to one). Under the teardown running now (withTomb); none
 * outside one (an approve, its rollback). For `build` to return as `tombs`:
 * written in the injection's own statement, so a leg is tombstoned exactly
 * when the write that drops it lands.
 */
function droppedTombs(gone, tomb = currentTomb()) {
  const t = tombOf(tomb, E.VIA.inject);
  if (!t) return [];
  const byId = new Map();
  for (const e of gone || []) {
    if (!e || typeof e !== 'object' || Array.isArray(e) || e.id === undefined || e.id === null || String(e.id) === '') continue;
    byId.set(String(e.id), { id: String(e.id), snapshot: e, reason: t.reason, who: t.by, via: t.via });
  }
  return [...byId.values()];
}

// The lists payroll's teardowns take rows out of (removeSplitDestinationRows).
const TEARDOWN_KEYS = Object.freeze(['fct_quarry_daily', 'fct_quarry_crushing', 'fct_truck_division',
  'fct_intercompany_billing_entries', 'dust_other_billing_rows', 'dust_ees_other_rows']);

/**
 * Before an un-approve, an entry delete or a resplit changes anything: wait,
 * within the request's budget, until no other writer holds the write lease of
 * a list this entry has rows in (an entry's id, or a billing entry's source
 * row, starts with one of `prefixes`). Throws BLOB_BUSY when the budget runs
 * out — nothing changed. Then the teardown has begun (teardownBegun) and gets
 * a fresh budget to finish in, so it is not stopped halfway by the wait it
 * spent getting started.
 */
async function waitTeardownFree(sql, co, prefixes) {
  const keys = TEARDOWN_KEYS.map(k => `${co}:${k}`);
  const pre = (prefixes || []).map(String).filter(Boolean);
  const deadline = waitDeadline();
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) await waitBeforeRetry(attempt, { key: 'teardown', co });
    const held = pre.length ? await sql`
      SELECT l.key FROM blob_write_leases l
       WHERE l.key = ANY(${keys}::text[]) AND l.until > clock_timestamp()
         AND EXISTS (SELECT 1
                       FROM app_data a,
                            jsonb_array_elements(CASE WHEN jsonb_typeof(a.value) = 'array' THEN a.value ELSE '[]'::jsonb END) AS t,
                            unnest(${pre}::text[]) AS p(x)
                      WHERE a.key = l.key AND jsonb_typeof(t) = 'object'
                        AND (left(COALESCE(t->>'id', ''), char_length(p.x)) = p.x
                             OR left(COALESCE(t->>'source_id', ''), char_length(p.x)) = p.x))` : [];
    if (!held.length) {
      const b = budget.getStore();
      if (b) b.begun = true;
      finishBudget();
      return;
    }
    if (Date.now() >= deadline) {
      console.warn(`[injected-stores] ${held.map(h => h.key).join(', ')}: a write lease outlasted the wait; the teardown changed nothing`);
      throw Object.assign(new Error(`${held.map(h => String(h.key).slice(co.length + 1)).join(', ')}: the list is being saved by someone else; nothing was changed`),
        { code: 'BLOB_BUSY', untouched: true });
    }
  }
}
/** Whether this request's teardown has begun changing things (waitTeardownFree passed). */
function teardownBegun() {
  const b = budget.getStore();
  return Boolean(b && b.begun);
}

/**
 * `value` of `key` as the pages read it: the server's write stamps (`_c`,
 * `_t`, `_l`, …) are no page's field, and the moment payroll approved a day is
 * not something the tabs show (T9); a list none of whose entries carries one
 * is answered as it is.
 */
function withoutStamps(key, value) {
  if (!Object.prototype.hasOwnProperty.call(STORE_OF_KEY, key) || !Array.isArray(value)) return value;
  const stamped = e => e && typeof e === 'object' && !Array.isArray(e) && E.STAMPS.some(k => Object.prototype.hasOwnProperty.call(e, k));
  if (!value.some(stamped)) return value;
  return value.map(e => {
    if (!stamped(e)) return e;
    const o = Object.assign({}, e);
    for (const k of E.STAMPS) delete o[k];
    return o;
  });
}

// ── Removers ─────────────────────────────────────────────────────────────
/** A caller's tombstone ({ reason, by, via }), or null for none (the approve's rollback). */
function tombOf(tomb, via) {
  if (!tomb || !tomb.reason) return null;
  return { reason: String(tomb.reason), by: tomb.by == null ? null : String(tomb.by), via: String(tomb.via || via) };
}

/**
 * Take entries out of `key` of company `co` in one statement. Which ones:
 *   prefix     every entry whose id starts with it
 *   ids        every entry whose id is one of them
 *   source, sourceIds   every Intercompany billing entry of that source and
 *              one of those source rows
 * With `tomb` ({ reason, by?, via? }) each removed entry gets a tombstone of
 * the key's store (its snapshot the entry as removed); without, none.
 * Answers { removed: [entries], version, value } (version and value null
 * when nothing was removed); throws when a live lease outlasts the budget.
 */
async function removeFromBlob(sql, co, key, { prefix = null, ids = null, source = null, sourceIds = null, tomb = null, via = E.VIA.remover } = {}) {
  const store = storeFor(key);
  const scoped = `${co}:${key}`;
  const t = tombOf(tomb, via);
  const idList = Array.isArray(ids) ? ids.map(String) : null;
  const srcIds = Array.isArray(sourceIds) ? sourceIds.map(String) : null;
  const pairKey = store === IC_BILLING;
  const deadline = waitDeadline();
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) await waitBeforeRetry(attempt, { key, co });
    const [row] = await sql`
      WITH cur AS MATERIALIZED (
        SELECT a.value, a.updated_at FROM app_data a WHERE a.key = ${scoped} FOR UPDATE
      ), s AS (
        SELECT GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', cur.updated_at) + interval '1 millisecond') AS at
          FROM cur
      ), e AS MATERIALIZED (
        SELECT x.t, x.ord,
               COALESCE(jsonb_typeof(x.t) = 'object' AND (
                 (${prefix}::text IS NOT NULL AND left(COALESCE(x.t->>'id', ''), char_length(${prefix}::text)) = ${prefix}::text)
                 OR (${idList}::text[] IS NOT NULL AND x.t->>'id' = ANY(${idList}::text[]))
                 OR (${source}::text IS NOT NULL AND x.t->>'source' = ${source}::text AND x.t->>'source_id' = ANY(${srcIds}::text[]))
               ), false) AS hit
          FROM cur, jsonb_array_elements(CASE WHEN jsonb_typeof(cur.value) = 'array' THEN cur.value ELSE '[]'::jsonb END)
               WITH ORDINALITY AS x(t, ord)
      ), free AS (
        SELECT NOT EXISTS (SELECT 1 FROM blob_write_leases l WHERE l.key = ${scoped} AND l.until > clock_timestamp()) AS ok
      ), upd AS (
        UPDATE app_data a
           SET value = COALESCE((SELECT jsonb_agg(e.t ORDER BY e.ord) FROM e WHERE NOT e.hit), '[]'::jsonb),
               updated_at = s.at
          FROM s, free
         WHERE a.key = ${scoped} AND free.ok AND EXISTS (SELECT 1 FROM e WHERE e.hit)
        RETURNING to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version, a.value
      ), gone AS (
        SELECT DISTINCT ON (g.rid) g.rid, g.t
          FROM (SELECT CASE WHEN ${pairKey}::boolean AND COALESCE(e.t->>'source', '') <> '' AND COALESCE(e.t->>'source_id', '') <> ''
                            THEN (e.t->>'source') || ':' || (e.t->>'source_id')
                            ELSE COALESCE(e.t->>'id', '') END AS rid, e.t, e.ord
                  FROM e WHERE e.hit) g
         ORDER BY g.rid, g.ord DESC
      ), tb AS (
        INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
        SELECT ${co}, ${store.kind}, ${key}, gone.rid, ${store.division}, ${t && t.reason}::text, gone.t, s.at, ${t && t.by}::text, ${t && t.via}::text
          FROM gone, s
         WHERE ${t && t.reason}::text IS NOT NULL AND EXISTS (SELECT 1 FROM upd)
        ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE
          SET deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via,
              snapshot = EXCLUDED.snapshot, reason = EXCLUDED.reason, division = EXCLUDED.division
        RETURNING 1
      )
      SELECT (SELECT version FROM upd) AS version, (SELECT value FROM upd) AS value,
             COALESCE((SELECT jsonb_agg(e.t ORDER BY e.ord) FROM e WHERE e.hit), '[]'::jsonb) AS removed,
             NOT (SELECT ok FROM free) AS blocked, (SELECT count(*) FROM tb)::int AS tombstoned`;
    const removed = row && Array.isArray(row.removed) ? row.removed : [];
    if (row && row.version) {
      await afterBlob({ key, co, via: t ? t.via : via, version: row.version });
      return { removed, version: row.version, value: row.value };
    }
    if (!removed.length) return { removed: [], version: null, value: null };
    // Entries to remove, and a live lease on the list: wait it out, within
    // the budget.
    if (Date.now() >= deadline) {
      console.warn(`[injected-stores] ${scoped}: a write lease outlasted the wait; nothing was removed`);
      throw busyError(key);
    }
  }
}

module.exports = {
  KINDS, DUST_ROW_SCOPE, EES_TAB_FIELDS, SALES_FIELDS, icBillingId,
  QUARRY_ROW, QUARRY_SALE, TRUCK_ENTRY, DUST_OB_ROW, DUST_EES_ROW, IC_BILLING, STORE_OF_KEY, storeFor,
  withWaitBudget, withReadBudget, READ_WAIT_MS, waitDeadline, finishBudget, withTomb, currentTomb, BUSY_MESSAGE, busyWait: waitBeforeRetry,
  stampInjected, stampChanged, injectBlob, droppedTombs, tombOf, removeFromBlob,
  TEARDOWN_KEYS, waitTeardownFree, teardownBegun, withoutStamps,
  hooks,
};
