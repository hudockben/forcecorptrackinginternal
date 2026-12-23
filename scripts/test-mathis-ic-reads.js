#!/usr/bin/env node
'use strict';
/**
 * Mathis's intercompany reads follow the owner's decision 9: intercompany
 * money (rates, amounts, totals, invoices) is level 3 and admin only.
 *
 *   intercompany_billing   Intercompany, and now Trucking and Dust Control
 *                          (whose pages read the list whole: readVia), at
 *                          every level; below level 3 without money or
 *                          status. A level 3 in Trucking or Dust Control sees
 *                          its own division's entries' figures, never the
 *                          intercompany amount, which is Intercompany's
 *                          level 3 (payIn). Paving and sales never.
 *   icDigest               every money figure null below Intercompany level 3,
 *                          the rates not read.
 *   dust_billing,          below Dust Control level 3, a line billed to a
 *   dustDigest             company enrolled for Dust Control on the
 *                          Intercompany page (or sent there, by its entry)
 *                          has no rates, totals or invoice figures, and says
 *                          which company it is billed to.
 *   readBlob               the three lists Trucking and Dust Control send
 *                          into are read under a grant in either; the rates
 *                          stay Intercompany's.
 *   the executive rollup   carries the held notes up.
 *   checkDataset           refuses a malformed readVia, payIn or limits line.
 *
 * Run: node scripts/test-mathis-ic-reads.js
 *
 * No database: each read goes through the real engine, datasets and digests
 * against a stubbed `sql` that records every query (test-mathis-data-
 * divisions.js's pattern). Every name and figure is invented.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const engine  = require('../api/lib/mathis-data/engine');
const mod     = require('../api/lib/mathis-data/divisions');
const ctx     = require('../api/lib/mathis-context');
const digests = require('../api/lib/mathis-digests');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.005;
const J = v => JSON.stringify(v);

const CODE = 'TESTCO';
const registry = new Map(mod.datasets.map(d => [d.key, engine.checkDataset(d)]));
const IC = registry.get('intercompany_billing');

// ── Stub database ──────────────────────────────────────────────────────────

function makeSql(db = {}) {
  const calls = [];
  const fail = db.fail || new Set();
  const route = (text, values) => {
    const boom = what => { if (fail.has(what)) throw new Error(`stub: ${what} failed`); };
    if (/FROM app_data/.test(text)) {
      const key = String(values[0]);
      if (!key.startsWith(`${CODE}:`)) return [];
      const bare = key.slice(CODE.length + 1);
      if (db.failBlobs && db.failBlobs.has(bare)) throw new Error(`stub: blob ${bare} failed`);
      const blobs = db.blobs || {};
      return Object.prototype.hasOwnProperty.call(blobs, bare) ? [{ value: blobs[bare] }] : [];
    }
    if (/FROM dust_control_entries/.test(text)) { boom('dustRows'); return (db.dustRows || []).map(r => ({ ...r })); }
    if (/FROM dust_companies/.test(text)) { boom('dustCompanies'); return db.dustCompanies || []; }
    if (/FROM dust_settings/.test(text)) { boom('dustSettings'); return db.dustUbRate === undefined ? [] : [{ v: db.dustUbRate }]; }
    throw new Error(`stub: no route for ${text.slice(0, 80)}`);
  };
  const sql = (strings, ...values) => {
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    calls.push({ text, values });
    return new Promise((resolve, reject) => { try { resolve(route(text, values)); } catch (err) { reject(err); } });
  };
  sql.calls = calls;
  return sql;
}
/** Which app_data keys and tables a stub was asked for. */
const readsOf = sql => sql.calls.map(c => (/FROM app_data/.test(c.text) ? String(c.values[0]).slice(CODE.length + 1)
  : (c.text.match(/FROM (\w+)/) || [])[1]));

const user = (divisionRoles, extra = {}) => ({
  userId: 7, username: 'test_login', companyCode: CODE, role: 'level1',
  divisionRoles, allowedDivisions: Object.keys(divisionRoles || {}), isPlatformAdmin: false, ...extra,
});

async function quiet(fn) {
  const keep = { error: console.error, warn: console.warn };
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = keep.error; console.warn = keep.warn; }
}
async function run(authz, db, input) {
  const sql = makeSql(db);
  const r = await quiet(() => engine.runQuery({ sql, companyCode: CODE, authz }, registry, input));
  return { ...r, sql };
}
async function digest(fn, authz, db) {
  const sql = makeSql(db);
  const d = await quiet(() => fn({ sql, companyCode: CODE, authz }));
  return { d, sql };
}
const catalogue = authz => engine.describeFor(registry, authz);
const icEntry = authz => catalogue(authz).find(d => d.key === 'intercompany_billing');
const fieldsOffered = authz => { const e = icEntry(authz); return e ? e.fields.map(f => f.split(' ')[0]) : []; };

const isoDaysAgo = n => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const Y = String(new Date().getFullYear());
// The intercompany digest covers the office's calendar year (Eastern), so the
// entries it must count are dated in that year, not in a fixed one: a fixed
// year stopped counting them once the calendar turned over.
const OY = require('../api/lib/report-schedule-time').localDate(new Date(), require('../api/lib/report-schedule-time').DEFAULT_TZ).slice(0, 4);
const icDay = d => `${OY}-01-${String(d).padStart(2, '0')}`;

// ── Fixtures (invented) ────────────────────────────────────────────────────

const IC_ENTRIES = () => [
  // Trucking, 10 h: at the saved $100 an hour, 1000.
  { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Test Company One', customer: 'Test Customer One',
    actual_date: icDay(2), total_hours: 10, total: 1500, haul_fee: 150, driver: 'Test Driver One' },
  // Dust Tracking, invoiced 40 days ago and unpaid: 400 + 50 gal × $2 = 500.
  { id: 'i2', source: 'dust', source_id: 'dc-1', company_name: 'Test Company Two', customer: 'Test Customer Two',
    actual_date: icDay(3), total_hours: 4, total: 900, v1_total: 400, v2_total: 0, gallons_ub: 50,
    driver: 'Test Driver Two', invoice_sent_date: isoDaysAgo(40) },
  // Dust Other Billing, flat: its total is the amount. Test Company Two is
  // billed more than Test Company One in all (2760 to 1000).
  { id: 'i3', source: 'dust-other-billing', source_id: 'ob-1', company_name: 'Test Company Two', actual_date: icDay(4), total: 2100 },
  // Trucking with no hours: nothing to bill.
  { id: 'i4', source: 'trucking', source_id: 'tr-2', company_name: 'Test Company One', actual_date: icDay(5), total_hours: 0 },
  // Dust Other Billing with a zero total: nothing to bill.
  { id: 'i5', source: 'dust-other-billing', source_id: 'ob-2', company_name: 'Test Company Two', actual_date: icDay(6), total: 0 },
  // Dust Tracking, not sent, its only charge UB gallons: 30 × $2 = 60.
  { id: 'i6', source: 'dust', source_id: 'dc-2', company_name: 'Test Company Two', actual_date: icDay(7), total_hours: 2,
    v1_total: 0, v2_total: 0, gallons_ub: 30, total: 300 },
  // Dust Tracking, not sent, vehicle totals and no UB: 100.
  { id: 'i7', source: 'dust', source_id: 'dc-3', company_name: 'Test Company Two', actual_date: icDay(8), total_hours: 1,
    v1_total: 100, v2_total: 0, gallons_ub: 0, total: 100 },
];
const IC_DB = () => ({
  blobs: { fct_intercompany_billing_entries: IC_ENTRIES(), fct_intercompany_rates: { truck: 100 } },
  dustUbRate: 2,
  dustCompanies: [],
});

const DUST_TRACK = () => [
  // 2 h × $100 + 100 gal × $2 = 400. Enrolled by name ("test company one ").
  { id: 't1', date: `${Y}-01-05`, start_time: '08:00', end_time: '10:00', company: 'test company one ', location: 'Pad 1', state: 'PA',
    v1_rate: 100, gallons_ub: 100, inv_number: 'INV-100', inv_sent: `${Y}-01-06`, inv_received: null },
  // 2 h × $100 = 200. Not enrolled.
  { id: 't2', date: `${Y}-01-06`, start_time: '08:00', end_time: '10:00', company: 'Test Customer Two', location: 'Pad 2', state: 'PA',
    v1_rate: 100, gallons_ub: 0, inv_number: 'INV-200' },
  // 1 h × $100 = 100. Not enrolled by name; a live entry names it (source_id t3).
  { id: 't3', date: `${Y}-01-07`, start_time: '08:00', end_time: '09:00', company: 'Test Customer Three', location: 'Pad 3', state: 'PA',
    v1_rate: 100, gallons_ub: 0, inv_number: 'INV-300' },
];
const DUST_OB = () => [
  // 10 × $5 = 50. Enrolled by name.
  { id: 'o1', date: `${Y}-01-08`, customer: 'Test Company One', material: 'Calcium', gallons_bags: 10, mu: 'bags', price_per_unit: 5, inv_number: 'OB-1' },
  // 20 × $5 = 100. A dust-other-billing entry names it.
  { id: 'o2', date: `${Y}-01-09`, customer: 'Test Customer Four', material: 'Calcium', gallons_bags: 20, mu: 'bags', price_per_unit: 5, inv_number: 'OB-2' },
];
const DUST_EES = () => [
  // 2 h × $50 = 100. Enrolled by its name (EES matches name, then customer).
  { id: 'e1', actual_date: `${Y}-01-10`, name: 'Test Company One', customer: 'Test Customer Five', billing: 'Billable', actual_hours: 2, rate: 50 },
];
const ENROLLED = [{ name: 'Test Company One', divisions: ['dust'] }, { name: 'Test Company Two', divisions: ['trucking'] }];
const SENT = [
  { id: 's1', source: 'dust', source_id: 't3', company_name: 'Test Company One', actual_date: `${Y}-01-07` },
  { id: 's2', source: 'dust-other-billing', source_id: 'o2', company_name: 'Test Company One', actual_date: `${Y}-01-09`, total: 100 },
];
const DUST_DB = (over = {}) => ({
  dustRows: DUST_TRACK(),
  dustCompanies: [],
  dustUbRate: 2,
  blobs: {
    dust_other_billing_rows: DUST_OB(), dust_ees_other_rows: DUST_EES(),
    fct_intercompany_companies: ENROLLED.map(c => ({ ...c })), fct_intercompany_billing_entries: SENT.map(e => ({ ...e })),
    ...over,
  },
});

// Every money and invoice field of a dust line held below level 3 on a line
// billed through Intercompany, pinned here one by one (and whether it is
// priced at all, which says whether there is any money).
const DUST_MONEY = ['vehicle_1_rate', 'vehicle_2_rate', 'ub_rate', 'price_per_unit', 'trucking_rate', 'hourly_rate',
  'vehicle_total', 'ub_total', 'material_total', 'trucking_total', 'invoice_total',
  'invoice_number', 'invoice_sent', 'payment_received', 'invoice_status', 'unpriced'];
const SHOWN = ['driver', 'ub_gallons', 'haul_fee', 'customer_total', 'ic_status', 'invoice_sent', 'payment_received', 'aged'];

(async () => {
  // ── T7: the engine's checks ─────────────────────────────────────────────
  console.log('\nT7. checkDataset refuses a malformed readVia, payIn or limits line');
  {
    const base = () => ({
      key: 'probe', label: 'Probe', about: 'a probe', divisions: ['intercompany'], minTier: 'basic',
      tierIn: () => 'basic', needWords: 'level 3', load: async () => ({ rows: [] }),
      fields: { date: { type: 'date' }, division: { type: 'text' }, amount: { type: 'money' } },
    });
    const throws = (label, ds, re) => {
      let msg = null;
      try { engine.checkDataset(ds); } catch (err) { msg = err.message; }
      assert(label, msg && (!re || re.test(msg)), msg || 'did not throw');
    };
    throws('a readVia with no tierIn of its own', Object.assign(base(), { readVia: ['trucking'], tierIn: undefined }), /tierIn/);
    throws('a readVia naming its home division', Object.assign(base(), { readVia: ['intercompany', 'trucking'] }), /home/);
    throws('a readVia naming an unknown division', Object.assign(base(), { readVia: ['trucking', 'moon'] }), /known/);
    throws('an empty readVia', Object.assign(base(), { readVia: [] }), /known/);
    const bad = base(); bad.fields.amount.payIn = 'moon';
    throws('a payIn naming an unknown division', bad, /payIn/);
    throws('a limits line that is neither text nor { text, payIn|payOut }', Object.assign(base(), { limits: [{ text: 'x' }] }), /limits/);
    throws('  nor one with both gates', Object.assign(base(), { limits: [{ text: 'x', payIn: 'dust', payOut: 'dust' }] }), /limits/);
    throws('  nor one gated on an unknown division', Object.assign(base(), { limits: [{ text: 'x', payIn: 'moon' }] }), /limits/);
    let ok = true;
    try { engine.checkDataset(Object.assign(base(), { readVia: ['trucking', 'dust'], limits: ['plain', { text: 'y', payOut: 'intercompany' }] })); }
    catch (err) { ok = err.message; }
    assert('a well-formed readVia with gated limits passes', ok === true, ok);
    // The engine holds a readVia dataset to those who hold its divisions,
    // whatever its own tierIn says (a tierIn that answers 'full' to anyone).
    const loose = engine.checkDataset(Object.assign(base(), { readVia: ['trucking'], tierIn: () => 'full' }));
    assert('a readVia dataset whose tierIn lets anyone in reaches nobody who holds none of its divisions',
      engine.reachOf(loose, user({ paving: 'level3' })).size === 0 && engine.reachOf(loose, user({ turf: 'level1' }, { role: 'admin' })).size === 0
        && engine.reachOf(loose, user({ trucking: 'level1' })).get('intercompany') === 'full', J([...engine.reachOf(loose, user({ paving: 'level3' }))]));
  }

  // ── T4: readBlob ────────────────────────────────────────────────────────
  console.log('\nT4. readBlob: the three lists to the divisions that send to them, the rates to Intercompany');
  {
    const db = { blobs: { fct_intercompany_billing_entries: [], fct_intercompany_companies: [], fct_intercompany_rates: { truck: 100 } } };
    const read = async (authz, key) => (await quiet(() => ctx.readBlob({ sql: makeSql(db), companyCode: CODE, authz }, key))).status;
    for (const [name, a] of [['Trucking level 1 only', user({ trucking: 'level1' })], ['Dust Control level 2 only', user({ dust: 'level2' })]]) {
      assert(`${name}: the billing list reads`, await read(a, 'fct_intercompany_billing_entries') === 'ok');
      assert(`${name}: the company list reads`, await read(a, 'fct_intercompany_companies') === 'ok');
      assert(`${name}: the rates are refused`, await read(a, 'fct_intercompany_rates') === 'denied');
    }
    for (const [name, a] of [['Paving level 3 only', user({ paving: 'level3' })], ['{ trucking: sales }', user({ trucking: 'sales' })],
      ['{ dust: sales }', user({ dust: 'sales' })], ['role admin, no sending division', user({ turf: 'level1' }, { role: 'admin' })]]) {
      assert(`${name}: the billing list is refused`, await read(a, 'fct_intercompany_billing_entries') === 'denied');
      assert(`${name}: the company list is refused`, await read(a, 'fct_intercompany_companies') === 'denied');
    }
    assert('Intercompany level 1: the rates still read', await read(user({ intercompany: 'level1' }), 'fct_intercompany_rates') === 'ok');
    assert('a platform admin reads all three', await read(user({}, { isPlatformAdmin: true }), 'fct_intercompany_billing_entries') === 'ok'
      && await read(user({}, { isPlatformAdmin: true }), 'fct_intercompany_rates') === 'ok');
  }

  // ── T1: Intercompany level 1 and 2 ──────────────────────────────────────
  console.log('\nT1. Intercompany level 2: no money, no status');
  const ic2 = user({ intercompany: 'level2' });
  {
    const sum = await run(ic2, IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'customer_total' }] });
    assert('a sum of customer_total gives no figure', !sum.digest && sum.error, J(sum.digest && sum.digest.totals));
    assert('  and says why, in level names', /level 3 or admin in Intercompany or in the division the entry came from/.test(sum.error || '')
      && /level 2 in Intercompany/.test(sum.error || ''), sum.error);
    for (const cols of [['date', 'haul_fee'], ['date', 'invoice_sent'], ['date', 'ic_status']]) {
      const l = await run(ic2, IC_DB(), { dataset: 'intercompany_billing', columns: cols });
      assert(`a list of ${cols[1]} gives no figure`, !l.digest && /level 3/.test(l.error || ''), l.error || J(l.digest && l.digest.rows));
    }
    const amt = await run(ic2, IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('a sum of ic_amount is refused with "needs level 3 or admin in Intercompany", not "not a field"',
      amt.error && /IC amount needs level 3 or admin in Intercompany; this login holds level 2 there/.test(amt.error) && !/not a field/.test(amt.error), amt.error);
    const offered = fieldsOffered(ic2);
    assert('the catalogue describes none of the money, status or invoice fields',
      offered.length && !offered.some(f => SHOWN.concat('ic_amount').includes(f)), offered.join(','));
    const list = await run(ic2, IC_DB(), { dataset: 'intercompany_billing', columns: ['date', 'company', 'hours', 'sent_date'] });
    assert('the list itself, with hours, still reads', list.digest && list.digest.matchedRows === 7, list.error);
    assert('  and no rate was read for it', !readsOf(list.sql).some(k => ['fct_intercompany_rates', 'dust_settings', 'dust_companies'].includes(k)), readsOf(list.sql).join(','));
    const { d, sql } = await digest(digests.icDigest, ic2, IC_DB());
    assert('icDigest: billed, customer revenue, not invoiced and each company\'s amount are null',
      d.billed && d.billed.total === null && d.billed.truck === null && d.billed.dust === null && d.customerRevenue === null
        && d.notInvoiced.amount === null && d.notInvoiced.count === null && d.aged.count === null
        && d.companies.rows.length === 2 && d.companies.rows.every(x => x.amount === null), J(d));
    assert('  the counts and hours that need no money stand', d.entryCount === 7 && near(d.totalHours, 17), J([d.entryCount, d.totalHours]));
    assert('  the companies are in name order, not by amount', J(d.companies.rows.map(x => x.name)) === J(['Test Company One', 'Test Company Two']), J(d.companies));
    assert('  a limits line says intercompany money is level 3 and admin only', d.limits.some(l => /LEVEL 3 AND ADMIN ONLY/.test(l)), J(d.limits));
    assert('  with heldFigures', Array.isArray(d.heldFigures) && d.heldFigures.length === 1, J(d.heldFigures));
    assert('  and the rates were not read', !readsOf(sql).some(k => ['fct_intercompany_rates', 'dust_settings', 'dust_companies'].includes(k)), readsOf(sql).join(','));
    const full = await digest(digests.icDigest, user({ intercompany: 'level3' }), IC_DB());
    assert('icDigest at Intercompany level 3: billed 1000 + 500 + 2100 + 60 + 100, as before (guard)', full.d.billed && near(full.d.billed.total, 3760), J(full.d.billed));
  }

  // ── T2: Trucking and Dust Control ───────────────────────────────────────
  console.log('\nT2. Trucking and Dust Control read the list; their level 3 sees its own entries\' figures');
  const trk2 = user({ trucking: 'level2' });
  const trk3 = user({ trucking: 'level3' });
  const dust3 = user({ dust: 'level3' });
  const dust1 = user({ dust: 'level1' });
  {
    assert('Trucking level 2: offered', Boolean(icEntry(trk2)));
    const l = await run(trk2, IC_DB(), { dataset: 'intercompany_billing', columns: ['date', 'company', 'hours'] });
    assert('  its dates, companies and hours read', l.digest && l.digest.matchedRows === 7
      && l.digest.rows.some(r => r.company === 'Test Company One' && r.hours === 10), l.error);
    const def = await run(trk2, IC_DB(), { dataset: 'intercompany_billing' });
    const cols = def.digest ? def.digest.columns.map(c => c.key) : [];
    assert('  its default list carries no money or status', def.digest && !cols.some(c => SHOWN.concat('ic_amount').includes(c)), cols.join(','));
    const ct = await run(trk2, IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'customer_total' }] });
    assert('  customer_total refused, naming level 3 in Intercompany or the entry\'s division and "level 2 in Trucking"',
      !ct.digest && /level 3 or admin in Intercompany or in the division the entry came from/.test(ct.error || '')
        && /level 2 in Trucking/.test(ct.error || ''), ct.error);

    const cols3 = ['date', 'source', 'customer_total', 'driver', 'ic_status', 'haul_fee', 'invoice_sent', 'payment_received', 'aged', 'ub_gallons'];
    const t3 = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', columns: cols3 });
    const rows = (t3.digest && t3.digest.rows) || [];
    const bySrc = s => rows.filter(r => r.source === s);
    assert('Trucking level 3: trucking entries show customer_total, driver and ic_status',
      bySrc('Trucking').length === 2 && bySrc('Trucking').some(r => r.customer_total === 1500 && r.driver === 'Test Driver One' && r.ic_status === 'Not invoiced'),
      J(bySrc('Trucking')));
    const dustRows = rows.filter(r => r.source !== 'Trucking');
    assert('  dust entries: every shown field null, driver included',
      dustRows.length === 5 && dustRows.every(r => SHOWN.every(f => r[f] === null || r[f] === undefined)), J(dustRows));
    assert('  with held figures that name them', t3.digest && (t3.digest.heldFigures || []).some(h => /Customer charge/.test(h) && /Dust Control/.test(h))
      && (t3.digest.heldFigures || []).some(h => /Driver/.test(h)), J(t3.digest && t3.digest.heldFigures));
    const own = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Trucking' }], metrics: [{ fn: 'sum', field: 'customer_total' }] });
    assert('  a total over its own entries reads (1500) with no held note: the note names only rows in the answer',
      own.digest && near(own.digest.totals.sum_customer_total, 1500) && !own.digest.heldFigures, J(own.digest && [own.digest.totals, own.digest.heldFigures]));
    assert('  ic_amount absent from the catalogue', !fieldsOffered(trk3).includes('ic_amount') && fieldsOffered(trk3).includes('customer_total'), fieldsOffered(trk3).join(','));
    const amt = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('  and a query naming it refused with the level reason', /IC amount needs level 3 or admin in Intercompany; this login does not hold Intercompany/.test(amt.error || ''), amt.error);
    assert('  no rate, dust setting or dust customer was read', !readsOf(t3.sql).some(k => ['fct_intercompany_rates', 'dust_settings', 'dust_companies'].includes(k)), readsOf(t3.sql).join(','));

    const d3 = await run(dust3, IC_DB(), { dataset: 'intercompany_billing', columns: cols3 });
    const drows = (d3.digest && d3.digest.rows) || [];
    assert('Dust Control level 3: the mirror — dust entries shown, trucking entries held',
      drows.filter(r => r.source === 'Trucking').every(r => SHOWN.every(f => r[f] === null))
        && drows.some(r => r.source === 'Dust Tracking' && r.customer_total === 900 && r.driver === 'Test Driver Two'), J(drows));
    const l1 = await run(dust1, IC_DB(), { dataset: 'intercompany_billing' });
    const c1 = l1.digest ? l1.digest.columns.map(c => c.key) : [];
    assert('Dust Control level 1: the list without money', l1.digest && l1.digest.matchedRows === 7 && !c1.some(c => SHOWN.concat('ic_amount').includes(c)), l1.error || c1.join(','));

    for (const [name, a] of [['Paving level 3', user({ paving: 'level3' })], ['Paving admin', user({ paving: 'admin' })],
      ['{ trucking: sales } by hand', user({ trucking: 'sales' })], ['{ dust: sales } by hand', user({ dust: 'sales' })],
      ['role admin, no trucking role', user({ turf: 'level1' }, { role: 'admin' })]]) {
      const r = await run(a, IC_DB(), { dataset: 'intercompany_billing' });
      assert(`${name}: refused, and not offered`, r.error && !r.digest && !icEntry(a), r.error);
    }
    assert('a platform admin reads ic_amount', fieldsOffered(user({}, { isPlatformAdmin: true })).includes('ic_amount'));
  }

  // ── T5: mixed levels ────────────────────────────────────────────────────
  console.log('\nT5. Intercompany level 1 with Trucking level 3');
  {
    const mix = user({ intercompany: 'level1', trucking: 'level3' });
    const r = await run(mix, IC_DB(), { dataset: 'intercompany_billing', columns: ['date', 'source', 'customer_total', 'driver'] });
    const rows = (r.digest && r.digest.rows) || [];
    assert('trucking entries\' customer_total shown', rows.some(x => x.source === 'Trucking' && x.customer_total === 1500), J(rows));
    assert('dust entries\' driver and customer_total null', rows.filter(x => x.source !== 'Trucking').length === 5
      && rows.filter(x => x.source !== 'Trucking').every(x => x.driver === null && x.customer_total === null), J(rows));
    assert('ic_amount not offered', !fieldsOffered(mix).includes('ic_amount'));
    const amt = await run(mix, IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('  and refused: "this login holds level 1 there"', /IC amount needs level 3 or admin in Intercompany; this login holds level 1 there/.test(amt.error || ''), amt.error);
    const ic3 = await run(user({ intercompany: 'level3' }), IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('Intercompany level 3: ic_amount sums 3760 (guard)', ic3.digest && near(ic3.digest.totals.sum_ic_amount, 3760), J(ic3.digest && ic3.digest.totals));
  }

  // ── T8: status without the amount ───────────────────────────────────────
  console.log('\nT8. ic_status without the amount');
  {
    const st = rows => Object.fromEntries(rows.map(r => [r.date, r.ic_status]));
    const t = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Trucking' }], columns: ['date', 'ic_status'] });
    assert('Trucking level 3: a 0-hour entry is Nothing to bill, with no rate read',
      t.digest && st(t.digest.rows)[icDay(5)] === 'Nothing to bill' && st(t.digest.rows)[icDay(2)] === 'Not invoiced'
        && !readsOf(t.sql).includes('fct_intercompany_rates'), J(t.digest && t.digest.rows));
    const d = await run(dust3, IC_DB(), { dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Dust Control' }], columns: ['date', 'ic_status'] });
    const s = st((d.digest && d.digest.rows) || []);
    assert('Dust Control level 3: a zero-total Other Billing entry is Nothing to bill', s[icDay(6)] === 'Nothing to bill', J(s));
    assert('  a Tracking entry with vehicle totals is Not invoiced', s[icDay(7)] !== undefined && s[icDay(8)] === 'Not invoiced', J(s));
    assert('  invoiced and unpaid is Awaiting payment', s[icDay(3)] === 'Awaiting payment', J(s));
    assert('  an unsent Tracking entry whose only charge is UB gallons is held (null), with a held figure',
      s[icDay(7)] === null && (d.digest.heldFigures || []).some(h => /IC status/.test(h) && /UB gallons/.test(h)), J([s, d.digest && d.digest.heldFigures]));
    const g = await run(user({ intercompany: 'level3' }), IC_DB(), { dataset: 'intercompany_billing', columns: ['date', 'ic_status', 'aged'], limit: 100 });
    const gs = st((g.digest && g.digest.rows) || []);
    assert('Intercompany level 3 reads every status as before (guard)',
      gs[icDay(5)] === 'Nothing to bill' && gs[icDay(6)] === 'Nothing to bill' && gs[icDay(7)] === 'Not invoiced'
        && gs[icDay(8)] === 'Not invoiced' && gs[icDay(3)] === 'Awaiting payment'
        && g.digest.rows.find(r => r.date === icDay(3)).aged === true && !g.digest.heldFigures, J(g.digest && g.digest.rows));
  }

  // ── T10: shapedBy ───────────────────────────────────────────────────────
  console.log('\nT10. askerShaped: who a shared answer could reach');
  {
    assert('the dataset says it is shaped by its asker', IC.askerShaped === true && typeof IC.shapedBy === 'function');
    // Each division named as the ledger's key for level 3 there (sharing,
    // api/lib/mathis-share.js). Intercompany's level 3 shows every entry's
    // money whatever the other two levels are, so it alone is named when
    // held, as tier:intercompany:full. Otherwise each of Trucking and Dust
    // Control at level 3 is named as icvia:<division>:full, a key level 3 in
    // that division or in Intercompany meets (the owner's call, 2026-12-23).
    const keyOf = d => ({ key: d === 'intercompany' ? 'tier:intercompany:full' : `icvia:${d}:full` });
    const cases = [[trk3, ['trucking']], [dust3, ['dust']], [user({ intercompany: 'level3' }), ['intercompany']],
      [user({ intercompany: 'level1', trucking: 'level3' }), ['trucking']], [user({ intercompany: 'level1' }), []],
      [user({ intercompany: 'level2', dust: 'level3' }), ['dust']], [user({ trucking: 'level3', dust: 'level3' }), ['trucking', 'dust']],
      [user({ intercompany: 'level3', trucking: 'level3', dust: 'admin' }), ['intercompany']], [user({ intercompany: 'admin', trucking: 'level1' }), ['intercompany']],
      [user({ trucking: 'admin' }), ['trucking']], [user({ trucking: 'level2', dust: 'level2' }), []]]
      .map(([a, ds]) => [a, ds.map(keyOf)]);
    const shaped = a => (typeof IC.shapedBy === 'function' ? IC.shapedBy(a) : undefined);
    for (const [a, want] of cases) {
      assert(`shapedBy(${J(a.divisionRoles)}) is ${J(want)}`, J(shaped(a)) === J(want), J(shaped(a)));
    }
    const q = { dataset: 'intercompany_billing', columns: ['date', 'customer_total'], limit: 100 };
    const a = await run(trk3, IC_DB(), q), b = await run(dust3, IC_DB(), q);
    assert('the same query for a Trucking and a Dust Control level 3 (both tier full) returns different rows',
      engine.reachOf(IC, trk3).get('intercompany') === 'full' && engine.reachOf(IC, dust3).get('intercompany') === 'full'
        && a.digest && b.digest && J(a.digest.rows) !== J(b.digest.rows), J([a.digest && a.digest.rows, b.digest && b.digest.rows]));
    // Why Intercompany's level 3 meets those keys: for the same query it is
    // shown every figure a Trucking or a Dust Control level 3 is shown, on
    // the same entries (guard).
    const FULL = ['date', 'from_division', 'driver', 'ub_gallons', 'haul_fee', 'customer_total', 'ic_status', 'invoice_sent', 'payment_received', 'aged'];
    const qf = { dataset: 'intercompany_billing', columns: FULL, limit: 100 };
    const ic3 = await run(user({ intercompany: 'level3' }), IC_DB(), qf);
    const short = [];
    let compared = 0;
    for (const [name, who] of [['Trucking level 3', trk3], ['Dust Control level 3', dust3]]) {
      const o = await run(who, IC_DB(), qf);
      const mine = (o.digest && o.digest.rows) || [], all = (ic3.digest && ic3.digest.rows) || [];
      if (!mine.length || mine.length !== all.length) { short.push(`${name}: ${mine.length} rows, Intercompany level 3 ${all.length}`); continue; }
      mine.forEach((r, i) => {
        for (const f of FULL) {
          if (r[f] == null) continue;
          compared++;
          if (J(r[f]) !== J(all[i][f])) short.push(`${name} row ${i} ${f}`);
        }
      });
    }
    assert('Intercompany level 3 is shown every figure a Trucking or Dust Control level 3 is shown on the same entries (guard)',
      compared > 20 && short.length === 0, J([compared, short]));
  }

  // ── T9: no IC rate or amount in any text a held reader is given ─────────
  console.log('\nT9. No intercompany rate or amount in the text a held reader is given');
  {
    const BAD = [/121/, /\$[1-9]/, /truck rate/i, /UB rate/i];
    const held = [['Intercompany level 1', user({ intercompany: 'level1' })], ['Intercompany level 2', ic2],
      ['Trucking level 1', user({ trucking: 'level1' })], ['Trucking level 2', trk2], ['Trucking level 3', trk3],
      ['Dust Control level 1', dust1], ['Dust Control level 2', user({ dust: 'level2' })], ['Dust Control level 3', dust3]];
    for (const [name, a] of held) {
      const texts = [];
      const e = icEntry(a);
      if (!e) { assert(`${name}: offered the list`, false, 'not offered'); continue; }
      texts.push(e.about);
      const reach = engine.reachOf(IC, a);
      for (const [f, def] of Object.entries(IC.fields)) {
        if (![...reach].some(([d, t]) => engine.fieldOpen(IC, a, d, t, f))) continue;
        texts.push(def.label || '', def.noSum || '');
      }
      const r = await run(a, IC_DB(), { dataset: 'intercompany_billing', columns: ['date', 'company', 'hours'].concat(engine.tierIn(a, 'trucking') === 'full' || engine.tierIn(a, 'dust') === 'full' ? ['customer_total', 'ic_status'] : []) });
      texts.push(...((r.digest && r.digest.limits) || []), ...((r.digest && r.digest.covers) || []), ...((r.digest && r.digest.heldFigures) || []));
      if (ctx.resolveDivision('intercompany', a)) {
        const { d } = await digest(digests.icDigest, a, IC_DB());
        texts.push(J(d));
      }
      const hits = texts.filter(t => BAD.some(re => re.test(t)));
      assert(`${name}: no rate or amount in ${texts.length} texts`, r.digest && hits.length === 0, hits.join(' | ') || r.error);
    }
    const r3 = await run(user({ intercompany: 'level3' }), IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('Intercompany level 3: the pricing line is there (guard)', r3.digest && r3.digest.limits.some(l => /\$121 an hour/.test(l)), J(r3.digest && r3.digest.limits));
  }

  // ── T3: Dust Control lines billed through Intercompany ──────────────────
  console.log('\nT3. Dust Control below level 3: lines billed through Intercompany hold their money');
  const dust2 = user({ dust: 'level2' });
  {
    const cols = ['date', 'book', 'customer', 'invoice_total', 'invoice_number', 'billed_through', 'vehicle_1_rate', 'ub_total'];
    const r = await run(dust2, DUST_DB(), { dataset: 'dust_billing', columns: cols, limit: 100 });
    const rows = (r.digest && r.digest.rows) || [];
    const at = d => rows.find(x => x.date === `${Y}-${d}`) || {};
    assert('the Tracking line for "test company one " (case and spaces): rates, totals and invoice null, billed through the company',
      at('01-05').invoice_total === null && at('01-05').invoice_number === null && at('01-05').vehicle_1_rate === null && at('01-05').ub_total === null
        && at('01-05').billed_through === 'billed to Test Company One through Intercompany', J(at('01-05')));
    assert('  the Other Billing line named for it: held', at('01-08').invoice_total === null && /Test Company One/.test(at('01-08').billed_through || ''), J(at('01-08')));
    assert('  the EES line named for it: held', at('01-10').invoice_total === null && /Test Company One/.test(at('01-10').billed_through || ''), J(at('01-10')));
    assert('  a line for Test Customer Two keeps its figures', near(at('01-06').invoice_total, 200) && at('01-06').invoice_number === 'INV-200' && at('01-06').billed_through === null, J(at('01-06')));
    assert('  a Tracking line no company name matches, named by a live entry: held', at('01-07').invoice_total === null && /Test Company One/.test(at('01-07').billed_through || ''), J(at('01-07')));
    assert('  an Other Billing line named by a dust-other-billing entry: held', at('01-09').invoice_total === null, J(at('01-09')));
    assert('  one held-figures line names the customers', r.digest && (r.digest.heldFigures || []).length === 1
      && /Test Customer Three/.test(r.digest.heldFigures[0]) && /Test Customer Five/.test(r.digest.heldFigures[0]), J(r.digest && r.digest.heldFigures));
    const trk = await run(dust2, DUST_DB(), { dataset: 'dust_billing', filters: [{ field: 'book', op: 'eq', value: 'Tracking' }], columns: ['date', 'invoice_total'] });
    const note = (trk.digest && trk.digest.heldFigures || []).join(' ');
    assert('  filtered to Tracking, the note names only the Tracking lines\' customers', /test company one/i.test(note) && /Test Customer Three/.test(note)
      && !/Test Customer Four|Test Customer Five/.test(note), note);
    const sum = await run(dust2, DUST_DB(), { dataset: 'dust_billing', metrics: [{ fn: 'sum', field: 'invoice_total' }] });
    assert('  a total of invoice_total leaves the held lines out (200)', sum.digest && near(sum.digest.totals.sum_invoice_total, 200), J(sum.digest && sum.digest.totals));
    const hrs = await run(dust2, DUST_DB(), { dataset: 'dust_billing', columns: ['date', 'ub_gallons', 'field_hours'], limit: 100 });
    assert('  quantities and hours stand, and the lists are not read when no money is asked for',
      hrs.digest && hrs.digest.rows.some(x => x.ub_gallons === 100) && !readsOf(hrs.sql).includes('fct_intercompany_companies'), J(readsOf(hrs.sql)));

    const l3 = await run(dust3, DUST_DB(), { dataset: 'dust_billing', columns: cols, limit: 100 });
    const r3 = (l3.digest && l3.digest.rows) || [];
    assert('Dust Control level 3 sees every line\'s money (875 → here 400 on the enrolled line)',
      near((r3.find(x => x.date === `${Y}-01-05`) || {}).invoice_total, 400) && !l3.digest.heldFigures, J(r3));
    assert('  and billed_through still names the company', /Test Company One/.test((r3.find(x => x.date === `${Y}-01-05`) || {}).billed_through || ''));

    const trkOnly = await run(dust2, DUST_DB({ fct_intercompany_companies: [{ name: 'Test Company One', divisions: ['trucking'] }], fct_intercompany_billing_entries: [] }),
      { dataset: 'dust_billing', metrics: [{ fn: 'sum', field: 'invoice_total' }] });
    assert('a company enrolled for Trucking only: nothing held (400+200+100+50+100+100)', trkOnly.digest && near(trkOnly.digest.totals.sum_invoice_total, 950) && !trkOnly.digest.heldFigures,
      J(trkOnly.digest && trkOnly.digest.totals));
    const gone = await run(dust2, DUST_DB({ fct_intercompany_companies: [], fct_intercompany_billing_entries: [{ source: 'dust', source_id: 't1', company_name: 'Test Company One' }] }),
      { dataset: 'dust_billing', columns: ['date', 'invoice_total', 'billed_through'], limit: 100 });
    const g1 = ((gone.digest && gone.digest.rows) || []).find(x => x.date === `${Y}-01-05`) || {};
    assert('the company taken off the list, its entry kept: that line still held', g1.invoice_total === null && /Test Company One/.test(g1.billed_through || ''), J(g1));

    for (const key of ['fct_intercompany_companies', 'fct_intercompany_billing_entries']) {
      const db = DUST_DB(); db.failBlobs = new Set([key]);
      const f = await run(dust2, db, { dataset: 'dust_billing', columns: ['date', 'customer', 'invoice_total', 'invoice_number'], limit: 100 });
      assert(`${key} failing: money held on every line, with the reason`,
        f.digest && f.digest.rows.length === 6 && f.digest.rows.every(x => x.invoice_total === null && x.invoice_number === null)
          && (f.digest.unreadFigures || []).some(u => /could not be read/.test(u)), J(f.digest && [f.digest.rows, f.digest.unreadFigures]));
    }

    // The digest.
    const { d, sql } = await digest(digests.dustDigest, dust2, DUST_DB());
    assert('dustDigest: the division\'s revenue a held line is part of is not shown; the other lines\' is, by that name (Tracking 200, nothing else)',
      d.revenue && d.revenue.total === null && d.revenueYtd === null && d.revenue.tracking === null && d.revenue.other === null && d.revenue.ees === null
        && d.withoutHeldLines && near(d.withoutHeldLines.revenue.total, 200) && near(d.withoutHeldLines.revenueYtd, 200)
        && near(d.withoutHeldLines.revenue.other, 0) && near(d.withoutHeldLines.revenue.ees, 0), J([d.revenue, d.withoutHeldLines]));
    assert('  jobs, gallons and active customers count every line', d.jobsYtd === 3 && near(d.gallonsYtd, 100) && d.activeCustomers >= 5, J([d.jobsYtd, d.gallonsYtd, d.activeCustomers]));
    assert('  heldForIntercompany lists the held customers', d.heldForIntercompany && Array.isArray(d.heldForIntercompany.rows)
      && J(d.heldForIntercompany.rows.map(h => h.name).sort()) === J(['Test Customer Five', 'Test Customer Four', 'Test Customer Three', 'test company one'].sort()),
      J(d.heldForIntercompany));
    assert('  a held customer is listed with revenue null and billedThrough', d.customers.rows.some(c => /test company one/i.test(c.name) && c.revenue === null && /through Intercompany/.test(c.billedThrough || ''))
      && d.customers.rows.some(c => c.name === 'Test Customer Two' && near(c.revenue, 200)), J(d.customers));
    assert('  and a limits line says why', d.limits.some(l => /heldForIntercompany/.test(l) && /level 3 and admin only/.test(l)), J(d.limits));
    assert('  the Tracking read carries each line\'s id', sql.calls.some(c => /SELECT id, date::text AS date/.test(c.text)));
    const full = await digest(digests.dustDigest, dust3, DUST_DB());
    assert('dustDigest at level 3: every line counted (950), nothing held, and neither list read',
      near(full.d.revenue.total, 950) && !full.d.heldForIntercompany
        && !readsOf(full.sql).some(k => /^fct_intercompany/.test(k || '')), J([full.d.revenue, readsOf(full.sql)]));
    const fdb = DUST_DB(); fdb.failBlobs = new Set(['fct_intercompany_companies']);
    const fd = (await digest(digests.dustDigest, dust2, fdb)).d;
    assert('dustDigest with the company list unread: every dollar figure null, with the reason',
      fd.revenue.total === null && fd.revenueYtd === null && fd.revenue.other === null && fd.avgRevenuePerJob === null
        && fd.invoices.outstanding.amount === null && fd.customers.rows.every(c => c.revenue === null)
        && fd.unavailableParts.some(p => /intercompany/.test(p)) && fd.jobsYtd === 3, J(fd));
  }

  // ── T6: the executive rollup and the pulse's grouped read ───────────────
  console.log('\nT6. The executive rollup carries the held notes; the pulse\'s read says it is partial');
  {
    const ex = (await digest(digests.executiveDigest, user({ executive: 'level3', intercompany: 'level2' }), IC_DB())).d;
    const icSlice = (ex.divisions.find(p => p.division === 'intercompany') || {}).slice || {};
    assert('Executive level 3 + Intercompany level 2: the IC slice has billed null with a held note',
      icSlice.billed === null && icSlice.notInvoiced === null && Array.isArray(icSlice.heldFigures) && icSlice.heldFigures.length, J(icSlice));
    assert('  and the rollup\'s limits explain the held note', ex.limits.some(l => /heldFigures/.test(l)), J(ex.limits.slice(-1)));
    const exd = (await digest(digests.executiveDigest, user({ executive: 'level3', dust: 'level2' }), DUST_DB())).d;
    const dustSlice = (exd.divisions.find(p => p.division === 'dust') || {}).slice || {};
    assert('Executive level 3 + Dust Control level 2: the dust slice carries heldForIntercompany and revenue without the held lines',
      Array.isArray(dustSlice.heldForIntercompany) && dustSlice.heldForIntercompany.length === 4 && near(dustSlice.revenue, 200), J(dustSlice));
    const ex3 = (await digest(digests.executiveDigest, user({ executive: 'level3', intercompany: 'level3' }), IC_DB())).d;
    const s3 = (ex3.divisions.find(p => p.division === 'intercompany') || {}).slice || {};
    assert('Executive + Intercompany level 3: billed as before, no held note (guard)', near(s3.billed, 3760) && !s3.heldFigures
      && !ex3.limits.some(l => /heldFigures/.test(l)), J(s3));

    // The pulse's own read: open billing grouped by status and aged.
    const q = { dataset: 'intercompany_billing', group_by: ['ic_status', 'aged'], metrics: [{ fn: 'count' }], limit: 50 };
    const mix = user({ intercompany: 'level1', trucking: 'level3' });
    const m = await run(mix, IC_DB(), q);
    assert('Intercompany level 1 + Trucking level 3: the grouped status read carries heldFigures (dust entries\' status not shown)',
      m.digest && (m.digest.heldFigures || []).length > 0, J(m.digest || m.error));
    const tOnly = IC_DB(); tOnly.blobs.fct_intercompany_billing_entries = IC_ENTRIES().filter(e => e.source === 'trucking');
    const mt = await run(mix, tOnly, q);
    assert('  with trucking entries only: no held figure', mt.digest && !mt.digest.heldFigures, J(mt.digest && mt.digest.heldFigures));
    const l2 = await run(ic2, IC_DB(), q);
    assert('Intercompany level 2: the grouped status read is refused for level', l2.error && !l2.digest, J(l2.digest && l2.digest.rows));
  }

  // ── T11: held figures in filters, rates, the dust lines and the panel ─────
  console.log('\nT11. A held figure in a filter, a rate or a total is never read as none, and the panel says so');
  {
    const heldNote = (dg, re) => (dg && dg.heldFigures || []).some(h => re.test(h));
    const heldLimit = dg => Boolean(dg) && dg.limits.some(l => /`heldFigures`/.test(l));
    // A filter on a held figure: the held rows are not checked against it,
    // not swept in, and named, so the answer is never "none".
    const gt = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', filters: [{ field: 'customer_total', op: 'gt', value: 2000 }], metrics: [{ fn: 'count' }] });
    assert('Trucking level 3, entries with a customer charge over 2000: none of its own, and the 5 Dust Control entries named as not shown (not "none")',
      gt.digest && gt.digest.totals.count === 0 && heldNote(gt.digest, /Customer charge, on 5 entries sent from Dust Control/) && heldLimit(gt.digest),
      J(gt.digest && [gt.digest.totals, gt.digest.heldFigures]));
    const ne = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', filters: [{ field: 'ic_status', op: 'ne', value: 'Paid' }], columns: ['date', 'source', 'ic_status'], limit: 100 });
    assert('  "not paid" does not sweep in the entries whose status is not shown: the 2 trucking entries only, the rest named',
      ne.digest && ne.digest.matchedRows === 2 && ne.digest.rows.every(r => r.source === 'Trucking') && heldNote(ne.digest, /IC status/),
      J(ne.digest && [ne.digest.rows, ne.digest.heldFigures]));
    const hasInv = await run(dust2, DUST_DB(), { dataset: 'dust_billing', filters: [{ field: 'invoice_number', op: 'not_empty' }], columns: ['date', 'customer', 'invoice_number'], limit: 100 });
    assert('Dust Control level 2, lines with an invoice number: the plain line only, and the held lines named (not "none")',
      hasInv.digest && hasInv.digest.matchedRows === 1 && hasInv.digest.rows[0].invoice_number === 'INV-200' && heldNote(hasInv.digest, /test company one/i) && heldLimit(hasInv.digest),
      J(hasInv.digest && [hasInv.digest.rows, hasInv.digest.heldFigures]));
    const noInv = await run(dust2, DUST_DB(), { dataset: 'dust_billing', filters: [{ field: 'invoice_number', op: 'is_empty' }], columns: ['date', 'customer'], limit: 100 });
    assert('  lines with NO invoice number: a held line (its number not shown) is not counted as having none',
      noInv.digest && noInv.digest.matchedRows === 0 && heldNote(noInv.digest, /through Intercompany/), J(noInv.digest && [noInv.digest.rows, noInv.digest.heldFigures]));
    const tot = await run(dust2, DUST_DB(), { dataset: 'dust_billing', filters: [{ field: 'invoice_total', op: 'gt', value: 0 }], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'invoice_total' }] });
    assert('  a count and total of lines billed over 0: the plain line (1, 200), with the held lines named',
      tot.digest && tot.digest.totals.count === 1 && near(tot.digest.totals.sum_invoice_total, 200) && heldNote(tot.digest, /through Intercompany/),
      J(tot.digest && [tot.digest.totals, tot.digest.heldFigures]));

    // A rate over rows some of which hold one side: neither side of those.
    const rate = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'ratio', field: 'customer_total', per: 'hours' }, { fn: 'per_day', field: 'customer_total' }] });
    assert('Trucking level 3, customer charge per hour: 1500 over its own 10 hours (150), not over every entry\'s hours',
      rate.digest && near(rate.digest.totals.customer_total_per_hours, 150), J(rate.digest && rate.digest.totals));
    assert('  per day: over the 2 days of the entries that show it (750), not every entry\'s day',
      rate.digest && near(rate.digest.totals.customer_total_per_day, 750), J(rate.digest && rate.digest.totals));
    const ic3rate = await run(user({ intercompany: 'level3' }), IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'ratio', field: 'customer_total', per: 'hours' }] });
    assert('  Intercompany level 3: every entry on both sides, as before (4900 over 17 hours, guard)',
      ic3rate.digest && near(ic3rate.digest.totals.customer_total_per_hours, 4900 / 17), J(ic3rate.digest && ic3rate.digest.totals));

    // The panel: a held figure is listed where the table's notes are drawn.
    const grp = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', group_by: ['from_division'], metrics: [{ fn: 'sum', field: 'customer_total' }, { fn: 'count' }] });
    const panel = ((grp.digest && grp.digest.excludedDivisions) || []).find(e => /Customer charge/.test(e.division));
    assert('a grouped total with held figures lists them for the panel: "Customer charge, on 5 entries sent from Dust Control" — not shown at this login\'s level',
      panel && /5 entries sent from Dust Control/.test(panel.division) && /not shown at this login's level/.test(panel.reason) && /level 3 or admin in Intercompany or Dust Control/.test(panel.reason),
      J(grp.digest && grp.digest.excludedDivisions));
    const own = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Trucking' }], metrics: [{ fn: 'sum', field: 'customer_total' }] });
    assert('  and none when nothing in the answer is held (guard)', own.digest && own.digest.excludedDivisions.length === 0, J(own.digest && own.digest.excludedDivisions));

    // Every money and invoice field of a line billed through Intercompany,
    // on each book, at Dust Control level 1 and 2.
    for (const a of [dust1, dust2]) {
      const r = await run(a, DUST_DB(), { dataset: 'dust_billing', columns: ['date', 'book', 'customer'].concat(DUST_MONEY), limit: 100 });
      const rows = (r.digest && r.digest.rows) || [];
      const enrolled = ['01-05', '01-08', '01-10'].map(d => rows.find(x => x.date === `${Y}-${d}`) || {});
      const shown = enrolled.flatMap(x => DUST_MONEY.filter(f => x[f] !== null && x[f] !== undefined).map(f => `${x.book}.${f}=${J(x[f])}`));
      assert(`Dust Control ${a.divisionRoles.dust}: every money and invoice field (${DUST_MONEY.length}) null on the Tracking, Other Billing and EES lines billed through Intercompany`,
        enrolled.every(x => x.book) && new Set(enrolled.map(x => x.book)).size === 3 && shown.length === 0, shown.join(', ') || J(enrolled));
    }
    const up = await run(dust1, DUST_DB(), { dataset: 'dust_billing', filters: [{ field: 'unpriced', op: 'eq', value: false }], group_by: ['customer'], metrics: [{ fn: 'count' }] });
    assert('  "priced lines by customer": a held line is not counted, and is named',
      up.digest && !up.digest.rows.some(x => /test company one|Test Customer Four/i.test(x.customer)) && heldNote(up.digest, /through Intercompany/),
      J(up.digest && [up.digest.rows, up.digest.heldFigures]));

    // The dust digest: a customer with one held line and one plain line is
    // listed once, with no revenue (a part would look like the whole).
    const mixed = DUST_DB();
    mixed.blobs.dust_other_billing_rows = DUST_OB().concat([{ id: 'o3', date: `${Y}-01-11`, customer: 'Test Customer Two', material: 'Calcium',
      gallons_bags: 4, mu: 'bags', price_per_unit: 5, inv_number: 'OB-3' }]);
    mixed.blobs.fct_intercompany_billing_entries = SENT.concat([{ id: 's3', source: 'dust-other-billing', source_id: 'o3', company_name: 'Test Company One' }]);
    const md = (await digest(digests.dustDigest, dust2, mixed)).d;
    const two = md.customers.rows.filter(c => /Test Customer Two/.test(c.name));
    assert('dustDigest: a customer with a held line and a plain line is listed once, revenue null, billed through Intercompany',
      two.length === 1 && two[0].revenue === null && /through Intercompany/.test(two[0].billedThrough || ''), J(md.customers));

    // The panel draws a digest's own fields; it is not changed. What it
    // draws must not show a part as the whole, a false zero, or a held
    // figure as "no value on file" without saying why.
    let JSDOM = null;
    try { ({ JSDOM } = require('jsdom')); } catch { /* optional dev dependency */ }
    if (!JSDOM) {
      console.log('  ~ the panel (skipped: jsdom not installed)');
    } else {
      const widget = require('fs').readFileSync(require('path').join(__dirname, '..', 'mathis.js'), 'utf8');
      const draw = async (page, dg) => {
        const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: `https://example.test/${page}`, runScripts: 'dangerously', pretendToBeVisual: true });
        const win = dom.window;
        win.localStorage.setItem('fct_token', 'test-token');
        const { limits, ...shown } = dg;   // what the browser is sent (api/ai/mathis.js clientDigest)
        win.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, threadId: 1, answer: 'Here it is.', digests: [shown], turnsRemaining: 20 }) });
        await new Promise(r => (win.document.readyState === 'complete' ? r() : win.addEventListener('load', r)));
        win.eval(widget);
        win.document.getElementById('mathis-launch').click();
        win.document.getElementById('mathis-input').value = 'figures please';
        win.document.getElementById('mathis-send').click();
        for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
        const log = win.document.getElementById('mathis-log');
        const cells = [...log.querySelectorAll('tr')].map(tr => [...tr.children].map(td => td.textContent.trim()));
        return { cells, text: log.textContent, row: label => cells.find(c => c[0] === label) || [] };
      };
      const dustCard = await draw('dust.html', (await digest(digests.dustDigest, dust2, DUST_DB())).d);
      assert('the Dust Control card at level 2: no revenue total, overdue or outstanding figure without the held lines (a dash, not a part or $0)',
        dustCard.row('Revenue — total')[1] === '—' && dustCard.row('Overdue invoices')[1] === '—' && dustCard.row('Outstanding invoices')[1] === '—'
          && dustCard.row('Revenue — Tracking')[1] === '—', J(dustCard.cells));
      assert('  the held customer\'s row says why its revenue is blank',
        dustCard.cells.some(c => /test company one/i.test(c[0]) && /not shown at this login's level/.test(c[0]) && c[1] === '—'), J(dustCard.cells));
      const ex = (await digest(digests.executiveDigest, user({ executive: 'level3', intercompany: 'level2', dust: 'level2' }), Object.assign(DUST_DB(), {
        blobs: Object.assign(DUST_DB().blobs, { fct_intercompany_billing_entries: SENT.concat(IC_ENTRIES()), fct_intercompany_rates: { truck: 100 } }) }))).d;
      const exCard = await draw('mathis.html', ex);
      const dustRow = exCard.cells.find(c => /^dust/i.test(c[0])) || [];
      const icRow = exCard.cells.find(c => /^intercompany/i.test(c[0])) || [];
      assert('the executive card: the dust row says its revenue is the lines not billed through Intercompany',
        /not billed through Intercompany/.test(dustRow[1] || '') && /not shown at this login's level/.test(dustRow[1] || '') && dustRow[2] === '$200', J(exCard.cells));
      assert('  and the intercompany row says its billed amount is not shown at this login\'s level', /not shown at this login's level/.test(icRow[1] || '') && icRow[2] === '—', J(exCard.cells));
      const tbl = await draw('mathis.html', grp.digest);
      assert('a query table with held figures says under it which figure, on which entries, is not included, and why',
        /Not included: Customer charge, on 5 entries sent from Dust Control — not shown at this login's level/.test(tbl.text), tbl.text.slice(0, 600));
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
