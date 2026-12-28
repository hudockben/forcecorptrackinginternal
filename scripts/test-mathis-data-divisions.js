#!/usr/bin/env node
'use strict';
/**
 * Tests for Mathis's single-division datasets — Quarry, Dust Control,
 * Intercompany and the Safety Center (api/lib/mathis-data/divisions.js).
 *
 * Run: node scripts/test-mathis-data-divisions.js
 *
 * No database. Each query goes through the real engine (runQuery) against a
 * stubbed `sql` tagged template that records every query's text and values
 * and answers canned rows by what the text reads. The assertions are about
 * what reached the database (company scoping, the date window), who was let
 * in (each dataset's gate), and what a failed read turns into (an error or
 * `unreadable`, never an empty answer or a zero).
 */

const engine = require('../api/lib/mathis-data/engine');
const mod    = require('../api/lib/mathis-data/divisions');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.005;

const CODE = 'ACME';
const registry = new Map(mod.datasets.map(d => [d.key, engine.checkDataset(d)]));

// ── Stubs ──────────────────────────────────────────────────────────────────

/** Every query any stub has been asked to run, across the whole file. */
const ALL_CALLS = [];

/**
 * A tagged-template sql that records the call and answers from `db`:
 *   blobs        { bareKey: value }        app_data rows under `${CODE}:${key}`
 *   failBlobs    Set of bare keys whose read throws
 *   dustRows, dustCompanies, dustUbRate (number | undefined for no row)
 *   safetyDocs, sigPairs, sigRows, roster, hoursRows, signerNames
 *   fail         Set of names: dustRows, dustCompanies, dustSettings,
 *                safetyDocs, sigPairs, sigRows, roster, hours, signerNames
 */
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
    if (/FROM dust_control_entries/.test(text)) { boom('dustRows'); return db.dustRows || []; }
    if (/FROM dust_companies/.test(text)) { boom('dustCompanies'); return db.dustCompanies || []; }
    if (/FROM dust_settings/.test(text)) {
      boom('dustSettings');
      return db.dustUbRate === undefined ? [] : [{ v: db.dustUbRate }];
    }
    if (/FROM safety_signatures s\s+JOIN safety_documents/.test(text)) { boom('sigRows'); return db.sigRows || []; }
    if (/DISTINCT ON \(user_id\)/.test(text)) { boom('signerNames'); return db.signerNames || []; }
    if (/SELECT document_id, user_id\s+FROM safety_signatures/.test(text)) { boom('sigPairs'); return db.sigPairs || []; }
    if (/FROM safety_documents/.test(text)) { boom('safetyDocs'); return db.safetyDocs || []; }
    if (/FROM\s+users/.test(text)) { boom('roster'); return db.roster || []; }
    if (/FROM timesheet_entries/.test(text)) { boom('hours'); return db.hoursRows || []; }
    throw new Error(`stub: no route for ${text.slice(0, 80)}`);
  };
  const sql = (strings, ...values) => {
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    const call = { text, values };
    calls.push(call);
    ALL_CALLS.push(call);
    return new Promise((resolve, reject) => {
      try { resolve(route(text, values)); } catch (err) { reject(err); }
    });
  };
  sql.calls = calls;
  return sql;
}

const user = (divisionRoles, extra = {}) => ({
  userId: 7, username: 'tester', companyCode: CODE, role: 'level1',
  divisionRoles, allowedDivisions: Object.keys(divisionRoles), isPlatformAdmin: false, ...extra,
});

/** Run a query with the dataset modules' own error logging kept off the output. */
async function run(authz, db, input) {
  const sql = makeSql(db);
  const c = { sql, companyCode: CODE, authz };
  const keep = { error: console.error, warn: console.warn };
  console.error = () => {}; console.warn = () => {};
  try { return { ...(await engine.runQuery(c, registry, input)), sql }; }
  finally { console.error = keep.error; console.warn = keep.warn; }
}

const isoDaysAgo = n => {
  const d = new Date(); d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

// ── Fixtures ───────────────────────────────────────────────────────────────

const QUARRY_SALES = [
  { id: 's1', date: '2026-11-03', locationName: 'Homer City', customerName: 'Acme Paving', productName: '2A', tons: 10, pricePerTon: 12, payment: 'Credit', employeeName: 'Sam' },
  { id: 's2', date: '2026-11-04', locationName: 'Homer City', customerName: 'Beta', productName: '2A', tons: 5, pricePerTon: 10, payment: 'Cash' },
  { id: 's3', date: '2026-11-05', locationName: 'McGees Mills', customerName: 'Acme Paving', productName: '1B', tons: 20, pricePerTon: 8 },
  { id: 's4', date: '2026-11-06', locationName: 'Homer City', customerName: 'Gamma', productName: '2A', tons: 7, pricePerTon: '' },
  { id: 's5', date: '2026-08-01', locationName: 'Homer City', customerName: 'Old', productName: '2A', tons: 100, pricePerTon: 9 },
];
const QUARRY_DAILY = [
  { id: 'd1', date: '2026-11-03', locationName: 'Homer City', employeeName: 'Al', equipmentName: 'Loader', taskName: 'Load trucks', hours: 8, rate: 30, fuelGallons: 10, ppg: 4 },
];
const QUARRY_CRUSH = [
  { id: 'c1', date: '2026-11-03', locationName: 'Homer City', employeeName: 'Bo', productName: '2A', hourlyRate: 25, hours: 10, hoursCrushing: 8, fuelGallons: 20, fuelCost: 4, loadsToCrusher: 40, tonsPerLoad: 25 },
  { id: 'c2', date: '2026-11-04', locationName: 'McGees Mills', employeeName: 'Cy', hourlyRate: 20, hours: 5, hoursCrushing: 4, fuelGallons: 0, fuelCost: 4, loadsToCrusher: 10, tonsPerLoad: 20 },
];

const DUST_TRACKING = [
  // 4.5 h × (100 + 50) = 675, + 100 gal × $2 = 200 → 875.
  { id: 't1', date: '2026-11-10', start_time: '08:00', end_time: '12:30', company: 'Basin Oil', location: 'Pad 7', state: 'PA',
    vehicle1: 'Water truck', v1_unit: '12', v1_rate: 100, vehicle2: 'Spreader', v2_rate: 50, gallons_ub: 100,
    inv_number: 'INV-1', inv_sent: '2026-11-12', inv_received: null, inv_status: 'sent' },
];
const DUST_OB = [
  // 10 × $5 = 50, + 2 h × $80 = 160 → 210.
  { id: 'o1', date: '2026-11-11', customer: 'Basin Oil', destination: 'Yard', material: 'Calcium', gallons_bags: 10, mu: 'bags', price_per_unit: 5, trucking_hrs: 2, trucking_rate: 80, inv_number: 'OB-9', driver: 'Dee' },
];
const DUST_EES = [
  { id: 'e1', actual_date: '2026-11-12', customer: 'EES', billing: 'Billable', actual_hours: 3, rate: 60, activity: 'Washing', driver: 'Ed' },
  { id: 'e2', actual_date: '2026-11-13', customer: 'EES', billing: 'Non-Billable', actual_hours: 4, rate: '', driver: 'Ed' },
  { id: 'e3', actual_date: '2026-11-14', customer: 'EES', billing: 'Billable', actual_hours: 2, rate: '', driver: 'Ed' },
];
const DUST_DB = () => ({
  dustRows: DUST_TRACKING.map(r => ({ ...r })),
  dustCompanies: [{ name: 'Basin Oil', ub_rate: null }],
  dustUbRate: 2,
  blobs: { dust_other_billing_rows: DUST_OB, dust_ees_other_rows: DUST_EES },
});

const IC_ENTRIES = [
  // Trucking: 10 h at the saved $135.
  { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Sister Co', customer: 'Acme Paving', actual_date: '2026-11-03', total_hours: 10, total: 1500, haul_fee: 150, driver: 'Hank' },
  // The same dust job sent twice: the later send wins and the earlier collapses.
  { id: 'i2', source: 'dust', source_id: 'dc-1', company_name: 'Basin Oil', location: 'Pad 7', vehicle1: 'Water truck', actual_date: '2026-11-04', total_hours: 4, total: 900, v1_total: 400, v2_total: 0, gallons_ub: 50, sent_at: '2026-11-05T10:00:00Z' },
  { id: 'i3', source: 'dust', source_id: 'dc-1', company_name: 'Basin Oil', location: 'Pad 7', vehicle1: 'Water truck', actual_date: '2026-11-04', total_hours: 4, total: 950, v1_total: 450, v2_total: 0, gallons_ub: 50, sent_at: '2026-11-06T10:00:00Z' },
  // Flat-total Other Billing entry: its total is the IC amount.
  { id: 'i4', source: 'dust-other-billing', source_id: 'ob-1', company_name: 'Sister Co', actual_date: '2026-11-07', total: 210 },
];
const IC_DB = () => ({
  blobs: { fct_intercompany_billing_entries: IC_ENTRIES.map(e => ({ ...e })), fct_intercompany_rates: { truck: 135 } },
  dustUbRate: 2,
  dustCompanies: [{ name: 'Basin Oil', ub_rate: 3 }],
});

const SAFETY_DB = () => ({
  safetyDocs: [
    { id: 'doc1', title: 'Trench safety', description: null, week_of: '2026-11-09', uploaded_by: 'sup', posted_date: '2026-11-09', archived: false, excluded_from_rate: false },
    { id: 'doc2', title: 'Ladders', description: null, week_of: '2026-11-02', uploaded_by: 'sup', posted_date: '2026-11-02', archived: false, excluded_from_rate: false },
  ],
  // 11 and 12 are on the roster; 99 (a platform admin) is not.
  sigPairs: [
    { document_id: 'doc1', user_id: 11 }, { document_id: 'doc1', user_id: 12 }, { document_id: 'doc1', user_id: 99 },
    { document_id: 'doc2', user_id: 11 },
  ],
  roster: [
    { id: 11, username: 'roster_login_a', division_roles: { safety: 'level1' } },
    { id: 12, username: 'roster_login_b', division_roles: { safety: 'level1' } },
    { id: 13, username: 'roster_login_c', division_roles: { safety: 'level1' } },
  ],
  sigRows: [
    { full_name: 'Ann Smith', title: 'Trench safety', week_of: '2026-11-09', archived: false, drew: true, signed_date: '2026-11-10', signed_time: '07:05' },
  ],
  hoursRows: [
    { id: 1, user_id: 11, username: 'roster_login_a', status: 'approved', work_date: '2026-11-10', job_id: 'safety:meeting', job_label: null, hours: 1.5, travel_hours: null, supervisor_name: 'Sup' },
    { id: 2, user_id: 13, username: 'roster_login_c', status: 'submitted', work_date: '2026-11-11', job_id: 'safety:training', job_label: 'Safety Training', hours: 4, travel_hours: 1, supervisor_name: 'Sup' },
  ],
  signerNames: [{ user_id: 11, full_name: 'Ann Smith' }],
});

const QUARRY_DB = () => ({ blobs: { fct_quarry_sales: QUARRY_SALES, fct_quarry_daily: QUARRY_DAILY, fct_quarry_crushing: QUARRY_CRUSH } });

// ── Tests ──────────────────────────────────────────────────────────────────

(async () => {
  console.log('\nRegistration');
  assert('every dataset passes engine.checkDataset', registry.size === mod.datasets.length && registry.size === 7,
    [...registry.keys()].join(', '));
  for (const key of ['quarry_sales', 'quarry_production', 'dust_billing', 'intercompany_billing', 'safety_documents', 'safety_signatures', 'safety_hours']) {
    assert(`  ${key} is registered`, registry.has(key));
  }

  // ── Gates ──────────────────────────────────────────────────────────────
  console.log('\nGates');
  const quarry1 = user({ quarry: 'level1' });
  const quarry3 = user({ quarry: 'level3' });
  {
    const r = await run(user({ turf: 'level3' }), QUARRY_DB(), { dataset: 'quarry_sales' });
    assert('quarry_sales: no quarry grant → error', r.error && !r.digest, JSON.stringify(r).slice(0, 120));
    const f = await run(user({ quarry_sales: 'level1' }), QUARRY_DB(), { dataset: 'quarry_sales' });
    assert('quarry_sales: the scale-house grant (quarry_sales) alone does not reach it', f.error && !f.digest);
    const ok = await run(quarry1, QUARRY_DB(), { dataset: 'quarry_sales' });
    assert('quarry_sales: quarry level1 reads it', ok.digest && ok.digest.matchedRows === QUARRY_SALES.length, JSON.stringify(ok.error));
  }
  {
    const r = await run(quarry1, QUARRY_DB(), { dataset: 'quarry_production', metrics: [{ fn: 'sum', field: 'total_cost' }] });
    assert('quarry_production: level1 is refused a cost total (pay)', r.error && /level 3/.test(r.error), r.error);
    const l1 = await run(quarry1, QUARRY_DB(), { dataset: 'quarry_production' });
    const cols1 = l1.digest ? l1.digest.columns.map(c => c.key) : [];
    assert('quarry_production: level1 default list carries no employee, rate or cost', l1.digest
      && !cols1.includes('employee') && !cols1.includes('total_cost') && !cols1.includes('rate'), cols1.join(','));
    const l3 = await run(quarry3, QUARRY_DB(), { dataset: 'quarry_production' });
    const cols3 = l3.digest ? l3.digest.columns.map(c => c.key) : [];
    assert('quarry_production: level3 sees employee and total cost', cols3.includes('employee') && cols3.includes('total_cost'), cols3.join(','));
    const ic = await run(user({ intercompany: 'level3' }), QUARRY_DB(), { dataset: 'quarry_production' });
    assert('quarry_production: an intercompany-only user is not let in (no IC read-only quarry carve-out here)', ic.error && !ic.digest);
  }
  {
    const r = await run(user({ trucking: 'level3' }), DUST_DB(), { dataset: 'dust_billing' });
    assert('dust_billing: no dust grant → error', r.error && !r.digest);
    const ok = await run(user({ dust: 'level2' }), DUST_DB(), { dataset: 'dust_billing' });
    assert('dust_billing: dust level2 reads all three books (1 + 1 + 3 lines)', ok.digest && ok.digest.matchedRows === 5,JSON.stringify(ok.error || (ok.digest && ok.digest.matchedRows)));
    const drv = await run(user({ dust: 'level2' }), DUST_DB(), { dataset: 'dust_billing', columns: ['date', 'driver'] });
    assert('dust_billing: driver (per-person hours) is refused below level 3', drv.error && /level 3/.test(drv.error), drv.error);
    const drv3 = await run(user({ dust: 'level3' }), DUST_DB(), { dataset: 'dust_billing', columns: ['date', 'driver'] });
    assert('dust_billing: level3 gets driver', drv3.digest && drv3.digest.rows.some(r => r.driver === 'Dee'));
  }
  {
    // Decision 9 (PR 7C): Trucking and Dust Control logins read the list
    // their pages read, without money below level 3; Paving never does.
    const pv = await run(user({ paving: 'admin' }), IC_DB(), { dataset: 'intercompany_billing' });
    assert('intercompany_billing: a Paving login does not reach it', pv.error && !pv.digest);
    const tr = await run(user({ trucking: 'level3', dust: 'level3', paving: 'admin' }), IC_DB(), { dataset: 'intercompany_billing', columns: ['date', 'company', 'hours'] });
    assert('intercompany_billing: the divisions that send to it (trucking/dust) now reach it', tr.digest && !tr.error, JSON.stringify(tr.error));
    const ok = await run(user({ intercompany: 'level1' }), IC_DB(), { dataset: 'intercompany_billing' });
    assert('intercompany_billing: intercompany level1 reads it', ok.digest && !ok.digest.unreadable.length, JSON.stringify(ok.error));
    const drv = await run(user({ intercompany: 'level1' }), IC_DB(), { dataset: 'intercompany_billing', group_by: ['driver'] });
    assert('intercompany_billing: driver is refused below level 3', drv.error && /level 3/.test(drv.error), drv.error);
  }
  {
    const safetyKeys = ['safety_documents', 'safety_signatures', 'safety_hours'];
    for (const key of safetyKeys) {
      const none = await run(user({ turf: 'admin' }), SAFETY_DB(), { dataset: key });
      assert(`${key}: no safety grant → error`, none.error && !none.digest);
      const l1 = await run(user({ safety: 'level1' }), SAFETY_DB(), { dataset: key });
      assert(`${key}: a level1 signer is refused`, l1.error && !l1.digest, JSON.stringify(l1).slice(0, 100));
      const l2 = await run(user({ safety: 'level2' }), SAFETY_DB(), { dataset: key });
      assert(`${key}: level2 is refused`, l2.error && !l2.digest);
      const l3 = await run(user({ safety: 'level3' }), SAFETY_DB(), { dataset: key });
      assert(`${key}: level3 reads it`, l3.digest && l3.digest.matchedRows > 0, JSON.stringify(l3.error));
      const ad = await run(user({ safety: 'admin' }), SAFETY_DB(), { dataset: key });
      assert(`${key}: admin reads it`, ad.digest && ad.digest.matchedRows > 0);
      const pa = await run(user({}, { isPlatformAdmin: true, divisionRoles: null, allowedDivisions: [] }), SAFETY_DB(), { dataset: key });
      assert(`${key}: a platform admin with no safety role reads it`, pa.digest && pa.digest.matchedRows > 0, JSON.stringify(pa.error));
      const paCrew = await run(user({ safety: 'level1' }, { isPlatformAdmin: true }), SAFETY_DB(), { dataset: key });
      assert(`${key}: a platform admin set to "Read & sign" in safety is refused, as on the page`, paCrew.error && !paCrew.digest);
    }
    const catalog1 = engine.describeFor(registry, user({ safety: 'level1' })).map(d => d.key);
    const catalog3 = engine.describeFor(registry, user({ safety: 'level3' })).map(d => d.key);
    assert('the catalogue never offers a safety dataset to a level1 signer', !catalog1.some(k => k.startsWith('safety_')), catalog1.join(','));
    assert('the catalogue offers all three to a level3 supervisor', safetyKeys.every(k => catalog3.includes(k)), catalog3.join(','));
  }

  // ── Grouped totals ─────────────────────────────────────────────────────
  console.log('\nGrouped totals');
  {
    const r = await run(quarry1, QUARRY_DB(), {
      dataset: 'quarry_sales', date_from: '2026-11-01', date_to: '2026-11-30',
      group_by: ['location'], metrics: [{ fn: 'sum', field: 'amount' }, { fn: 'sum', field: 'tons' }],
    });
    const d = r.digest || {};
    const homer = (d.rows || []).find(x => x.location === 'Homer City') || {};
    const mcgees = (d.rows || []).find(x => x.location === 'McGees Mills') || {};
    assert('quarry_sales grouped by pit: Homer City amount = 10×12 + 5×10 (the unpriced load adds nothing)', near(homer.sum_amount, 170), JSON.stringify(homer));
    assert('  Homer City tons include the unpriced load (10 + 5 + 7)', near(homer.sum_tons, 22), JSON.stringify(homer));
    assert('  McGees Mills amount = 20×8', near(mcgees.sum_amount, 160), JSON.stringify(mcgees));
    assert('  totals cover every matched row (330, 42 t) and the August load is outside the window',
      d.totals && near(d.totals.sum_amount, 330) && near(d.totals.sum_tons, 42), JSON.stringify(d.totals));
    const unpriced = await run(quarry1, QUARRY_DB(), { dataset: 'quarry_sales', filters: [{ field: 'amount', op: 'is_empty' }] });
    assert('a load with no price has a null amount, not $0', unpriced.digest && unpriced.digest.matchedRows === 1
      && unpriced.digest.rows[0].amount === null, JSON.stringify(unpriced.digest && unpriced.digest.rows));
  }
  {
    const r = await run(quarry3, QUARRY_DB(), {
      dataset: 'quarry_production', filters: [{ field: 'kind', op: 'eq', value: 'Crushing' }],
      group_by: ['location'], metrics: [{ fn: 'sum', field: 'tons_crushed' }, { fn: 'ratio', field: 'total_cost', per: 'tons_crushed' }],
    });
    const homer = ((r.digest && r.digest.rows) || []).find(x => x.location === 'Homer City') || {};
    // 40 × 25 = 1000 t; cost 10 h × 25 + 20 gal × 4 = 330 → 0.33 / t.
    assert('quarry_production: tons crushed = loads × tons per load', near(homer.sum_tons_crushed, 1000), JSON.stringify(homer));
    assert('  crushing cost per ton = (hours × rate + gallons × $/gal) / tons', near(homer.total_cost_per_tons_crushed, 0.33), JSON.stringify(homer));
    const daily = await run(quarry3, QUARRY_DB(), { dataset: 'quarry_production', filters: [{ field: 'kind', op: 'eq', value: 'Daily' }], metrics: [{ fn: 'sum', field: 'total_cost' }] });
    assert('  a Daily row costs hours × rate + fuel gallons × ppg (8×30 + 10×4)', daily.digest && near(daily.digest.totals.sum_total_cost, 280), JSON.stringify(daily.digest && daily.digest.totals));
  }
  {
    const r = await run(user({ dust: 'level1' }), DUST_DB(), {
      dataset: 'dust_billing', group_by: ['book'], metrics: [{ fn: 'sum', field: 'invoice_total' }, { fn: 'count' }],
    });
    const by = Object.fromEntries(((r.digest && r.digest.rows) || []).map(x => [x.book, x]));
    assert('dust_billing grouped by book: Tracking = 4.5 h × (100 + 50) + 100 gal × $2', by.Tracking && near(by.Tracking.sum_invoice_total, 875), JSON.stringify(by.Tracking));
    assert('  Other Billing = 10 × $5 + 2 h × $80', by['Other Billing'] && near(by['Other Billing'].sum_invoice_total, 210), JSON.stringify(by['Other Billing']));
    assert('  EES Other = the billable 3 h × $60 only', by['EES Other'] && near(by['EES Other'].sum_invoice_total, 180), JSON.stringify(by['EES Other']));
    assert('  division total adds the three books (1265)', r.digest && near(r.digest.totals.sum_invoice_total, 1265), JSON.stringify(r.digest && r.digest.totals));
    const ees = await run(user({ dust: 'level1' }), DUST_DB(), { dataset: 'dust_billing', filters: [{ field: 'book', op: 'eq', value: 'EES Other' }], columns: ['date', 'billable', 'invoice_total', 'unpriced'] });
    const rows = (ees.digest && ees.digest.rows) || [];
    const nonBill = rows.find(x => x.date === '2026-11-13') || {};
    const noRate = rows.find(x => x.date === '2026-11-14') || {};
    assert('  a Non-Billable EES line is $0 by design', nonBill.invoice_total === 0 && nonBill.billable === false, JSON.stringify(nonBill));
    assert('  a Billable EES line with no rate is unpriced (null), not $0', noRate.invoice_total === null && noRate.unpriced === true, JSON.stringify(noRate));
  }
  // The IC amount is level 3 and admin only in Intercompany (decision 9), and
  // so are an entry's status and aged flag: these read as Intercompany level 3.
  const ic3 = user({ intercompany: 'level3' });
  {
    const r = await run(ic3, IC_DB(), {
      dataset: 'intercompany_billing', group_by: ['company'], metrics: [{ fn: 'sum', field: 'ic_amount' }, { fn: 'count' }],
    });
    const by = Object.fromEntries(((r.digest && r.digest.rows) || []).map(x => [x.company, x]));
    // Sister Co: 10 h × $135 + 210 flat. Basin Oil: one collapsed entry, 450 + 50 gal × its own $3.
    assert('intercompany_billing grouped by company: Sister Co = 10 h × saved $135 + the $210 flat entry', by['Sister Co'] && near(by['Sister Co'].sum_ic_amount, 1560), JSON.stringify(by['Sister Co']));
    assert('  Basin Oil: the re-sent dust job counts once, the later send, at the customer\'s own UB rate',
      by['Basin Oil'] && by['Basin Oil'].count === 1 && near(by['Basin Oil'].sum_ic_amount, 600), JSON.stringify(by['Basin Oil']));
    assert('  no quarry blob is read for intercompany billing', !r.sql.calls.some(c => /fct_quarry/.test(String(c.values[0]))));
    const empty = IC_DB(); delete empty.blobs.fct_intercompany_rates;
    const def = await run(ic3, empty, { dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Trucking' }], metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('  with no rates ever saved, trucking bills at the page\'s $121 default', def.digest && near(def.digest.totals.sum_ic_amount, 1210), JSON.stringify(def.digest && def.digest.totals));
  }
  {
    const db = IC_DB();
    db.blobs.fct_intercompany_billing_entries.push(
      { id: 'i5', source: 'trucking', source_id: 'tr-2', company_name: 'Sister Co', actual_date: isoDaysAgo(50), total_hours: 2, invoice_sent_date: isoDaysAgo(40) },
      { id: 'i6', source: 'trucking', source_id: 'tr-3', company_name: 'Sister Co', actual_date: isoDaysAgo(50), total_hours: 2, invoice_sent_date: isoDaysAgo(40), payment_received_date: isoDaysAgo(5) },
      { id: 'i7', source: 'trucking', source_id: 'tr-4', company_name: 'Sister Co', actual_date: isoDaysAgo(3), total_hours: 0 },
    );
    const r = await run(ic3, db, { dataset: 'intercompany_billing', columns: ['date', 'hours', 'ic_status', 'aged'], limit: 100 });
    const rows = (r.digest && r.digest.rows) || [];
    const statusOf = h => rows.filter(x => x.hours === h).map(x => `${x.ic_status}/${x.aged}`).sort().join(',');
    assert('ic_status: invoiced 40 days ago and unpaid is Awaiting payment and aged; paid is Paid',
      statusOf(2) === 'Awaiting payment/true,Paid/false', statusOf(2));
    assert('ic_status: billable with no invoice is Not invoiced; a $0 entry is Nothing to bill',
      rows.find(x => x.hours === 10).ic_status === 'Not invoiced' && rows.find(x => x.hours === 0).ic_status === 'Nothing to bill',
      JSON.stringify(rows.map(x => [x.hours, x.ic_status])));
  }

  // ── Failed reads are never an empty answer ─────────────────────────────
  console.log('\nFailed reads');
  {
    const db = QUARRY_DB(); db.failBlobs = new Set(['fct_quarry_sales']);
    const r = await run(quarry1, db, { dataset: 'quarry_sales', metrics: [{ fn: 'sum', field: 'amount' }] });
    assert('quarry_sales: a failed read is an error, not $0', r.error && !r.digest && /could not be read/.test(r.error), JSON.stringify(r).slice(0, 160));
    const odd = QUARRY_DB(); odd.blobs.fct_quarry_sales = { not: 'a list' };
    const o = await run(quarry1, odd, { dataset: 'quarry_sales' });
    assert('quarry_sales: a record that is not a list is unreadable, not empty', o.error && !o.digest);
  }
  {
    const db = QUARRY_DB(); db.failBlobs = new Set(['fct_quarry_daily']);
    const r = await run(quarry3, db, { dataset: 'quarry_production', metrics: [{ fn: 'sum', field: 'total_cost' }] });
    assert('quarry_production: one record failing is named in unreadable beside the rows that were read',
      r.digest && r.digest.unreadable.some(u => /Daily Tracking/.test(u)) && r.digest.matchedRows === QUARRY_CRUSH.length, JSON.stringify(r.digest && r.digest.unreadable));
    const both = QUARRY_DB(); both.failBlobs = new Set(['fct_quarry_daily', 'fct_quarry_crushing']);
    const b = await run(quarry3, both, { dataset: 'quarry_production' });
    assert('quarry_production: both failing is an error', b.error && !b.digest);
    const crushOnly = QUARRY_DB(); crushOnly.failBlobs = new Set(['fct_quarry_crushing']); crushOnly.blobs.fct_quarry_daily = [];
    const e = await run(quarry3, crushOnly, { dataset: 'quarry_production', metrics: [{ fn: 'count' }] });
    assert('quarry_production: a failed record beside an empty one is an error, never a count of 0', e.error && !e.digest, JSON.stringify(e).slice(0, 160));
  }
  {
    const db = DUST_DB(); db.fail = new Set(['dustRows']); db.blobs = { dust_other_billing_rows: [], dust_ees_other_rows: [] };
    const r = await run(user({ dust: 'level1' }), db, { dataset: 'dust_billing', metrics: [{ fn: 'sum', field: 'invoice_total' }] });
    assert('dust_billing: the Tracking book failing with the other two empty is an error, not $0', r.error && !r.digest, JSON.stringify(r).slice(0, 160));
    const ob = DUST_DB(); ob.failBlobs = new Set(['dust_other_billing_rows']);
    const o = await run(user({ dust: 'level1' }), ob, { dataset: 'dust_billing', metrics: [{ fn: 'sum', field: 'invoice_total' }] });
    assert('dust_billing: a failed Other Billing book is named in unreadable, and its revenue is not silently dropped',
      o.digest && o.digest.unreadable.includes('the Other Billing book'), JSON.stringify(o.digest && o.digest.unreadable));
    assert('  the limits tell the model a listed record makes every total a floor',
      o.digest && o.digest.limits.some(l => /unreadable/.test(l) && /floor/.test(l)));
  }
  {
    const db = DUST_DB(); db.fail = new Set(['dustSettings']);
    db.dustRows.push(
      { id: 't2', date: '2026-11-15', start_time: '09:00', end_time: '10:00', company: 'Basin Oil', v1_rate: 100, gallons_ub: 0 },
      { id: 't3', date: '2026-11-16', start_time: '09:00', end_time: '10:00', company: 'Own Rate Co', v1_rate: 100, gallons_ub: 10 },
    );
    db.dustCompanies.push({ name: 'Own Rate Co', ub_rate: 4 });
    const r = await run(user({ dust: 'level1' }), db, { dataset: 'dust_billing', filters: [{ field: 'book', op: 'eq', value: 'Tracking' }], columns: ['date', 'customer', 'ub_total', 'invoice_total'] });
    const rows = (r.digest && r.digest.rows) || [];
    const by = Object.fromEntries(rows.map(x => [x.date, x]));
    assert('dust_billing: an unread UB rate nulls the UB money it would have priced — never the $0 or a default',
      by['2026-11-10'] && by['2026-11-10'].ub_total === null && by['2026-11-10'].invoice_total === null, JSON.stringify(by['2026-11-10']));
    assert('  and the digest names the rate', r.digest && r.digest.unreadable.includes('the dust UB rate'), JSON.stringify(r.digest && r.digest.unreadable));
    assert('  a visit with no UB gallons is still priced (1 h × $100)', by['2026-11-15'] && near(by['2026-11-15'].invoice_total, 100), JSON.stringify(by['2026-11-15']));
    assert('  a customer with its own UB rate is still priced (100 + 10 gal × $4)', by['2026-11-16'] && near(by['2026-11-16'].invoice_total, 140), JSON.stringify(by['2026-11-16']));
    const co = DUST_DB(); co.fail = new Set(['dustCompanies']);
    const c2 = await run(user({ dust: 'level1' }), co, { dataset: 'dust_billing', filters: [{ field: 'book', op: 'eq', value: 'Tracking' }], metrics: [{ fn: 'sum', field: 'invoice_total' }] });
    assert('dust_billing: unread customer UB rates null the UB-dependent total and are named',
      c2.digest && c2.digest.totals.sum_invoice_total === null && c2.digest.unreadable.includes('the dust customers\' own UB rates'),
      JSON.stringify(c2.digest && [c2.digest.totals, c2.digest.unreadable]));
  }
  {
    const db = IC_DB(); db.failBlobs = new Set(['fct_intercompany_billing_entries']);
    const r = await run(ic3, db, { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('intercompany_billing: a failed billing read is an error, not $0', r.error && !r.digest, JSON.stringify(r).slice(0, 160));
    const rt = IC_DB(); rt.failBlobs = new Set(['fct_intercompany_rates']);
    const t = await run(ic3, rt, { dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Trucking' }], metrics: [{ fn: 'sum', field: 'ic_amount' }, { fn: 'sum', field: 'hours' }] });
    assert('intercompany_billing: an unread saved rate leaves trucking\'s IC total unknown (null), never $121 × hours',
      t.digest && t.digest.totals.sum_ic_amount === null && near(t.digest.totals.sum_hours, 10), JSON.stringify(t.digest && t.digest.totals));
    assert('  and names the rate', t.digest && t.digest.unreadable.includes('the saved intercompany rates'));
    const flat = await run(ic3, rt, { dataset: 'intercompany_billing', filters: [{ field: 'source', op: 'eq', value: 'Dust Other Billing' }], metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('  a flat-total entry needs no rate and still stands', flat.digest && near(flat.digest.totals.sum_ic_amount, 210), JSON.stringify(flat.digest && flat.digest.totals));
    const own = await run(ic3, rt, { dataset: 'intercompany_billing', filters: [{ field: 'company', op: 'eq', value: 'Basin Oil' }], metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('  a dust entry priced at its customer\'s own UB rate still stands', own.digest && near(own.digest.totals.sum_ic_amount, 600), JSON.stringify(own.digest && own.digest.totals));
  }
  {
    const db = SAFETY_DB(); db.fail = new Set(['safetyDocs']);
    const r = await run(user({ safety: 'level3' }), db, { dataset: 'safety_documents', metrics: [{ fn: 'count' }] });
    assert('safety_documents: a failed read is an error, not "no documents"', r.error && !r.digest);
    const ro = SAFETY_DB(); ro.fail = new Set(['roster']);
    const o = await run(user({ safety: 'level3' }), ro, { dataset: 'safety_documents' });
    const doc1 = ((o.digest && o.digest.rows) || []).find(x => x.title === 'Trench safety') || {};
    assert('safety_documents: an unread roster leaves expected/outstanding unknown and is named',
      o.digest && doc1.outstanding === null && doc1.expected_signers === null && o.digest.unreadable.includes('the sign-off roster'),
      JSON.stringify([doc1, o.digest && o.digest.unreadable]));
    const sg = SAFETY_DB(); sg.fail = new Set(['sigRows']);
    const s = await run(user({ safety: 'level3' }), sg, { dataset: 'safety_signatures' });
    assert('safety_signatures: a failed read is an error, not "nobody signed"', s.error && !s.digest);
    const hr = SAFETY_DB(); hr.fail = new Set(['hours']);
    const h = await run(user({ safety: 'level3' }), hr, { dataset: 'safety_hours', metrics: [{ fn: 'sum', field: 'hours' }] });
    assert('safety_hours: a failed read is an error, not 0 hours', h.error && !h.digest);
    const nm = SAFETY_DB(); nm.fail = new Set(['signerNames']);
    const n = await run(user({ safety: 'level3' }), nm, { dataset: 'safety_hours', columns: ['date', 'employee', 'hours'] });
    assert('safety_hours: failed signer names cost the names, not the hours (login shown instead)',
      n.digest && n.digest.matchedRows === 2 && n.digest.rows.some(x => x.employee === 'roster_login_a'), JSON.stringify(n.digest && n.digest.rows));
  }

  // ── Safety contents ────────────────────────────────────────────────────
  console.log('\nSafety contents');
  {
    const r = await run(user({ safety: 'level3' }), SAFETY_DB(), { dataset: 'safety_documents' });
    const doc1 = ((r.digest && r.digest.rows) || []).find(x => x.title === 'Trench safety') || {};
    assert('safety_documents: signed counts roster members only (2 of 3), outstanding 1, 67%',
      doc1.roster_signed === 2 && doc1.expected_signers === 3 && doc1.outstanding === 1 && doc1.percent_signed === 67, JSON.stringify(doc1));
    const blob = JSON.stringify(r.digest);
    assert('  no roster login reaches the digest — counts only', !/roster_login/.test(blob));
    const h = await run(user({ safety: 'level3' }), SAFETY_DB(), { dataset: 'safety_hours', filters: [{ field: 'status', op: 'eq', value: 'Approved' }], metrics: [{ fn: 'sum', field: 'hours' }] });
    assert('safety_hours: Approved hours total only the approved day (1.5)', h.digest && near(h.digest.totals.sum_hours, 1.5), JSON.stringify(h.digest && h.digest.totals));
    const s = await run(user({ safety: 'level3' }), SAFETY_DB(), { dataset: 'safety_signatures' });
    assert('safety_signatures: rows carry the typed name and the document', s.digest && s.digest.rows[0].signer === 'Ann Smith' && s.digest.rows[0].document === 'Trench safety', JSON.stringify(s.digest && s.digest.rows));
  }
  {
    const texts = ALL_CALLS.map(c => c.text).join('\n');
    assert('no query reads a signature\'s IP address, device or password', !/ip_address|user_agent|password/i.test(texts));
    const imageUses = ALL_CALLS.filter(c => /signature_image/.test(c.text));
    assert('the drawn signature is only ever tested for presence, never selected',
      imageUses.length > 0 && imageUses.every(c => /\(s\.signature_image IS NOT NULL\) AS drew/.test(c.text)
        && !/s\.signature_image\s*,/.test(c.text)), imageUses.map(c => c.text.slice(0, 80)).join(' | '));
    const userReads = ALL_CALLS.filter(c => /FROM\s+users/.test(c.text));
    assert('the only users-table read is the report\'s own roster (id, username, division_roles), company-scoped',
      userReads.length > 0 && userReads.every(c => /SELECT id, username, division_roles/.test(c.text) && c.values[0] === CODE),
      userReads.map(c => c.text.slice(0, 80)).join(' | '));
  }

  // ── The date window reaches the SQL ────────────────────────────────────
  console.log('\nDate window');
  {
    const from = '2026-11-01', to = '2026-11-30';
    const d = await run(user({ dust: 'level1' }), DUST_DB(), { dataset: 'dust_billing', date_from: from, date_to: to });
    const dc = d.sql.calls.find(c => /FROM dust_control_entries/.test(c.text));
    assert('dust_billing: date_from and date_to are parameters of the Tracking query', dc && dc.values.includes(from) && dc.values.includes(to), JSON.stringify(dc && dc.values));
    for (const [key, re] of [
      ['safety_documents', /FROM safety_documents/],
      ['safety_signatures', /FROM safety_signatures s/],
      ['safety_hours', /FROM timesheet_entries/],
    ]) {
      const r = await run(user({ safety: 'level3' }), SAFETY_DB(), { dataset: key, date_from: from, date_to: to });
      const call = r.sql.calls.find(c => re.test(c.text));
      assert(`${key}: date_from and date_to are parameters of its query`, call && call.values.includes(from) && call.values.includes(to), JSON.stringify(call && call.values));
    }
    const q = await run(quarry1, QUARRY_DB(), { dataset: 'quarry_sales', date_from: '2026-08-01', date_to: '2026-08-31' });
    assert('quarry_sales: a window over the blob keeps only its dates', q.digest && q.digest.matchedRows === 1 && q.digest.rows[0].tons === 100, JSON.stringify(q.digest && q.digest.rows));
    const ic = await run(user({ intercompany: 'level1' }), IC_DB(), { dataset: 'intercompany_billing', date_from: '2026-11-04', date_to: '2026-11-05' });
    assert('intercompany_billing: a window over the blob keeps only its dates', ic.digest && ic.digest.matchedRows === 1, JSON.stringify(ic.digest && ic.digest.matchedRows));
  }
  {
    const keep = mod._settings.rowCap;
    mod._settings.rowCap = 2;
    try {
      const db = DUST_DB();
      db.dustRows = [1, 2, 3].map(i => ({ ...DUST_TRACKING[0], id: `t${i}`, date: `2026-11-0${i}` }));
      db.blobs = { dust_other_billing_rows: [], dust_ees_other_rows: [] };
      const r = await run(user({ dust: 'level1' }), db, { dataset: 'dust_billing' });
      const dc = r.sql.calls.find(c => /FROM dust_control_entries/.test(c.text));
      assert('the Tracking read asks for cap + 1 rows, and a full read is flagged loadCapped',
        dc && dc.values.includes(3) && r.digest && r.digest.loadCapped === true && r.digest.matchedRows === 2, JSON.stringify(r.digest && [r.digest.loadCapped, r.digest.matchedRows]));
      const q = await run(quarry1, QUARRY_DB(), { dataset: 'quarry_sales' });
      assert('a blob read past the cap keeps the newest rows and is flagged loadCapped',
        q.digest && q.digest.loadCapped === true && q.digest.matchedRows === 2
          && q.digest.rows.every(x => x.date >= '2026-11-05'), JSON.stringify(q.digest && q.digest.rows));
    } finally {
      mod._settings.rowCap = keep;
    }
  }

  // ── Company scoping, over every query this file ran ────────────────────
  console.log('\nCompany scoping');
  {
    const unscoped = ALL_CALLS.filter(c => !c.values.some(v => v === CODE || (typeof v === 'string' && v.startsWith(`${CODE}:`))));
    assert(`every one of the ${ALL_CALLS.length} queries carries the company code as a parameter`, ALL_CALLS.length > 50 && unscoped.length === 0,
      unscoped.map(c => c.text.slice(0, 80)).join(' | '));
    const blobReads = ALL_CALLS.filter(c => /FROM app_data/.test(c.text));
    assert('every blob read is of a key under the company prefix', blobReads.length > 0 && blobReads.every(c => String(c.values[0]).startsWith(`${CODE}:`)));
    const tableReads = ALL_CALLS.filter(c => !/FROM app_data/.test(c.text));
    assert('every table read filters on company_code', tableReads.every(c => /company_code = \$\?/.test(c.text)),
      tableReads.filter(c => !/company_code = \$\?/.test(c.text)).map(c => c.text.slice(0, 80)).join(' | '));
  }

  // ── Review fixes ─────────────────────────────────────────────────────────
  console.log('\nreview fixes');
  {
    // REGRESSION (figures-correctness-2/5). The office's day, not UTC's. At
    // 2026-12-17T01:30Z it is 8:30 pm on the 16th in the office: a Tracking
    // visit of 2026-11-01 is 45 days old there (the page's own count), not
    // 46, so it is not yet overdue.
    const RealDate = Date;
    const FROZEN = new RealDate('2026-12-17T01:30:00Z').getTime();
    class FrozenDate extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(FROZEN); }
      static now() { return FROZEN; }
    }
    const db = DUST_DB();
    db.dustRows = [{ ...DUST_TRACKING[0], id: 'old', date: '2026-11-01', inv_sent: '2026-11-02', inv_status: 'sent' },
                   { ...DUST_TRACKING[0], id: 'older', date: '2026-10-31', inv_sent: '2026-11-02', inv_status: 'sent' }];
    let r;
    global.Date = FrozenDate;
    try { r = await run(user({ dust: 'level1' }), db, { dataset: 'dust_billing', filters: [{ field: 'book', op: 'eq', value: 'Tracking' }], columns: ['date', 'invoice_status'] }); }
    finally { global.Date = RealDate; }
    const byDate = d => ((r.digest && r.digest.rows) || []).find(x => x.date === d) || {};
    assert('dust_billing: at 8:30 pm Eastern on the 16th a visit of 11-01 is 45 days old, not yet overdue',
      byDate('2026-11-01').invoice_status === 'sent', JSON.stringify(r.digest ? r.digest.rows : r));
    assert('  while one of 10-31 (46 days) is', byDate('2026-10-31').invoice_status === 'overdue', JSON.stringify(byDate('2026-10-31')));

    const ic = IC_DB();
    ic.blobs.fct_intercompany_billing_entries.push({ id: 'i9', source: 'dust', source_id: 'dc-9', company_name: 'Basin Oil', location: 'Pad 9',
      vehicle1: 'Water truck', actual_date: '2026-12-16', total_hours: 2, total: 100, v1_total: 100, v2_total: 0, gallons_ub: 0, sent_at: '2026-12-17T01:30:00Z' });
    const s = await run(user({ intercompany: 'level1' }), ic, { dataset: 'intercompany_billing', filters: [{ field: 'location', op: 'eq', value: 'Pad 9' }], columns: ['date', 'sent_date'] });
    const row = (s.digest && s.digest.rows[0]) || {};
    assert('intercompany_billing: a bill sent at 8:30 pm Eastern on the 16th was sent on the 16th', row.sent_date === '2026-12-16', JSON.stringify(s.digest ? s.digest.rows : s));
  }
  {
    // REGRESSION (figures-correctness-3/4). Every rate on these pages is a
    // price kept to four decimals, and refuses a sum.
    let ok = true, bad = [];
    for (const ds of registry.values()) for (const [k, f] of Object.entries(ds.fields)) {
      if (/(^|_)(rate|price|fee)(_|$)|price_per|_per_|ppg/.test(k) && f.type === 'money') { ok = false; bad.push(`${ds.key}.${k}`); }
    }
    assert('no per-unit rate here is typed money (rounded to cents) rather than price', ok, bad.join(', '));
    const sum = await run(user({ dust: 'level1' }), DUST_DB(), { dataset: 'dust_billing', metrics: [{ fn: 'sum', field: 'ub_rate' }] });
    assert('  and a sum of a rate is refused, naming what to total instead', sum.error && /refused/.test(sum.error) && /ub_total/.test(sum.error), JSON.stringify(sum.error));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
