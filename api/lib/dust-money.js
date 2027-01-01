'use strict';
/**
 * Dust Control money that logins below level 3 in Dust Control are not sent,
 * and what their saves keep.
 *
 * The owner's rules: pay rates and labor dollars are level 3 and admin only,
 * and intercompany money is level 3 and admin only (decision 9). On the Dust
 * Control page that is:
 *
 *   - Product Cost rows: each row's `rate` is an employee's pay rate, and its
 *     labor (hours x rate) labor dollars. `employee_rates` on the dust lists
 *     are the pay rates themselves.
 *   - Rows billed to another company through Intercompany: Tracking rows,
 *     Other Billing rows and EES Other rows whose customer is a company
 *     enrolled for Dust on the Intercompany page, or that a dust entry on the
 *     Intercompany billing list names (api/lib/ic-enrolment.js, as Mathis
 *     reads it). Their rates, prices and overrides, and the enrolled
 *     company's own default rates.
 *
 * Below level 3 (level 3 means level 3 or admin in Dust Control, or platform
 * admin, with dust access checked first: levelFor alone falls back to the
 * account's role) the server does not send those fields. Each row or company
 * held back says so (`_money_hidden: true`), and every answer at that level
 * says `moneyHidden: true`, even an empty one, so the page never reads a
 * missing figure as $0. When either Intercompany list cannot be read, every
 * row is held: nothing is shown on a guess.
 *
 * A save keeps what it was not sent. The page saves whole lists, and a tab
 * left open from before this change still holds the figures (it keeps
 * working and is merged as today); one opened since holds none. So below
 * level 3 the server owns these fields: a stored row keeps its stored rate
 * whatever is sent, and a new row takes what the page would have filled in
 * (an employee's rate, a customer's default, the equipment's rate). A save
 * built from a copy read without them (the body says `moneyHidden: true`, or
 * the row or company is marked), at any level, takes a blank as "keep the
 * stored figure": a login promoted while its tab is open cannot blank them.
 * The markers are never stored.
 *
 * The Intercompany billing list carries the same money (owner decision
 * 2026-12-20: Dust and Trucking logins keep reading it whole). A dust page
 * below level 3 cannot price an entry it cannot see, and an old page that
 * read the rows without rates would price them at $0 and void them. So a
 * save of the list by a login with dust access below level 3 has its dust
 * entries' money priced by the server, the way the page prices it
 * (priceIcEntry, over api/lib/dust-metrics.js), and none removed while its
 * row still bills; at level 3 only that removal rule holds, and an entry
 * sent without the rates its stored row has (built by a tab that read them
 * hidden, its login promoted since) is priced by the server too. Saves by
 * Intercompany and Trucking logins without dust access are untouched.
 *
 * The audit log holds the same money (a rate change's before and after).
 * Below level 3 an entry goes without it when any customer its row is known
 * by, as it stands or as its log names it, is enrolled, or an entry names
 * the row, or the row's customer is not known at all.
 *
 * Every keep fails closed: what it cannot read is answered 503 with nothing
 * written, never stored as sent and never a 409.
 */

const { hasDivisionAccess, levelFor } = require('./auth');
const { dustEnrolment } = require('./ic-enrolment');
const { IC_SOURCES, isDustSource } = require('./ic-sources');
const { rowHours, rowTotals, obRowTotals, eesRowTotals, eesIsBillable } = require('./dust-metrics');

const HIDDEN = '_money_hidden';
const NOT_SHOWN = 'Not shown at your level';

const PC_KEY       = 'dust_product_cost_rows';
const OB_KEY       = 'dust_other_billing_rows';
const EES_KEY      = 'dust_ees_other_rows';
const LISTS_KEY    = 'dust_lists';
const SETTINGS_KEY = 'dust_settings';
const ROWS_BLOB    = 'dust_rows';
const IC_BILLING   = 'fct_intercompany_billing_entries';
const IC_COMPANIES = 'fct_intercompany_companies';
const IC_REMOVED   = 'fct_intercompany_removed_entries';

// The money on each kind of row, as stored.
const TRACKING_MONEY = ['v1_rate', 'v2_rate'];
const OB_OVERRIDES   = ['price_per_unit_override', 'trucking_rate_override'];
const OB_MONEY       = ['price_per_unit', 'trucking_rate', ...OB_OVERRIDES, 'price_per_unit_payroll', 'trucking_rate_payroll'];
const EES_MONEY      = ['rate'];
const PC_MONEY       = ['rate'];
const COMPANY_MONEY  = ['v1_rate', 'v2_rate', 'ub_rate'];
// The audit log's money fields (dust-rows.js AUDIT_FIELDS, dust-ob-audit.js).
const AUDIT_MONEY    = ['v1_rate', 'v2_rate', 'price_per_unit', 'trucking_rate'];

// The /api/data keys this module answers for.
const DATA_KEYS = new Set([PC_KEY, OB_KEY, EES_KEY, LISTS_KEY]);
const isMoneyKey = key => DATA_KEYS.has(key);

// Which book a row key is, by the label ic-enrolment.js gives it.
const BOOK = { [OB_KEY]: 'Other Billing', [EES_KEY]: 'EES Other' };

const blank = v => v === undefined || v === null || String(v).trim() === '';
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const round2 = n => Math.round(n * 100) / 100;
const lower = v => String(v == null ? '' : v).trim().toLowerCase();
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The Intercompany billing list without the server's write stamps: payroll's
// entries carry its write's (api/lib/injected-stores.js), which no read
// sends, so an entry, or the list, sent as stored is weighed with them aside
// (loaded when weighed: the stores it defines load the write engine).
const bareIc = list => require('./injected-stores').withoutStamps(IC_BILLING, list);
const sameBare = (a, b) => same(bareIc([a]), bareIc([b]));
const sameNum = (a, b) => (blank(a) && blank(b)) || (!blank(a) && !blank(b) && num(a) === num(b));

/** Dust access, then level 3 or admin in Dust Control; a platform admin. */
function seesDustMoney(payload) {
  if (!payload) return false;
  if (payload.isPlatformAdmin) return true;
  if (!hasDivisionAccess(payload, 'dust')) return false;
  return ['admin', 'level3'].includes(levelFor(payload, 'dust'));
}

/** An answer that depends on who asks: not stored by the browser for whoever signs in next. */
function noStore(res) {
  if (res && typeof res.setHeader === 'function') res.setHeader('Cache-Control', 'private, no-store');
}

// A copy of a row or company without the fields named, marked held.
function withoutMoney(item, fields) {
  const out = Object.assign({}, item);
  for (const f of fields) delete out[f];
  out[HIDDEN] = true;
  return out;
}
const unmarked = item => {
  if (!isObj(item) || !has(item, HIDDEN)) return item;
  const out = Object.assign({}, item);
  delete out[HIDDEN];
  return out;
};

// ── Reads (the caller's own company only; never the unprefixed record) ──

/**
 * Which dust lines are billed through Intercompany, from the company's own
 * two lists. { ok: true, companyFor(book, row), enrolledName(name), companies,
 * entries } or { ok: false } when either could not be read or is not a list.
 */
async function readEnrolment(sql, companyCode) {
  try {
    const keys = [`${companyCode}:${IC_COMPANIES}`, `${companyCode}:${IC_BILLING}`];
    const rows = await sql`SELECT key, value FROM app_data WHERE key = ANY(${keys})`;
    const get = k => { const r = rows.find(x => x.key === `${companyCode}:${k}`); return r ? r.value : null; };
    const companies = get(IC_COMPANIES);
    const entries = get(IC_BILLING);
    if ((companies != null && !Array.isArray(companies)) || (entries != null && !Array.isArray(entries))) return { ok: false };
    const e = dustEnrolment(companies || [], entries || []);
    const enrolled = new Set();
    for (const c of companies || []) {
      if (isObj(c) && Array.isArray(c.divisions) && c.divisions.includes('dust') && lower(c.name)) enrolled.add(lower(c.name));
    }
    return {
      ok: true,
      companyFor: e.companyFor,
      enrolledName: name => enrolled.has(lower(name)),
      companies: companies || [],
      entries: entries || [],
    };
  } catch (err) {
    console.error('[dust-money] intercompany lists unread:', err.message);
    return { ok: false };
  }
}

// A line counts as billed through Intercompany when the lists say so, or when
// they could not be read.
const billedIn = (enrol, book, row) => !enrol.ok || !!enrol.companyFor(book, row);

/**
 * The company's own dust lists, as the page is given them: customers and
 * equipment from the tables, with the blob's where the tables lack them,
 * employee pay rates from the blob, and the division's UB rate.
 */
async function readOwnLists(sql, companyCode) {
  const [blobRows, coRows, eqRows, setRows, setBlob] = await Promise.all([
    sql`SELECT value FROM app_data WHERE key = ${companyCode + ':' + LISTS_KEY}`,
    sql`SELECT id, name, v1_rate, v2_rate, ub_rate FROM dust_companies WHERE company_code = ${companyCode}`,
    sql`SELECT id, name, vehicle_rate FROM dust_equipment WHERE company_code = ${companyCode}`,
    sql`SELECT ub_rate FROM dust_settings WHERE company_code = ${companyCode}`,
    sql`SELECT value FROM app_data WHERE key = ${companyCode + ':' + SETTINGS_KEY}`,
  ]);
  const blob = blobRows.length && isObj(blobRows[0].value) ? blobRows[0].value : {};
  const n = v => (v == null || v === '' ? null : (Number.isFinite(parseFloat(v)) ? parseFloat(v) : null));
  // The tables first, and beside them the blob's entries whose ids the tables
  // lack: a copy another company's table rows hold the id of (its sync never
  // writes those rows, api/lib/own-records.js) or one the sync has yet to
  // write. Read from the tables alone, such a customer's rates read as none,
  // and a save below level 3 stored them blank.
  const besideTables = (rows, list) => {
    const inTables = new Set(rows.map(r => String(r.id)));
    return (Array.isArray(list) ? list.filter(isObj) : []).filter(x => x.id != null && !inTables.has(String(x.id)));
  };
  const companies = coRows.length
    ? [...coRows.map(c => ({ id: c.id, name: c.name, v1_rate: n(c.v1_rate), v2_rate: n(c.v2_rate), ub_rate: n(c.ub_rate) })),
       ...besideTables(coRows, blob.companies)]
    : (Array.isArray(blob.companies) ? blob.companies.filter(isObj) : []);
  const equipment = eqRows.length
    ? [...eqRows.map(e => ({ id: e.id, name: e.name, vehicle_rate: n(e.vehicle_rate) })), ...besideTables(eqRows, blob.equipment)]
    : (Array.isArray(blob.equipment) ? blob.equipment.filter(isObj) : []);
  const settingsBlob = setBlob.length && isObj(setBlob[0].value) ? setBlob[0].value : {};
  const ubRate = setRows.length ? num(setRows[0].ub_rate) : num(settingsBlob.ub_rate);
  return {
    blob,
    companies,
    equipment,
    employeeRates: isObj(blob.employee_rates) ? blob.employee_rates : {},
    ubRate,
  };
}

// ── What is sent ─────────────────────────────────────────────────────────

/** Product Cost rows below level 3: each without its pay rate, marked. */
const pcShown = rows => (Array.isArray(rows) ? rows.map(r => (isObj(r) ? withoutMoney(r, PC_MONEY) : r)) : rows);

/** One book's rows: those billed through Intercompany without their money, marked. */
function bookShown(book, rows, enrol, fields) {
  if (!Array.isArray(rows)) return rows;
  return rows.map(r => (isObj(r) && billedIn(enrol, book, r) ? withoutMoney(r, fields) : r));
}

/**
 * The dust lists below level 3: no employee pay rates; each customer enrolled
 * for Dust in Intercompany (each customer, when the list is unread) without
 * its default rates, marked. Its UB rate is kept for a login that also has
 * Intercompany access: the Intercompany page prices that customer's UB
 * gallons from it (intercompany.html loadRates).
 */
function listsShown(lists, enrol, keepUb) {
  if (!isObj(lists)) return lists;
  const out = Object.assign({}, lists);
  delete out.employee_rates;
  if (Array.isArray(lists.companies)) {
    const fields = keepUb ? COMPANY_MONEY.filter(f => f !== 'ub_rate') : COMPANY_MONEY;
    out.companies = lists.companies.map(co => (isObj(co) && (!enrol.ok || enrol.enrolledName(co.name)) ? withoutMoney(co, fields) : co));
  }
  return out;
}

/**
 * GET /api/data/<key> of a dust money key: the value this caller is sent and
 * whether money was held (`moneyHidden`, by the caller's level, whatever the
 * value holds).
 */
async function dataForCaller(sql, payload, key, value) {
  if (seesDustMoney(payload)) return { value, moneyHidden: false };
  if (key === PC_KEY) return { value: pcShown(value), moneyHidden: true };
  const enrol = await readEnrolment(sql, payload.companyCode);
  if (key === OB_KEY) return { value: bookShown('Other Billing', value, enrol, OB_MONEY), moneyHidden: true };
  if (key === EES_KEY) return { value: bookShown('EES Other', value, enrol, EES_MONEY), moneyHidden: true };
  if (key === LISTS_KEY) return { value: listsShown(value, enrol, hasDivisionAccess(payload, 'intercompany')), moneyHidden: true };
  return { value, moneyHidden: false };
}

/**
 * A batch read: each dust money key in `result` replaced by what the caller
 * is sent. Returns the keys held (for the answer's `moneyHidden`).
 */
async function batchHide(sql, payload, keys, result) {
  if (seesDustMoney(payload)) return [];
  const mine = keys.filter(k => isMoneyKey(k) && has(result, k));
  for (const k of mine) result[k] = (await dataForCaller(sql, payload, k, result[k])).value;
  return keys.filter(isMoneyKey);
}

/** A batch read's keys refused below level 3 here, as on a single read (refusesData). */
const batchRefused = (keys, payload) => keys.filter(k => !!refusesData(k, 'GET', payload));

/** /api/dust-rows GET: Tracking rows billed through Intercompany without their rates, below level 3. */
async function trackingForCaller(sql, payload, rows) {
  if (seesDustMoney(payload)) return { rows, moneyHidden: false };
  const enrol = await readEnrolment(sql, payload.companyCode);
  return { rows: bookShown('Tracking', rows, enrol, TRACKING_MONEY), moneyHidden: true };
}

/** /api/dust-config GET, a caller with dust access: the lists as listsShown. */
async function configForCaller(sql, payload, lists) {
  if (seesDustMoney(payload)) return { lists, moneyHidden: false };
  const enrol = await readEnrolment(sql, payload.companyCode);
  return { lists: listsShown(lists, enrol, hasDivisionAccess(payload, 'intercompany')), moneyHidden: true };
}

/**
 * Every customer each row of the audit entries is known by: its customer as
 * it stands (the Tracking table, the Other Billing record) and every one its
 * log names (a snapshot's, either side of a customer change), whichever page
 * of the log was asked for. Map of "<book>|<row id>" to { names, known }:
 * `known` where the row stands or a snapshot of it was logged (a blank
 * customer is then a customer); unknown, the entry is held.
 */
async function readAuditCustomers(sql, companyCode, entries) {
  const ids = { 'Tracking': new Set(), 'Other Billing': new Set() };
  for (const e of entries) {
    if (isObj(e) && e.row_id != null && e.row_id !== '') ids[e.source === 'other-billing' ? 'Other Billing' : 'Tracking'].add(String(e.row_id));
  }
  const out = new Map();
  const at = (book, id) => {
    const k = book + '|' + id;
    if (!out.has(k)) out.set(k, { names: [], known: false });
    return out.get(k);
  };
  const all = [...ids.Tracking, ...ids['Other Billing']];
  if (!all.length) return out;
  const trackIds = [...ids.Tracking];
  const [logRows, trackRows, obRows] = await Promise.all([
    sql`SELECT row_id, source, changes, snapshot FROM dust_control_audit_log WHERE company_code = ${companyCode} AND row_id = ANY(${all})`,
    trackIds.length ? sql`SELECT id, company FROM dust_control_entries WHERE company_code = ${companyCode} AND id = ANY(${trackIds})` : [],
    ids['Other Billing'].size ? sql`SELECT value FROM app_data WHERE key = ${companyCode + ':' + OB_KEY}` : [],
  ]);
  for (const l of logRows) {
    const book = l.source === 'other-billing' ? 'Other Billing' : 'Tracking';
    if (!ids[book].has(String(l.row_id))) continue;
    const field = book === 'Other Billing' ? 'customer' : 'company';
    const c = at(book, String(l.row_id));
    if (isObj(l.snapshot)) { c.known = true; c.names.push(l.snapshot[field]); }
    if (isObj(l.changes) && isObj(l.changes[field])) c.names.push(l.changes[field].from, l.changes[field].to);
  }
  for (const r of trackRows) { const c = at('Tracking', String(r.id)); c.known = true; c.names.push(r.company); }
  const ob = obRows.length && Array.isArray(obRows[0].value) ? obRows[0].value : [];
  for (const r of ob) {
    if (!isObj(r) || r.id == null || !ids['Other Billing'].has(String(r.id))) continue;
    const c = at('Other Billing', String(r.id)); c.known = true; c.names.push(r.customer);
  }
  return out;
}

/**
 * /api/dust-audit GET below level 3: an entry about a row billed through
 * Intercompany without its rates and prices, saying `money_hidden`. A row
 * counts as billed when any customer it is known by (readAuditCustomers: as
 * it stands, and every one its log names) is enrolled, or an entry names it;
 * an UPDATE carries no customer, so its own entry alone cannot say. Held as
 * well: a row whose customer is not known (gone from the table with no
 * snapshot logged), and every entry when the lists or the rows are unread.
 */
async function auditForCaller(sql, payload, entries) {
  if (seesDustMoney(payload)) return { entries, moneyHidden: false };
  const list = Array.isArray(entries) ? entries : [];
  const enrol = await readEnrolment(sql, payload.companyCode);
  let customers = null;
  if (enrol.ok) {
    try { customers = await readAuditCustomers(sql, payload.companyCode, list); }
    catch (err) { console.error('[dust-money] audit rows unread, every entry held:', err.message); customers = null; }
  }
  const out = list.map(e => {
    if (!isObj(e)) return e;
    const book = e.source === 'other-billing' ? 'Other Billing' : 'Tracking';
    const field = book === 'Other Billing' ? 'customer' : 'company';
    const names = [];
    if (isObj(e.snapshot) && e.snapshot[field]) names.push(e.snapshot[field]);
    if (isObj(e.changes) && isObj(e.changes[field])) names.push(e.changes[field].from, e.changes[field].to);
    const row = customers ? customers.get(book + '|' + String(e.row_id)) : null;
    if (row) names.push(...row.names);
    const billed = !enrol.ok || !customers
      || names.some(n => n && enrol.companyFor(book, { id: null, company: n, customer: n }))
      || !!enrol.companyFor(book, { id: e.row_id, company: '', customer: '' })
      || !(row && row.known);
    if (!billed) return e;
    const strip = o => {
      if (!isObj(o)) return o;
      const c = Object.assign({}, o);
      for (const f of AUDIT_MONEY) delete c[f];
      return c;
    };
    return Object.assign({}, e, { changes: strip(e.changes), snapshot: strip(e.snapshot), money_hidden: true });
  });
  return { entries: out, moneyHidden: true };
}

/**
 * Writes refused below level 3 in Dust Control through /api/data: the dust
 * lists and settings (the page saves them through /api/dust-config, which
 * keeps the pay rates), and the old Tracking blob, which no page reads or
 * writes. Null when the request is taken.
 */
function refusesData(key, method, payload) {
  if (seesDustMoney(payload)) return null;
  const write = method === 'PUT' || method === 'PATCH';
  if (((key === LISTS_KEY || key === SETTINGS_KEY) && write) || (key === ROWS_BLOB && (write || method === 'GET'))) {
    return {
      status: 403,
      body: {
        error: 'Refused',
        detail: key === ROWS_BLOB
          ? 'The old Dust Control rows record is level 3 and admin only.'
          : `The Dust Control ${key === LISTS_KEY ? 'lists' : 'settings'} are saved from the Dust Control page${write ? ', so this was not saved.' : '.'}`,
      },
    };
  }
  return null;
}

// ── What a save keeps ───────────────────────────────────────────────────

const rateFor = (rates, employee) => {
  if (!isObj(rates) || blank(employee) || !has(rates, employee)) return '';
  const r = rates[employee];
  return blank(r) || !Number.isFinite(parseFloat(r)) ? '' : parseFloat(r);
};

/**
 * Product Cost rows. Below level 3: a stored row keeps its stored rate; a new
 * row, or one whose employee changed, takes that employee's rate from the
 * lists (blank where there is none). A copy read without rates, at level 3:
 * a blank rate on a stored row keeps the stored one, and on a new row or a
 * changed employee is filled the same way; a rate typed is taken.
 */
function keepPcRows(sent, stored, employeeRates, below, hiddenRead) {
  const byId = new Map((Array.isArray(stored) ? stored : []).filter(isObj).map(r => [String(r.id), r]));
  return sent.map(r => {
    if (!isObj(r)) return r;
    const out = unmarked(r);
    const marked = has(r, HIDDEN);
    if (!below && !hiddenRead && !marked) return out;
    const s = r.id != null ? byId.get(String(r.id)) : null;
    if (!below && !blank(r.rate)) return out;
    const sameEmployee = s && String(s.employee || '') === String(r.employee || '');
    if (sameEmployee) {
      if (has(s, 'rate')) out.rate = s.rate; else delete out.rate;
    } else {
      out.rate = rateFor(employeeRates, r.employee);
    }
    return out;
  });
}

/**
 * Other Billing or EES Other rows. Below level 3, a row billed through
 * Intercompany (as sent: its customer, or an entry naming it), or one read
 * without its money (marked), keeps its stored money; a new one has none
 * until level 3 prices it. On a payroll row (tso-) the overrides are left
 * out of the save, so the guard keeps the stored ones (injected-blob-guard.js
 * replays only what a save carries) and takes the rest from payroll's copy.
 * At level 3, a marked row, or a billed one in a copy read without money: a
 * blank keeps the stored figure (a row that copy showed can be cleared).
 * Below level 3, a held row moved onto a customer that is not billed so (and
 * that no entry names) is unpriced as a new one is: it is sent whole from
 * then on, and the price it had while held is not shown to this login.
 */
// What a new row billed through Intercompany is saved with below level 3:
// unpriced, as the page adds one (obAddRow; EES rows come from payroll).
const UNPRICED = ['price_per_unit', 'trucking_rate', 'rate'];
const billTo = (book, r) => (book === 'Other Billing' ? r.customer : (r.name || r.customer));
function keepBookRows(book, sent, stored, enrol, below, hiddenRead) {
  const fields = book === 'Other Billing' ? OB_MONEY : EES_MONEY;
  const byId = new Map((Array.isArray(stored) ? stored : []).filter(isObj).map(r => [String(r.id), r]));
  const injected = r => book === 'Other Billing' && /^tso-/.test(String(r.id || ''));
  return sent.map(r => {
    if (!isObj(r)) return r;
    const out = unmarked(r);
    const marked = has(r, HIDDEN);
    const billed = billedIn(enrol, book, r);
    const s = r.id != null ? byId.get(String(r.id)) : null;
    if (below && (marked || billed)) {
      if (injected(r)) { for (const f of OB_OVERRIDES) delete out[f]; return out; }
      // A held row moved onto a customer that is not billed through
      // Intercompany is sent whole from then on: it takes no price set
      // while it was held, and is unpriced as a new one is.
      const movedOut = !!s && !billed && billedIn(enrol, book, s) && lower(billTo(book, s)) !== lower(billTo(book, r));
      for (const f of fields) {
        if (s && !movedOut) { if (has(s, f)) out[f] = s[f]; else delete out[f]; }
        else if (UNPRICED.includes(f)) out[f] = '';
        else delete out[f];
      }
      return out;
    }
    // A row this copy showed (not billed so, unmarked) can be cleared.
    if (marked || (hiddenRead && billed)) {
      for (const f of fields) {
        if (!blank(r[f])) continue;
        if (injected(r) && OB_OVERRIDES.includes(f)) { delete out[f]; continue; }
        if (s && has(s, f) && !blank(s[f])) out[f] = s[f];
      }
    }
    return out;
  });
}

const findByName = (list, name) => (Array.isArray(list) ? list : []).find(x => isObj(x) && x.name === name) || null;
const companyDefault = (co, field) => (co && !blank(co[field]) && Number.isFinite(parseFloat(co[field])) ? parseFloat(co[field]) : null);
const invoiced = r => !!(r.inv_sent || r.inv_status === 'sent' || r.inv_status === 'paid' || r.inv_status === 'overdue');

/**
 * Dust Control Tracking rows (/api/dust-rows PUT), before the payroll guard.
 * Below level 3, a row billed through Intercompany as sent, or one read
 * without its rates (marked): the stored rates stand;
 * for a new row, a row moved onto another customer, a slot whose vehicle
 * changed, or a blank rate with a vehicle and a customer default on a row not
 * yet invoiced, the server sets what the page would (setCompany, setVehicle,
 * materializeCompanyVehicleRates in dust.html): the customer's default, else
 * the equipment's rate, else blank; on a customer change a stored rate that
 * is blank or equals the old customer's default takes the new default, any
 * other stays, except on a held row moved onto a customer not billed so (and
 * that no entry names): sent whole from then on, it is priced as a new row of
 * that customer, never with a rate set while it was held. At level 3, a
 * marked row, or a billed one in a copy read
 * without rates: a blank keeps the stored rate (a row that copy showed can
 * be cleared). Payroll rows (tsd-) are the guard's: their rates are always
 * payroll's.
 */
function keepTrackingRows(sent, storedById, enrol, lists, below, hiddenRead) {
  return sent.map(r => {
    if (!isObj(r)) return r;
    const out = unmarked(r);
    if (/^tsd-/.test(String(r.id || ''))) return out;
    const marked = has(r, HIDDEN);
    const billed = billedIn(enrol, 'Tracking', r);
    const s = r.id != null ? storedById.get(String(r.id)) || null : null;
    if (below && (marked || billed)) {
      const co = findByName(lists.companies, r.company);
      const oldCo = s ? findByName(lists.companies, s.company) : null;
      // A held row moved onto a customer that is not billed through
      // Intercompany is sent whole from then on: it takes no rate set while
      // it was held, and is priced as a new row of that customer.
      const movedOut = !!s && !billed && billedIn(enrol, 'Tracking', s) && (s.company || '') !== (r.company || '');
      [['vehicle1', 'v1_rate'], ['vehicle2', 'v2_rate']].forEach(([vf, rf]) => {
        const coRate = companyDefault(co, rf);
        const eq = blank(r[vf]) ? null : findByName(lists.equipment, r[vf]);
        const eqRate = eq && !blank(eq.vehicle_rate) && Number.isFinite(parseFloat(eq.vehicle_rate)) ? parseFloat(eq.vehicle_rate) : null;
        let v;
        if (!s || movedOut) {
          v = coRate != null ? coRate : (eqRate != null ? eqRate : '');
        } else {
          v = s[rf] == null ? '' : s[rf];
          if ((s.company || '') !== (r.company || '')) {
            const oldRate = companyDefault(oldCo, rf);
            if (blank(v) || (oldRate != null && num(v) === oldRate)) v = coRate != null ? coRate : '';
          }
          if ((s[vf] || '') !== (r[vf] || '')) v = coRate != null ? coRate : (eqRate != null ? eqRate : '');
        }
        if (blank(v) && !blank(r[vf]) && coRate != null && !invoiced(r)) v = coRate;
        out[rf] = v;
      });
      return out;
    }
    // A row this copy showed (not billed so, unmarked) can be cleared.
    if ((marked || (hiddenRead && billed)) && s) {
      for (const f of TRACKING_MONEY) if (blank(r[f]) && !blank(s[f])) out[f] = s[f];
    }
    return out;
  });
}

/**
 * The dust lists (/api/dust-config PUT), merged before the size check.
 * Below level 3, or from a copy read without them: the employee pay rates as
 * stored, whatever is sent. Below level 3 a customer enrolled for Dust in
 * Intercompany (by the name sent or the one stored; each one, when the list
 * is unread), or one marked, keeps its stored default rates (a new one has
 * none until level 3 sets them), and an enrolled one its stored name:
 * renamed, it would read as not enrolled and its rates would be sent. A
 * marked customer at level 3: a blank keeps the stored rate. The company's
 * own records only.
 */
function keepLists(sent, own, enrol, below, hiddenRead) {
  const out = Object.assign({}, sent);
  // A copy read without money: flagged by a current page, or echoing the
  // marked companies an old page keeps as it got them.
  const markedCopy = Array.isArray(sent.companies) && sent.companies.some(c => isObj(c) && has(c, HIDDEN));
  if (below || hiddenRead || markedCopy) {
    out.employee_rates = clone(own.employeeRates) || {};
    // An employee taken off the list in this save takes its rate with it,
    // as the page's own remove does.
    const before = Array.isArray(own.blob && own.blob.employees) ? own.blob.employees.map(String) : [];
    if (Array.isArray(sent.employees)) {
      const now = new Set(sent.employees.map(String));
      for (const name of before) if (!now.has(name)) delete out.employee_rates[name];
    }
    // Level 3 (promoted while such a tab was open): a rate it sends is taken.
    if (!below && isObj(sent.employee_rates)) {
      for (const [name, v] of Object.entries(sent.employee_rates)) if (!blank(v)) out.employee_rates[name] = v;
    }
  }
  if (Array.isArray(sent.companies)) {
    const byId = new Map(own.companies.filter(c => isObj(c) && c.id != null).map(c => [String(c.id), c]));
    out.companies = sent.companies.map(co => {
      if (!isObj(co)) return co;
      const c = unmarked(co);
      const marked = has(co, HIDDEN);
      const s = co.id != null ? byId.get(String(co.id)) : null;
      // Enrolled by the name it is stored under as well as the one sent:
      // renamed, it is still the customer Intercompany bills.
      const storedHeld = !!s && (!enrol.ok || enrol.enrolledName(s.name));
      const enrolled = !enrol.ok || enrol.enrolledName(co.name) || storedHeld;
      if (below && (marked || enrolled)) {
        for (const f of COMPANY_MONEY) c[f] = s && !blank(s[f]) ? num(s[f]) : null;
        // Below level 3 it keeps the name it is stored under: renamed, it
        // would no longer read as enrolled, and its rates would be sent.
        if (storedHeld && s.name != null) c.name = s.name;
      } else if (marked || (hiddenRead && enrolled)) {
        for (const f of COMPANY_MONEY) if (blank(co[f]) && s && !blank(s[f])) c[f] = num(s[f]);
      }
      return c;
    });
  }
  return out;
}

// ── Intercompany entries, priced as the page prices them ────────────────

const KIND = { [IC_SOURCES.DUST_TRACKING]: 'Tracking', [IC_SOURCES.DUST_OTHER_BILLING]: 'Other Billing', [IC_SOURCES.DUST_EES_OTHER]: 'EES Other' };

// The fields of an entry that are the server's below level 3: its money and
// what it was priced on.
const PRICED = {
  'Tracking': ['v1_rate', 'v1_total', 'v2_rate', 'v2_total', 'ub_total', 'total', 'total_hours', 'gallons_ub',
    'actual_start', 'actual_end', 'vehicle1', 'vehicle2', 'company_name', 'company_id'],
  'Other Billing': ['price_per_unit', 'material_total', 'gallons_bags', 'trucking_hrs', 'trucking_rate', 'trucking_total', 'total',
    'company_name', 'company_id'],
  'EES Other': ['rate', 'total_hours', 'total', 'company_name', 'company_id'],
};

// Whether a stored entry was priced on the stored row as it stands.
function pricedOnMatch(kind, e, row) {
  const co = kind === 'Tracking' ? row.company : kind === 'Other Billing' ? row.customer : (row.name || row.customer);
  if (lower(e.company_name) !== lower(co)) return false;
  if (kind === 'Tracking') {
    return sameNum(e.v1_rate, row.v1_rate) && sameNum(e.v2_rate, row.v2_rate) && sameNum(e.gallons_ub, row.gallons_ub)
      && String(e.actual_start || '') === String(row.start_time || '') && String(e.actual_end || '') === String(row.end_time || '')
      && String(e.vehicle1 || '') === String(row.vehicle1 || '') && String(e.vehicle2 || '') === String(row.vehicle2 || '');
  }
  if (kind === 'Other Billing') {
    return sameNum(e.price_per_unit, row.price_per_unit) && sameNum(e.gallons_bags, row.gallons_bags)
      && sameNum(e.trucking_hrs, row.trucking_hrs) && sameNum(e.trucking_rate, row.trucking_rate);
  }
  return num(e.rate) === num(row.rate) && num(e.total_hours) === num(row.actual_hours)
    && String(e.billing || '') === String(row.billing || '');
}

/**
 * One entry's money and priced-on fields from its row, field by field as
 * dust.html's three reconcilers build them (_reconcileDustBilling,
 * _reconcileObBilling, _reconcileEesBilling). `prev` is the entry as stored
 * (keepUb reads it). ctx: { ubRateFor(row), icCompany(name) }.
 * { void: true } where the page voids the entry, else { fields }.
 */
function priceIcEntry(kind, row, prev, ctx) {
  const ic = ctx.icCompany(kind === 'Tracking' ? row.company : kind === 'Other Billing' ? row.customer : (row.name || row.customer));
  const coFields = ic ? { company_id: ic.id, company_name: ic.name } : {};
  if (kind === 'Tracking') {
    const t = rowTotals(row, ctx.ubRateFor);
    const sameCo = !!prev && lower(prev.company_name) === lower(row.company);
    const keepUb = sameCo && t.gallons > 0 && !(ctx.ubRateFor(row) > 0) && num(prev.ub_total) > 0;
    if (!keepUb && !(t.invTotal > 0)) return { void: true };
    const fields = Object.assign({}, coFields, {
      actual_start: row.start_time, actual_end: row.end_time,
      total_hours: t.hours, total: t.invTotal,
      vehicle1: row.vehicle1, v1_rate: row.v1_rate, v1_total: t.v1Total,
      vehicle2: row.vehicle2, v2_rate: row.v2_rate, v2_total: t.v2Total,
      gallons_ub: row.gallons_ub, ub_total: t.ubTotal,
    });
    if (keepUb) {
      fields.gallons_ub = prev.gallons_ub;
      fields.ub_total = prev.ub_total;
      fields.total = round2(t.vehTotal + num(prev.ub_total));
    }
    return { fields };
  }
  if (kind === 'Other Billing') {
    const t = obRowTotals(row);
    if (!(t.invTotal > 0)) return { void: true };
    return { fields: Object.assign({}, coFields, {
      total: t.invTotal,
      gallons_bags: row.gallons_bags, price_per_unit: row.price_per_unit, material_total: t.matTotal,
      trucking_hrs: row.trucking_hrs, trucking_rate: row.trucking_rate, trucking_total: t.trkTotal,
    }) };
  }
  const t = eesRowTotals(row);
  if (!(t.hours > 0)) return { void: true };
  return { fields: Object.assign({}, coFields, {
    total_hours: t.hours, rate: num(row.rate), total: eesIsBillable(row) ? t.invTotal : 0,
  }) };
}

/**
 * What the pricing reads, for the company: the dust rows, Other Billing and
 * EES rows the entries name, the customers' UB rates, the Intercompany
 * companies, and the entries an Intercompany user removed. Throws when any
 * of it cannot be read (the caller answers 503).
 */
async function readPricing(sql, companyCode, entries, enrol) {
  const want = { 'Tracking': new Set(), 'Other Billing': new Set(), 'EES Other': new Set() };
  for (const e of entries) if (isObj(e) && KIND[e.source] && e.source_id != null) want[KIND[e.source]].add(String(e.source_id));
  const trackIds = [...want.Tracking];
  const [trackRows, books, removedRows, tombs, lists] = await Promise.all([
    trackIds.length ? sql`SELECT * FROM dust_control_entries WHERE company_code = ${companyCode} AND id = ANY(${trackIds})` : [],
    sql`SELECT key, value FROM app_data WHERE key = ANY(${[`${companyCode}:${OB_KEY}`, `${companyCode}:${EES_KEY}`]})`,
    sql`SELECT value FROM app_data WHERE key = ${`${companyCode}:${IC_REMOVED}`}`,
    // An Intercompany delete recorded as a tombstone (none writes one yet).
    // Unread, none is taken: a removal is then put back, never lost.
    Promise.resolve(sql`SELECT record_id FROM record_tombstones WHERE company_code = ${companyCode} AND kind = 'ic_billing'`)
      .catch(err => { console.error('[dust-money] ic_billing tombstones unread:', err.message); return []; }),
    readOwnLists(sql, companyCode),
  ]);
  const book = k => { const r = books.find(x => x.key === `${companyCode}:${k}`); return r && Array.isArray(r.value) ? r.value : []; };
  const rows = {
    'Tracking': new Map(trackRows.map(r => [String(r.id), trackingRow(r)])),
    'Other Billing': new Map(book(OB_KEY).filter(isObj).map(r => [String(r.id), r])),
    'EES Other': new Map(book(EES_KEY).filter(isObj).map(r => [String(r.id), r])),
  };
  const removedList = removedRows.length && Array.isArray(removedRows[0].value) ? removedRows[0].value : [];
  const removed = new Set(removedList.filter(isObj).map(t => `${t.source || ''}|${t.source_id}`));
  const tombstoned = new Set(tombs.map(t => String(t.record_id)));
  const ubByName = new Map();
  for (const c of lists.companies) {
    if (isObj(c) && c.name != null && !blank(c.ub_rate) && Number.isFinite(parseFloat(c.ub_rate)) && !ubByName.has(String(c.name))) {
      ubByName.set(String(c.name), parseFloat(c.ub_rate));
    }
  }
  const icByName = new Map();
  for (const c of enrol.companies) {
    if (isObj(c) && Array.isArray(c.divisions) && c.divisions.includes('dust')) icByName.set(lower(c.name), c);
  }
  return {
    rows,
    removedFor: e => removed.has(`${e.source || ''}|${e.source_id}`) || tombstoned.has(String(e.id)) || tombstoned.has(`${e.source}|${e.source_id}`),
    ctx: {
      ubRateFor: row => (ubByName.has(String((row && row.company) || '')) ? ubByName.get(String(row.company)) : lists.ubRate),
      icCompany: name => icByName.get(lower(name)) || null,
    },
  };
}

// A dust_control_entries row as the page holds it (dust-rows.js dbToRow).
function trackingRow(r) {
  const d = v => (!v ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  return {
    id: r.id, date: d(r.date), start_time: r.start_time || '', end_time: r.end_time || '',
    company: r.company || '', company_man: r.company_man || '', location: r.location || '', state: r.state || '',
    vehicle1: r.vehicle1 || '', v1_unit: r.v1_unit || '', v1_rate: r.v1_rate != null ? String(r.v1_rate) : '',
    vehicle2: r.vehicle2 || '', v2_unit: r.v2_unit || '', v2_rate: r.v2_rate != null ? String(r.v2_rate) : '',
    gallons_ub: r.gallons_ub != null ? String(r.gallons_ub) : '',
    inv_number: r.inv_number || '', inv_status: r.inv_status || '',
  };
}

const pick = (o, fields) => { const out = {}; for (const f of fields) if (has(o, f)) out[f] = o[f]; return out; };

/**
 * The Intercompany billing list saved whole (/api/data PUT) by a login with
 * dust access. Below level 3, each dust entry:
 *   1. an existing one keeps its money and priced-on fields byte for byte
 *      while the stored row still reads as it was priced (or no longer
 *      exists, or is no longer billed to an enrolled customer); otherwise
 *      they are repriced from the stored row (dropped where the page voids);
 *   2. a new one is priced from the stored row, and left out of this save
 *      while its row is not stored or prices to nothing (the page sends it
 *      again on its next sync);
 * At every level of dust access:
 *   3. one left out of the save is removed only when Intercompany removed
 *      it (the removed list, or an `ic_billing` tombstone), its row is gone,
 *      its row prices to nothing by the page's rule, or the save carries
 *      another entry for its row or, for a manual Tracking entry, for the
 *      same job (Intercompany's own dedup); otherwise it is put back as
 *      stored.
 * Every other field as sent. { value } or { same: true } (nothing to write)
 * or { status: 503 }.
 */
// An entry built from a copy read without money (a tab open below level 3
// whose login was then promoted): a rate it copies from its row sent blank
// where the stored row has one. Its money is the server's at any level.
const RATE_OF = { Tracking: ['v1_rate', 'v2_rate'], 'Other Billing': ['price_per_unit', 'trucking_rate'], 'EES Other': ['rate'] };
function builtWithoutMoney(kind, e, row) {
  return !!row && RATE_OF[kind].some(f => blank(e[f]) && !blank(row[f]) && Number(row[f]) !== 0);
}

// A manual Tracking entry (not payroll's tsd-), and the job it bills as
// intercompany.html's loadBillingEntries keys it.
const manualDust = e => isObj(e) && e.source === IC_SOURCES.DUST_TRACKING && !blank(e.source_id) && !/^tsd-/.test(String(e.source_id));
const jobKey = e => `${e.actual_date}|${lower(e.company_name)}|${lower(e.location)}|${lower(e.vehicle1)}`;

async function guardIcBilling(sql, payload, sent, stored) {
  if (!Array.isArray(sent)) return { value: sent };
  const storedList = Array.isArray(stored) ? stored : [];
  const below = !seesDustMoney(payload);
  const dustIn = list => list.filter(e => isObj(e) && isDustSource(e.source));
  if (!dustIn(sent).length && !dustIn(storedList).length) return { value: sent };
  let p;
  try {
    const enrol = await readEnrolment(sql, payload.companyCode);
    if (!enrol.ok) throw new Error('intercompany lists unread');
    p = await readPricing(sql, payload.companyCode, [...dustIn(sent), ...dustIn(storedList)], enrol);
  } catch (err) {
    console.error('[dust-money] IC billing guard could not read:', err.message);
    return { status: 503 };
  }
  const storedById = new Map(storedList.filter(isObj).map(e => [String(e.id), e]));
  const sentIds = new Set(sent.filter(isObj).map(e => String(e.id)));
  const out = [];
  let repriced = 0, held = 0, putBack = 0;
  for (const e of sent) {
    if (!isObj(e) || !isDustSource(e.source)) { out.push(e); continue; }
    const kind = KIND[e.source];
    const row = e.source_id != null ? p.rows[kind].get(String(e.source_id)) || null : null;
    if (!below && !builtWithoutMoney(kind, e, row)) { out.push(e); continue; }
    const s = storedById.get(String(e.id)) || null;
    // Sent as stored: left as stored, its stamps with it (a page saving the
    // list for another entry). A stale one is repriced on its row's save or
    // the dust page's next sync.
    if (s && sameBare(e, s)) { out.push(s); continue; }
    if (s) {
      const enrolled = row && p.ctx.icCompany(kind === 'Tracking' ? row.company : kind === 'Other Billing' ? row.customer : (row.name || row.customer));
      if (!row || !enrolled || pricedOnMatch(kind, s, row)) {
        const kept = Object.assign({}, e);
        for (const f of PRICED[kind]) { if (has(s, f)) kept[f] = s[f]; else delete kept[f]; }
        out.push(kept);
        continue;
      }
      const priced = priceIcEntry(kind, row, s, p.ctx);
      repriced++;
      if (priced.void) continue;
      out.push(Object.assign({}, e, priced.fields));
      continue;
    }
    if (!row) { held++; continue; }
    const priced = priceIcEntry(kind, row, null, p.ctx);
    if (priced.void) { held++; continue; }
    out.push(Object.assign({}, e, priced.fields));
  }
  for (let i = 0; i < storedList.length; i++) {
    const s = storedList[i];
    if (!isObj(s) || !isDustSource(s.source) || sentIds.has(String(s.id))) continue;
    if (p.removedFor(s)) continue;
    const kind = KIND[s.source];
    const row = s.source_id != null ? p.rows[kind].get(String(s.source_id)) || null : null;
    if (!row) continue;
    if (priceIcEntry(kind, row, s, p.ctx).void) continue;
    // Another entry for the same row is in the save (Intercompany's own
    // dedup by source): that one stands.
    if (out.some(e => isObj(e) && e.source === s.source && String(e.source_id) === String(s.source_id))) continue;
    // Another entry for the same job is (Intercompany's dedup of manual
    // Tracking entries by date, customer, pad and truck; loadBillingEntries
    // in intercompany.html): that one stands too.
    if (manualDust(s) && out.some(e => manualDust(e) && e !== s && jobKey(e) === jobKey(s))) continue;
    out.splice(Math.min(i, out.length), 0, s);
    putBack++;
  }
  if (repriced || held || putBack) {
    console.warn(`[dust-money] ${payload.companyCode}: IC billing save by ${payload.username || payload.userId} — `
      + `${repriced} dust entr${repriced === 1 ? 'y' : 'ies'} repriced, ${held} new held back, ${putBack} put back`);
  }
  if (same(bareIc(out), bareIc(storedList))) return { same: true };
  return { value: out };
}

/**
 * After a row save below level 3 (or from a copy read without money): each
 * dust entry of the rows saved whose stored row no longer reads as it was
 * priced is repriced (dropped where the page voids it), on the list's
 * updated_at, three tries, then logged (the page's next sync puts it right
 * through guardIcBilling). Never throws.
 */
async function repriceIcEntries(sql, companyCode, kind, rowIds) {
  const ids = new Set((rowIds || []).filter(x => x != null && x !== '').map(String));
  if (!ids.size) return { tries: 0, changed: 0 };
  const source = Object.keys(KIND).find(s => KIND[s] === kind);
  const scoped = `${companyCode}:${IC_BILLING}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const cur = await sql`SELECT value, updated_at::text AS ts FROM app_data WHERE key = ${scoped}`;
      if (!cur.length || !Array.isArray(cur[0].value)) return { tries: attempt, changed: 0 };
      const list = cur[0].value;
      const mine = list.filter(e => isObj(e) && e.source === source && ids.has(String(e.source_id)));
      if (!mine.length) return { tries: attempt, changed: 0 };
      const enrol = await readEnrolment(sql, companyCode);
      if (!enrol.ok) throw new Error('intercompany lists unread');
      const p = await readPricing(sql, companyCode, mine, enrol);
      let changed = 0;
      const next = [];
      for (const e of list) {
        if (!(isObj(e) && e.source === source && ids.has(String(e.source_id)))) { next.push(e); continue; }
        const row = p.rows[kind].get(String(e.source_id));
        const enrolled = row && p.ctx.icCompany(kind === 'Tracking' ? row.company : kind === 'Other Billing' ? row.customer : (row.name || row.customer));
        if (!row || !enrolled || pricedOnMatch(kind, e, row)) { next.push(e); continue; }
        const priced = priceIcEntry(kind, row, e, p.ctx);
        changed++;
        if (!priced.void) next.push(Object.assign({}, e, priced.fields));
      }
      if (!changed) return { tries: attempt, changed: 0 };
      const wrote = await sql`
        UPDATE app_data SET value = ${JSON.stringify(next)}::jsonb, updated_at = NOW()
        WHERE key = ${scoped} AND updated_at = ${cur[0].ts}::timestamptz
        RETURNING key
      `;
      if (!wrote.length) continue;
      try {
        const { syncForKey } = require('./sync-normalized');
        await syncForKey(sql, companyCode, IC_BILLING, next);
      } catch (err) { console.error('[dust-money] IC mirror after reprice:', err.message); }
      return { tries: attempt, changed };
    } catch (err) {
      console.error('[dust-money] IC reprice failed:', err.message);
      return { tries: attempt, changed: 0, error: err.message };
    }
  }
  console.warn(`[dust-money] ${companyCode}: IC reprice of ${kind} rows lost three rounds; the page's next sync reprices them`);
  return { tries: 3, changed: 0, lost: true };
}

/**
 * /api/data PUT of a dust money key or of the Intercompany billing list,
 * after the base check and before the write: null where nothing applies,
 * { value, stamp, kept } to write (`kept`: it differs from what was sent,
 * so it holds what is stored, and is written only on the stored value's
 * stamp, its updated_at as text, null where none is stored), { same: true,
 * updatedAt } (nothing to write), or { status, body } to answer: 409 for
 * the billing list replaced by something that is not a list. Reads what is
 * stored itself, failing closed.
 */
async function keepOnSave(sql, payload, key, value, body) {
  const ic = key === IC_BILLING;
  if (!isMoneyKey(key) && !ic) return null;
  if (key === LISTS_KEY) return null;   // refused below level 3 (refusesData); as sent at level 3
  if (ic && !hasDivisionAccess(payload, 'dust')) return null;
  // The billing list replaced by something that is not a list (null, an
  // object) would take every division's entries with it: refused below.
  if (!Array.isArray(value) && !ic) return null;
  const below = !seesDustMoney(payload);
  const hiddenRead = !!(body && body.moneyHidden === true);
  const scoped = `${payload.companyCode}:${key}`;
  const marked = Array.isArray(value) && value.some(r => isObj(r) && has(r, HIDDEN));
  if (!ic && !below && !hiddenRead && !marked) return null;
  const refuse = what => {
    console.error(`[dust-money] ${scoped}: ${what}; refused, nothing written`);
    return { status: 503, body: { error: 'Try again', detail: 'This save could not be checked against what is stored, so it was not saved. Try again in a moment.' } };
  };
  // `stamp`: the stored value's updated_at as text, which the write is made
  // on (api/data/[key].js), so a save landing in between is merged, never
  // written over.
  let stored, updatedAt, stamp;
  try {
    const rows = await sql`SELECT value, updated_at, updated_at::text AS stamp FROM app_data WHERE key = ${scoped}`;
    stored = rows.length ? rows[0].value : null;
    updatedAt = rows.length && rows[0].updated_at ? new Date(rows[0].updated_at).toISOString() : null;
    stamp = rows.length ? rows[0].stamp : null;
  } catch (err) { return refuse('stored value unread: ' + err.message); }
  if (!Array.isArray(value)) {
    if (!Array.isArray(stored) || !stored.length) return null;
    console.warn(`[dust-money] ${scoped}: a save of something that is not a list refused; ${stored.length} entries stored`);
    return { status: 409, body: { error: 'Refusing to wipe data', detail: `Cannot replace ${stored.length} items in "${key}" with something that is not a list.` } };
  }
  if (stored != null && !Array.isArray(stored)) return refuse('stored value is not a list');
  try {
    if (ic) {
      // A dust entry naming a row's old id from a page that has not read the
      // row's new one yet (another company's row holds the old id): pointed
      // at the id the row is stored under (lib/dust-row-ids.js).
      const { mapIcSourceIds } = require('./dust-row-ids');
      const pointed = await mapIcSourceIds(sql, payload.companyCode, value, stored);
      const g = await guardIcBilling(sql, payload, pointed, stored);
      if (g.status) return refuse('IC billing guard could not read');
      if (g.same) return { same: true, updatedAt };
      return { value: g.value, stamp, kept: !same(g.value, value) };
    }
    if (key === PC_KEY) {
      let rates = {};
      if (below || hiddenRead || marked) rates = (await readOwnLists(sql, payload.companyCode)).employeeRates;
      const out = keepPcRows(value, stored, rates, below, hiddenRead);
      return { value: out, stamp, kept: !same(out, value) };
    }
    const enrol = await readEnrolment(sql, payload.companyCode);
    const rows = keepBookRows(BOOK[key], value, stored, enrol, below, hiddenRead);
    // Once written: the Intercompany entries of the rows saved, repriced
    // where the rows no longer read as they were priced.
    const ids = rows.filter(isObj).map(r => r.id);
    return { value: rows, stamp, kept: !same(rows, value), reprice: () => repriceIcEntries(sql, payload.companyCode, BOOK[key], ids) };
  } catch (err) { return refuse(err.message); }
}

module.exports = {
  HIDDEN,
  NOT_SHOWN,
  PC_KEY, OB_KEY, EES_KEY, LISTS_KEY, SETTINGS_KEY, ROWS_BLOB, IC_BILLING,
  TRACKING_MONEY, OB_MONEY, EES_MONEY, PC_MONEY, COMPANY_MONEY,
  seesDustMoney,
  noStore,
  isMoneyKey,
  readEnrolment,
  readOwnLists,
  dataForCaller,
  batchHide,
  batchRefused,
  trackingForCaller,
  configForCaller,
  auditForCaller,
  readAuditCustomers,
  refusesData,
  keepPcRows,
  keepBookRows,
  keepTrackingRows,
  keepLists,
  keepOnSave,
  pricedOnMatch,
  priceIcEntry,
  guardIcBilling,
  repriceIcEntries,
  // for the row endpoints
  billedIn,
};
