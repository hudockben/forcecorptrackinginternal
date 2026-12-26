'use strict';
/**
 * Truck Tracking's haul log by the login's level: the Truck Tracking tab's
 * rows ("+ Add Row", the record of hauls done), saved whole with the Manage
 * Lists lists by PUT /api/truck-division (fct_truck_division). The owner took
 * the recommendation that came with the dispatch boards' levels: level 1
 * views the haul log and changes none of its rows; level 2 and up change it
 * as before, on any date, since the log records hauls already done (no
 * office-day line, unlike the boards).
 *
 * The level is read as the dispatch boards' whole saves read it
 * (dispatch-entries.js reachOf 'whole': a login with no role map by its
 * account role): a reach of 'none' (level 1, sales, no access) views the log.
 * Level 2, level 3, admin and a platform admin: as before.
 *
 * A level 1 save (fenceHaulLog) keeps every row as stored, whatever the page
 * sends: no row added, changed or deleted, payroll's rows' invoice fields and
 * backup fee included. Its lists are stored as before: Manage Lists stays at
 * every level. A Manage Lists merge or unit rename renames the rows too, and
 * that is taken, as the boards take it (dispatch-entries.js fencedWhole):
 * a change of only driver, customer and/or unit, where the lists this save
 * stores hold the new name and not the old, and record the old as renamed
 * into the new (lists.renamed) or as removed (a page opened before
 * lists.renamed), and the copy holds no row still on the old name. Such a
 * rename is put on every row the stored log holds on the old name, rows
 * added since the page read the log included, as the merge means; payroll's
 * rows keep theirs (the page never renames them; they are payroll's).
 *
 * What a level 1 save sent and the server kept as stored is answered 409
 * { error: 'Partly saved', saved: true, haulLog: 'view', notSaved: [ids],
 * detail }: a page opened before this change shows the detail in its banner
 * and takes no other step (no retry: it reads the stored rows at its next
 * minute's poll); this build's page reads the stored rows at once and says
 * so only where it had offered the change (a login lowered since it opened).
 * A plain 200 would have said "Saved" for a change that was not.
 *
 * Weighed with the page's own load-time tidy set aside (trucking.html
 * _migrateExistingEntries: a date as MM/DD/YYYY, a time as 2:30 PM, a fee or
 * hours as "$110.00" or a number): a row that differs from the stored one
 * only by it is the stored row. A page opened before this change tidies the
 * rows it loads and saves them at once, and a level 2 time edit stores the
 * hours as a number, which that tidy turns into text: weighed as a change,
 * such a page was told Not saved on load, and every save it sent after.
 *
 * A save that takes a Manage Lists rename is answered 200 (with haulLog
 * 'view' and the ids, where the copy differed otherwise): a page opened
 * before this change renames the dispatch boards and the driver sign-ins
 * only on an OK answer, and on any other it put them back on the old name
 * and said the lists did not save, while the server had taken the merge.
 *
 * keepIcHaulsInLog: the Intercompany billing list (PUT
 * /api/data/fct_intercompany_billing_entries), whose trucking entries the
 * haul log's rows decide. trucking.html fills it from its own copy of the
 * rows beside every haul-log save, whatever that save was answered, and a
 * page loading the log rebuilds lost rows from it
 * (_recoverEntriesFromIcBilling). For a login that views the haul log
 * (below Truck Tracking level 2: level 1, sales and no access, a Dust Control
 * or Intercompany login without Trucking included), a trucking entry for a
 * haul the log holds stands as the log's row has it:
 *   - a changed entry is taken where it is what the page builds from the
 *     stored row (a sync of the log as stored), else its row's fields are
 *     kept as stored (the Intercompany screen's own fields as sent);
 *   - a new one is taken only where it is what the page builds from the
 *     stored row; one for a haul the log does not hold is left out (a page
 *     loading the log would rebuild it into the log);
 *   - one left out of the save is put back, unless Intercompany removed it
 *     (fct_intercompany_removed_entries, or an ic_billing tombstone), its row
 *     bills nothing (the page voids it), or the save carries another entry
 *     for the same haul (Intercompany's own dedup).
 * An entry left out from a login with Trucking access (an old Truck Tracking
 * page) is answered 409 Partly saved (saved: true, haulLog 'view'): a plain
 * 200 had that page mark the row "IC Sent" when neither list held it.
 * Level 2 and up: as sent.
 *
 * No Mathis kind writes the haul log or the billing list (api/lib/mathis-actions/kinds).
 */

const { withoutStamps } = require('./injected-stores');
const { TRUCK_TAB_FIELDS } = require('./truck-injected');

const LOG_KEY = 'fct_truck_division';
const IC_KEY = 'fct_intercompany_billing_entries';
// What Intercompany removed (intercompany.html _suppressIcEntry), and the
// tombstone an un-approve or a sweep leaves on an entry it took away.
const IC_REMOVED_KEY = 'fct_intercompany_removed_entries';
const IC_TOMB_KIND = 'ic_billing';
// The fields a Manage Lists merge or unit rename changes on a row, and the
// list each is checked against.
const RENAME_FIELDS = Object.freeze({ driver: 'drivers', customer: 'customers', unit: 'units' });
// Payroll's rows (api/lib/injected-blob-guard.js, prefix 'tst-').
const PAYROLL_PREFIX = 'tst-';

// What a page opened before this change is told in its banner, which adds
// "Your edits are kept locally." to every refusal: so the line says when
// that ends.
const HAUL_LOG_KEPT = 'Not saved: your level views the haul log, so changes to its rows are not stored. '
  + 'Everything else was saved. Reload this page to see the rows as saved. Until then:';
// The same, before the old-hauls line (own-records.js OLD_HAULS_LEFT_OUT),
// which says the rest.
const HAUL_LOG_ROWS_KEPT = 'Not saved: your level views the haul log, so changes to its rows are not stored.';
// An Intercompany billing save from a page opened before this change, with
// an entry left out (keepIcHaulsInLog): its banner the same way.
const IC_HAULS_LEFT_OUT = 'Not billed in Intercompany: your level views the haul log, so a row the log does not hold as you sent it is not billed. '
  + 'Everything else was saved. Reload this page to see the rows as saved. Until then:';

let dispatch;
/** Whether this login views the haul log (Truck Tracking reach 'none'). */
function viewsHaulLog(payload) {
  if (!payload) return true;
  if (payload.isPlatformAdmin) return false;
  dispatch = dispatch || require('./dispatch-entries');
  return dispatch.reachOf(payload, 'whole') === 'none';
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const arr = v => (Array.isArray(v) ? v : []);
const trim = v => String(v == null ? '' : v).trim();
const idOf = e => (isObj(e) && e.id != null && trim(e.id) !== '' ? trim(e.id) : null);
const isPayroll = id => typeof id === 'string' && id.startsWith(PAYROLL_PREFIX);
// Key order aside (jsonb keeps its own), are two values the same?
const canon = v => Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.keys(v).sort().reduce((o, k) => (o[k] = canon(v[k]), o), {}) : v;
const sameValue = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
// A field left out, null and '' are all "nothing there".
const blank = v => v === undefined || v === null || v === '';
const sameField = (a, b) => (blank(a) && blank(b)) || sameValue(a, b);
const bare = v => withoutStamps(LOG_KEY, arr(v));

// The page's own load-time tidy (trucking.html _csvDate, _csvTime and
// _csvNum, which _migrateExistingEntries puts on every row it loads): a row
// that differs from the stored one only by it is the row as stored.
function tidyDate(v) {
  const t = trim(v);
  const a = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return a ? `${a[3]}-${a[1].padStart(2, '0')}-${a[2].padStart(2, '0')}` : t;
}
function tidyTime(v) {
  const t = trim(v);
  const a = t.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)$/i);
  if (!a) return t;
  let h = parseInt(a[1], 10);
  const p = a[3].toUpperCase();
  if (p === 'AM' && h === 12) h = 0;
  if (p === 'PM' && h !== 12) h += 12;
  return `${String(h).padStart(2, '0')}:${a[2]}`;
}
const tidyNum = v => String(v == null ? '' : v).replace(/[$,\s]/g, '');
const TIDY = Object.freeze({ actual_date: tidyDate, actual_start: tidyTime, actual_end: tidyTime, haul_fee: tidyNum, total_hours: tidyNum });
const NUMERIC = new Set(['haul_fee', 'total_hours']);
const isText = v => v == null || typeof v === 'string' || typeof v === 'number';
/** Whether field `f` of a row reads the same in `a` and `b`, the page's tidy aside. */
function sameRowField(f, a, b) {
  if (sameField(a, b)) return true;
  const t = TIDY[f];
  if (!t || !isText(a) || !isText(b)) return false;
  const x = t(a), y = t(b);
  if (x === y) return true;
  return NUMERIC.has(f) && x !== '' && y !== '' && Number.isFinite(Number(x)) && Number(x) === Number(y);
}
/** Whether two rows read the same, field by field, the page's tidy aside. */
const sameRow = (a, b) => isObj(a) && isObj(b)
  && [...new Set(Object.keys(a).concat(Object.keys(b)))].every(f => sameRowField(f, a[f], b[f]));

/** The names on list `k` of `lists`, trimmed. */
function listNames(lists, k) {
  return new Set(arr(isObj(lists) ? lists[k] : null)
    .map(v => trim(isObj(v) ? v.name : v)).filter(Boolean));
}
/** Whether `lists` record `was` as renamed into `now`, or as removed, on list `k`. */
function recorded(lists, k, was, now) {
  const ren = isObj(lists) && isObj(lists.renamed) && isObj(lists.renamed[k]) ? lists.renamed[k] : null;
  if (ren && Object.keys(ren).some(w => trim(w) === was && trim(ren[w]) === now)) return true;
  const rem = isObj(lists) && isObj(lists.removed) ? lists.removed[k] : null;
  return arr(rem).some(v => trim(isObj(v) ? v.name : v) === was);
}

/**
 * A level 1 save's rows against the stored log. `stored` the log as stored
 * (stamps and all), `sent` the rows the save carries (after
 * own-records.js), `lists` the lists this save stores. Returns
 * { entries, changed, notSaved, unnamed }: `entries` the stored rows with the
 * Manage Lists renames taken (the stored array itself when none), `changed`
 * whether any was, `notSaved` the ids of the rows whose change was kept as
 * stored (an add, a delete, an edit, a payroll row's invoice fields or backup
 * fee), `unnamed` how many rows with no id it sent that the log does not hold.
 */
function fenceHaulLog(stored, sent, lists) {
  const S = arr(stored), C = arr(sent);
  const sBare = bare(S), cBare = bare(C);
  const sById = new Map(), cById = new Map();
  sBare.forEach(e => { const id = idOf(e); if (id && !sById.has(id)) sById.set(id, e); });
  cBare.forEach(e => { const id = idOf(e); if (id && !cById.has(id)) cById.set(id, e); });
  const notSaved = new Set();
  const cand = new Map();   // field \0 old name → Set(new names)
  const renames = [];       // { id, diffs, s, x }
  for (const [id, x] of cById) {
    const s = sById.get(id);
    if (isPayroll(id)) {
      // Payroll's: added or taken off by payroll alone (the write guard), so
      // only the columns this tab may write on one are weighed.
      if (s && TRUCK_TAB_FIELDS.some(f => has(x, f) && !sameRowField(f, x[f], s[f]))) notSaved.add(id);
      continue;
    }
    if (!s) { notSaved.add(id); continue; }
    const diffs = [...new Set(Object.keys(s).concat(Object.keys(x)))].filter(f => !sameRowField(f, s[f], x[f]));
    if (!diffs.length) continue;
    const renameOnly = diffs.every(f => has(RENAME_FIELDS, f) && trim(s[f]) && trim(x[f]) && trim(s[f]) !== trim(x[f]));
    if (!renameOnly) { notSaved.add(id); continue; }
    renames.push({ id, diffs, s, x });
    for (const f of diffs) {
      const k = f + '\u0000' + trim(s[f]);
      if (!cand.has(k)) cand.set(k, new Set());
      cand.get(k).add(trim(x[f]));
    }
  }
  for (const id of sById.keys()) if (!isPayroll(id) && !cById.has(id)) notSaved.add(id);
  let unnamed = 0;
  const sNoId = sBare.filter(e => !idOf(e));
  for (const e of cBare) if (!idOf(e) && !sNoId.some(s => sameRow(s, e))) unnamed++;

  // The renames a Manage Lists merge or unit rename makes: the whole name.
  const taken = new Map();   // field \0 old name → new name
  for (const [k, nows] of cand) {
    if (nows.size !== 1) continue;
    const [f, was] = k.split('\u0000');
    const now = [...nows][0];
    const names = listNames(lists, RENAME_FIELDS[f]);
    if (!names.has(now) || names.has(was) || !recorded(lists, RENAME_FIELDS[f], was, now)) continue;
    if (cBare.some(e => !isPayroll(idOf(e)) && isObj(e) && trim(e[f]) === was)) continue;
    taken.set(k, now);
  }
  for (const r of renames) {
    if (!r.diffs.every(f => taken.get(f + '\u0000' + trim(r.s[f])) === trim(r.x[f]))) notSaved.add(r.id);
  }
  if (!taken.size) return { entries: S, changed: false, notSaved: [...notSaved], unnamed };
  let changed = false;
  const entries = S.map(e => {
    if (!isObj(e) || isPayroll(idOf(e))) return e;
    let o = e;
    for (const f of Object.keys(RENAME_FIELDS)) {
      const now = trim(e[f]) ? taken.get(f + '\u0000' + trim(e[f])) : undefined;
      if (now === undefined) continue;
      if (o === e) o = Object.assign({}, e);
      o[f] = now;
      changed = true;
    }
    return o;
  });
  return { entries: changed ? entries : S, changed, notSaved: [...notSaved], unnamed };
}

const isTruckIc = e => isObj(e) && e.source === 'trucking' && trim(e.source_id) !== '';

// A trucking entry's fields its haul log row decides (trucking.html
// _icTruckEntrySig): the rest are Intercompany's own (invoice_sent_date,
// payment_received_date) or the entry's (id, sent_at, sent_by).
const IC_ROW_FIELDS = Object.freeze(['company_id', 'company_name', 'task_number', 'actual_date', 'driver', 'unit',
  'actual_start', 'actual_end', 'total_hours', 'haul_fee', 'total', 'customer', 'customer_real', 'description',
  'division', 'notes']);
// The row's fields copied as is, and what a first send copies off the row
// besides (_reconcileTruckingBilling, an entry with no `prev`).
const IC_COPIED = Object.freeze(['task_number', 'actual_date', 'driver', 'unit', 'actual_start', 'actual_end',
  'total_hours', 'haul_fee', 'description', 'division', 'notes']);
const IC_FIRST = Object.freeze(['qb_invoice', 'invoiced_date', 'invoice_sent_date', 'invoice_status', 'date_paid']);
/** What a log row bills, as the page works it out: hours × fee. */
const billOf = row => (parseFloat(tidyNum(row && row.total_hours)) || 0) * (parseFloat(tidyNum(row && row.haul_fee)) || 0);
const statusOf = v => (blank(v) ? 'Unpaid' : v);
/**
 * Whether trucking entry `e` is what trucking.html builds from log row `row`
 * (`first`: a first send, which copies the invoice fields too). The company
 * it bills is the roster's, not the row's: not weighed.
 */
function entryFromRow(e, row, first) {
  const tot = billOf(row);
  if (!(tot > 0)) return false;
  if (!IC_COPIED.every(f => sameRowField(f, e[f], row[f]))) return false;
  if (!(Math.abs((Number(e.total) || 0) - tot) < 0.005)) return false;
  const real = !blank(e.customer_real) ? e.customer_real : e.customer;
  if (trim(real) !== trim(row.customer)) return false;
  if (first && !IC_FIRST.every(f => (f === 'invoice_status'
    ? statusOf(e[f]) === statusOf(row[f]) : sameRowField(f, e[f], row[f])))) return false;
  return true;
}
const sameRowFields = (a, b) => IC_ROW_FIELDS.every(f => sameField(a[f], b[f]));

// A haul log row as the tables hold it (api/truck-division.js dbToEntry).
const dbDate = v => (!v ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
function tableRow(r) {
  const out = { id: trim(r.id) };
  for (const f of ['task_number', 'driver', 'unit', 'actual_start', 'actual_end', 'customer', 'description', 'division', 'notes', 'qb_invoice']) out[f] = r[f] || '';
  for (const f of ['total_hours', 'haul_fee']) out[f] = r[f] != null ? String(r[f]) : '';
  for (const f of ['actual_date', 'invoiced_date', 'invoice_sent_date', 'date_paid']) out[f] = dbDate(r[f]);
  out.invoice_status = r.invoice_status || 'Unpaid';
  return out;
}
/**
 * The rows of the company's haul log with ids `ids`, by id: the stored log,
 * or where none is written yet the tables' copy, which the page is served
 * then (api/truck-division.js GET).
 */
async function readLogRows(sql, co, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const blob = await sql`
    SELECT jsonb_typeof(value) = 'array' AND jsonb_array_length(value) > 0 AS has_log,
           COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]'::jsonb END) AS e
                     WHERE jsonb_typeof(e) = 'object' AND btrim(e->>'id') = ANY(${ids})), '[]'::jsonb) AS rows
      FROM app_data WHERE key = ${co + ':' + LOG_KEY}`;
  if (blob[0] && blob[0].has_log) {
    for (const r of arr(blob[0].rows)) { const id = idOf(r); if (id && !out.has(id)) out.set(id, r); }
    return out;
  }
  const rows = await sql`SELECT * FROM truck_division_entries WHERE company_code = ${co} AND id = ANY(${ids})`;
  for (const r of rows) out.set(trim(r.id), tableRow(r));
  return out;
}
/** Which of `entries` Intercompany removed (the removed list, a tombstone). */
async function removedByIc(sql, co, entries) {
  const keys = [];
  for (const e of entries) keys.push(String(e.id), `trucking:${trim(e.source_id)}`, `trucking|${trim(e.source_id)}`);
  const [list, tombs] = await Promise.all([
    sql`SELECT value FROM app_data WHERE key = ${co + ':' + IC_REMOVED_KEY}`,
    // Unread, none is taken: the entry is then put back, never lost.
    Promise.resolve(sql`SELECT record_id FROM record_tombstones WHERE company_code = ${co} AND kind = ${IC_TOMB_KIND} AND record_id = ANY(${keys})`)
      .catch(err => { console.error('[haul-log] ic_billing tombstones unread:', err.message); return []; }),
  ]);
  const removed = new Set(arr(list[0] && list[0].value).filter(isObj).map(t => `${t.source || ''}|${trim(t.source_id)}`));
  const tombed = new Set(tombs.map(t => String(t.record_id)));
  return e => removed.has(`trucking|${trim(e.source_id)}`) || tombed.has(String(e.id))
    || tombed.has(`trucking:${trim(e.source_id)}`) || tombed.has(`trucking|${trim(e.source_id)}`);
}

/**
 * An Intercompany billing save by a login that views the haul log (see
 * above). Returns null to take the save as sent; { same: true, updatedAt,
 * leftOut } when what is left leaves the stored list as it is; else
 * { value, leftOut } to store. `leftOut`: the entries left out of it.
 */
async function keepIcHaulsInLog(sql, payload, sent) {
  if (!Array.isArray(sent) || !viewsHaulLog(payload)) return null;
  const co = payload.companyCode;
  const storedRows = await sql`SELECT value, updated_at FROM app_data WHERE key = ${co + ':' + IC_KEY}`;
  const storedValue = storedRows[0] ? storedRows[0].value : undefined;
  const stored = arr(storedValue);
  const bareIc = v => withoutStamps(IC_KEY, arr(v));
  const sentTruck = sent.filter(isTruckIc), storedTruck = stored.filter(isTruckIc);
  if (!sentTruck.length && !storedTruck.length) return null;
  // Every trucking entry as stored: nothing to weigh.
  if (sameValue(bareIc(sentTruck), bareIc(storedTruck))) return null;

  const storedById = new Map(), storedBySrc = new Map();
  for (const e of storedTruck) {
    const id = trim(e.id), sid = trim(e.source_id);
    if (id && !storedById.has(id)) storedById.set(id, e);
    if (!storedBySrc.has(sid)) storedBySrc.set(sid, e);
  }
  const log = await readLogRows(sql, co, [...new Set(sentTruck.concat(storedTruck).map(e => trim(e.source_id)))]);
  const out = [];
  const leftOut = [];
  let kept = 0;
  for (const e of sent) {
    if (!isTruckIc(e)) { out.push(e); continue; }
    const sid = trim(e.source_id);
    const row = log.get(sid) || null;
    const s = storedById.get(trim(e.id)) || storedBySrc.get(sid) || null;
    // As listed, or as the page builds it from the log's row: taken.
    if (s && sameRowFields(e, s)) { out.push(e); continue; }
    if (row && entryFromRow(e, row, !s)) { out.push(e); continue; }
    // New, and not the log's row (or no row): left out. A page loading the
    // log would rebuild a row from it.
    if (!s) { leftOut.push(sid); continue; }
    // Listed: its row's fields as listed, Intercompany's as sent.
    const k = Object.assign({}, e);
    for (const f of IC_ROW_FIELDS) { if (has(s, f)) k[f] = s[f]; else delete k[f]; }
    out.push(k);
    kept++;
  }
  // Left out of the save: put back while its row still bills, unless
  // Intercompany removed it or the save carries another entry for its haul.
  const sentIds = new Set(sentTruck.map(e => trim(e.id)).filter(Boolean));
  const sentSrc = new Set(sentTruck.map(e => trim(e.source_id)));
  const missing = storedTruck.filter(s => !sentIds.has(trim(s.id)) && !sentSrc.has(trim(s.source_id))
    && billOf(log.get(trim(s.source_id))) > 0);
  let putBack = 0;
  if (missing.length) {
    const removed = await removedByIc(sql, co, missing);
    for (const s of missing) {
      if (removed(s)) continue;
      out.splice(Math.min(stored.indexOf(s), out.length), 0, s);
      putBack++;
    }
  }
  if (!leftOut.length && !kept && !putBack) return null;
  console.warn(`[haul-log] ${payload.username || 'a login'} (${co}) views the haul log: Intercompany trucking entries `
    + `${leftOut.length} left out${leftOut.length ? ' (' + leftOut.slice(0, 20).join(', ') + ')' : ''}, ${kept} kept as listed, ${putBack} put back`);
  if (sameValue(bareIc(out), bareIc(storedValue))) {
    return { same: true, updatedAt: storedRows[0] ? storedRows[0].updated_at : null, leftOut: leftOut.length };
  }
  return { value: out, leftOut: leftOut.length };
}

/** The answer to an Intercompany billing save with entries left out. */
const icLeftOutBody = n => ({ error: 'Partly saved', saved: true, haulLog: 'view', leftOut: n, detail: IC_HAULS_LEFT_OUT });

module.exports = {
  viewsHaulLog, fenceHaulLog, keepIcHaulsInLog, icLeftOutBody, sameRowField,
  HAUL_LOG_KEPT, HAUL_LOG_ROWS_KEPT, IC_HAULS_LEFT_OUT, RENAME_FIELDS,
};
