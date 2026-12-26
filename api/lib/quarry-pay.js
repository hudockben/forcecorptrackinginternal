'use strict';
/**
 * Quarry pay: employees' pay rates and the labor dollars built on them are
 * level 3 and admin only (the owner's rule; question 4 of 2026-12-23, "fix
 * the pages as well").
 *
 * Four quarry records carry pay:
 *   fct_quarry_lists       employees[].rate      an employee's $/hr
 *   fct_quarry_daily       [].rate               a Daily Tracking row's $/hr
 *   fct_quarry_crushing    [].hourlyRate         a Crushing row's $/hr
 *   fct_quarry_benchmarks  laborRate, ranges.labor   Break-Even's labor benchmark
 *
 * Who sees them (seesQuarryPay): Quarry level 3, Quarry admin and platform
 * admins, the Quarry division checked first. Not mayPriceBid (it knows the
 * job divisions only, and answers no for every Quarry admin) and not levelFor
 * alone (it falls back to the account's role, so an Intercompany-only login
 * could read as level 3 in Quarry).
 *
 * Everyone else the server sends those records without the pay fields, and
 * says so (`moneyHidden`) on every answer, whatever the record holds: Quarry
 * level 1 and 2, and an Intercompany login reading the daily and crushing rows
 * through its read-only hatch (auth.js isIcQuarryReadOnlyGet). One exception:
 * a Payroll level 3 (or admin) is sent the employees' list rates, which the
 * approve modal pre-fills from (payroll.html quarryEmployeeRate); the answer
 * still says `moneyHidden` by the caller's Quarry level, so the Quarry page
 * shows none of them.
 *
 * A save keeps what its sender was never sent (keepOnSave): below Quarry
 * level 3, and from any copy that was read without them (a body carrying
 * `moneyHidden: true`, which a login promoted while its tab was open sends),
 * a row's stored rate is kept by its id; a new row, or one whose employee
 * changed, takes that employee's rate from the stored list (blank where the
 * list has none); an employee's list rate is kept, and one added at such a
 * level has none until level 3 sets it; the labor benchmark is kept. The
 * page says how it read each record on every save: `moneyHidden: true`, or
 * `payShown: true` for a copy read with the pay, whose save is taken as
 * sent. A save at level 3 that says neither comes from a page built before
 * this change, which may have read the record without pay and sends each
 * rate it was not sent as blank: every stored rate it sends blank is kept
 * (a rate it types is taken). Such a page cannot clear a rate until it is
 * reloaded.
 *
 * Payroll's approvals write quarry rows too: a quarry day's own row, and a
 * row another day's split sends to the quarry (a turf day's hours spent at
 * the pit). Their rate is Payroll level 3 and admin only (seesPayrollPay):
 * below that, GET ?action=split (whose answer says quarryRatesHidden), the
 * entry answers' proposed_split and the audit log's copies of an entry carry
 * no quarry rate (splitRowForCaller, splitDestsForCaller); payroll's quarry
 * window, split window and bulk card show none and send none; and the
 * approval or re-split is priced on the server as level 3's window would
 * pre-fill it: the rate the entry's own stored split gives the row, else the
 * rate it was posted at, else the quarry list's (priceApprovalFromList). So
 * is one from any of those windows opened below level 3 whose login was
 * promoted since (its body says moneyHidden).
 */

const { hasDivisionAccess, levelFor } = require('./auth');
const { guardConfigFor } = require('./injected-blob-guard');

const PAY_LEVELS = Object.freeze(['admin', 'level3']);

/** Level 3 or admin in `division`, its access checked first; a platform admin always. */
function seesPayIn(payload, division) {
  if (!payload) return false;
  if (payload.isPlatformAdmin) return true;
  if (!hasDivisionAccess(payload, division)) return false;
  return PAY_LEVELS.includes(levelFor(payload, division));
}
const seesQuarryPay  = payload => seesPayIn(payload, 'quarry');
const seesPayrollPay = payload => seesPayIn(payload, 'payroll');

// Each record and where its pay sits.
const PAY_KEYS = Object.freeze({
  fct_quarry_lists:      'lists',
  fct_quarry_daily:      'rows',
  fct_quarry_crushing:   'rows',
  fct_quarry_benchmarks: 'benchmarks',
});
const ROW_RATE_FIELD = Object.freeze({ fct_quarry_daily: 'rate', fct_quarry_crushing: 'hourlyRate' });
const isPayKey = key => Object.prototype.hasOwnProperty.call(PAY_KEYS, key);

const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const blank = v => v === '' || v === null || v === undefined;
function without(o, field) {
  if (!isObj(o) || !has(o, field)) return o;
  const out = Object.assign({}, o);
  delete out[field];
  return out;
}

// Rows a writer outside the tab owns in this record (payroll's tsq- in Daily
// and Crushing): api/lib/injected-blob-guard.js puts the stored copy back
// whole on every save, so they are its, never this module's. Only the prefix
// the guard covers for the record: a row named with any other (qss- is the
// guard's in Quarry Sales alone) is an ordinary row here, and kept like one.
function isInjectedRow(key, r) {
  const cfg = guardConfigFor(key);
  return isObj(r) && !!cfg && String(r.id || '').startsWith(cfg.prefix);
}

/** The record as `payload` is sent it: { value, moneyHidden }. */
function forCaller(key, value, payload) {
  if (!isPayKey(key) || seesQuarryPay(payload)) return { value, moneyHidden: false };
  const kind = PAY_KEYS[key];
  if (kind === 'rows') {
    const field = ROW_RATE_FIELD[key];
    return { value: Array.isArray(value) ? value.map(r => without(r, field)) : value, moneyHidden: true };
  }
  if (kind === 'lists') {
    if (!isObj(value) || !Array.isArray(value.employees) || seesPayrollPay(payload)) return { value, moneyHidden: true };
    return { value: Object.assign({}, value, { employees: value.employees.map(e => without(e, 'rate')) }), moneyHidden: true };
  }
  // benchmarks
  if (!isObj(value)) return { value, moneyHidden: true };
  const out = without(value, 'laborRate');
  if (isObj(out.ranges) && has(out.ranges, 'labor')) out.ranges = without(out.ranges, 'labor');
  return { value: out, moneyHidden: true };
}

// ── The employee a row names, and that employee's rate on the list ────────
const norm = s => String(s == null ? '' : s).trim().toLowerCase();
function sameEmployee(a, b) {
  const ia = String((a && a.employeeId) || ''), ib = String((b && b.employeeId) || '');
  if (ia && ib) return ia === ib;
  return norm(a && a.employeeName) === norm(b && b.employeeName);
}
function listRateFor(row, lists) {
  const emps = isObj(lists) && Array.isArray(lists.employees) ? lists.employees : [];
  const id = String((row && row.employeeId) || '');
  let e = id ? emps.find(x => isObj(x) && String(x.id || '') === id) : null;
  if (!e && norm(row && row.employeeName)) {
    const named = emps.filter(x => isObj(x) && norm(x.name) === norm(row.employeeName));
    if (named.length === 1) e = named[0];
  }
  const r = e ? Number(e.rate) : NaN;
  return e && !blank(e.rate) && Number.isFinite(r) && r >= 0 ? r : '';
}

// The same rate, whatever its form ('21.5' and 21.5); blanks alike.
const sameRate = (a, b) => (blank(a) && blank(b)) || (!blank(a) && !blank(b) && Number(a) === Number(b));

const rowId = r => String((r && r.id) || '');
function byId(list) {
  const m = new Map();
  (Array.isArray(list) ? list : []).forEach(r => { if (isObj(r) && rowId(r)) m.set(rowId(r), r); });
  return m;
}

// A row's rate as stored, onto the row as sent (none where none is stored).
function storedRateOnto(row, st, field) {
  const out = Object.assign({}, row);
  if (has(st, field)) out[field] = st[field]; else delete out[field];
  return out;
}

// `mode`: 'all' (below level 3, or a copy read without pay) or 'blanks' (a
// level 3 save from a page that does not say how it read the record).
// `typedOver` counts the rates sent that are not what is stored as a result.
function keepRows(key, sent, stored, lists, mode) {
  const field = ROW_RATE_FIELD[key];
  const storedById = byId(stored);
  let kept = 0, typedOver = 0;
  const value = sent.map(r => {
    if (!isObj(r) || isInjectedRow(key, r)) return r;
    const st = storedById.get(rowId(r));
    if (mode === 'blanks') {
      // A stored rate sent blank is kept; a rate typed is taken.
      if (!st || blank(st[field]) || !blank(r[field])) return r;
      kept++;
      return storedRateOnto(r, st, field);
    }
    kept++;
    const out = st && sameEmployee(r, st)
      ? storedRateOnto(r, st, field)
      // A new row, or one whose employee changed: the employee's list rate.
      : Object.assign({}, r, { [field]: listRateFor(r, lists) });
    if (!blank(r[field]) && !sameRate(r[field], out[field])) typedOver++;
    return out;
  });
  return { value, kept, typedOver };
}

const employeeKey = e => String((e && e.id) || '') || ('name:' + norm(e && e.name));
function keepLists(sent, stored, mode) {
  if (!isObj(sent) || !Array.isArray(sent.employees)) return { value: sent, kept: 0, typedOver: 0 };
  const storedEmps = isObj(stored) && Array.isArray(stored.employees) ? stored.employees : [];
  const storedById = new Map(storedEmps.filter(isObj).map(e => [employeeKey(e), e]));
  let kept = 0, typedOver = 0;
  const employees = sent.employees.map(e => {
    if (!isObj(e)) return e;
    const st = storedById.get(employeeKey(e));
    if (mode === 'blanks') {
      if (!st || blank(st.rate) || !blank(e.rate)) return e;
      kept++;
      return Object.assign({}, e, { rate: st.rate });
    }
    kept++;
    // Kept as stored; one added at this level has no rate until level 3 sets it.
    const out = st ? storedRateOnto(e, st, 'rate') : Object.assign({}, e, { rate: null });
    if (!blank(e.rate) && !sameRate(e.rate, out.rate)) typedOver++;
    return out;
  });
  return { value: Object.assign({}, sent, { employees }), kept, typedOver };
}

const storedLaborOf = stored => (isObj(stored) && isObj(stored.ranges) && has(stored.ranges, 'labor') ? stored.ranges.labor : undefined);

// 'all': the labor benchmark as stored, whatever is sent. One that is not a
// record at all would drop it: refused where a labor benchmark is stored.
// 'blanks': a labor rate sent blank, or a labor range not sent, keeps the
// stored one.
function keepBenchmarks(sent, stored, mode) {
  const storedLabor = storedLaborOf(stored);
  const storedHasPay = (has(stored, 'laborRate') && !blank(stored.laborRate)) || storedLabor !== undefined;
  if (!isObj(sent)) return mode === 'all' && storedHasPay ? { refuse: true, kept: 0, typedOver: 0 } : { value: sent, kept: 0, typedOver: 0 };
  const out = Object.assign({}, sent);
  if (mode === 'blanks') {
    let kept = 0;
    if (blank(sent.laborRate) && has(stored, 'laborRate') && !blank(stored.laborRate)) { out.laborRate = stored.laborRate; kept++; }
    if (storedLabor !== undefined && !(isObj(sent.ranges) && has(sent.ranges, 'labor'))) {
      out.ranges = Object.assign({}, isObj(sent.ranges) ? sent.ranges : {}, { labor: storedLabor });
      kept++;
    }
    return { value: out, kept, typedOver: 0 };
  }
  if (has(stored, 'laborRate')) out.laborRate = stored.laborRate; else delete out.laborRate;
  if (isObj(out.ranges)) {
    out.ranges = Object.assign({}, out.ranges);
    if (storedLabor !== undefined) out.ranges.labor = storedLabor; else delete out.ranges.labor;
  } else if (storedLabor !== undefined) {
    out.ranges = { labor: storedLabor };
  }
  const typedOver = (!blank(sent.laborRate) && !sameRate(sent.laborRate, out.laborRate) ? 1 : 0)
    + (isObj(sent.ranges) && has(sent.ranges, 'labor') && JSON.stringify(sent.ranges.labor) !== JSON.stringify(storedLabor) ? 1 : 0);
  return { value: out, kept: 1, typedOver };
}

/**
 * The value to store for a whole save of `key` from `payload`: `sent` with the
 * pay it was not sent put back from `stored` (and, for a row's new employee,
 * from `lists`). { value, mode, kept, payKept }, or { refuse: true }:
 * mode 'all' below Quarry level 3 or for a copy read without pay; 'blanks'
 * for a level 3 save that says neither how it was read (a page from before
 * this change: each stored rate it sends blank is kept); '' for a copy read
 * with pay (`payShown`), taken as sent. `payKept`: a save below level 3
 * from a copy read with pay (a login moved down while its tab was open)
 * sent a rate that is not what is stored, so the page can stop showing it.
 */
function keepOnSave(key, sent, stored, lists, payload, body) {
  if (!isPayKey(key)) return { value: sent, mode: '', kept: 0, payKept: false };
  const hiddenCopy = Boolean(body && body.moneyHidden === true);
  const shownCopy = Boolean(body && body.payShown === true);
  const sees = seesQuarryPay(payload);
  const mode = hiddenCopy || !sees ? 'all' : (shownCopy ? '' : 'blanks');
  if (!mode) return { value: sent, mode: '', kept: 0, payKept: false };
  const kind = PAY_KEYS[key];
  let r;
  if (kind === 'rows') r = Array.isArray(sent) ? keepRows(key, sent, stored, lists, mode) : { value: sent, kept: 0, typedOver: 0 };
  else if (kind === 'lists') r = keepLists(sent, stored, mode);
  else r = keepBenchmarks(sent, stored, mode);
  if (r.refuse) return { refuse: true, mode, kept: 0, payKept: false };
  const effective = mode === 'all' || r.kept ? mode : '';
  return { value: r.value, mode: effective, kept: r.kept, payKept: !sees && !hiddenCopy && r.typedOver > 0 };
}

// ── Payroll's quarry approvals ───────────────────────────────────────────
// The rate the approve modal pre-fills where the list has none for the
// employee (payroll.html QUARRY_DEFAULT_RATE).
const QUARRY_DEFAULT_RATE = 26;

/** The employee on the quarry list a login names, matched as payroll.html quarryEmployeeRate does (exact, else the one name ending in it); else null. */
function approvalEmployee(lists, username) {
  const emps = isObj(lists) && Array.isArray(lists.employees) ? lists.employees.filter(isObj) : [];
  const n = norm(username);
  if (!n) return null;
  const exact = emps.find(e => norm(e.name) === n);
  if (exact) return exact;
  const suffix = emps.filter(e => norm(e.name).endsWith(' ' + n));
  return suffix.length === 1 ? suffix[0] : null;
}

/** The employee's rate on the quarry list, matched as payroll.html quarryEmployeeRate does; else the default. */
function approvalListRate(lists, username) {
  const e = approvalEmployee(lists, username);
  const r = e ? Number(e.rate) : NaN;
  return e && !blank(e.rate) && Number.isFinite(r) && r > 0 ? r : QUARRY_DEFAULT_RATE;
}

// The quarry activity a job id names ('daily:loc-1'), as timesheet-entries.js
// parseQuarryJob reads it, and the record its rows are posted in.
const ACTIVITY_KEY = Object.freeze({ daily: 'fct_quarry_daily', crushing: 'fct_quarry_crushing' });
function activityOf(jobId) {
  const s = String(jobId || '');
  const i = s.indexOf(':');
  if (i < 0) return null;
  const a = s.slice(0, i).toLowerCase();
  return Object.prototype.hasOwnProperty.call(ACTIVITY_KEY, a) ? a : null;
}

/**
 * The rate entry `entryId`'s quarry rows in `rows` (one activity's record)
 * were posted at: its rows there (tsq-<id>-), each for `employee` and all at
 * one rate above $0. Else null (none posted, the employee changed, or rows
 * at different rates).
 */
function postedRate(rows, entryId, activity, employee) {
  const field = activity === 'crushing' ? 'hourlyRate' : 'rate';
  const prefix = `tsq-${entryId}-`;
  const mine = (Array.isArray(rows) ? rows : []).filter(r => isObj(r) && String(r.id || '').startsWith(prefix));
  if (!mine.length || !mine.every(r => sameEmployee(r, employee))) return null;
  const rates = mine.map(r => (blank(r[field]) ? NaN : Number(r[field])));
  if (!rates.every(v => Number.isFinite(v) && v > 0 && v === rates[0])) return null;
  return rates[0];
}

/** Whether entry `entryId` has quarry rows posted in `rows` that name another employee than `employee` (the roster changed since). */
function postedForAnother(rows, entryId, employee) {
  const prefix = `tsq-${entryId}-`;
  return (Array.isArray(rows) ? rows : [])
    .some(r => isObj(r) && String(r.id || '').startsWith(prefix) && !sameEmployee(r, employee));
}

/**
 * The rates an entry's own stored split gave the rows it sent to the quarry,
 * per activity in the split's order ({ daily: [77.77, 50], crushing: [..] };
 * null for a row with no rate above $0): the rows its approval or re-split
 * sent to a tab like the quarry's (split_destinations, which GET
 * ?action=split hands level 3's window), else, once it was un-approved, the
 * split the day was approved with (proposed_split, where coded_source says
 * the approver wrote it, which level 3's window opens on). These are what
 * Payroll level 3's window pre-fills, row by row.
 */
function storedSplitRates(entry) {
  const toQuarry = rows => (Array.isArray(rows) ? rows : [])
    .filter(r => isObj(r) && isObj(r.dest) && norm(r.dest.division) === 'quarry');
  let rows = toQuarry(entry && entry.split_destinations);
  if (!rows.length && entry && entry.coded_source === 'approve') rows = toQuarry(entry.proposed_split);
  const out = { daily: [], crushing: [] };
  rows.forEach(r => {
    const a = activityOf(r.dest.job_id);
    if (!a) return;
    const x = isObj(r.dest.extras) ? r.dest.extras : {};
    const v = a === 'crushing' ? x.hourlyRate : x.rate;
    const n = blank(v) ? NaN : Number(v);
    out[a].push(Number.isFinite(n) && n > 0 ? n : null);
  });
  return out;
}

/**
 * An approval (or a re-split) of entry `entryId` from an approver below
 * Payroll level 3, who is not sent the quarry rates: every quarry rate in its
 * body (the quarry fields, and each split row sent to the quarry) is set on
 * the server, whatever was sent, as Payroll level 3's window would pre-fill
 * it, so a rate level 3 typed is not replaced by a login that cannot see it:
 *   - a split row sent to the quarry takes the rate the entry's own stored
 *     split gives the row at its place in that activity (storedSplitRates:
 *     on a re-split, and on an approval after an un-approve, whose posted
 *     rows are gone), row by row, so rows level 3 priced differently keep
 *     their own rates;
 *   - else, where the entry already has its quarry rows posted in that
 *     activity at one rate (a re-split of a quarry day, or an approval
 *     posted again), that rate;
 *   - else the employee's rate on the list as stored.
 * Neither stored nor posted rate is kept once the rows would name another
 * employee than the posted ones (the quarry roster changed): that one's list
 * rate. A quarry day's own row is priced so whether or not the body carries
 * its fields (quarry fields sent as anything but an object are read as none),
 * and so is a split row sent to the quarry: none of them is ever written at
 * $0 for want of a rate. Throws when the entry, the list or the posted rows
 * cannot be read (the caller refuses the approval).
 */
async function priceApprovalFromList(sql, companyCode, entryId, body) {
  if (!isObj(body) || !entryId) return 0;
  const entry = await sql`SELECT username, division, entry_type, job_id, split_destinations, proposed_split, coded_source FROM timesheet_entries WHERE id = ${entryId} AND company_code = ${companyCode}`;
  if (!entry.length) return 0;
  const targets = [];
  // The entry's own quarry row (timesheet-entries.js needsQuarry, and the
  // re-split of a quarry day).
  const quarryDay = entry[0].entry_type === 'daily' && entry[0].division === 'quarry';
  if (quarryDay && !isObj(body.quarry)) body.quarry = {};
  if (isObj(body.quarry)) targets.push({ q: body.quarry, activity: activityOf(entry[0].job_id) });
  if (Array.isArray(body.split)) {
    body.split.forEach(r => {
      if (!isObj(r) || !isObj(r.dest) || norm(r.dest.division) !== 'quarry') return;
      if (!isObj(r.dest.quarry)) r.dest.quarry = {};
      targets.push({ q: r.dest.quarry, activity: activityOf(r.dest.job_id), split: true });
    });
  }
  if (!targets.length) return 0;
  const lists = await sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:fct_quarry_lists`}`;
  const rate = approvalListRate(lists.length ? lists[0].value : null, entry[0].username);
  const activities = [...new Set(targets.map(t => t.activity).filter(Boolean))];
  const posted = {};
  // The employee the rows it writes will name (timesheet-entries.js
  // matchQuarryEmployee: the quarry roster, exact, else the one name ending
  // in the login, else the login's own name).
  let employee = null;
  if (activities.length) {
    const roster = await sql`SELECT id, name FROM quarry_employees WHERE company_code = ${companyCode}`;
    const login = String(entry[0].username || '');
    const n = norm(login);
    const exact = n ? roster.find(r => norm(r.name) === n) : null;
    const suffix = n && !exact ? roster.filter(r => norm(r.name).endsWith(' ' + n)) : [];
    const hit = exact || (suffix.length === 1 ? suffix[0] : null);
    employee = hit ? { employeeId: hit.id || '', employeeName: hit.name || login } : { employeeId: '', employeeName: login };
  }
  const another = {};
  for (const a of activities) {
    const rows = await sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:${ACTIVITY_KEY[a]}`}`;
    posted[a] = postedRate(rows.length ? rows[0].value : null, entryId, a, employee);
    another[a] = postedForAnother(rows.length ? rows[0].value : null, entryId, employee);
  }
  const stored = storedSplitRates(entry[0]);
  const place = { daily: 0, crushing: 0 };
  targets.forEach(({ q, activity, split }) => {
    // The split row's place among the rows sent to its activity, matched to
    // the same place in the stored split.
    const fromSplit = split && activity ? stored[activity][place[activity]++] : null;
    const keep = activity && !another[activity] && fromSplit != null ? fromSplit
      : (activity && posted[activity] != null ? posted[activity] : null);
    q.rate = keep != null ? keep : rate;
    q.hourlyRate = keep != null ? keep : rate;
  });
  return targets.length;
}

/**
 * The quarry row GET ?action=split hands the payroll modal, for an approver
 * below Payroll level 3: without its pay rate (its approval or re-split is
 * priced from the list on the server, above). The same for a row another
 * day's split sent to the quarry: splitDestsForCaller, below.
 */
function splitRowForCaller(row, payload) {
  if (!isObj(row) || seesPayrollPay(payload)) return row;
  return without(without(row, 'rate'), 'hourlyRate');
}

/**
 * The rows a turf (or any other) day's split sent to the quarry, as `payload`
 * may read them: below Payroll level 3, without their pay rate (the stored
 * split rows, GET ?action=split, and the split a day was approved with,
 * proposed_split, in the entry answers and the audit log's copies). Rows
 * sent anywhere else come as they are (api/lib/dust-haul-pay.js handles
 * Trucking and Dust Control). That approver's approval or re-split is
 * priced from the list or the posted rate (priceApprovalFromList).
 */
function splitDestsForCaller(rows, payload) {
  if (!Array.isArray(rows) || seesPayrollPay(payload)) return rows;
  return rows.map(r => {
    if (!isObj(r) || !isObj(r.dest) || !isObj(r.dest.extras)) return r;
    if (norm(r.dest.division) !== 'quarry') return r;
    return Object.assign({}, r, { dest: Object.assign({}, r.dest, { extras: without(without(r.dest.extras, 'rate'), 'hourlyRate') }) });
  });
}

/** A timesheet entry as an answer hands it to `payload`: its proposed_split on the terms of splitDestsForCaller. */
function entryForCaller(entry, payload) {
  if (!isObj(entry) || !Array.isArray(entry.proposed_split) || seesPayrollPay(payload)) return entry;
  return Object.assign({}, entry, { proposed_split: splitDestsForCaller(entry.proposed_split, payload) });
}

/** An answer of /api/timesheet-entries ({ entry } or { entries }), as `payload` may read it. */
function entryAnswerForCaller(body, payload) {
  if (!isObj(body) || seesPayrollPay(payload)) return body;
  let out = body;
  if (isObj(body.entry)) out = Object.assign({}, out, { entry: entryForCaller(body.entry, payload) });
  if (Array.isArray(body.entries)) out = Object.assign({}, out, { entries: body.entries.map(e => entryForCaller(e, payload)) });
  return out;
}

/** The events /api/timesheet-audit-log answers: each copy of an entry (snapshot) on the terms of entryForCaller. */
function auditEventsForCaller(events, payload) {
  if (!Array.isArray(events) || seesPayrollPay(payload)) return events;
  return events.map(ev => (isObj(ev) && isObj(ev.snapshot) ? Object.assign({}, ev, { snapshot: entryForCaller(ev.snapshot, payload) }) : ev));
}

/** A partial update (PATCH) of a record with pay in it, below Quarry level 3: refused. */
const refusesPatch = (key, payload) => isPayKey(key) && !seesQuarryPay(payload);

module.exports = {
  PAY_KEYS, ROW_RATE_FIELD, isPayKey, seesQuarryPay, seesPayrollPay, seesPayIn,
  forCaller, keepOnSave, refusesPatch, listRateFor, sameEmployee,
  QUARRY_DEFAULT_RATE, approvalListRate, priceApprovalFromList, splitRowForCaller, postedRate,
  splitDestsForCaller, entryAnswerForCaller, auditEventsForCaller,
};
