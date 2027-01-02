#!/usr/bin/env node
'use strict';
/**
 * "Not shown at your level" on a dash Mathis draws for a figure the login's
 * level does not show (the owner's "Use recommendations" of 2026-12-23).
 *
 * The server marks those cells (a digest's `heldMarks`: which cells, never
 * what is in them), the browser draws the mark's hover, and the model never
 * sees the mark. A dash for a figure that is simply not on file, or could
 * not be read, keeps its own words. An answer without the mark (an older
 * server, an older answer) is drawn exactly as before, whatever the login.
 *
 * Run: node scripts/test-mathis-held-marks.js
 *
 * Server (no database: the real engine, datasets and digests over a stubbed
 * `sql`, test-mathis-ic-reads.js's pattern; every name and figure invented):
 *
 *   intercompany_billing  Trucking level 3: the entries sent from Dust Control
 *                         and from any other source marked on each shown
 *                         figure heldOn names (driver, customer charge,
 *                         status, …), Trucking's own unmarked; Dust Control
 *                         level 3 the mirror, plus IC status on its own entry
 *                         whose only charge is UB gallons; Intercompany level 3
 *                         and Trucking level 2 no mark at all; the IC amount
 *                         never marked (it is refused, not blanked).
 *                         Grouped: a blank group key marked only when every
 *                         entry in the group held it; a sum, and a count of
 *                         distinct values, over a figure held on every entry
 *                         of a group blank (never 0) and marked, a count of
 *                         entries never; the totals the same; a count of
 *                         distinct values where some entries show the figure
 *                         counts those, unmarked.
 *                         A blank group of a field the login is never held
 *                         from (a Dust Control entry with no customer on
 *                         file, grouped by customer) is not marked.
 *   dust_billing          below level 3, an intercompany-billed line marked
 *                         the same whether it has a price or not; level 3 none.
 *   digests               intercompany below level 3 (every money cell), the
 *                         dust figures held by a held line (not those that
 *                         could not be read; a held line in Other Billing or
 *                         EES Other marks that book's revenue and its
 *                         untracked invoices), the executive rollup's
 *                         intercompany slice and a sales job division's slice,
 *                         the Turf sales jobs table's four money columns;
 *                         the executive rollup's quarry slice below Quarry
 *                         level 3. The quarry
 *                         digest's own labor figures carry one mark only,
 *                         payHeld (the Quarry pay change), whatever else
 *                         could be read: no heldMarks beside it.
 *   could not be read     the dust list below level 3 with its intercompany
 *                         lists unread: unreadMarks names the money columns
 *                         shown (grouped: the sum), for the panel only; level
 *                         3 reads no lists and has none.
 *   the model's copy      api/ai/mathis.js modelDigest leaves heldMarks out and
 *                         is otherwise exactly the digest; the digest itself
 *                         keeps it; a digest without it comes back as itself.
 *   the ledger            mathis-share.js partsOf and the turn's keys are the
 *                         same with the marks as without.
 *
 * Browser (mathis.js in jsdom, the panel's render path end to end, as
 * scripts/test-mathis.js 13c drives it):
 *
 *   a marked cell's hover is "Not shown at your level", text and figure
 *   alike, and an unmarked dash in the same table keeps "No value on file";
 *   sorting the table by customer or date, either way, keeps each mark on its
 *   own entry; "A dash is not recorded" only where an unmarked dash is drawn;
 *   the held intercompany figures, the dust figures, the quarry figures
 *   (from payHeld, also where the crushing log could not be read) and the
 *   executive slices carry the hover where marked and nowhere else, one held
 *   cell each and the quarry's one note; the Turf sales jobs table
 *   with the mark has no Contract, Spent, Proj. cost or Proj. profit column
 *   and says why; with the intercompany lists unread below Dust Control
 *   level 3, the dust figures' dollars and each customer's revenue, and the
 *   dust list's money columns and grouped sums, say "could not be read",
 *   never "No value on file", with a line naming what could not be read;
 *   each digest without the mark is drawn byte for byte as the
 *   widget at the base draws it, signed in as admin, level 1 or sales.
 *
 * The widget at the base (f72c8c77) is read from git: a clone without it
 * prints SKIP and exits non-zero (a skip is not a pass).
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-ant-test';

const fs   = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BASE = 'f72c8c77';
const engine  = require('../api/lib/mathis-data/engine');
const mod     = require('../api/lib/mathis-data/divisions');
const digests = require('../api/lib/mathis-digests');
const share   = require('../api/lib/mathis-share');
const jobFin  = require('../api/lib/job-financials');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = v => String(JSON.stringify(v));
const HELD = 'Not shown at your level';

const BASE_WIDGET = (() => {
  try {
    return execFileSync('git', ['show', BASE + ':mathis.js'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
})();
if (!BASE_WIDGET) {
  console.log(`SKIP: mathis.js at ${BASE} is not in this clone's history (git fetch --deepen=300, then run again)`);
  process.exit(1);
}

// api/ai/mathis.js, with the model client stubbed (nothing leaves the box).
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true,
  exports: class { constructor() { this.messages = { create: async () => { throw new Error('no model in this test'); } }; } } };
const askApi = require('../api/ai/mathis');

// ── Stub database (test-mathis-ic-reads.js's) ─────────────────────────────
const CODE = 'TESTCO';
const registry = new Map(mod.datasets.map(d => [d.key, engine.checkDataset(d)]));
function makeSql(db = {}) {
  const route = (text, values) => {
    if (/FROM app_data/.test(text)) {
      const key = String(values[0]);
      if (!key.startsWith(`${CODE}:`)) return [];
      const bare = key.slice(CODE.length + 1);
      if (db.failBlobs && db.failBlobs.has(bare)) throw new Error(`stub: blob ${bare} failed`);
      const blobs = db.blobs || {};
      return Object.prototype.hasOwnProperty.call(blobs, bare) ? [{ value: blobs[bare] }] : [];
    }
    if (/FROM dust_control_entries/.test(text)) return (db.dustRows || []).map(r => ({ ...r }));
    if (/FROM dust_companies/.test(text)) return db.dustCompanies || [];
    if (/FROM dust_settings/.test(text)) {
      if (db.failUbRate) throw new Error('stub: the dust UB rate failed');
      return db.dustUbRate === undefined ? [] : [{ v: db.dustUbRate }];
    }
    return [];
  };
  return (strings, ...values) => {
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    return new Promise((resolve, reject) => { try { resolve(route(text, values)); } catch (err) { reject(err); } });
  };
}
const user = (divisionRoles, extra = {}) => ({
  userId: 7, username: 'test_login', companyCode: CODE, role: 'level1',
  divisionRoles, allowedDivisions: Object.keys(divisionRoles || {}), isPlatformAdmin: false, ...extra,
});
async function quiet(fn) {
  const keep = { error: console.error, warn: console.warn };
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = keep.error; console.warn = keep.warn; }
}
const run = (authz, db, input) => quiet(() => engine.runQuery({ sql: makeSql(db), companyCode: CODE, authz }, registry, input));
const digestOf = (fn, authz, db) => quiet(() => fn({ sql: makeSql(db), companyCode: CODE, authz }));

const OY = require('../api/lib/report-schedule-time').localDate(new Date(), require('../api/lib/report-schedule-time').DEFAULT_TZ).slice(0, 4);
const icDay = d => `${OY}-01-${String(d).padStart(2, '0')}`;
const Y = String(new Date().getFullYear());

// ── Fixtures (invented) ────────────────────────────────────────────────────
const IC_ENTRIES = () => [
  { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Test Company One', customer: 'Test Customer One',
    actual_date: icDay(2), total_hours: 10, total: 1500, haul_fee: 150, driver: 'Test Driver One' },
  { id: 'i2', source: 'dust', source_id: 'dc-1', company_name: 'Test Company Two', customer: 'Test Customer Two',
    actual_date: icDay(3), total_hours: 4, total: 900, v1_total: 400, v2_total: 0, gallons_ub: 50, driver: 'Test Driver Two' },
  { id: 'i3', source: 'dust-other-billing', source_id: 'ob-1', company_name: 'Test Company Two', customer: 'Test Customer Three',
    actual_date: icDay(4), total: 2100 },
  { id: 'i4', source: 'trucking', source_id: 'tr-2', company_name: 'Test Company One', customer: 'Test Customer Four',
    actual_date: icDay(5), total_hours: 2, total: 300, driver: 'Test Driver Three' },
  // Its only charge UB gallons.
  { id: 'i6', source: 'dust', source_id: 'dc-2', company_name: 'Test Company Two', customer: 'Test Customer Five',
    actual_date: icDay(7), total_hours: 2, v1_total: 0, v2_total: 0, gallons_ub: 30, total: 300 },
  // From neither Trucking nor Dust Control.
  { id: 'i8', source: 'manual', source_id: 'm-1', company_name: 'Test Company One', customer: 'Test Customer Six',
    actual_date: icDay(9), total: 50 },
];
const IC_DB = () => ({ blobs: { fct_intercompany_billing_entries: IC_ENTRIES(), fct_intercompany_rates: { truck: 100 } }, dustUbRate: 2, dustCompanies: [] });
const DUST_DB = () => ({
  dustRows: [
    // Enrolled by name, priced: held.
    { id: 't1', date: `${Y}-01-05`, start_time: '08:00', end_time: '10:00', company: 'Test Company One', location: 'Pad 1', state: 'PA',
      v1_rate: 100, gallons_ub: 100, inv_number: 'INV-100', inv_sent: `${Y}-01-06`, inv_received: null },
    // Not enrolled: shown.
    { id: 't2', date: `${Y}-01-06`, start_time: '08:00', end_time: '10:00', company: 'Test Customer Two', location: 'Pad 2', state: 'PA',
      v1_rate: 100, gallons_ub: 0, inv_number: 'INV-200' },
    // Enrolled by name, no price at all: held the same as the priced one.
    { id: 't4', date: `${Y}-01-11`, start_time: '08:00', end_time: '09:00', company: 'Test Company One', location: 'Pad 4', state: 'PA',
      v1_rate: null, gallons_ub: 0 },
  ],
  dustCompanies: [],
  dustUbRate: 2,
  blobs: {
    dust_other_billing_rows: [], dust_ees_other_rows: [],
    fct_intercompany_companies: [{ name: 'Test Company One', divisions: ['dust'] }], fct_intercompany_billing_entries: [],
  },
});
// The quarry: one pit's sales, daily and crushing rows this office year,
// each row's labor at an invented rate.
const quarryRow = (id, extra) => Object.assign({ id, date: `${OY}-01-10`, locationId: 'loc-1', locationName: 'Test Pit',
  employeeId: 'emp-1', employeeName: 'Test Employee One', hours: 8, fuelGallons: 10 }, extra);
const QUARRY_DB = () => ({ blobs: {
  fct_quarry_sales: [{ id: 's-1', date: `${OY}-01-15`, locationId: 'loc-1', locationName: 'Test Pit', productId: 'prod-1', productName: 'Test Product',
    customerName: 'Test Customer One', tons: 100, pricePerTon: 15 }],
  fct_quarry_daily: [quarryRow('d-1', { equipmentId: 'eq-1', equipmentName: 'Test Machine', taskId: 'task-1', taskName: 'Loading', rate: 20, ppg: 4 })],
  fct_quarry_crushing: [quarryRow('c-1', { productId: 'prod-1', productName: 'Test Product', hourlyRate: 20, fuelCost: 4,
    loadsToCrusher: 20, tonsPerLoad: 25, hoursCrushing: 6 })],
  fct_quarry_lists: { location: [{ id: 'loc-1', name: 'Test Pit' }], product: [{ id: 'prod-1', name: 'Test Product' }], customer: [],
    equipment: [{ id: 'eq-1', name: 'Test Machine' }], tasks: [{ id: 'task-1', name: 'Loading' }], employees: [{ id: 'emp-1', name: 'Test Employee One', rate: 20 }] },
} });
const SHOWN = ['driver', 'ub_gallons', 'haul_fee', 'customer_total', 'ic_status', 'invoice_sent', 'payment_received', 'aged'];
const IC_COLS = ['date', 'source', 'customer', 'customer_total', 'driver', 'ic_status', 'haul_fee', 'invoice_sent', 'payment_received', 'aged', 'ub_gallons'];

const blank = v => v === null || v === undefined || v === '';
// Every mark names a shown column whose value on that row is blank.
function marksSound(d) {
  const m = d && d.heldMarks;
  if (!m) return true;
  const keys = new Set((d.columns || []).map(c => c.key));
  const rowsOk = !m.rows || (m.rows.length === d.rows.length && m.rows.every((ks, i) => ks === null
    || (Array.isArray(ks) && ks.length && ks.every(k => keys.has(k) && blank(d.rows[i][k])))));
  const totOk = !m.totals || m.totals.every(k => keys.has(k) && d.totals && blank(d.totals[k]));
  return rowsOk && totOk && Object.keys(m).every(k => k === 'rows' || k === 'totals');
}
const rowBy = (d, test) => d.rows.findIndex(test);

(async () => {
  const trk3 = user({ trucking: 'level3' }), dust3 = user({ dust: 'level3' }), ic3 = user({ intercompany: 'level3' });
  const trk2 = user({ trucking: 'level2' }), dust2 = user({ dust: 'level2' });
  const D = {};   // digests the browser part draws

  console.log('\nServer: the intercompany list');
  {
    const t3 = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', columns: IC_COLS, limit: 50 });
    const d = t3.digest;
    D.icQuery = d;
    const m = d && d.heldMarks;
    assert('* Trucking level 3: the list carries heldMarks.rows, one entry per row', m && Array.isArray(m.rows) && m.rows.length === d.rows.length, J(m));
    assert('  every mark names a shown column blank on its row, and nothing else is sent', marksSound(d), J(m));
    const at = id => { const c = IC_ENTRIES().find(e => e.id === id); return rowBy(d, r => r.customer === c.customer); };
    const heldCols = IC_COLS.filter(k => SHOWN.includes(k));
    for (const [id, what] of [['i2', 'a Dust Tracking entry'], ['i3', 'a Dust Other Billing entry'], ['i6', 'a Dust Tracking entry (UB only)'], ['i8', 'an entry from another source']]) {
      const i = at(id);
      assert(`* Trucking level 3, ${what}: marked on each shown figure it holds (${heldCols.join(', ')})`,
        m && i >= 0 && J((m.rows[i] || []).slice().sort()) === J(heldCols.slice().sort()), J(m && m.rows[i]));
    }
    for (const id of ['i1', 'i4']) {
      assert(`  Trucking level 3, its own entry (${id}): no mark`, !m || m.rows[at(id)] === null, J(m && m.rows[at(id)]));
    }
    assert('  no mark ever names the IC amount', !J(m).includes('ic_amount'));
    const amt = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('  (guard) the IC amount is refused to Trucking level 3, never drawn as a held dash', !amt.digest && /IC amount needs level 3/.test(amt.error || ''), amt.error);

    const d3 = (await run(dust3, IC_DB(), { dataset: 'intercompany_billing', columns: IC_COLS, limit: 50 })).digest;
    const m3 = d3 && d3.heldMarks;
    const at3 = id => { const c = IC_ENTRIES().find(e => e.id === id); return rowBy(d3, r => r.customer === c.customer); };
    assert('* Dust Control level 3: the Trucking entries marked on each shown figure', m3 && ['i1', 'i4'].every(id => J((m3.rows[at3(id)] || []).slice().sort()) === J(heldCols.slice().sort())),
      J(m3));
    assert('* Dust Control level 3: its own entry whose only charge is UB gallons: IC status marked, nothing else',
      m3 && J(m3.rows[at3('i6')]) === J(['ic_status']) && d3.rows[at3('i6')].ic_status === null, J(m3 && m3.rows[at3('i6')]));
    assert('  its other own entries: no mark', !m3 || (m3.rows[at3('i2')] === null && m3.rows[at3('i3')] === null), J(m3 && [m3.rows[at3('i2')], m3.rows[at3('i3')]]));
    assert('  every mark sound', marksSound(d3), J(m3));

    const i3 = (await run(ic3, IC_DB(), { dataset: 'intercompany_billing', columns: IC_COLS.concat('ic_amount'), limit: 50 })).digest;
    assert('Intercompany level 3: no heldMarks (guard)', i3 && !('heldMarks' in i3), J(i3 && i3.heldMarks));
    const t2 = await run(trk2, IC_DB(), { dataset: 'intercompany_billing', limit: 50 });
    assert('Trucking level 2: its list (no money columns) has no heldMarks (guard)', t2.digest && !('heldMarks' in t2.digest), J(t2.digest && t2.digest.heldMarks));
  }

  console.log('\nServer: grouped intercompany reads');
  {
    const g = (await run(trk3, IC_DB(), { dataset: 'intercompany_billing', group_by: ['driver'],
      metrics: [{ fn: 'count' }, { fn: 'sum', field: 'customer_total' }, { fn: 'count_distinct', field: 'customer' }], limit: 50 })).digest;
    D.icGrouped = g;
    const nullGroup = g ? rowBy(g, r => r.driver === null) : -1;
    const sumKey = (g.columns.find(c => /customer_total/.test(c.key)) || {}).key;
    const countKey = (g.columns.find(c => c.key === 'count') || {}).key;
    assert('(control) Trucking level 3 by driver: the dust and other-source entries fall under a blank driver', nullGroup >= 0 && g.rows[nullGroup][countKey] === 4, J(g.rows));
    assert('* the blank group, every entry in it holding the driver: its key and its sum marked, its counts not',
      g.heldMarks && J((g.heldMarks.rows[nullGroup] || []).slice().sort()) === J(['driver', sumKey].sort()), J(g.heldMarks));
    assert('  the named drivers\' groups: no mark', !g.heldMarks || g.heldMarks.rows.every((x, i) => i === nullGroup || x === null), J(g.heldMarks));
    assert('  the total of the charge (Trucking\'s own entries) is not blank, so not marked', !(g.heldMarks && g.heldMarks.totals) && g.totals[sumKey] === 1800,
      J([g.totals, g.heldMarks]));
    assert('  every mark sound', marksSound(g), J(g.heldMarks));

    // A blank group mixing held entries and one with no driver on file.
    const db = IC_DB(); db.blobs.fct_intercompany_billing_entries.find(e => e.id === 'i4').driver = '';
    const mix = (await run(trk3, db, { dataset: 'intercompany_billing', group_by: ['driver'], metrics: [{ fn: 'count' }], limit: 50 })).digest;
    const mixNull = rowBy(mix, r => r.driver === null);
    assert('* a blank group mixing held entries with one that has no driver on file: not marked',
      mixNull >= 0 && mix.rows[mixNull].count === 5 && (!mix.heldMarks || mix.heldMarks.rows[mixNull] === null), J([mix.rows, mix.heldMarks]));

    // Only entries the login holds the charge on: every group's sum blank and
    // marked, the totals too; so is the count of distinct drivers (blank,
    // never 0: there are no drivers shown to count).
    // Grouped by customer, a Dust Control entry with no customer on file: the
    // customer is never held from Trucking level 3, so its blank group is a
    // customer simply not on file, not "Not shown at your level".
    const cdb = IC_DB(); cdb.blobs.fct_intercompany_billing_entries.find(e => e.id === 'i2').customer = '';
    const byCust = (await run(trk3, cdb, { dataset: 'intercompany_billing', group_by: ['customer'],
      metrics: [{ fn: 'count' }, { fn: 'sum', field: 'customer_total' }], limit: 50 })).digest;
    const noCust = rowBy(byCust, r => r.customer === null);
    const cSum = (byCust.columns.find(c => /customer_total/.test(c.key)) || {}).key;
    assert('(control) by customer: the Dust Control entry with no customer on file falls under a blank customer, its charge blank',
      noCust >= 0 && byCust.rows[noCust].count === 1 && byCust.rows[noCust][cSum] === null, J(byCust.rows));
    assert('* its blank customer is not marked (the customer is never held): only its charge is',
      byCust.heldMarks && J(byCust.heldMarks.rows[noCust]) === J([cSum]), J(byCust.heldMarks));
    assert('  every mark sound', marksSound(byCust), J(byCust.heldMarks));

    const dust = (await run(trk3, IC_DB(), { dataset: 'intercompany_billing', filters: [{ field: 'source', op: 'eq', value: 'Dust Tracking' }],
      group_by: ['company'], metrics: [{ fn: 'sum', field: 'customer_total' }, { fn: 'count_distinct', field: 'driver' }], limit: 50 })).digest;
    D.icGroupedHeld = dust;
    const sk = (dust.columns.find(c => /customer_total/.test(c.key)) || {}).key, dk = (dust.columns.find(c => /driver/.test(c.key)) || {}).key;
    assert('* only Dust Tracking entries: each group\'s charge blank, and its count of distinct drivers blank, not 0', dust.rows.length >= 1
      && dust.rows.every(r => r[sk] === null && r[dk] === null) && dust.totals[dk] === null, J([dust.rows, dust.totals]));
    assert('* each group\'s charge and count of distinct drivers marked', dust.heldMarks
      && dust.heldMarks.rows.every(x => J((x || []).slice().sort()) === J([sk, dk].sort())), J(dust.heldMarks));
    assert('* the totals\' charge and distinct drivers marked', dust.heldMarks && J((dust.heldMarks.totals || []).slice().sort()) === J([sk, dk].sort()), J(dust.heldMarks));
    assert('  every mark sound', marksSound(dust), J(dust.heldMarks));
    // Trucking's own entries beside them: the invoice dates shown are
    // counted, and the count is neither blank nor marked; the Dust Control
    // group's alone is, beside its latest invoice date (the reviewer's case).
    const sdb = IC_DB();
    for (const e of sdb.blobs.fct_intercompany_billing_entries) e.invoice_sent_date = icDay(e.id === 'i4' ? 12 : 10);
    const drv = (await run(trk3, sdb, { dataset: 'intercompany_billing', group_by: ['from_division'],
      metrics: [{ fn: 'count' }, { fn: 'count_distinct', field: 'invoice_sent' }, { fn: 'max', field: 'invoice_sent' }], limit: 50 })).digest;
    const dkey = (drv.columns.find(c => /^count_distinct/.test(c.key)) || {}).key, mkey = (drv.columns.find(c => /^max/.test(c.key)) || {}).key;
    const tRow = rowBy(drv, r => r.from_division === 'Trucking'), dRow = rowBy(drv, r => r.from_division === 'Dust Control');
    assert('* by sending division: Dust Control\'s count of distinct invoice dates blank and marked beside its latest one, never a plain 0',
      dRow >= 0 && drv.rows[dRow][dkey] === null && drv.rows[dRow][mkey] === null && drv.heldMarks
        && J((drv.heldMarks.rows[dRow] || []).slice().sort()) === J([dkey, mkey].sort()), J([drv.rows, drv.heldMarks]));
    assert('  Trucking\'s invoice dates counted, unmarked; the total counts the dates shown, unmarked (some entries show them)',
      tRow >= 0 && drv.rows[tRow][dkey] === 2 && (!drv.heldMarks.rows[tRow] || !drv.heldMarks.rows[tRow].includes(dkey))
        && drv.totals[dkey] === drv.rows[tRow][dkey] && !(drv.heldMarks.totals || []).includes(dkey), J([drv.rows, drv.totals, drv.heldMarks]));
    assert('  every mark sound', marksSound(drv), J(drv.heldMarks));
    D.icByDivision = drv;
  }

  console.log('\nServer: the dust list below level 3');
  {
    const cols = ['date', 'customer', 'invoice_total', 'invoice_number', 'unpriced'];
    const r = (await run(dust2, DUST_DB(), { dataset: 'dust_billing', columns: cols, limit: 50 })).digest;
    const m = r && r.heldMarks;
    const at = day => rowBy(r, x => x.date === `${Y}-${day}`);
    const want = ['invoice_total', 'invoice_number', 'unpriced'];
    assert('* a priced line billed through Intercompany: its money marked', m && J((m.rows[at('01-05')] || []).slice().sort()) === J(want.slice().sort()), J(m));
    assert('* a line with no price billed through Intercompany: marked exactly the same', m && J(m.rows[at('01-11')]) === J(m.rows[at('01-05')]),
      J(m && [m.rows[at('01-05')], m.rows[at('01-11')]]));
    assert('  a line not billed through Intercompany: no mark', !m || m.rows[at('01-06')] === null, J(m));
    assert('  every mark sound', marksSound(r), J(m));
    const l3 = (await run(dust3, DUST_DB(), { dataset: 'dust_billing', columns: cols, limit: 50 })).digest;
    assert('Dust Control level 3: no heldMarks (guard)', l3 && !('heldMarks' in l3), J(l3 && l3.heldMarks));
  }

  console.log('\nServer: the digests');
  {
    const ic = await digestOf(digests.icDigest, user({ intercompany: 'level2' }), IC_DB());
    D.icHeld = ic;
    assert('* intercompany below level 3: heldMarks { all: true }, the last key', ic && J(ic.heldMarks) === J({ all: true })
      && Object.keys(ic).slice(-1)[0] === 'heldMarks', J(ic && ic.heldMarks));
    const icFull = await digestOf(digests.icDigest, ic3, IC_DB());
    assert('intercompany at level 3: no heldMarks (guard)', icFull && !('heldMarks' in icFull));

    const dd = await digestOf(digests.dustDigest, dust2, DUST_DB());
    D.dust = dd;
    const paths = (dd.heldMarks && dd.heldMarks.paths) || [];
    const get = p => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), dd);
    assert('* dust figures below level 3: this year\'s revenue held by the held lines marked', ['revenue.tracking', 'revenue.total', 'revenueYtd', 'avgRevenuePerJob'].every(p => paths.includes(p)), J(dd.heldMarks));
    assert('* …and the invoice buckets', ['invoices.overdue.amount', 'invoices.outstanding.amount'].every(p => paths.includes(p)), J(paths));
    assert('  each marked figure is blank', paths.every(p => get(p) === null), J(paths.map(p => [p, get(p)])));
    assert('  the books with no held line (Other Billing, EES) are not marked', !paths.includes('revenue.other') && !paths.includes('revenue.ees'), J(paths));
    const custs = dd.customers.rows;
    const heldIdx = custs.map((c, i) => (c.billedThrough ? i : -1)).filter(i => i >= 0);
    assert('* the held customers\' rows marked, by their place in the list, and no other', dd.heldMarks && heldIdx.length >= 1
      && J(dd.heldMarks.customers) === J(heldIdx) && heldIdx.every(i => custs[i].revenue === null), J([dd.heldMarks, custs]));
    // A held line in Other Billing and one in EES Other (this year's, in the
    // invoice era): those books' revenue and the untracked invoices held.
    const odb = DUST_DB();
    odb.blobs.dust_other_billing_rows = [
      { id: 'ob1', date: `${Y}-01-07`, customer: 'Test Company One', description: 'Sample work', total: 500, inv_number: 'OB-1' },
      { id: 'ob2', date: `${Y}-01-08`, customer: 'Test Customer Three', description: 'Sample work', total: 300 }];
    odb.blobs.dust_ees_other_rows = [
      { id: 'ee1', actual_date: `${Y}-01-09`, name: 'Test Company One', customer: 'Test Company One', actual_hours: 2, rate: 100, billable: 'Billable' }];
    const od = await digestOf(digests.dustDigest, dust2, odb);
    D.dustOther = od;
    const opaths = (od.heldMarks && od.heldMarks.paths) || [];
    const oget = p => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), od);
    assert('* a held line in Other Billing and in EES Other: those books\' revenue marked',
      ['revenue.other', 'revenue.ees'].every(p => opaths.includes(p)), J(od.heldMarks));
    assert('* …and the untracked invoices, by book and in all',
      ['invoices.untracked.byBook.other', 'invoices.untracked.byBook.ees', 'invoices.untracked.amount', 'invoices.untracked.count'].every(p => opaths.includes(p)), J(opaths));
    assert('  each marked figure is blank', opaths.length && opaths.every(p => oget(p) === null), J(opaths.map(p => [p, oget(p)])));
    const d3 = await digestOf(digests.dustDigest, dust3, DUST_DB());
    assert('dust figures at level 3: no heldMarks (guard)', d3 && !('heldMarks' in d3));
    const fdb = DUST_DB(); fdb.failBlobs = new Set(['fct_intercompany_companies']);
    const fd = await digestOf(digests.dustDigest, dust2, fdb);
    assert('* dust figures whose intercompany lists could not be read: every dollar blank, none marked', fd.revenue.total === null && !('heldMarks' in fd), J(fd.heldMarks));
    D.dustIcUnread = fd;
    // The dust list in the same state: every line's money could not be
    // read (unreadFigures says so); the columns it fills are named for the
    // panel (unreadMarks), never for the model, and only below level 3.
    const uq = (await run(dust2, fdb, { dataset: 'dust_billing', columns: ['date', 'customer', 'invoice_total', 'invoice_number'], limit: 50 })).digest;
    D.dustQueryUnread = uq;
    assert('* the dust list, its intercompany lists unread, below level 3: unreadMarks names the money columns shown, and nothing else',
      uq && J(uq.unreadMarks) === J({ columns: ['invoice_total', 'invoice_number'] }) && (uq.unreadFigures || []).length === 1
        && uq.rows.length >= 2 && uq.rows.every(r => r.invoice_total === null && r.invoice_number === null), J(uq && [uq.unreadMarks, uq.unreadFigures, uq.rows]));
    const um = askApi.modelDigest(uq, { documentIds: true });
    assert('  …the model\'s copy has no unreadMarks, and keeps unreadFigures', um && !('unreadMarks' in um) && J(um.unreadFigures) === J(uq.unreadFigures)
      && J(um) === J((({ unreadMarks, ...rest }) => rest)(uq)), J(um).slice(0, 200));
    const ug = (await run(dust2, fdb, { dataset: 'dust_billing', group_by: ['customer'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'invoice_total' }], limit: 50 })).digest;
    D.dustGroupedUnread = ug;
    const usk = (ug.columns.find(c => /invoice_total/.test(c.key)) || {}).key;
    assert('  grouped by customer: the sum of the invoice totals named, the count and the customer not', ug && J(ug.unreadMarks) === J({ columns: [usk] }), J(ug && ug.unreadMarks));
    const u3 = (await run(dust3, fdb, { dataset: 'dust_billing', columns: ['date', 'customer', 'invoice_total', 'invoice_number'], limit: 50 })).digest;
    assert('  at level 3 the lists are not read, and nothing is named (guard)', u3 && !('unreadMarks' in u3) && !('unreadFigures' in u3) && u3.rows.some(r => r.invoice_total !== null),
      J(u3 && [u3.unreadMarks, u3.unreadFigures]));
    // The UB rate unread, a Tracking line held: Tracking's money and the
    // invoice buckets could not be worked out at all, so they are "could not
    // be read", not "Not shown at your level".
    const rdb = DUST_DB(); rdb.failUbRate = true;
    const rd = await digestOf(digests.dustDigest, dust2, rdb);
    const rpaths = (rd.heldMarks && rd.heldMarks.paths) || [];
    assert('* dust figures whose UB rate could not be read: Tracking revenue, the totals and the invoice buckets blank and not marked',
      J(rd.unavailableRates) === J(['the dust UB rate']) && rd.invoices.overdue.amount === null && rd.revenue.tracking === null
        && !rpaths.some(p => /^invoices\.(overdue|outstanding|paid|needsSent|needsPayment)\.|^revenue\.(tracking|total)$|^revenueYtd$|^avgRevenuePerJob$/.test(p))
        && !(rd.heldMarks && rd.heldMarks.customers), J([rd.unavailableRates, rd.heldMarks]));

    const ex = await digestOf(digests.executiveDigest, user({ executive: 'level3', intercompany: 'level2' }), IC_DB());
    D.exec = ex;
    assert('* the executive rollup: the intercompany slice\'s billed and not invoiced marked', ex.heldMarks
      && J(ex.heldMarks.slices) === J({ intercompany: ['billed', 'notInvoiced'] }), J(ex.heldMarks));
    const ex3 = await digestOf(digests.executiveDigest, user({ executive: 'level3', intercompany: 'level3' }), IC_DB());
    assert('  with Intercompany level 3: no heldMarks (guard)', !('heldMarks' in ex3), J(ex3.heldMarks));

    // The Turf jobs, read as each level (the job list stubbed).
    const turf = jobFin.jobDivision('turf');
    const realRead = turf.read;
    turf.read = async () => [{ id: 'p1', 'project-name': 'Example Park Fields', 'job-number': '26901', status: 'In Progress', 'contract-value': 100000 }];
    try {
      const js = await digestOf(c => digests.jobDigest(c, 'turf', {}), user({ turf: 'sales' }), {});
      D.jobsSales = js;
      assert('* Turf sales\' jobs: heldMarks names the four money columns, the last key', js && J(js.heldMarks)
        === J({ columns: ['contract', 'actualCost', 'projectedFinalCost', 'projectedProfit'] }) && Object.keys(js).slice(-1)[0] === 'heldMarks', J(js && js.heldMarks));
      assert('  (guard) its rows carry no money', js.rows.length === 1 && !js.rows.some(r => 'contract' in r || 'projectedProfit' in r), J(js.rows));
      for (const lvl of ['level1', 'level3']) {
        const jl = await digestOf(c => digests.jobDigest(c, 'turf', {}), user({ turf: lvl }), {});
        assert(`Turf ${lvl}'s jobs: no heldMarks (guard)`, jl && !('heldMarks' in jl), J(jl && jl.heldMarks));
      }
      const exs = await digestOf(digests.executiveDigest, user({ executive: 'level3', turf: 'sales', paving: 'level1' }), {});
      D.execSales = exs;
      assert('* the executive rollup, sales in Turf: Turf\'s slice marked, Paving\'s (no jobs, not held) not', exs.heldMarks
        && J(exs.heldMarks.slices) === J({ turf: ['contract', 'actualCost', 'projectedProfit', 'gpEarnedToDate'] }), J(exs.heldMarks));
    } finally { turf.read = realRead; }

    // The quarry below Quarry level 3: its labor figures are held by the
    // level alone, and payHeld (the Quarry pay change) is their one mark,
    // whatever else was read; the panel draws its held cells from it.
    const q2 = await digestOf(digests.quarryDigest, user({ quarry: 'level2' }), QUARRY_DB());
    D.quarry = q2;
    const qget = p => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), q2);
    const QPATHS = ['total.dailyCost', 'total.crushCost', 'breakEven.varCostPerTon', 'breakEven.contributionPerTon', 'breakEven.breakEvenTons', 'breakEven.status'];
    const QHELD = ['dailyCost', 'crushCost', 'varCostPerTon', 'contributionPerTon', 'breakEvenTons', 'status'];
    assert('* quarry figures below Quarry level 3: payHeld names the labor figures, and no second mark (heldMarks) beside it',
      q2 && q2.breakEven && J(q2.payHeld) === J(QHELD) && !('heldMarks' in q2), J(q2 && [q2.payHeld, q2.heldMarks]));
    assert('  each held figure is blank, and so is every pit\'s labor', QPATHS.every(p => qget(p) === null)
      && q2.locations.rows.length === 1 && q2.locations.rows.every(r => r.dailyCost === null && r.crushCost === null), J([QPATHS.map(p => [p, qget(p)]), q2.locations]));
    assert('  (guard) sales, tons and price per ton stand', q2.total.totalSales > 0 && q2.total.tonsSold === 100 && q2.breakEven.avgPricePerTon > 0, J([q2.total, q2.breakEven]));
    const q3 = await digestOf(digests.quarryDigest, user({ quarry: 'level3' }), QUARRY_DB());
    assert('quarry figures at level 3: no payHeld or heldMarks, and the labor figures are there (guard)', q3 && !('payHeld' in q3) && !('heldMarks' in q3)
      && typeof q3.breakEven.varCostPerTon === 'number' && typeof q3.locations.rows[0].crushCost === 'number', J(q3 && q3.heldMarks));
    // The crushing log unread: the labor figures it feeds are still held by
    // the level, so still listed (at level 3 they are "could not be read").
    const qdb = QUARRY_DB(); qdb.failBlobs = new Set(['fct_quarry_crushing']);
    const qu = await digestOf(digests.quarryDigest, user({ quarry: 'level2' }), qdb);
    D.quarryUnread = qu;
    assert('* quarry figures below level 3 with the crushing log unread: still in payHeld, beside the unread part', qu && qu.breakEven
      && J(qu.unavailableParts) === J(['the crushing log']) && J(qu.payHeld) === J(QHELD) && !('heldMarks' in qu), J(qu && [qu.unavailableParts, qu.payHeld, qu.heldMarks]));
    const qf = await digestOf(digests.quarryDigest, user({ quarry: 'level2' }), { blobs: {}, failBlobs: new Set(['fct_quarry_sales']) });
    assert('quarry figures whose sales record could not be read: no figures, no payHeld or heldMarks (guard)', qf && qf.error === true && !('payHeld' in qf) && !('heldMarks' in qf), J(qf));
    const exq = await digestOf(digests.executiveDigest, user({ executive: 'level3', quarry: 'level2' }), QUARRY_DB());
    D.execQuarry = exq;
    assert('* the executive rollup, Quarry level 2: the quarry slice\'s contribution per ton marked', exq.heldMarks
      && J(exq.heldMarks.slices) === J({ quarry: ['contributionPerTon'] }), J(exq.heldMarks));
    const exq3 = await digestOf(digests.executiveDigest, user({ executive: 'level3', quarry: 'level3' }), QUARRY_DB());
    assert('  with Quarry level 3: no heldMarks (guard)', !('heldMarks' in exq3), J(exq3.heldMarks));
  }

  console.log('\nServer: what the model reads, and the ledger');
  {
    const md = askApi.modelDigest;
    const strip = d => { const { heldMarks, ...rest } = d; return rest; };
    for (const [name, d] of [['the intercompany list', D.icQuery], ['the grouped list', D.icGroupedHeld], ['intercompany figures', D.icHeld],
      ['dust figures', D.dust], ['the executive rollup', D.exec], ['Turf sales\' jobs', D.jobsSales],
      ['the executive rollup, Quarry level 2', D.execQuarry]]) {
      const out = md(d, { documentIds: true });
      assert(`* modelDigest, ${name}: no heldMarks in the model's copy`, out && !('heldMarks' in out) && !J(out).includes('heldMarks'), J(out).slice(0, 200));
      assert(`  …and otherwise exactly the digest without it`, J(out) === J(md(strip(d), { documentIds: true })));
      assert('  …and the digest itself keeps it', 'heldMarks' in d);
    }
    const withLinks = { kind: 'query', rows: [{ filename: 'a' }], links: [{ kind: 'vault', division: 'paving', id: 'x1' }], linkColumn: 'filename',
      limits: ['l'], heldMarks: { rows: [null] } };
    const ol = md(withLinks, { documentIds: true });
    assert('* modelDigest of a query with links and marks: neither links nor marks, the file id added as before',
      ol && !('heldMarks' in ol) && !('links' in ol) && ol.rows[0].document_id === 'x1' && 'heldMarks' in withLinks, J(ol));
    const jobs = { kind: 'jobs', rows: [{ name: 'A' }] };
    assert('modelDigest of a digest without marks: the same object (guard)', md(jobs, { documentIds: true }) === jobs);
    assert('partsOf: the same parts with the marks as without', J(share.partsOf(D.jobsSales)) === J(share.partsOf(strip(D.jobsSales))), J(share.partsOf(D.jobsSales)));
    assert('slicePartsOf: the same for each executive slice', D.execSales.divisions.every(p => J(share.slicePartsOf(p.slice)) === J(share.slicePartsOf({ ...p.slice }))));
    // The turn's keys: the same query read twice, its `used` the same.
    const a = await run(trk3, IC_DB(), { dataset: 'intercompany_billing', columns: IC_COLS, limit: 50 });
    assert('the query\'s used (what the ledger records) carries no mark', !J(a.used || {}).includes('heldMarks'), J(a.used).slice(0, 200));
  }

  // ── Browser: mathis.js in jsdom ─────────────────────────────────────────
  let JSDOM = null;
  try { ({ JSDOM } = require('jsdom')); } catch { /* below */ }
  if (!JSDOM) { console.log('jsdom not installed — the browser checks cannot run'); process.exit(1); }
  const NEW_WIDGET = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const render = async (digest, opts = {}) => {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
      url: `https://example.test/${opts.page || 'trucking.html'}`, runScripts: 'dangerously', pretendToBeVisual: true,
    });
    const win = dom.window;
    win.localStorage.setItem('fct_token', 'test-token');
    win.localStorage.setItem('fct_user', J({ userId: 3, username: 'panel', role: 'level1', divisionRoles: opts.roles || { trucking: 'admin' } }));
    win.fetch = () => Promise.resolve({ ok: true,
      json: () => Promise.resolve({ ok: true, threadId: 1, answer: 'Here it is.', digests: [askApi.clientDigest(JSON.parse(J(digest)))], turnsRemaining: 20 }) });
    await new Promise(r => { if (win.document.readyState === 'complete') r(); else win.addEventListener('load', r); });
    win.eval(opts.widget || NEW_WIDGET);
    win.document.getElementById('mathis-launch').click();
    win.document.getElementById('mathis-input').value = 'figures please';
    win.document.getElementById('mathis-send').click();
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    return win;
  };
  const logOf = win => win.document.getElementById('mathis-log');
  // Part 1a: the row under an answer (Copy, thumbs, More) is drawn afresh
  // since the base, so the byte-for-byte checks compare everything above it:
  // the answer and its figures.
  const aboveRow = win => {
    const log = logOf(win).cloneNode(true);
    for (const el of [...log.children]) if (el.querySelector(':scope > .mathis-acts')) el.remove();
    return log.innerHTML;
  };
  // Part 1b: the answer's words are drawn (mathis.js mdDraw), so the one-line
  // answer "Here it is." is a paragraph in a drawn answer; the figures under
  // it are what the byte-for-byte checks below compare.
  const wordsAsBefore = html => html.split('<div class="mathis-msg it mathis-md"><p>Here it is.</p></div>').join('<div class="mathis-msg it">Here it is.</div>');
  const cellTitles = tr => [...tr.querySelectorAll('td')].map(td => td.getAttribute('title'));
  const strip = d => { const { heldMarks, ...rest } = d; return rest; };

  console.log('\nBrowser: a list with marked cells');
  {
    const Q = {
      kind: 'query', dataset: 'intercompany_billing', label: 'Intercompany billing', query: { filters: [], limit: 50 },
      columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'customer', label: 'Customer', type: 'text' },
        { key: 'driver', label: 'Driver', type: 'text' }, { key: 'customer_total', label: 'Customer charge', type: 'money' }],
      rows: [
        { date: '2026-01-03', customer: 'Cust B', driver: null, customer_total: null },
        { date: '2026-01-02', customer: 'Cust A', driver: 'Driver One', customer_total: 1500 },
        { date: '2026-01-04', customer: 'Cust C', driver: 'Driver Two', customer_total: null },
        { date: '2026-01-01', customer: 'Cust D', driver: null, customer_total: null },
      ],
      heldMarks: { rows: [['driver', 'customer_total'], null, null, ['driver', 'customer_total']] },
      excludedDivisions: [{ division: 'Customer charge and Driver, on 2 entries sent from Dust Control', reason: 'not shown at this login\'s level' }],
      unreadable: [], matchedRows: 4, shown: 4, truncated: false, loadCapped: false,
    };
    const win = await render(Q);
    const byCust = name => [...logOf(win).querySelectorAll('tbody tr')].find(tr => tr.textContent.includes(name));
    const check = (when) => {
      const b = byCust('Cust B'), c = byCust('Cust C'), d = byCust('Cust D'), a = byCust('Cust A');
      const tb = b && cellTitles(b), tc = c && cellTitles(c), td = d && cellTitles(d), ta = a && cellTitles(a);
      return { ok: tb && tb[2] === HELD && tb[3] === HELD && td[2] === HELD && td[3] === HELD
        && /No value on file/.test(tc[3] || '') && tc[2] === null && ta.every(t => t === null), got: { tb, tc, td, ta, when } };
    };
    let r = check('as sent');
    assert(`* a marked cell's hover is "${HELD}", the text cell and the figure alike; an unmarked dash in the same table keeps "No value on file"`, r.ok, J(r.got));
    assert('* the marked cells are classed held', byCust('Cust B').querySelectorAll('td.held').length === 2 && byCust('Cust C').querySelectorAll('td.held').length === 0);
    for (const k of ['customer', 'date']) {
      for (const dir of ['ascending', 'descending']) {
        // Each click draws the table afresh: the header is looked up again.
        const thOf = () => logOf(win).querySelector(`th[data-k="${k}"]`);
        for (let n = 0; n < 3 && thOf() && thOf().getAttribute('aria-sort') !== dir; n++) thOf().click();
        const now = thOf() && thOf().getAttribute('aria-sort');
        r = check(`${k} ${now}`);
        assert(`* sorted by ${k}, ${now}: each mark stays on its own entry`, now === dir && r.ok, J(r.got));
      }
    }
    assert('  the note "A dash is not recorded" is there, for the unmarked dash', /A dash is not recorded/.test(logOf(win).textContent));

    const allHeld = Object.assign(JSON.parse(J(Q)), { rows: Q.rows.filter(x => x.customer !== 'Cust C') });
    allHeld.heldMarks = { rows: [Q.heldMarks.rows[0], null, Q.heldMarks.rows[3]] };
    const w2 = await render(allHeld);
    assert('* every dash marked: no "A dash is not recorded" note (the "Not included" line says why)',
      !/A dash is not recorded/.test(logOf(w2).textContent) && /Not included: Customer charge and Driver/.test(logOf(w2).textContent)
        && logOf(w2).querySelectorAll('td.held').length === 4, logOf(w2).textContent.slice(0, 400));
    const bad = Object.assign(JSON.parse(J(Q)), { heldMarks: { rows: [['customer_total']] } });
    const w3 = await render(bad);
    assert('marks that do not line up with the rows are ignored: no held cell', logOf(w3).querySelectorAll('td.held').length === 0);
  }

  console.log('\nBrowser: the server\'s own digests, end to end');
  {
    const w = await render(D.icQuery);
    const held = logOf(w).querySelectorAll(`td[title="${HELD}"]`).length;
    const want = ((D.icQuery.heldMarks || {}).rows || []).reduce((n, x) => n + (x ? x.length : 0), 0);
    assert('* Trucking level 3\'s intercompany list: exactly the marked cells say so', held === want && want > 0, `${held} of ${want}`);
    const g = await render(D.icGroupedHeld);
    const foot = logOf(g).querySelector('tfoot tr');
    assert('* the grouped list held on every entry: each group\'s charge and distinct drivers, and the total, say so',
      logOf(g).querySelectorAll(`tbody td[title="${HELD}"]`).length === 2 * D.icGroupedHeld.rows.length
        && (!foot || D.icGroupedHeld.rows.length < 2 || cellTitles(foot).filter(t => t === HELD).length === 2), logOf(g).innerHTML.slice(0, 600));
    const bd = await render(D.icByDivision);
    const bdRows = [...logOf(bd).querySelectorAll('tbody tr')];
    const bdCol = D.icByDivision.columns.findIndex(c => /^count_distinct/.test(c.key));
    const cellAt = (label, i) => { const tr = bdRows.find(x => x.firstChild && x.firstChild.textContent === label); return tr ? tr.children[i] : null; };
    assert('* by sending division: Dust Control\'s count of distinct invoice dates says "Not shown at your level", never a plain 0; Trucking\'s is its count',
      cellAt('Dust Control', bdCol) && cellAt('Dust Control', bdCol).getAttribute('title') === HELD && cellAt('Dust Control', bdCol).textContent !== '0'
        && cellAt('Trucking', bdCol) && /^\d+$/.test(cellAt('Trucking', bdCol).textContent) && cellAt('Trucking', bdCol).getAttribute('title') === null,
      bdRows.map(x => x.innerHTML).join(' | ').slice(0, 700));

    const ic = await render(D.icHeld, { page: 'intercompany.html', roles: { intercompany: 'level2' } });
    const rowsIc = [...logOf(ic).querySelectorAll('table.mathis-tbl tr')];
    const titleOf = label => { const tr = rowsIc.find(x => x.firstChild && x.firstChild.textContent === label); return tr ? tr.lastChild.getAttribute('title') : 'missing'; };
    assert('* intercompany figures below level 3: billed, not invoiced, awaiting payment and aged say so',
      ['Billed — total', 'Billed — trucking', 'Billed — dust', 'Not invoiced', 'Awaiting payment', 'Aged'].every(l => titleOf(l) === HELD),
      J(['Billed — total', 'Not invoiced', 'Hours'].map(titleOf)));
    assert('  hours shown, never held', titleOf('Hours') === null && !/held/.test(rowsIc.find(x => x.firstChild.textContent === 'Hours').lastChild.className));

    const dw = await render(D.dust, { page: 'dust.html', roles: { dust: 'level2' } });
    const rowsD = [...logOf(dw).querySelectorAll('table.mathis-tbl tr')];
    const titleD = label => { const tr = rowsD.find(x => x.firstChild && x.firstChild.textContent === label); return tr ? tr.lastChild.getAttribute('title') : 'missing'; };
    assert('* dust figures: Tracking revenue, the total and the overdue and outstanding invoices say so',
      ['Revenue — Tracking', 'Revenue — total', 'Overdue invoices', 'Outstanding invoices'].every(l => titleD(l) === HELD), J(rowsD.map(x => [x.firstChild.textContent, x.lastChild.getAttribute('title')])));
    assert('  dust figures: Other Billing and EES revenue (no held line in either) do not', ['Revenue — Other Billing', 'Revenue — EES Other'].every(l => titleD(l) !== HELD),
      J(['Revenue — Other Billing', 'Revenue — EES Other'].map(titleD)));
    const ow = await render(D.dustOther, { page: 'dust.html', roles: { dust: 'level2' } });
    const rowsO = [...logOf(ow).querySelectorAll('table.mathis-tbl tr')];
    const titleO = label => { const tr = rowsO.find(x => x.firstChild && x.firstChild.textContent === label); return tr ? tr.lastChild.getAttribute('title') : 'missing'; };
    assert('* dust figures with a held line in Other Billing and in EES Other: those books\' revenue says so',
      ['Revenue — Other Billing', 'Revenue — EES Other'].every(l => titleO(l) === HELD), J(rowsO.map(x => [x.firstChild.textContent, x.lastChild.getAttribute('title')])));
    const custRows = rowsD.filter(x => x.children.length === 3 && x.parentNode.tagName === 'TBODY');
    const heldCust = custRows.filter(x => x.children[1].getAttribute('title') === HELD).map(x => x.children[0].textContent);
    assert('* dust figures: the held customers\' revenue says so, and only theirs', heldCust.length >= 1 && heldCust.length === ((D.dust.heldMarks || {}).customers || []).length
      && heldCust.every(n => /billed through Intercompany/.test(n)), J(heldCust));

    const ew = await render(D.exec, { page: 'executive.html', roles: { executive: 'level3', intercompany: 'level2' } });
    const exRow = div => [...logOf(ew).querySelectorAll('tbody tr')].find(tr => tr.firstChild.textContent.toLowerCase() === div.toLowerCase());
    assert('* executive: the intercompany row says so', exRow('Intercompany') && exRow('Intercompany').lastChild.getAttribute('title') === HELD,
      exRow('Intercompany') && exRow('Intercompany').outerHTML);
    const es = await render(D.execSales, { page: 'executive.html', roles: { executive: 'level3', turf: 'sales', paving: 'level1' } });
    const esRow = div => [...logOf(es).querySelectorAll('tbody tr')].find(tr => tr.firstChild.textContent.toLowerCase() === div.toLowerCase());
    assert('* executive, sales in Turf: Turf\'s row says so; Paving\'s dash (nothing on file) does not',
      esRow('Turf') && esRow('Turf').lastChild.getAttribute('title') === HELD && esRow('Paving') && /No value on file/.test(esRow('Paving').lastChild.getAttribute('title') || ''),
      J([esRow('Turf') && esRow('Turf').outerHTML, esRow('Paving') && esRow('Paving').outerHTML]));

    const jw = await render(D.jobsSales, { page: 'tracker.html', roles: { turf: 'sales' } });
    const heads = [...logOf(jw).querySelectorAll('thead th')].map(th => th.textContent);
    assert('* Turf sales\' jobs: the table is the job alone — no Contract, Spent, Proj. cost or Proj. profit column, no dash',
      J(heads) === J(['Job']) && !logOf(jw).querySelector('td.unk') && /Example Park Fields/.test(logOf(jw).textContent), J(heads));
    assert('* …and it says contract, cost and profit are not included at this level', /Contract, cost and profit are not included at your access level\./.test(logOf(jw).textContent),
      logOf(jw).textContent.slice(0, 400));
    // The quarry below level 3: its labor figures say so (from payHeld, the
    // one mark they carry), the rest do not; one held cell each, one note.
    const qw = await render(D.quarry, { page: 'quarry.html', roles: { quarry: 'level2' } });
    const rowsQ = [...logOf(qw).querySelectorAll('table.mathis-tbl tr')];
    const titleQ = label => { const tr = rowsQ.find(x => x.firstChild && x.firstChild.textContent === label); return tr ? tr.lastChild.getAttribute('title') : 'missing'; };
    assert('* quarry figures below level 3: variable cost, contribution per ton and break-even tons say so',
      ['Variable cost / ton', 'Contribution / ton', 'Break-even tons'].every(l => titleQ(l) === HELD), J(rowsQ.map(x => [x.firstChild.textContent, x.lastChild.getAttribute('title')])));
    assert('  sales, tons and price per ton do not', ['Sales', 'Tons sold', 'Avg price / ton'].every(l => titleQ(l) !== HELD && titleQ(l) !== 'missing'),
      J(['Sales', 'Tons sold', 'Avg price / ton'].map(titleQ)));
    const pitQ = rowsQ.find(x => x.parentNode.tagName === 'TBODY' && x.firstChild.textContent === 'Test Pit' && x.children.length === 4);
    assert('* …and the pit\'s crush cost says so, its sales do not', pitQ && pitQ.children[3].getAttribute('title') === HELD && pitQ.children[1].getAttribute('title') !== HELD,
      pitQ && pitQ.outerHTML);
    assert('  no "No value on file" anywhere in it', !/No value on file/.test(logOf(qw).innerHTML), logOf(qw).innerHTML.slice(0, 400));
    const heldTds = [...logOf(qw).querySelectorAll('td')].filter(td => td.getAttribute('title') === HELD);
    assert('* …each a single held cell drawn like every other (the dash, class "n unk held"), four in all, and one note naming them',
      heldTds.length === 4 && heldTds.every(td => td.className === 'n unk held' && td.textContent === '—')
        && (logOf(qw).textContent.match(/are not shown at your level: level 3 or admin in Quarry shows them\. Not zero\./g) || []).length === 1,
      J([heldTds.map(td => td.outerHTML), logOf(qw).textContent.slice(-400)]));
    const quw = await render(D.quarryUnread, { page: 'quarry.html', roles: { quarry: 'level2' } });
    const rowsQU = [...logOf(quw).querySelectorAll('table.mathis-tbl tr')];
    const titleQU = label => { const tr = rowsQU.find(x => x.firstChild && x.firstChild.textContent === label); return tr ? tr.lastChild.getAttribute('title') : 'missing'; };
    assert('* quarry figures below level 3 with the crushing log unread: the labor figures still say "Not shown at your level"',
      ['Variable cost / ton', 'Contribution / ton', 'Break-even tons'].every(l => titleQU(l) === HELD), J(rowsQU.map(x => [x.firstChild.textContent, x.lastChild.getAttribute('title')])));
    const noPay = d => { const { payHeld, heldMarks, ...rest } = d; return rest; };
    const q3w = await render(noPay(D.quarryUnread), { page: 'quarry.html', roles: { quarry: 'level2' } });
    assert('  (guard) without payHeld (a server before the Quarry pay change), the same unread figures say "could not be read", as before',
      [...logOf(q3w).querySelectorAll('table.mathis-tbl tr')].filter(x => x.firstChild && ['Variable cost / ton', 'Contribution / ton'].includes(x.firstChild.textContent))
        .every(x => /could not be read/.test(x.lastChild.textContent)), logOf(q3w).innerHTML.slice(0, 400));
    const eqw = await render(D.execQuarry, { page: 'executive.html', roles: { executive: 'level3', quarry: 'level2' } });
    const eqRow = [...logOf(eqw).querySelectorAll('tbody tr')].find(tr => tr.firstChild.textContent.toLowerCase() === 'quarry');
    assert('* executive, Quarry level 2: the quarry row says so', eqRow && eqRow.lastChild.getAttribute('title') === HELD
      && eqRow.lastChild.className === 'n unk held', eqRow && eqRow.outerHTML);
    // Only some of the money columns marked: the table keeps them all.
    const some = Object.assign(JSON.parse(J(D.jobsSales)), { heldMarks: { columns: ['contract'] } });
    const sw = await render(some, { page: 'tracker.html', roles: { turf: 'sales' } });
    const sHeads = [...logOf(sw).querySelectorAll('thead th')].map(th => th.textContent);
    assert('* a jobs table with only one money column marked keeps every column', sHeads.length === 5 && sHeads[0] === 'Job', J(sHeads));
    // A mark on a figure that is there: the figure is drawn, never a dash.
    const shown = JSON.parse(J(D.dust));
    shown.revenue.other = 300;
    shown.heldMarks = Object.assign({}, shown.heldMarks, { paths: ((shown.heldMarks || {}).paths || []).concat('revenue.other') });
    const shw = await render(shown, { page: 'dust.html', roles: { dust: 'level2' } });
    const otherRow = [...logOf(shw).querySelectorAll('table.mathis-tbl tr')].find(x => x.firstChild && x.firstChild.textContent === 'Revenue — Other Billing');
    assert('* a mark on a figure that is there: the figure is drawn, not a held dash', otherRow && /300/.test(otherRow.lastChild.textContent)
      && otherRow.lastChild.getAttribute('title') !== HELD, otherRow && otherRow.outerHTML);
  }

  console.log('\nBrowser: what could not be read says so, never "No value on file"');
  {
    const UNREAD = 'Could not be read just now. Unknown, not zero.';
    const NOVAL = 'No value on file. This is unknown, not zero.';
    const dw = await render(D.dustIcUnread, { page: 'dust.html', roles: { dust: 'level2' } });
    const rowsU = [...logOf(dw).querySelectorAll('table.mathis-tbl tr')];
    const cellU = label => { const tr = rowsU.find(x => x.firstChild && x.firstChild.textContent === label); return tr ? tr.lastChild : null; };
    const money = ['Revenue — Tracking', 'Revenue — Other Billing', 'Revenue — EES Other', 'Revenue — total', 'Overdue invoices', 'Outstanding invoices'];
    assert('* dust figures, the intercompany lists unread below level 3: every dollar figure says it could not be read, none "No value on file"',
      money.every(l => cellU(l) && cellU(l).getAttribute('title') === UNREAD && cellU(l).textContent === 'could not be read'),
      J(money.map(l => [l, cellU(l) && cellU(l).getAttribute('title')])));
    const custU = rowsU.filter(x => x.children.length === 3 && x.parentNode.tagName === 'TBODY');
    assert('  …each customer\'s revenue too', custU.length >= 2 && custU.every(x => x.children[1].getAttribute('title') === UNREAD),
      J(custU.map(x => [...x.children].map(td => [td.textContent, td.getAttribute('title')]))));
    assert('  …gallons drawn', cellU('Gallons') && cellU('Gallons').getAttribute('title') === null && /^[\d,.]+$/.test(cellU('Gallons').textContent),
      cellU('Gallons') && cellU('Gallons').outerHTML);
    const noteU = [...logOf(dw).querySelectorAll('.mathis-note')].map(n => n.textContent).join(' ');
    assert('  …and the note says the intercompany lists could not be read', /Could not read the intercompany lists that say which lines are billed through Intercompany/.test(noteU)
      && /Unavailable, not zero/.test(noteU), noteU);

    const qw = await render(D.dustQueryUnread, { page: 'dust.html', roles: { dust: 'level2' } });
    const heads = [...logOf(qw).querySelectorAll('thead th')].map(th => th.getAttribute('data-k'));
    const bodyRows = [...logOf(qw).querySelectorAll('tbody tr')];
    const colCells = k => bodyRows.map(tr => tr.children[heads.indexOf(k)]);
    assert('* the dust list in that state: its invoice totals and numbers say they could not be read, on every line',
      ['invoice_total', 'invoice_number'].every(k => colCells(k).length >= 2 && colCells(k).every(td => td.getAttribute('title') === UNREAD && td.textContent === 'could not be read')),
      bodyRows.map(tr => tr.innerHTML).join(' | ').slice(0, 600));
    const warnQ = (logOf(qw).querySelector('.mathis-q-warn') || {}).textContent || '';
    const noteQ = [...logOf(qw).querySelectorAll('.mathis-note')].map(n => n.textContent).join(' ');
    assert('  …the line under it names what could not be read; no "A dash is not recorded", and no "No value on file"',
      /Figures that could not be read: Rates, totals and invoice figures, on every line/.test(warnQ) && !/A dash is not recorded/.test(noteQ)
        && !logOf(qw).innerHTML.includes(NOVAL), J([warnQ, noteQ]));
    const gw = await render(D.dustGroupedUnread, { page: 'dust.html', roles: { dust: 'level2' } });
    const gk = D.dustGroupedUnread.columns.findIndex(c => /invoice_total/.test(c.key));
    const gRows = [...logOf(gw).querySelectorAll('tbody tr, tfoot tr')];
    assert('  grouped: each customer\'s sum and the total say they could not be read; the counts are drawn',
      gRows.length >= 2 && gRows.every(tr => tr.children[gk].getAttribute('title') === UNREAD), gRows.map(tr => tr.innerHTML).join(' | ').slice(0, 600));
    // unreadMarks without unreadFigures (nothing says what): ignored, the
    // plain dash drawn.
    const bare = (({ unreadFigures, ...rest }) => rest)(JSON.parse(J(D.dustQueryUnread)));
    const bw = await render(bare, { page: 'dust.html', roles: { dust: 'level2' } });
    assert('  a mark with nothing saying what could not be read is ignored (guard)', !logOf(bw).innerHTML.includes(UNREAD) && logOf(bw).innerHTML.includes(NOVAL));
  }

  console.log('\nBrowser: without the mark, exactly as before, whatever the login');
  {
    const cases = [['the intercompany list', D.icQuery], ['the grouped list', D.icGroupedHeld], ['intercompany figures', D.icHeld], ['dust figures', D.dust],
      ['dust figures with held Other Billing and EES lines', D.dustOther],
      ['the executive rollup', D.exec], ['the executive rollup, sales in Turf', D.execSales], ['Turf sales\' jobs', D.jobsSales],
      ['quarry figures', D.quarry], ['quarry figures with the crushing log unread', D.quarryUnread], ['the executive rollup, Quarry level 2', D.execQuarry]];
    // A quarry digest's mark is payHeld: without it (a server before the
    // Quarry pay change) it is drawn as the widget at the base drew it.
    const quarryCase = d => d === D.quarry || d === D.quarryUnread;
    for (const [name, d] of cases) {
      const bare = quarryCase(d) ? (({ payHeld, heldMarks, ...rest }) => rest)(d) : strip(d);
      const was = aboveRow(await render(bare, { widget: BASE_WIDGET }));
      let same = true, where = '';
      for (const roles of [{ trucking: 'admin' }, { turf: 'level1', trucking: 'level1' }, { turf: 'sales', dust: 'sales' }]) {
        const now = wordsAsBefore(aboveRow(await render(bare, { roles })));
        if (now !== was) { same = false; where = J(roles) + ' differs at ' + [...now].findIndex((c, i) => c !== was[i]); break; }
      }
      assert(`${name}, without ${quarryCase(d) ? 'payHeld' : 'heldMarks'}: drawn byte for byte as the widget at ${BASE} draws it, as admin, level 1 or sales`, same, where);
      assert(`  …with no "${HELD}" anywhere`, !logOf(await render(bare, { roles: { turf: 'sales' } })).innerHTML.includes(HELD));
    }
    const rowsUnder = w => [...logOf(w).children].filter(el => el.querySelector(':scope > .mathis-acts')).length;
    assert(`(control) what those checks leave out is the one row under the answer, in the widget at ${BASE} and now`,
      rowsUnder(await render(strip(D.dust), { widget: BASE_WIDGET })) === 1 && rowsUnder(await render(strip(D.dust))) === 1);
    const was = logOf(await render(D.jobsSales, { widget: BASE_WIDGET })).innerHTML;
    assert(`(control) the widget at ${BASE} draws Turf sales' jobs as four columns of "No value on file" dashes, marks or not`,
      (was.match(/No value on file/g) || []).length === 4 && !was.includes(HELD), was.slice(0, 300));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('  ✗ threw:', err && err.stack || err); process.exit(1); });
