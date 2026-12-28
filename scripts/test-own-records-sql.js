#!/usr/bin/env node
'use strict';
/**
 * Records saved before companies were separated are shown only to their own
 * company (api/lib/own-records.js), against a real PostgreSQL.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-own-records-sql.js
 *      (the database must exist with auth-schema.sql and neon-schema.sql loaded;
 *       its name must contain "test")
 *
 * The bare app_data keys 'fct_truck_division', 'fct_truck_division_lists',
 * 'dust_settings' and 'dust_lists' hold the main workspace's Truck Tracking
 * and Dust Control records from before companies were separated (the owner's
 * answer of 2026-12-25), and nothing in the rows says so. Every reader used
 * to hand them to a company with none of its own. This drives the real
 * handlers (api/truck-division.js,
 * api/dust-config.js) and the payroll readers (api/timesheet-entries.js,
 * api/timesheet-jobs.js) and pins:
 *   - a company with none of its own sees the empty state on every reader,
 *     and nothing old lands in its tables;
 *   - a tab that loaded the old record cannot save it under the company, on
 *     any save, while names a company adds itself are kept;
 *   - copies a company already holds stay with it;
 *   - the copy to the main workspace, FORCECORP, built in (and to a test
 *     owner named through FCT_TEST_OLD_RECORDS_OWNER): on production once,
 *     insert-only, never over a record it holds (that is recorded instead),
 *     its mirror tables no obstacle, one row however many reads at once, and
 *     a save before any read lands on the copy; off production only shown,
 *     its saves of a record it would be given the old one for refused, and
 *     nothing written;
 *   - one company's records never write another company's mirror rows, and
 *     ids another company holds do not make a company re-sync on every read;
 *   - only a save that carried old hauls (or customers, equipment) the
 *     company does not hold is filtered: a name put back, or a list that
 *     happens to match an old one, is stored as sent; such a save is laid
 *     over what is stored, so it cannot wipe colleagues' work; and the old
 *     deleted-names record and a margin a browser kept stay out;
 *   - hauls a company holds in its own Intercompany list are its copies;
 *   - Dust Control keeps showing copies whose ids another company holds;
 *   - a preview writes nothing old for the main workspace, payroll there
 *     prices nothing from it, and the copy is made at most once;
 *   - every other company (the invented ZZTESTCO) is shown nothing old;
 *   - the bare rows themselves are never changed.
 * Invented companies OWNERCO, OTHERCO, ZZTESTCO; invented names and round
 * figures.
 *
 * DESTRUCTIVE: deletes OWNERCO's and OTHERCO's trucking and dust rows, and
 * FORCECORP's and ZZTESTCO's four Truck Tracking and Dust Control keys, their
 * old_records_copied markers and their trucking and dust table rows (no other
 * FORCECORP key), before every case and when it ends. The four bare keys it
 * writes are put back as they were before it ran (none, on a fresh database)
 * when it ends.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

process.env.NODE_ENV = 'test';
delete process.env.FCT_TEST_OLD_RECORDS_OWNER;
delete process.env.VERCEL_ENV;

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}

const ROOT  = path.resolve(__dirname, '..');
const OWNER = 'OWNERCO';
const OTHER = 'OTHERCO';
const pool  = new Pool({ connectionString: URL, max: 6 });
const q = (t, v) => pool.query(t, v).then(r => r.rows);

// neon's tagged template over pg. Counts what is in flight, so a case can
// wait for the fire-and-forget syncs, and logs every statement.
let pending = 0;
const statements = [];
function makeSql() {
  return (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    statements.push(text.replace(/\s+/g, ' ').trim());
    pending++;
    return pool.query(text, values).then(r => r.rows).finally(() => { pending--; });
  };
}
const sql = makeSql();
async function settle() {
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 4; i++) {
    await new Promise(r => setTimeout(r, 50));
    quiet = pending === 0 ? quiet + 1 : 0;
  }
}

let who = null;
const pay = co => ({
  companyCode: co, userId: 1, username: 'ownrec', role: 'admin', isPlatformAdmin: false,
  divisionRoles: { trucking: 'admin', dust: 'admin', payroll: 'admin', timesheet: 'admin' },
  allowedDivisions: ['trucking', 'dust', 'payroll', 'timesheet'],
});
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql() };
  if (request === './lib/auth' || request === '../lib/auth') {
    const real = origLoad.apply(this, arguments);
    return { ...real, requireAuth: async () => who };
  }
  return origLoad.apply(this, arguments);
};

// Copies are logged; count them.
const copyLog = [];
const origLog = console.log;
console.log = (...a) => {
  const line = a.join(' ');
  if (/\[own-records\] copied/.test(line)) copyLog.push(line);
  if (/^\[own-records\]/.test(line)) return;
  origLog(...a);
};
const origWarn = console.warn;
console.warn = (...a) => { if (/^\[(own-records|truck-division|dust-config)\]/.test(String(a[0]))) return; origWarn(...a); };

const truckDivision = require(path.join(ROOT, 'api', 'truck-division.js'));
const dustConfig    = require(path.join(ROOT, 'api', 'dust-config.js'));
const dataKey       = require(path.join(ROOT, 'api', 'data', '[key].js'));
const TS            = require(path.join(ROOT, 'api', 'timesheet-entries.js'))._test;
const { truckingJobs } = require(path.join(ROOT, 'api', 'timesheet-jobs.js'))._test;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; origLog(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const canon = v => Array.isArray(v) ? v.map(canon)
  : (v && typeof v === 'object') ? Object.keys(v).sort().reduce((o, k) => (o[k] = canon(v[k]), o), {}) : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const J = v => JSON.stringify(v);

async function call(handler, co, method, { query = {}, body } = {}, as) {
  who = as || pay(co);
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method, query, headers: {}, body: body === undefined ? {} : body }, res);
  return res;
}
const truckGet   = (co, query) => call(truckDivision, co, 'GET', { query: query || {} });
const truckPut   = (co, body)  => call(truckDivision, co, 'PUT', { body });
const dustGet    = co => call(dustConfig, co, 'GET');
const dustPut    = (co, body) => call(dustConfig, co, 'PUT', { body });
const dataPut    = (co, key, body, as) => call(dataKey, co, 'PUT', { query: { key }, body }, as);
// A login of one division and level (invented), not an admin.
const payAt = (co, division, level) => ({
  companyCode: co, userId: 2, username: 'ownrec' + level, role: 'user', isPlatformAdmin: false,
  divisionRoles: { [division]: level }, allowedDivisions: [division],
});

// What the pages are told, word for word (api/lib/own-records.js).
const PREVIEW_WORDS = 'Not saved: a preview does not save the main workspace\'s Truck Tracking or Dust Control records '
  + 'until they have been opened once on the live site.';
const TRUCK_PREVIEW_WORDS = PREVIEW_WORDS
  + ' Make this change on the live site: this page goes back to the saved records within a minute. Until then:';
const LEFT_OUT_WORDS = 'The hauls from before companies were separated that this page still shows were not saved: '
  + 'they belong to the main workspace. Everything else was saved. Reload this page to see only this company\'s own hauls.';
// A Truck Tracking save that left out old hauls: the rest stored, and said so.
const leftOut = r => r.statusCode === 409 && Boolean(r.body) && r.body.saved === true && r.body.detail === LEFT_OUT_WORDS;

// ── The old records (invented) ──────────────────────────────────────────────
const haul = (id, driver, customer, fee) => ({
  id, task_number: '', actual_date: '2026-01-05', driver, unit: 'Old Unit 1', actual_start: '07:00',
  actual_end: '15:00', total_hours: '8', haul_fee: fee, customer, description: '', division: '',
  notes: '', qb_invoice: '', invoiced_date: '', invoice_sent_date: '', invoice_status: 'Unpaid', date_paid: '',
});
const OLD = {
  fct_truck_division: [
    haul('old-h1', 'Test Driver One',   'Example Customer A', '100'),
    haul('old-h2', 'Test Driver Two',   'Example Customer B', '90'),
    haul('old-h3', 'Test Driver Three', 'Example Customer C', '80'),
    // A driver the old lists do not name: the page adds a row's driver to
    // its lists when it is missing there.
    haul('old-h4', 'Test Driver Five',  'Example Customer A', '100'),
  ],
  fct_truck_division_lists: {
    drivers:   ['Test Driver One', 'Test Driver Two', 'Test Driver Three'],
    customers: ['Example Customer A', 'Example Customer B', 'Example Customer C'],
    units:     [{ name: 'Old Unit 1', number: '1', type: '' }, { name: 'Old Unit 2', number: '2', type: '' },
                { name: 'Old Unit 3', number: '3', type: '' }],
    rates:     { 'Example Customer A': '100', 'Example Customer B': '90', 'Example Customer C': '80' },
    locations: ['Old Pit 1', 'Old Pit 2', 'Old Pit 3'],
    notDrivers: ['olduserone'],
    icKeep:    ['Example Customer A'],
    removed:   { drivers: ['Old Gone Driver'], customers: ['Old Gone Customer'], units: ['Old Gone Unit'],
                 materials: [], unitNumbers: { 'Old Gone Unit': '77' }, unitTypes: { 'Old Gone Unit': 'Tri' } },
  },
  dust_settings: { ub_rate: 0.5, profit_margin: { base_gal: 100, base_rate: 1.5, soap_gal: 10, soap_rate: 2.5,
    water_gal: 1000, water_rate: 0.01, mix_parts: 10, charge_basis: 'invoice', charge: 0.4 } },
  dust_lists: {
    equipment: [{ id: 'old-eq1', name: 'Old Truck 1', unit_number: '1', vehicle_rate: 100 },
                { id: 'old-eq2', name: 'Old Truck 2', unit_number: '2', vehicle_rate: 50 }],
    employees: ['Test Employee One', 'Test Employee Two', 'Test Employee Three'],
    companies: [
      { id: 'old-co1', name: 'Example Customer A', tier: '', v1_rate: 100, v2_rate: 50, ub_rate: null,
        locations: [{ id: 'old-loc1', name: 'Example Pad 1', state: 'PA' }], men: [{ id: 'old-man1', name: 'Test Man One' }] },
      { id: 'old-co2', name: 'Example Customer B', tier: '', v1_rate: 90, v2_rate: 40, ub_rate: null,
        locations: [], men: [] },
    ],
    materials: ['Material A', 'Material B', 'Material C'],
    states:    ['PA', 'OH', 'WV'],
    mu:        ['Gal', 'Ton', 'Load'],
    employee_rates: { 'Test Employee One': 25, 'Test Employee Two': 30, 'Test Employee Three': 35 },
    cost_codes: [{ id: 'old-cc1', code: '100', sub_codes: [] }],
  },
};
const OLD_KEYS = Object.keys(OLD);
const OLD_IDS  = OLD.fct_truck_division.map(h => h.id);

async function oldSnapshot() {
  return q(`SELECT key, value::text AS v, updated_at::text AS at FROM app_data WHERE key = ANY($1) ORDER BY key`, [OLD_KEYS]);
}

// The main workspace (built in) and an invented second company. Only their
// Truck Tracking and Dust Control rows are touched: other suites keep
// FORCECORP rows of their own (FORCECORP:fct_lists, ...).
const MAIN = 'FORCECORP';
const ZZ   = 'ZZTESTCO';
const OLD_LIST_NAMES = ['truck_drivers', 'truck_customers', 'dust_employees', 'dust_materials', 'dust_states', 'dust_mu'];
async function reset() {
  await settle();
  for (const co of [OWNER, OTHER, MAIN, ZZ]) {
    await q(`INSERT INTO companies (code, name) VALUES ($1, $1) ON CONFLICT (code) DO NOTHING`, [co]);
  }
  const cos = [OWNER, OTHER, MAIN, ZZ];
  await q(`DELETE FROM truck_division_entries WHERE company_code = ANY($1)`, [cos]);
  await q(`DELETE FROM truck_division_units WHERE company_code = ANY($1)`, [cos]);
  await q(`DELETE FROM dust_companies WHERE company_code = ANY($1)`, [cos]);
  await q(`DELETE FROM dust_equipment WHERE company_code = ANY($1)`, [cos]);
  await q(`DELETE FROM dust_settings WHERE company_code = ANY($1)`, [cos]);
  await q(`DELETE FROM dropdown_lists WHERE company_code = ANY($1) AND (company_code = ANY($2) OR list_name = ANY($3))`,
    [cos, [OWNER, OTHER], OLD_LIST_NAMES]);
  await q(`DELETE FROM app_data WHERE key LIKE 'OWNERCO:%' OR key LIKE 'OTHERCO:%'`);
  await q(`DELETE FROM app_data WHERE key = ANY($1)`,
    [[...[MAIN, ZZ].flatMap(co => [...OLD_KEYS, 'old_records_copied'].map(k => co + ':' + k)), ZZ + ':fct_intercompany_billing_entries']]);
  delete process.env.FCT_TEST_OLD_RECORDS_OWNER;
  delete process.env.VERCEL_ENV;
  delete process.env.DEFAULT_COMPANY_CODE;
  process.env.NODE_ENV = 'test';
  copyLog.length = 0;
}
const own = async (co, key) => {
  const r = await q(`SELECT value, updated_at::text AS at FROM app_data WHERE key = $1`, [co + ':' + key]);
  return r[0] || null;
};
const setOwn = (co, key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [co + ':' + key, JSON.stringify(value)]);
const ids = v => (Array.isArray(v) ? v : []).map(x => x && x.id);
const at  = r => (r ? r.at : null);
const val = r => (r ? r.value : null);
const col = async (text, vals) => (await q(text, vals)).map(r => Object.values(r)[0]);

const emptyTruckLists = { drivers: [], customers: [], units: [], rates: {} };
const emptyDustLists = { equipment: [], employees: [], companies: [], materials: [], states: [], mu: [], employee_rates: {}, cost_codes: [] };

// The four bare rows as they were before this suite ran, put back at its end
// so that no later suite on the same database finds them.
let PRIOR = null;
async function restorePrior() {
  if (!PRIOR) return;
  await q(`DELETE FROM app_data WHERE key = ANY($1)`, [OLD_KEYS]);
  for (const r of PRIOR) {
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3::timestamptz)`, [r.key, r.v, r.at]);
  }
}

(async () => {
  PRIOR = await q(`SELECT key, value::text AS v, updated_at::text AS at FROM app_data WHERE key = ANY($1)`, [OLD_KEYS]);
  // The four bare rows, written once and never again by this suite.
  await q(`DELETE FROM app_data WHERE key = ANY($1)`, [OLD_KEYS]);
  for (const k of OLD_KEYS) {
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - INTERVAL '200 days')`, [k, JSON.stringify(OLD[k])]);
  }
  const OLD_AT_START = await oldSnapshot();

  // ═══════════════════════════════════════════════════════════════════════
  origLog('\n[a company with none of its own sees the empty state]');
  await reset();
  {
    const r = await truckGet(OTHER);
    assert('Truck Tracking: no old hauls', r.statusCode === 200 && Array.isArray(r.body.entries) && r.body.entries.length === 0,
      J(r.body && r.body.entries && r.body.entries.map(e => e.id)));
    const l = (r.body && r.body.lists) || {};
    assert('Truck Tracking: no old drivers, customers or units',
      !(l.drivers || []).length && !(l.customers || []).length && !(l.units || []).length, J(l));
    assert('Truck Tracking: no old customer prices', !l.rates || !Object.keys(l.rates).length, J(l.rates));
    const r2 = await truckGet(OTHER, { lists: '1' });
    assert('the rosters alone (?lists=1): no old units, drivers or prices',
      r2.statusCode === 200 && !r2.body.lists.units.length && !r2.body.lists.drivers.length
      && !Object.keys(r2.body.lists.rates || {}).length, J(r2.body.lists));
    const d = await dustGet(OTHER);
    const dl = (d.body && d.body.lists) || {};
    assert('Dust Control: no old customers, equipment or employees',
      d.statusCode === 200 && !(dl.companies || []).length && !(dl.equipment || []).length && !(dl.employees || []).length,
      J(dl));
    assert('Dust Control: no old employee pay rates', !Object.keys(dl.employee_rates || {}).length, J(dl.employee_rates));
    assert('Dust Control: not the old UB rate or margin',
      d.body.settings.ub_rate === 0 && (d.body.settings.profit_margin == null), J(d.body.settings));
    await settle();
    const tde = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [OTHER]);
    const dco = await col(`SELECT id FROM dust_companies WHERE company_code = $1`, [OTHER]);
    const deq = await col(`SELECT id FROM dust_equipment WHERE company_code = $1`, [OTHER]);
    const ddl = await col(`SELECT value FROM dropdown_lists WHERE company_code = $1`, [OTHER]);
    assert('and no read copies anything old into its tables',
      !tde.length && !dco.length && !deq.length && !ddl.length, J({ tde, dco, deq, ddl }));
    assert('nor under its own keys', !(await own(OTHER, 'fct_truck_division')) && !(await own(OTHER, 'dust_lists')));
  }

  origLog('\n[payroll and the job pickers read only the company\'s own lists]');
  await reset();
  {
    const entry = (over = {}) => ({
      id: 9101, company_code: OTHER, username: 'tdriver', entry_type: 'daily', division: 'trucking',
      work_date: '2026-07-06', job_id: 'Example Customer A', job_label: 'Example Customer A',
      start_time: '07:00', end_time: '15:00', computed_hours: 8, notes: '', truck_unit: '', truck_description: '',
      ...over,
    });
    const row = await TS.insertTruckingRow(sql, OTHER, entry());
    assert('a haul is not priced from the old customer prices',
      row && row.haul_fee !== 100 && row.haul_fee !== '100', J(row && row.haul_fee));
    assert('a driver is not named from the old roster',
      (await TS.matchTruckingDriver(sql, OTHER, 'testdriverone')) === 'testdriverone');
    assert('a dust employee is not named from the old roster',
      (await TS.matchDustEmployee(sql, OTHER, 'testemployeeone')) === 'testemployeeone');
    const jobs = await truckingJobs(sql, OTHER);
    assert('the trucking job picker offers no old customer', !jobs.some(j => /Example Customer/.test(j.label)), J(jobs));
    const opts = await TS.dustOptionsForEntry(sql, OTHER, { job_id: '', job_label: '' }, '', { withLists: true }).catch(e => ({ err: e.message }));
    assert('the approve modal offers no old material or MU',
      opts && !opts.err && !(opts.materials || []).some(m => /^Material [ABC]$/.test(m)) && !(opts.mu || []).includes('Gal'),
      J(opts && (opts.err || { materials: opts.materials, mu: opts.mu })));

    // And its own lists are used, so the above is not a reader that reads nothing.
    await setOwn(OTHER, 'fct_truck_division_lists', { drivers: ['Own Driver Nine'], customers: ['Own Customer'], units: [], rates: { 'Own Customer': '70' } });
    await setOwn(OTHER, 'dust_lists', { ...emptyDustLists, employees: ['Own Employee Nine'] });
    const row2 = await TS.insertTruckingRow(sql, OTHER, entry({ id: 9102, job_id: 'Own Customer', job_label: 'Own Customer' }));
    assert('(control) its own price is used', row2 && Number(row2.haul_fee) === 70, J(row2 && row2.haul_fee));
    assert('(control) its own driver roster is used',
      (await TS.matchTruckingDriver(sql, OTHER, 'owndrivernine')) === 'Own Driver Nine');
    assert('(control) its own dust roster is used',
      (await TS.matchDustEmployee(sql, OTHER, 'ownemployeenine')) === 'Own Employee Nine');
    assert('(control) its own customers are offered', J((await truckingJobs(sql, OTHER)).map(j => j.label)) === J(['Own Customer']));
  }

  origLog('\n[a first Dust Control settings save takes nothing old]');
  await reset();
  {
    const r = await dustPut(OTHER, { settings: { ub_rate: 0.5, ub_rate_base: 0.5 } });
    const s = await own(OTHER, 'dust_settings');
    assert('it answers 200', r.statusCode === 200, `${r.statusCode} ${J(r.body)}`);
    assert('the old margin is not copied into its settings', s && s.value && s.value.profit_margin === undefined, J(s && s.value));
    const rate = await col(`SELECT ub_rate::float FROM dust_settings WHERE company_code = $1`, [OTHER]);
    assert('nor is the old UB rate taken as its own (the page did not change it)',
      rate.length === 1 && rate[0] === 0 && s.value.ub_rate === 0, J({ rate, blob: s && s.value }));
  }

  origLog('\n[a tab that loaded the old record cannot save it, save after save]');
  await reset();
  {
    const mine = haul('oth-h1', 'Test Driver Four', 'Own Customer', '70');
    const body = {
      entries: [...OLD.fct_truck_division, mine],
      lists: {
        drivers:   [...OLD.fct_truck_division_lists.drivers, 'Test Driver Four'],
        customers: [...OLD.fct_truck_division_lists.customers, 'Own Customer'],
        units:     [...OLD.fct_truck_division_lists.units, { name: 'Own Unit 9', number: '9', type: '' }],
        rates:     { ...OLD.fct_truck_division_lists.rates, 'Own Customer': '70' },
        locations: [...OLD.fct_truck_division_lists.locations, 'Own Pit 9'],
        notDrivers: [...OLD.fct_truck_division_lists.notDrivers],
        icKeep:    [...OLD.fct_truck_division_lists.icKeep],
        removed:   [],
      },
    };
    for (const n of [1, 2]) {
      const r = await truckPut(OTHER, JSON.parse(J(body)));
      await settle();
      const e = await own(OTHER, 'fct_truck_division');
      const l = await own(OTHER, 'fct_truck_division_lists');
      assert(`Truck Tracking save ${n}: says in plain words the old hauls were not saved and the rest was`, leftOut(r), `${r.statusCode} ${J(r.body)}`);
      assert(`Truck Tracking save ${n}: only its own haul is stored`, e && same(ids(e.value), ['oth-h1']), J(e && ids(e.value)));
      assert(`Truck Tracking save ${n}: only its own driver, customer, unit and price`,
        l && same(l.value.drivers, ['Test Driver Four']) && same(l.value.customers, ['Own Customer'])
        && same(l.value.units.map(u => u.name), ['Own Unit 9']) && same(l.value.rates, { 'Own Customer': '70' }),
        J(l && l.value));
      assert(`Truck Tracking save ${n}: no old pits, sign-ins or Intercompany pooling choice`,
        l && same(l.value.locations, ['Own Pit 9']) && !('notDrivers' in l.value) && !('icKeep' in l.value), J(l && l.value));
      const tde = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1 ORDER BY id`, [OTHER]);
      const drv = await col(`SELECT value FROM dropdown_lists WHERE company_code = $1 AND list_name = 'truck_drivers'`, [OTHER]);
      assert(`Truck Tracking save ${n}: nor in its tables`, same(tde, ['oth-h1']) && same(drv, ['Test Driver Four']), J({ tde, drv }));
    }
    // An edit of an old row alone: the tab never saw what the company holds.
    const r3 = await truckPut(OTHER, { entries: JSON.parse(J(OLD.fct_truck_division)), lists: JSON.parse(J(body.lists)) });
    const e3 = await own(OTHER, 'fct_truck_division');
    assert('a save carrying only old hauls leaves the stored hauls as they are',
      leftOut(r3) && e3 && same(ids(e3.value), ['oth-h1']), `${r3.statusCode} ${J(e3 && ids(e3.value))}`);

    const dbody = {
      settings: { ub_rate: 0.5, ub_rate_base: 0.5 },
      lists: {
        ...JSON.parse(J(OLD.dust_lists)),
        employees: [...OLD.dust_lists.employees, 'Test Employee Four'],
        companies: [...JSON.parse(J(OLD.dust_lists.companies)),
          { id: 'oth-co1', name: 'Own Customer', tier: '', v1_rate: 70, v2_rate: null, ub_rate: null, locations: [], men: [] }],
        materials: [...OLD.dust_lists.materials, 'Own Material'],
        employee_rates: { ...OLD.dust_lists.employee_rates, 'Test Employee Four': 40 },
      },
    };
    for (const n of [1, 2]) {
      const r = await dustPut(OTHER, JSON.parse(J(dbody)));
      const l = await own(OTHER, 'dust_lists');
      const v = (l && l.value) || {};
      assert(`Dust Control save ${n}: answers 200`, r.statusCode === 200, `${r.statusCode} ${J(r.body)}`);
      assert(`Dust Control save ${n}: only its own customer, no old equipment or cost code`,
        same(ids(v.companies), ['oth-co1']) && !(v.equipment || []).length && !(v.cost_codes || []).length, J(v));
      assert(`Dust Control save ${n}: only its own employee, material and pay rate`,
        same(v.employees, ['Test Employee Four']) && same(v.materials, ['Own Material'])
        && same(v.employee_rates, { 'Test Employee Four': 40 }) && !(v.states || []).length && !(v.mu || []).length, J(v));
      const dco = await col(`SELECT id FROM dust_companies WHERE company_code = $1`, [OTHER]);
      const deq = await col(`SELECT id FROM dust_equipment WHERE company_code = $1`, [OTHER]);
      const emp = await col(`SELECT value FROM dropdown_lists WHERE company_code = $1 AND list_name = 'dust_employees'`, [OTHER]);
      assert(`Dust Control save ${n}: nor in its tables`,
        same(dco, ['oth-co1']) && !deq.length && same(emp, ['Test Employee Four']), J({ dco, deq, emp }));
    }
  }

  origLog('\n[a name a company adds itself is kept, even one the old record has]');
  await reset();
  {
    const r = await truckPut(OTHER, {
      entries: [haul('oth-h2', 'Test Driver One', 'Own Customer', '70')],
      lists: { drivers: ['Test Driver One'], customers: ['Own Customer'], units: [], rates: {} },
    });
    const l = await own(OTHER, 'fct_truck_division_lists');
    assert('Truck Tracking: a driver typed in that the old roster also has is kept',
      r.statusCode === 200 && l && same(l.value.drivers, ['Test Driver One']), J(l && l.value));
    const d = await dustPut(OTHER, { lists: { ...emptyDustLists, employees: ['Test Employee One'] } });
    const dl = await own(OTHER, 'dust_lists');
    assert('Dust Control: an employee added that the old roster also has is kept',
      d.statusCode === 200 && dl && same(dl.value.employees, ['Test Employee One']), `${d.statusCode} ${J(dl && dl.value)}`);
  }

  origLog('\n[copies a company already holds stay with it]');
  await reset();
  {
    await setOwn(OTHER, 'fct_truck_division', [OLD.fct_truck_division[0]]);
    await setOwn(OTHER, 'fct_truck_division_lists', { drivers: ['Test Driver One'], customers: ['Example Customer A'], units: [], rates: { 'Example Customer A': '100' } });
    let r = await truckPut(OTHER, {
      entries: [OLD.fct_truck_division[0], haul('oth-h3', 'Test Driver One', 'Example Customer A', '100')],
      lists: { drivers: ['Test Driver One'], customers: ['Example Customer A'], units: [], rates: { 'Example Customer A': '100' } },
    });
    let e = await own(OTHER, 'fct_truck_division');
    let l = await own(OTHER, 'fct_truck_division_lists');
    assert('its own copy of an old haul, driver, customer and price is kept',
      r.statusCode === 200 && same(ids(val(e)), ['old-h1', 'oth-h3']) && same((val(l) || {}).drivers, ['Test Driver One'])
      && same((val(l) || {}).rates, { 'Example Customer A': '100' }), J({ e: ids(val(e)), l: val(l) }));
    r = await truckPut(OTHER, {
      entries: [OLD.fct_truck_division[0], OLD.fct_truck_division[1], haul('oth-h3', 'Test Driver One', 'Example Customer A', '100')],
      lists: { drivers: ['Test Driver One', 'Test Driver Two'], customers: ['Example Customer A', 'Example Customer B'], units: [],
               rates: { 'Example Customer A': '100', 'Example Customer B': '90' } },
    });
    e = await own(OTHER, 'fct_truck_division');
    l = await own(OTHER, 'fct_truck_division_lists');
    assert('an old haul it does not hold is still left out beside them',
      leftOut(r) && same(ids(val(e)), ['old-h1', 'oth-h3']), J(ids(val(e))));
    const lv = val(l) || {};
    assert('and with it the old names and prices it does not hold, while its own stay',
      same(lv.drivers, ['Test Driver One']) && same(lv.customers, ['Example Customer A'])
      && same(lv.rates, { 'Example Customer A': '100' }), J(lv));

    await setOwn(OTHER, 'dust_lists', { ...emptyDustLists, companies: [JSON.parse(J(OLD.dust_lists.companies[0]))], employees: ['Test Employee One'] });
    const d = await dustPut(OTHER, { lists: { ...emptyDustLists, companies: JSON.parse(J(OLD.dust_lists.companies)), employees: ['Test Employee One', 'Test Employee Two'] } });
    const dl = await own(OTHER, 'dust_lists');
    assert('Dust Control: its own copy of an old customer is kept, an old one it does not hold is left out',
      d.statusCode === 200 && same(ids((val(dl) || {}).companies), ['old-co1']) && same((val(dl) || {}).employees, ['Test Employee One']),
      `${d.statusCode} ${J(val(dl))}`);
  }

  origLog('\n[the main workspace is FORCECORP, built in]');
  // No test owner named: the built-in owner decides.
  const onProd = () => { process.env.VERCEL_ENV = 'production'; };
  const onPreview = () => { process.env.VERCEL_ENV = 'preview'; };
  const mainState = async () => ({
    keys: await q(`SELECT key, value::text AS v FROM app_data WHERE key LIKE 'FORCECORP:%' AND key = ANY($1) ORDER BY key`,
      [[...OLD_KEYS, 'old_records_copied'].map(k => MAIN + ':' + k)]),
    tde:  await col(`SELECT id FROM truck_division_entries WHERE company_code = $1 ORDER BY id`, [MAIN]),
    dd:   await q(`SELECT list_name, value FROM dropdown_lists WHERE company_code = $1 AND list_name = ANY($2) ORDER BY 1, 2`, [MAIN, OLD_LIST_NAMES]),
    tdu:  await col(`SELECT name FROM truck_division_units WHERE company_code = $1 ORDER BY 1`, [MAIN]),
    dco:  await col(`SELECT id FROM dust_companies WHERE company_code = $1 ORDER BY 1`, [MAIN]),
    deq:  await col(`SELECT id FROM dust_equipment WHERE company_code = $1 ORDER BY 1`, [MAIN]),
    ds:   await q(`SELECT ub_rate::float AS ub FROM dust_settings WHERE company_code = $1`, [MAIN]),
  });
  await reset();
  {
    const r = await truckGet(OWNER);
    const d = await dustGet(OWNER);
    await settle();
    assert('a company that is not the main workspace sees the empty state (no test owner named)',
      r.body.entries.length === 0 && !(d.body.lists.companies || []).length && d.body.settings.ub_rate === 0,
      J({ entries: r.body.entries.length, companies: (d.body.lists.companies || []).length, ub: d.body.settings.ub_rate }));
    const keys = await col(`SELECT key FROM app_data WHERE key LIKE 'OWNERCO:%'`);
    assert('and nothing is copied to it', !keys.length && !copyLog.length, J({ keys, copyLog }));
  }
  await reset(); onProd();
  {
    const r = await truckGet(MAIN);
    const e = await own(MAIN, 'fct_truck_division');
    const l = await own(MAIN, 'fct_truck_division_lists');
    assert('FORCECORP with nothing of its own, on production: its first Truck Tracking read shows the old hauls',
      r.statusCode === 200 && same(ids(r.body.entries), OLD_IDS), J(ids(r.body && r.body.entries)));
    assert('and copies both old Truck Tracking records under its own key',
      same(val(e), OLD.fct_truck_division) && same(val(l), OLD.fct_truck_division_lists), J({ e: !!e, l: !!l }));
    const d = await dustGet(MAIN);
    const ds = await own(MAIN, 'dust_settings');
    const dl = await own(MAIN, 'dust_lists');
    assert('its first Dust Control read copies both old Dust Control records and shows them',
      same(val(ds), OLD.dust_settings) && same(val(dl), OLD.dust_lists) && d.body.settings.ub_rate === 0.5
      && same(ids(d.body.lists.companies), ['old-co1', 'old-co2']), J({ ds: !!ds, dl: !!dl, ub: d.body.settings.ub_rate }));
    const mark = val(await own(MAIN, 'old_records_copied')) || {};
    assert('each copy is recorded under FORCECORP\'s own name and logged once',
      OLD_KEYS.every(k => typeof mark[k] === 'string' && !/held/.test(mark[k])) && copyLog.length === 4, J({ mark, copyLog }));
    await settle();
    const before = await mainState();
    const r2 = await truckGet(MAIN);
    await truckGet(MAIN, { lists: '1' });
    await dustGet(MAIN);
    await settle();
    const e2 = await own(MAIN, 'fct_truck_division');
    assert('a second read copies nothing', copyLog.length === 4 && at(e2) === at(e) && same(ids(r2.body.entries), OLD_IDS)
      && same((await mainState()).keys, before.keys), J({ copies: copyLog.length }));
  }
  await reset(); onProd();
  {
    // FORCECORP's rosters, units and dust customers are in its tables, but it
    // has no records of its own: it was served the old records' fields then,
    // and is given the copy now.
    await q(`INSERT INTO dropdown_lists (company_code, list_name, value, sort_order) VALUES ($1, 'truck_drivers', 'Own Driver Nine', 0)`, [MAIN]);
    await q(`INSERT INTO truck_division_units (company_code, name, number, type, sort_order) VALUES ($1, 'Own Unit 9', '9', '', 0)`, [MAIN]);
    await q(`INSERT INTO dust_companies (id, company_code, name, tier) VALUES ('main-co1', $1, 'Own Customer', '')`, [MAIN]);
    const r  = await truckGet(MAIN);
    const rl = await truckGet(MAIN, { lists: '1' });
    const d  = await dustGet(MAIN);
    await settle();
    const L = OLD.fct_truck_division_lists;
    const lists = (r.body && r.body.lists) || {};
    assert('FORCECORP with rosters, units and dust customers in its tables but no records: the first read copies',
      same(val(await own(MAIN, 'fct_truck_division')), OLD.fct_truck_division)
      && same(val(await own(MAIN, 'fct_truck_division_lists')), L)
      && same(val(await own(MAIN, 'dust_lists')), OLD.dust_lists), J(copyLog));
    assert('and the Truck Tracking answer carries the old record\'s rates, removed names, sign-ins that are not drivers and pooling choice, as before',
      same(lists.rates, L.rates) && same(lists.removed, L.removed) && same(lists.notDrivers, L.notDrivers) && same(lists.icKeep, L.icKeep)
      && same(ids(r.body.entries), OLD_IDS), J(lists));
    assert('the rosters answer (?lists=1) carries the old prices and rosters, as before',
      same(rl.body.lists.rates, L.rates) && same(rl.body.lists.drivers, L.drivers), J(rl.body.lists));
    const dlist = (d.body && d.body.lists) || {};
    assert('and the Dust Control answer the old employee pay rates and cost codes, as before',
      same(dlist.employee_rates, OLD.dust_lists.employee_rates) && same(dlist.cost_codes, OLD.dust_lists.cost_codes)
      && d.body.settings.ub_rate === 0.5, J({ er: dlist.employee_rates, cc: dlist.cost_codes, ub: d.body.settings.ub_rate }));
  }
  await reset(); onPreview();
  {
    const before = await mainState();
    const r = await truckGet(MAIN);
    const d = await dustGet(MAIN);
    await settle();
    assert('on a preview FORCECORP is shown the old records', same(ids(r.body.entries), OLD_IDS) && d.body.settings.ub_rate === 0.5
      && same(ids(d.body.lists.companies), ['old-co1', 'old-co2']), J({ e: ids(r.body.entries), ub: d.body.settings.ub_rate }));
    assert('and nothing is written: no key, no marker, no table row', same(await mainState(), before), J(await mainState()));

    const tp = await truckPut(MAIN, { entries: [...JSON.parse(J(r.body.entries)), haul('main-h1', 'Own Driver Nine', 'Own Customer', '70')],
      lists: JSON.parse(J(r.body.lists)) });
    const dp = await dustPut(MAIN, { settings: { ub_rate: 0.75, ub_rate_base: 0.5 }, lists: JSON.parse(J(d.body.lists)) });
    await settle();
    assert('a preview refuses its Truck Tracking save with one new haul, in plain words',
      tp.statusCode === 409 && (tp.body || {}).detail === TRUCK_PREVIEW_WORDS, `${tp.statusCode} ${J(tp.body)}`);
    assert('and its Dust Control settings save', dp.statusCode === 409 && (dp.body || {}).detail === PREVIEW_WORDS, `${dp.statusCode} ${J(dp.body)}`);
    const dl = await dustPut(MAIN, { lists: JSON.parse(J(d.body.lists)) });
    const dsOnly = await dustPut(MAIN, { settings: { ub_rate: 0.75, ub_rate_base: 0.5 } });
    assert('and a lists-only or a settings-only Dust Control save', dl.statusCode === 409 && dsOnly.statusCode === 409,
      `${dl.statusCode} ${dsOnly.statusCode}`);
    await settle();
    assert('with nothing written: no record of its own, no marker, no table row', same(await mainState(), before), J(await mainState()));

    onProd();
    const r2 = await truckGet(MAIN);
    const d2 = await dustGet(MAIN);
    await settle();
    assert('then its first read on production still copies the old records',
      same(val(await own(MAIN, 'fct_truck_division')), OLD.fct_truck_division)
      && same(val(await own(MAIN, 'dust_settings')), OLD.dust_settings)
      && same(ids(r2.body.entries), OLD_IDS) && d2.body.settings.ub_rate === 0.5, J(copyLog));
  }
  await reset(); onPreview();
  {
    // Records of its own: a preview saves them as before (old items it does
    // not hold are left out, as for any other company).
    await setOwn(MAIN, 'fct_truck_division', [haul('main-h1', 'Own Driver Nine', 'Own Customer', '70')]);
    await setOwn(MAIN, 'fct_truck_division_lists', { drivers: ['Own Driver Nine'], customers: ['Own Customer'], units: [], rates: {} });
    const tp = await truckPut(MAIN, { entries: [haul('main-h1', 'Own Driver Nine', 'Own Customer', '70'), haul('main-h2', 'Own Driver Nine', 'Own Customer', '70'),
      JSON.parse(J(OLD.fct_truck_division[0]))], lists: { drivers: ['Own Driver Nine'], customers: ['Own Customer'], units: [], rates: {} } });
    await settle();
    assert('(control) a preview save of records FORCECORP already holds is taken, old hauls left out',
      leftOut(tp) && same(ids(val(await own(MAIN, 'fct_truck_division'))), ['main-h1', 'main-h2']),
      `${tp.statusCode} ${J(ids(val(await own(MAIN, 'fct_truck_division'))))}`);
  }
  await reset(); onProd();
  {
    // Records of its own on production: never written over, and recorded so
    // that the old hauls are never copied in later.
    const mine = [haul('main-h1', 'Own Driver Nine', 'Own Customer', '70'), haul('main-h2', 'Own Driver Nine', 'Own Customer', '70')];
    await setOwn(MAIN, 'fct_truck_division', mine);
    await setOwn(MAIN, 'fct_truck_division_lists', { drivers: ['Own Driver Nine'], customers: ['Own Customer'], units: [], rates: {} });
    const heldLog = [];
    const keep = console.log;
    console.log = (...a) => { if (/already holds its own/.test(a.join(' '))) heldLog.push(a.join(' ')); keep(...a); };
    try {
      const r = await truckGet(MAIN);
      await truckGet(MAIN);
      assert('FORCECORP with records of its own on production is served them and nothing is copied over them',
        same(ids(r.body.entries), ['main-h1', 'main-h2']) && same(val(await own(MAIN, 'fct_truck_division')), mine)
        && !copyLog.some(x => /fct_truck_division/.test(x)), J({ e: ids(r.body.entries), copyLog }));
      const mark = val(await own(MAIN, 'old_records_copied')) || {};
      assert('that is recorded under its name and logged once per record, not on every read',
        /^held its own since /.test(mark.fct_truck_division || '') && /^held its own since /.test(mark.fct_truck_division_lists || '')
        && heldLog.length === 2 && heldLog.every(x => /the main workspace already holds its own fct_truck_division(_lists)?; the old record was not copied/.test(x)),
        J({ mark, heldLog }));
    } finally { console.log = keep; }
    // It deletes its hauls down to none (the last delete stores []).
    await settle();
    await setOwn(MAIN, 'fct_truck_division', []);
    await q(`DELETE FROM truck_division_entries WHERE company_code = $1`, [MAIN]);
    const r3 = await truckGet(MAIN);
    await settle();
    assert('once it has deleted all its own hauls, the old ones are not copied in (nor shown)',
      r3.body.entries.length === 0 && same(val(await own(MAIN, 'fct_truck_division')), [])
      && !copyLog.some(x => /fct_truck_division record/.test(x)), J({ e: ids(r3.body.entries), copyLog }));
  }
  await reset(); onProd();
  {
    // A page opened before this change holds the old records and saves
    // before anything has read them on production: the copy is made first
    // and the save lands on it.
    const ds = await dustPut(MAIN, { settings: { ub_rate: 0.5, ub_rate_base: 0.5 } });
    const s = val(await own(MAIN, 'dust_settings')) || {};
    assert('a Dust Control settings save before any read keeps the old UB rate and margin (the copy is made first)',
      ds.statusCode === 200 && s.ub_rate === 0.5 && same(s.profit_margin, OLD.dust_settings.profit_margin), `${ds.statusCode} ${J(s)}`);
    const tp = await truckPut(MAIN, { entries: [...JSON.parse(J(OLD.fct_truck_division)), haul('main-h1', 'Own Driver Nine', 'Own Customer', '70')],
      lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    await settle();
    const mark = val(await own(MAIN, 'old_records_copied')) || {};
    assert('a Truck Tracking save before any read is stored as sent, with the copy recorded',
      tp.statusCode === 200 && same(ids(val(await own(MAIN, 'fct_truck_division'))), [...OLD_IDS, 'main-h1'])
      && typeof mark.fct_truck_division === 'string' && typeof mark.fct_truck_division_lists === 'string', J({ tp: tp.statusCode, mark }));
    await setOwn(MAIN, 'fct_truck_division', []);
    await q(`DELETE FROM truck_division_entries WHERE company_code = $1`, [MAIN]);
    const r = await truckGet(MAIN);
    await settle();
    assert('so the old hauls do not come back once it has deleted them all', r.body.entries.length === 0, J(ids(r.body.entries)));
  }
  await reset(); onProd();
  {
    const r  = await truckGet(ZZ);
    const rl = await truckGet(ZZ, { lists: '1' });
    const d  = await dustGet(ZZ);
    await settle();
    assert('another company (ZZTESTCO) is shown nothing old on production',
      r.body.entries.length === 0 && !(r.body.lists.drivers || []).length && !Object.keys(rl.body.lists.rates || {}).length
      && !(d.body.lists.companies || []).length && d.body.settings.ub_rate === 0,
      J({ e: ids(r.body.entries), rates: rl.body.lists.rates, cos: ids(d.body.lists.companies), ub: d.body.settings.ub_rate }));
    const tp = await truckPut(ZZ, { entries: [...JSON.parse(J(OLD.fct_truck_division)), haul('zz-h1', 'Test Driver Four', 'Own Customer', '70')],
      lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    const dp = await dustPut(ZZ, { settings: { ub_rate: 0, ub_rate_base: 0 }, lists: JSON.parse(J(OLD.dust_lists)) });
    await settle();
    const e = val(await own(ZZ, 'fct_truck_division')) || [];
    const dl = val(await own(ZZ, 'dust_lists'));
    const tde = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [ZZ]);
    assert('and its save carrying the old records stores none of them',
      leftOut(tp) && dp.statusCode === 200 && same(ids(e), ['zz-h1']) && same(tde, ['zz-h1'])
      && !(dl && (dl.companies || []).length), J({ tp: tp.statusCode, dp: dp.statusCode, e: ids(e), dl }));
    assert('nor is anything copied to it, nor a marker made', !(await own(ZZ, 'old_records_copied')) && !copyLog.length, J(copyLog));
  }
  await reset();
  {
    process.env.VERCEL_ENV = 'production'; process.env.NODE_ENV = 'production';
    const r = await truckGet(MAIN);
    process.env.NODE_ENV = 'test';
    await settle();
    assert('FORCECORP is the owner outside tests too', same(ids(r.body.entries), OLD_IDS) && copyLog.length === 2, J(copyLog));
  }
  await reset();
  {
    process.env.FCT_TEST_OLD_RECORDS_OWNER = OWNER; process.env.VERCEL_ENV = 'production';
    const r = await truckGet(MAIN);
    await settle();
    assert('(test harness) with a test owner named, FORCECORP is not the owner', r.body.entries.length === 0 && !copyLog.length, J(copyLog));
  }

  origLog('\n[with the owner named: copied once, insert only]');
  const ownerOn = () => { process.env.FCT_TEST_OLD_RECORDS_OWNER = OWNER; process.env.VERCEL_ENV = 'production'; };
  await reset(); ownerOn();
  {
    const r = await truckGet(OWNER);
    const e = await own(OWNER, 'fct_truck_division');
    const l = await own(OWNER, 'fct_truck_division_lists');
    assert('its first read shows the old hauls', same(ids(r.body.entries), OLD_IDS), J(ids(r.body.entries)));
    assert('and copies both old Truck Tracking records under its own key',
      e && same(e.value, OLD.fct_truck_division) && l && same(l.value, OLD.fct_truck_division_lists), J({ e: !!e, l: !!l }));
    assert('each copy is logged', copyLog.length === 2, J(copyLog));
    await settle();
    const r2 = await truckGet(OWNER);
    await settle();
    const e2 = await own(OWNER, 'fct_truck_division');
    const l2 = await own(OWNER, 'fct_truck_division_lists');
    assert('a second read copies nothing', !!e && !!l && at(e2) === at(e) && at(l2) === at(l) && copyLog.length === 2
      && same(ids(r2.body.entries), OLD_IDS), J({ at: [at(e), at(e2)], copies: copyLog.length }));
    const tde = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1 ORDER BY id`, [OWNER]);
    assert('its own tables are then filled from its own copy', same(tde, OLD_IDS), J(tde));

    const d = await dustGet(OWNER);
    const ds = await own(OWNER, 'dust_settings');
    const dl = await own(OWNER, 'dust_lists');
    assert('Dust Control: its first read copies both old records and shows them',
      ds && same(ds.value, OLD.dust_settings) && dl && same(dl.value, OLD.dust_lists)
      && same(ids(d.body.lists.companies), ['old-co1', 'old-co2']) && d.body.settings.ub_rate === 0.5,
      J({ ds: !!ds, dl: !!dl, cos: ids(d.body.lists.companies), ub: d.body.settings.ub_rate }));
    await settle();
    await dustGet(OWNER);
    await settle();
    const ds2 = await own(OWNER, 'dust_settings');
    const dl2 = await own(OWNER, 'dust_lists');
    assert('Dust Control: a second read copies nothing', !!ds && !!dl && at(ds2) === at(ds) && at(dl2) === at(dl) && copyLog.length === 4, J(copyLog.length));
  }
  await reset(); ownerOn();
  {
    const rs = await Promise.all([truckGet(OWNER), truckGet(OWNER), truckGet(OWNER)]);
    assert('three reads at once all show the old hauls', rs.every(r => same(ids(r.body.entries), OLD_IDS)),
      J(rs.map(r => ids(r.body.entries))));
    const rows = await q(`SELECT value FROM app_data WHERE key = $1`, [OWNER + ':fct_truck_division']);
    const copiedHauls = copyLog.filter(l => /old fct_truck_division record/.test(l)).length;
    assert('and copy it once: one row, one copy', rows.length === 1 && same(rows[0].value, OLD.fct_truck_division) && copiedHauls === 1,
      J({ rows: rows.length, copiedHauls }));
    const ds = await Promise.all([dustGet(OWNER), dustGet(OWNER), dustGet(OWNER)]);
    assert('Dust Control: three reads at once copy each record once',
      ds.every(d => d.body.settings.ub_rate === 0.5)
      && copyLog.filter(l => /old dust_lists record/.test(l)).length === 1
      && copyLog.filter(l => /old dust_settings record/.test(l)).length === 1, J(copyLog));
    await settle();
  }
  await reset(); ownerOn();
  {
    await setOwn(OWNER, 'fct_truck_division_lists', { drivers: ['Own Driver Nine'], customers: [], units: [], rates: {} });
    await setOwn(OWNER, 'dust_settings', { ub_rate: 0.25 });
    const before = await own(OWNER, 'fct_truck_division_lists');
    const r = await truckGet(OWNER, { lists: '1' });
    const d = await dustGet(OWNER);
    const after = await own(OWNER, 'fct_truck_division_lists');
    const ds = await own(OWNER, 'dust_settings');
    assert('a record of its own is never written over',
      same(r.body.lists.drivers, ['Own Driver Nine']) && at(after) === at(before) && same(val(after), val(before))
      && same(val(ds), { ub_rate: 0.25 }) && d.body.settings.ub_rate === 0.25,
      J({ drivers: r.body.lists.drivers, ds: val(ds), ub: d.body.settings.ub_rate }));
    await settle();
  }
  await reset(); ownerOn();
  {
    await setOwn(OWNER, 'fct_truck_division', []);
    const r = await truckGet(OWNER);
    const e = await own(OWNER, 'fct_truck_division');
    assert('an empty haul list of its own (and no hauls in its tables) is filled once',
      same(ids(r.body.entries), OLD_IDS) && same(val(e), OLD.fct_truck_division), J(ids(val(e))));
    await settle();
  }
  await reset(); ownerOn();
  {
    await q(`INSERT INTO truck_division_entries (id, company_code, driver, customer, haul_fee, invoice_status)
             VALUES ('own-h1', $1, 'Own Driver Nine', 'Own Customer', 70, 'Unpaid')`, [OWNER]);
    await q(`INSERT INTO dust_companies (id, company_code, name, tier) VALUES ('own-co1', $1, 'Own Customer', '')`, [OWNER]);
    const r = await truckGet(OWNER);
    const d = await dustGet(OWNER);
    // Before, it was served the old hauls and customers in this case too (a
    // record of its own, or failing that the old one, ahead of its tables).
    assert('with hauls in its own tables and no record, it is given the copy and served the old hauls, as before',
      same(ids(r.body.entries), OLD_IDS) && same(val(await own(OWNER, 'fct_truck_division')), OLD.fct_truck_division),
      J({ entries: ids(r.body.entries) }));
    assert('the same for Dust Control customers', same(ids(d.body.lists.companies), ['old-co1', 'old-co2'])
      && same(val(await own(OWNER, 'dust_lists')), OLD.dust_lists), J(ids(d.body.lists.companies)));
    await settle();
  }
  await reset(); process.env.FCT_TEST_OLD_RECORDS_OWNER = OWNER;   // VERCEL_ENV not production
  {
    const r = await truckGet(OWNER);
    const d = await dustGet(OWNER);
    await settle();
    const keys = await col(`SELECT key FROM app_data WHERE key LIKE 'OWNERCO:%'`);
    const tde  = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [OWNER]);
    const dco  = await col(`SELECT id FROM dust_companies WHERE company_code = $1`, [OWNER]);
    assert('off production it is shown the old records', same(ids(r.body.entries), OLD_IDS) && d.body.settings.ub_rate === 0.5,
      J({ entries: ids(r.body.entries), ub: d.body.settings.ub_rate }));
    assert('and nothing is written: no key, no table row', !keys.length && !tde.length && !dco.length, J({ keys, tde, dco }));
  }
  await reset(); ownerOn();
  {
    const r = await truckGet(OTHER);
    const d = await dustGet(OTHER);
    assert('another company still sees the empty state with the copy on',
      r.body.entries.length === 0 && !(d.body.lists.companies || []).length, J({ e: r.body.entries.length }));
    await settle();
  }

  origLog('\n[one company never writes another company\'s table rows]');
  await reset();
  {
    await q(`INSERT INTO truck_division_entries (id, company_code, driver, customer, haul_fee, invoice_status)
             VALUES ('shared-h1', $1, 'Test Driver One', 'Example Customer A', 100, 'Unpaid')`, [OWNER]);
    await q(`INSERT INTO dust_companies (id, company_code, name, tier, v1_rate, v2_rate) VALUES ('shared-co1', $1, 'Example Customer A', '', 100, 50)`, [OWNER]);
    await q(`INSERT INTO dust_company_locations (id, dust_company_id, name, state, sort_order) VALUES
             ('shared-loc1', 'shared-co1', 'Example Pad 1', 'PA', 0), ('shared-loc2', 'shared-co1', 'Example Pad 2', 'PA', 1)`);
    await q(`INSERT INTO dust_company_personnel (id, dust_company_id, name, sort_order) VALUES ('shared-man1', 'shared-co1', 'Test Man One', 0)`);
    await q(`INSERT INTO dust_equipment (id, company_code, name, unit_number, vehicle_rate) VALUES ('shared-eq1', $1, 'Old Truck 1', '1', 100)`, [OWNER]);
    const ownerRows = async () => ({
      tde: await q(`SELECT company_code, driver, haul_fee::float AS fee FROM truck_division_entries WHERE id = 'shared-h1'`),
      co:  await q(`SELECT company_code, name, v1_rate::float AS v1, v2_rate::float AS v2 FROM dust_companies WHERE id = 'shared-co1'`),
      loc: await q(`SELECT id, name, state FROM dust_company_locations WHERE dust_company_id = 'shared-co1' ORDER BY id`),
      men: await q(`SELECT id, name FROM dust_company_personnel WHERE dust_company_id = 'shared-co1' ORDER BY id`),
      eq:  await q(`SELECT company_code, vehicle_rate::float AS rate FROM dust_equipment WHERE id = 'shared-eq1'`),
    });
    const BEFORE = await ownerRows();

    await setOwn(OTHER, 'fct_truck_division', [haul('shared-h1', 'Test Driver Two', 'Example Customer A', '50'),
                                               haul('oth-h5', 'Test Driver Four', 'Own Customer', '70')]);
    await setOwn(OTHER, 'fct_truck_division_lists', { drivers: ['Test Driver Four'], customers: ['Own Customer'], units: [], rates: {} });
    await setOwn(OTHER, 'dust_settings', { ub_rate: 0.3 });
    await setOwn(OTHER, 'dust_lists', { ...emptyDustLists,
      companies: [{ id: 'shared-co1', name: 'Example Customer A', tier: '', v1_rate: 50, v2_rate: 25, ub_rate: null,
                    locations: [{ id: 'shared-loc1', name: 'Changed Pad', state: 'OH' }], men: [] }],
      equipment: [{ id: 'shared-eq1', name: 'Old Truck 1', unit_number: '1', vehicle_rate: 50 }],
      employees: ['Test Employee Four'] });

    await truckGet(OTHER); await settle();
    await dustGet(OTHER);  await settle();
    let now = await ownerRows();
    assert('another company\'s reads leave OWNERCO\'s haul, customer rates, well pads, men and equipment rate as they were',
      same(now, BEFORE), J({ before: BEFORE, now }));
    const otherTde = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [OTHER]);
    assert('while its own haul still reaches its own table', same(otherTde, ['oth-h5']), J(otherTde));

    let mark = statements.length;
    await truckGet(OTHER); await settle();
    assert('its next Truck Tracking read does not re-sync',
      !statements.slice(mark).some(s => /^INSERT INTO truck_division_entries/.test(s)), J(statements.slice(mark).filter(s => /^INSERT/.test(s)).length));
    mark = statements.length;
    await dustGet(OTHER); await settle();
    assert('its next Dust Control read does not re-sync',
      !statements.slice(mark).some(s => /^INSERT INTO dust_companies/.test(s)), J(statements.slice(mark).filter(s => /^INSERT/.test(s)).length));

    const tp = await truckPut(OTHER, { entries: (await own(OTHER, 'fct_truck_division')).value,
      lists: { drivers: ['Test Driver Four'], customers: ['Own Customer'], units: [], rates: {} } });
    const dp = await dustPut(OTHER, { lists: (await own(OTHER, 'dust_lists')).value });
    await settle();
    now = await ownerRows();
    assert('nor do its saves', tp.statusCode === 200 && dp.statusCode === 200 && same(now, BEFORE),
      J({ tp: tp.statusCode, dp: dp.statusCode, now }));
  }

  // ═══════════════════════════════════════════════════════════════════════
  origLog('\n[only a save carrying old hauls it does not hold is filtered]');
  await reset();
  {
    // The company the old records came from holds them as its own (an old
    // haul among them), less a name it removed; it puts the name back (Undo,
    // or typed in again).
    const held = [JSON.parse(J(OLD.fct_truck_division[0])), haul('oth-h1', 'Test Driver One', 'Example Customer A', '100')];
    await setOwn(OTHER, 'fct_truck_division', held);
    await setOwn(OTHER, 'fct_truck_division_lists', {
      drivers: ['Test Driver One', 'Test Driver Two'], customers: ['Example Customer A', 'Example Customer B'],
      units: [], rates: { 'Example Customer A': '100', 'Example Customer B': '90' }, locations: ['Old Pit 1', 'Old Pit 2'] });
    const r = await truckPut(OTHER, {
      entries: held,
      lists: { drivers: ['Test Driver One', 'Test Driver Two', 'Test Driver Three'],
               customers: ['Example Customer A', 'Example Customer B', 'Example Customer C'], units: [],
               rates: { 'Example Customer A': '100', 'Example Customer B': '90', 'Example Customer C': '80' },
               locations: ['Old Pit 1', 'Old Pit 2', 'Old Pit 3'] },
    });
    await settle();
    const l = val(await own(OTHER, 'fct_truck_division_lists')) || {};
    assert('Truck Tracking: a driver, customer and price it put back are stored, though the old lists have them',
      r.statusCode === 200 && same(l.drivers, ['Test Driver One', 'Test Driver Two', 'Test Driver Three'])
      && same(l.customers, ['Example Customer A', 'Example Customer B', 'Example Customer C'])
      && l.rates && l.rates['Example Customer C'] === '80', J(l));
    assert('and the pit that completes a list matching the old one', same(l.locations, ['Old Pit 1', 'Old Pit 2', 'Old Pit 3']), J(l.locations));
    const drv = await col(`SELECT value FROM dropdown_lists WHERE company_code = $1 AND list_name = 'truck_drivers' ORDER BY value`, [OTHER]);
    assert('its tables take the name too', same(drv, ['Test Driver One', 'Test Driver Three', 'Test Driver Two']), J(drv));

    await setOwn(OTHER, 'dust_lists', { ...emptyDustLists, employees: ['Test Employee One', 'Test Employee Two'],
      states: ['PA', 'OH'], employee_rates: { 'Test Employee One': 25 } });
    const d = await dustPut(OTHER, { lists: { ...emptyDustLists, employees: ['Test Employee One', 'Test Employee Two', 'Test Employee Three'],
      states: ['PA', 'OH', 'WV'], employee_rates: { 'Test Employee One': 25, 'Test Employee Three': 35 } } });
    const dl = val(await own(OTHER, 'dust_lists')) || {};
    assert('Dust Control: a returning employee, the state that completes a list, and a pay rate set again are stored',
      d.statusCode === 200 && same(dl.employees, ['Test Employee One', 'Test Employee Two', 'Test Employee Three'])
      && same(dl.states, ['PA', 'OH', 'WV']) && dl.employee_rates && dl.employee_rates['Test Employee Three'] === 35, `${d.statusCode} ${J(dl)}`);
  }
  await reset();
  {
    const d = await dustPut(OTHER, { lists: { ...emptyDustLists, states: ['PA', 'OH', 'WV'], mu: ['Gal', 'Ton', 'Load'] } });
    const dl = val(await own(OTHER, 'dust_lists')) || {};
    assert('a first save whose list happens to match an old one in full is stored as sent',
      d.statusCode === 200 && same(dl.states, ['PA', 'OH', 'WV']) && same(dl.mu, ['Gal', 'Ton', 'Load']), `${d.statusCode} ${J(dl)}`);
  }

  origLog('\n[the old deleted-names record stays out]');
  await reset();
  {
    const r = await truckPut(OTHER, {
      entries: [...JSON.parse(J(OLD.fct_truck_division)), haul('oth-h1', 'Test Driver Four', 'Own Customer', '70')],
      lists: { drivers: ['Test Driver Four'], customers: ['Own Customer'], units: [], rates: {},
        removed: { drivers: ['Old Gone Driver', 'Own Gone Driver'], customers: ['Old Gone Customer'], units: ['Old Gone Unit'],
                   materials: [], unitNumbers: { 'Old Gone Unit': '77' }, unitTypes: { 'Old Gone Unit': 'Tri' } } },
    });
    const l = val(await own(OTHER, 'fct_truck_division_lists')) || {};
    const rm = l.removed || {};
    assert('a tab that loaded the old record does not store the names the old company deleted, nor their unit numbers and types',
      leftOut(r) && same(rm.drivers, ['Own Gone Driver']) && same(rm.customers, []) && same(rm.units, [])
      && !Object.keys(rm.unitNumbers || {}).length && !Object.keys(rm.unitTypes || {}).length, J(rm));
  }

  origLog('\n[a stale tab\'s save is laid over what is stored]');
  await reset();
  {
    // Saved by colleagues since the stale tab last took up the server's copy.
    await setOwn(OTHER, 'fct_truck_division', [haul('oth-h1', 'Test Driver Four', 'Own Customer', '70'),
                                               haul('col-h2', 'Colleague Driver', 'Colleague Customer', '60')]);
    const ownLists = { drivers: ['Test Driver Four', 'Colleague Driver'], customers: ['Own Customer', 'Colleague Customer'],
                       units: [{ name: 'Own Unit 9', number: '9', type: '' }], rates: { 'Own Customer': '70', 'Colleague Customer': '60' } };
    await setOwn(OTHER, 'fct_truck_division_lists', ownLists);
    await truckPut(OTHER, { entries: (await own(OTHER, 'fct_truck_division')).value, lists: ownLists });
    await settle();
    const edited = { ...haul('oth-h1', 'Test Driver Four', 'Own Customer', '70'), notes: 'edited in the stale tab' };
    const r = await truckPut(OTHER, {
      entries: [...JSON.parse(J(OLD.fct_truck_division)), edited],
      lists: { drivers: [...OLD.fct_truck_division_lists.drivers, 'Test Driver Four'],
               customers: [...OLD.fct_truck_division_lists.customers, 'Own Customer'],
               units: [{ name: 'Own Unit 9', number: '9', type: '' }],
               rates: { ...OLD.fct_truck_division_lists.rates, 'Own Customer': '70' } },
    });
    await settle();
    const e = val(await own(OTHER, 'fct_truck_division')) || [];
    const l = val(await own(OTHER, 'fct_truck_division_lists')) || {};
    assert('its edit is stored and the colleague\'s haul survives it',
      leftOut(r) && same(ids(e).sort(), ['col-h2', 'oth-h1']) && (e.find(x => x.id === 'oth-h1') || {}).notes === 'edited in the stale tab',
      J(e.map(x => [x.id, x.notes])));
    assert('and the colleague\'s driver, customer and price survive, with no old name added',
      same(l.drivers, ['Test Driver Four', 'Colleague Driver']) && same(l.customers, ['Own Customer', 'Colleague Customer'])
      && same(l.rates, { 'Own Customer': '70', 'Colleague Customer': '60' }), J(l));
    const tde = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1 ORDER BY id`, [OTHER]);
    assert('its table keeps the colleague\'s haul', same(tde, ['col-h2', 'oth-h1']), J(tde));

    const r2 = await truckPut(OTHER, { entries: JSON.parse(J(OLD.fct_truck_division)), lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    await settle();
    const l2 = val(await own(OTHER, 'fct_truck_division_lists')) || {};
    const drv = await col(`SELECT value FROM dropdown_lists WHERE company_code = $1 AND list_name = 'truck_drivers' ORDER BY value`, [OTHER]);
    assert('a save carrying only the old record leaves its own rosters and prices as they are',
      leftOut(r2) && same(l2, l) && same(drv, ['Colleague Driver', 'Test Driver Four']), J({ l2, drv }));
  }

  origLog('\n[hauls a company holds in its own Intercompany list are its copies]');
  await reset();
  {
    await setOwn(OTHER, 'fct_intercompany_billing_entries', ['old-h1', 'old-h2'].map(id => ({
      id: 'ice-' + id, source: 'trucking', source_id: id, company_name: 'Example Partner', customer: 'Example Partner', total: 800 })));
    const back = (h, notes) => ({ ...JSON.parse(J(h)), notes });
    const r = await truckPut(OTHER, { entries: [back(OLD.fct_truck_division[0], 'edited'), back(OLD.fct_truck_division[1], ''),
                                                back(OLD.fct_truck_division[2], '')],
                                      lists: { drivers: [], customers: [], units: [], rates: {} } });
    await settle();
    const e = val(await own(OTHER, 'fct_truck_division')) || [];
    assert('the hauls rebuilt from its own Intercompany list are stored (and an edit to one), an old one it does not hold is not',
      leftOut(r) && same(ids(e), ['old-h1', 'old-h2']) && e[0].notes === 'edited', J(e.map(x => [x.id, x.notes])));
  }
  await reset();
  {
    // Its drivers are in its table only; the stale tab sends the old lists.
    await q(`INSERT INTO dropdown_lists (company_code, list_name, value, sort_order) VALUES ($1, 'truck_drivers', 'Own Driver Nine', 0)`, [OTHER]);
    await setOwn(OTHER, 'fct_intercompany_billing_entries', [{ id: 'ice-old-h1', source: 'trucking', source_id: 'old-h1', total: 800 }]);
    const r = await truckPut(OTHER, { entries: JSON.parse(J(OLD.fct_truck_division)), lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    await settle();
    const drv = await col(`SELECT value FROM dropdown_lists WHERE company_code = $1 AND list_name = 'truck_drivers'`, [OTHER]);
    assert('a save whose lists held only old names leaves the drivers in its table as they are',
      leftOut(r) && same(ids(val(await own(OTHER, 'fct_truck_division'))), ['old-h1']) && same(drv, ['Own Driver Nine'])
      && !(await own(OTHER, 'fct_truck_division_lists')), J({ drv }));
  }

  origLog('\n[Dust Control keeps showing copies whose ids another company holds]');
  await reset();
  {
    for (const c of OLD.dust_lists.companies) {
      await q(`INSERT INTO dust_companies (id, company_code, name, tier, v1_rate, v2_rate) VALUES ($1, $2, $3, '', $4, $5)`,
        [c.id, OWNER, c.name, c.v1_rate, c.v2_rate]);
    }
    for (const e of OLD.dust_lists.equipment) {
      await q(`INSERT INTO dust_equipment (id, company_code, name, unit_number, vehicle_rate) VALUES ($1, $2, $3, $4, $5)`,
        [e.id, OWNER, e.name, e.unit_number, e.vehicle_rate]);
    }
    const mine = { id: 'oth-co9', name: 'Example Customer Z', tier: '', v1_rate: 70, v2_rate: null, ub_rate: null, locations: [], men: [] };
    await setOwn(OTHER, 'dust_lists', { ...JSON.parse(J(OLD.dust_lists)), companies: [...JSON.parse(J(OLD.dust_lists.companies)), mine] });
    await setOwn(OTHER, 'dust_settings', { ub_rate: 0.3 });
    await q(`INSERT INTO dust_settings (company_code, ub_rate) VALUES ($1, 0.3)`, [OTHER]);
    await q(`INSERT INTO dust_companies (id, company_code, name, tier, v1_rate) VALUES ('oth-co9', $1, 'Example Customer Z', '', 70)`, [OTHER]);
    const g = await dustGet(OTHER);
    const gl = g.body.lists || {};
    assert('its copies of customers and equipment another company\'s rows hold are shown, with its own',
      same(ids(gl.companies).sort(), ['oth-co9', 'old-co1', 'old-co2'].sort()) && same(ids(gl.equipment).sort(), ['old-eq1', 'old-eq2'])
      && ((gl.companies || []).find(c => c.id === 'old-co1') || { locations: [] }).locations.length === 1,
      J({ cos: ids(gl.companies), eq: ids(gl.equipment) }));
    await settle();
    const d = await dustPut(OTHER, { settings: { ub_rate: 0.3, ub_rate_base: 0.3 },
      lists: { ...JSON.parse(J(gl)), employees: [...gl.employees, 'Test Employee Eight'] } });
    const dl = val(await own(OTHER, 'dust_lists')) || {};
    assert('and a settings save of what is shown is taken, not refused as a wipe',
      d.statusCode === 200 && (dl.employees || []).includes('Test Employee Eight') && same(ids(dl.companies).sort(), ['oth-co9', 'old-co1', 'old-co2'].sort())
      && same(ids(dl.equipment).sort(), ['old-eq1', 'old-eq2']), `${d.statusCode} ${J(d.body)} ${J(ids(dl.companies))}`);
    await settle();
    const ownerCos = await q(`SELECT id, company_code, v1_rate::float AS v1 FROM dust_companies WHERE id LIKE 'old-%' ORDER BY id`);
    assert('the other company\'s rows stay its own', ownerCos.every(c => c.company_code === OWNER) && ownerCos.length === 2, J(ownerCos));
  }

  origLog('\n[a margin the browser kept is not stored]');
  await reset();
  {
    const r = await dustPut(OTHER, { settings: { ub_rate: 0, ub_rate_base: 0, profit_margin: JSON.parse(J(OLD.dust_settings.profit_margin)) } });
    const s = val(await own(OTHER, 'dust_settings')) || {};
    assert('the old margin, sent back by a browser that kept it, is left out',
      r.statusCode === 200 && s.profit_margin === undefined, `${r.statusCode} ${J(s)}`);
    const typed = { ...JSON.parse(J(OLD.dust_settings.profit_margin)), base_rate: 1.75 };
    await dustPut(OTHER, { settings: { ub_rate: 0, ub_rate_base: 0, profit_margin: typed } });
    const s2 = val(await own(OTHER, 'dust_settings')) || {};
    assert('a margin it typed is stored', same(s2.profit_margin, typed), J(s2));
    await dustPut(OTHER, { settings: { ub_rate: 0, ub_rate_base: 0, profit_margin: JSON.parse(J(OLD.dust_settings.profit_margin)) } });
    const s3 = val(await own(OTHER, 'dust_settings')) || {};
    assert('and once it has one, the same figures as the old margin are its own too',
      same(s3.profit_margin, OLD.dust_settings.profit_margin), J(s3));
  }

  origLog('\n[with the owner named: the copy is made at most once]');
  await reset(); ownerOn();
  {
    // Another company's mirror rows hold the old ids, so the owner's mirror
    // stays empty and only its own key holds its hauls.
    for (const h of OLD.fct_truck_division) {
      await q(`INSERT INTO truck_division_entries (id, company_code, driver, customer, haul_fee, invoice_status) VALUES ($1, $2, $3, $4, 1, 'Unpaid')`,
        [h.id, OTHER, h.driver, h.customer]);
    }
    const r1 = await truckGet(OWNER);
    await settle();
    assert('(setup) its first read copies the old hauls', same(ids(r1.body.entries), OLD_IDS)
      && copyLog.filter(l => /old fct_truck_division record/.test(l)).length === 1, J(copyLog));
    const tdeOwn = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [OWNER]);
    // It deletes its hauls down to none (the last delete stores []).
    await setOwn(OWNER, 'fct_truck_division', []);
    const r2 = await truckGet(OWNER);
    await settle();
    const e = await own(OWNER, 'fct_truck_division');
    assert('once it has deleted them all, they are not copied back',
      !tdeOwn.length && r2.body.entries.length === 0 && same(val(e), [])
      && copyLog.filter(l => /old fct_truck_division record/.test(l)).length === 1, J({ shown: ids(r2.body.entries), copies: copyLog.length }));
    const mark = val(await own(OWNER, 'old_records_copied')) || {};
    assert('the copy is recorded under its own name', typeof mark.fct_truck_division === 'string' && mark.fct_truck_division.length > 0, J(mark));
    process.env.VERCEL_ENV = 'preview';
    const r3 = await truckGet(OWNER);
    assert('nor shown again on a preview', r3.body.entries.length === 0, J(ids(r3.body.entries)));
  }

  await reset(); ownerOn();
  {
    // A save of its own lands between the read that found nothing and the
    // copy: the copy never writes over it (the haul list only when empty).
    let readOwn = async () => [];
    try { ({ readOwn } = require(path.join(ROOT, 'api', 'lib', 'own-records.js'))); } catch (_) { /* before the module: fails below */ }
    const racing = landed => (strings, ...values) => /WITH mark AS/.test(strings.join(''))
      ? landed().then(() => sql(strings, ...values)) : sql(strings, ...values);
    const mineL = { drivers: ['Own Driver Nine'], customers: [], units: [], rates: {} };
    const rl = await readOwn(racing(() => setOwn(OWNER, 'fct_truck_division_lists', mineL)), OWNER, 'fct_truck_division_lists');
    const mineE = [haul('own-h1', 'Own Driver Nine', 'Own Customer', '70')];
    const re = await readOwn(racing(() => setOwn(OWNER, 'fct_truck_division', mineE)), OWNER, 'fct_truck_division');
    assert('a record of its own saved during the copy is never written over',
      same(val(await own(OWNER, 'fct_truck_division_lists')), mineL) && same(rl[0] && rl[0].value, mineL)
      && same(val(await own(OWNER, 'fct_truck_division')), mineE) && same(re[0] && re[0].value, mineE),
      J({ l: val(await own(OWNER, 'fct_truck_division_lists')), e: ids(val(await own(OWNER, 'fct_truck_division'))) }));
  }

  origLog('\n[with the owner named: a preview only reads]');
  const ownerPreview = () => { process.env.FCT_TEST_OLD_RECORDS_OWNER = OWNER; process.env.VERCEL_ENV = 'preview'; };
  const ownerState = async () => ({
    keys: await q(`SELECT key, value::text AS v FROM app_data WHERE key LIKE 'OWNERCO:%' ORDER BY key`),
    tde:  await col(`SELECT id FROM truck_division_entries WHERE company_code = $1 ORDER BY id`, [OWNER]),
    dd:   await q(`SELECT list_name, value FROM dropdown_lists WHERE company_code = $1 ORDER BY 1, 2`, [OWNER]),
    tdu:  await col(`SELECT name FROM truck_division_units WHERE company_code = $1 ORDER BY 1`, [OWNER]),
    dco:  await col(`SELECT id FROM dust_companies WHERE company_code = $1 ORDER BY 1`, [OWNER]),
    deq:  await col(`SELECT id FROM dust_equipment WHERE company_code = $1 ORDER BY 1`, [OWNER]),
    ds:   await q(`SELECT ub_rate::float AS ub FROM dust_settings WHERE company_code = $1`, [OWNER]),
  });
  await reset(); ownerPreview();
  {
    const before = await ownerState();
    const r = await truckGet(OWNER);
    const d = await dustGet(OWNER);
    await settle();
    assert('a preview shows it the old records', same(ids(r.body.entries), OLD_IDS) && d.body.settings.ub_rate === 0.5,
      J({ e: ids(r.body.entries), ub: d.body.settings.ub_rate }));
    assert('and writes nothing: no key, no marker, no table row', same(await ownerState(), before), J(await ownerState()));
    // The page saves what it was shown on load (it tidies its rows, and adds
    // a row's driver its lists lack).
    const shownLists = JSON.parse(J(r.body.lists));
    shownLists.drivers = [...shownLists.drivers, 'Test Driver Five'];
    const p = await truckPut(OWNER, { entries: JSON.parse(J(r.body.entries)), lists: shownLists });
    const pd = await dustPut(OWNER, { lists: JSON.parse(J(d.body.lists)) });
    await settle();
    assert('the page\'s save of what it was shown is refused (409, in plain words), and writes nothing',
      p.statusCode === 409 && pd.statusCode === 409 && /^Not saved: a preview/.test((p.body || {}).detail || '')
      && /^Not saved: a preview/.test((pd.body || {}).detail || '') && same(await ownerState(), before),
      J({ p: p.statusCode, pd: pd.statusCode, now: await ownerState() }));
    const row = await TS.insertTruckingRow(sql, OWNER, { id: 9301, company_code: OWNER, username: 'tdriver', entry_type: 'daily',
      division: 'trucking', work_date: '2026-07-06', job_id: 'Example Customer A', job_label: 'Example Customer A',
      start_time: '07:00', end_time: '15:00', computed_hours: 8, notes: '', truck_unit: '', truck_description: '' });
    assert('payroll there prices its haul and names its driver and dust employee from the old records, as it always did',
      row && Number(row.haul_fee) === 100
      && (await TS.matchTruckingDriver(sql, OWNER, 'testdriverone')) === 'Test Driver One'
      && (await TS.matchDustEmployee(sql, OWNER, 'testemployeeone')) === 'Test Employee One', J(row && row.haul_fee));
    await settle();
    assert('and copies nothing for it: no roster, list or marker', !(await own(OWNER, 'fct_truck_division_lists'))
      && !(await own(OWNER, 'dust_lists')) && !(await own(OWNER, 'old_records_copied')), J((await ownerState()).keys.map(k => k.key)));
  }
  await reset(); ownerPreview();
  {
    await setOwn(OWNER, 'fct_truck_division', [haul('own-h1', 'Own Driver Nine', 'Own Customer', '70'),
                                               haul('own-h2', 'Own Driver Nine', 'Own Customer', '70')]);
    const before = await ownerState();
    const r = await truckGet(OWNER);
    await settle();
    const now = await ownerState();
    assert('with hauls of its own and no rosters, a preview serves its hauls and shows the old rosters',
      same(ids(r.body.entries), ['own-h1', 'own-h2']) && same(r.body.lists.drivers, OLD.fct_truck_division_lists.drivers), J(r.body.lists.drivers));
    assert('and writes no roster row from them', same(now.dd, before.dd) && same(now.tdu, before.tdu), J({ dd: now.dd, tdu: now.tdu }));
  }
  await reset(); ownerPreview();
  {
    // An old record holding a payroll row whose timesheet entry is gone: a
    // read that tidied it would also clear the owner's Intercompany entry.
    const bare = (await q(`SELECT value::text AS v, updated_at::text AS at FROM app_data WHERE key = 'fct_truck_division'`))[0];
    const injected = { ...haul('tst-990001-row', 'Test Driver One', 'Example Customer A', '100'), task_number: '' };
    await q(`UPDATE app_data SET value = $1::jsonb WHERE key = 'fct_truck_division'`, [J([...OLD.fct_truck_division, injected])]);
    await setOwn(OWNER, 'fct_intercompany_billing_entries', [{ id: 'ice-1', source: 'trucking', source_id: 'tst-990001-row', total: 800 }]);
    try {
      const before = await ownerState();
      const r = await truckGet(OWNER);
      await settle();
      assert('a preview tidies nothing in an old record it only shows', (r.body.entries || []).some(e => e.id === 'tst-990001-row')
        && same(await ownerState(), before), J({ e: ids(r.body.entries), now: (await ownerState()).keys.map(k => k.key) }));
    } finally {
      await q(`UPDATE app_data SET value = $1::jsonb, updated_at = $2::timestamptz WHERE key = 'fct_truck_division'`, [bare.v, bare.at]);
    }
  }

  origLog('\n[the owner rules are exact]');
  await reset();
  {
    process.env.FCT_TEST_OLD_RECORDS_OWNER = OWNER; process.env.VERCEL_ENV = 'production'; process.env.NODE_ENV = 'production';
    const r = await truckGet(OWNER);
    process.env.NODE_ENV = 'test';
    await settle();
    assert('the test-only owner setting is ignored outside tests', r.body.entries.length === 0 && !copyLog.length, J(copyLog));
  }
  await reset();
  {
    process.env.DEFAULT_COMPANY_CODE = OWNER; process.env.VERCEL_ENV = 'production';
    const r = await truckGet(OWNER);
    const d = await dustGet(OWNER);
    await settle();
    assert('the default company is never taken as the owner', r.body.entries.length === 0 && d.body.settings.ub_rate === 0 && !copyLog.length, J(copyLog));
  }
  await reset(); ownerOn();
  {
    await q(`INSERT INTO dropdown_lists (company_code, list_name, value, sort_order) VALUES ($1, 'truck_drivers', 'Own Driver Nine', 0)`, [OWNER]);
    const r = await truckGet(OWNER, { lists: '1' });
    await settle();
    // Before, the old lists were served ahead of its table rows.
    assert('an owner with rosters in its tables still gets the lists copy, and the rosters answer is the old one, as before',
      same(val(await own(OWNER, 'fct_truck_division_lists')), OLD.fct_truck_division_lists)
      && copyLog.filter(l => /fct_truck_division_lists/.test(l)).length === 1
      && same(r.body.lists.drivers, OLD.fct_truck_division_lists.drivers) && same(r.body.lists.rates, OLD.fct_truck_division_lists.rates),
      J({ drivers: r.body.lists.drivers, copyLog }));
  }
  await reset(); ownerOn();
  {
    await q(`INSERT INTO dust_settings (company_code, ub_rate) VALUES ($1, 0.25)`, [OWNER]);
    const d = await dustGet(OWNER);
    await settle();
    // Before, the old settings and lists were served (its table held no
    // customers to trust over the old record's two).
    assert('an owner with a UB rate in its table still gets the settings copy, and is served the old rate and margin, as before',
      same(val(await own(OWNER, 'dust_settings')), OLD.dust_settings)
      && copyLog.filter(l => /old dust_settings record/.test(l)).length === 1 && d.body.settings.ub_rate === 0.5
      && same(d.body.settings.profit_margin, OLD.dust_settings.profit_margin),
      J({ ub: d.body.settings.ub_rate, copyLog }));
  }
  await reset(); ownerOn();
  {
    await setOwn(OWNER, 'fct_truck_division', [haul('own-h1', 'Own Driver Nine', 'Own Customer', '70')]);
    await setOwn(OWNER, 'fct_truck_division_lists', { drivers: ['Own Driver Nine'], customers: ['Own Customer'], units: [], rates: {} });
    const r = await truckPut(OWNER, { entries: [haul('own-h1', 'Own Driver Nine', 'Own Customer', '70'), JSON.parse(J(OLD.fct_truck_division[1]))],
      lists: { drivers: ['Own Driver Nine', 'Test Driver Two'], customers: ['Own Customer', 'Example Customer B'], units: [], rates: {} } });
    await setOwn(OWNER, 'dust_lists', { ...emptyDustLists, companies: [{ id: 'own-co1', name: 'Own Customer', tier: '', locations: [], men: [] }] });
    const d = await dustPut(OWNER, { lists: { ...emptyDustLists, companies: [{ id: 'own-co1', name: 'Own Customer', tier: '', locations: [], men: [] },
      JSON.parse(J(OLD.dust_lists.companies[1]))], employees: ['Test Employee Two'] } });
    await settle();
    const e = val(await own(OWNER, 'fct_truck_division')) || [];
    const l = val(await own(OWNER, 'fct_truck_division_lists')) || {};
    const dl = val(await own(OWNER, 'dust_lists')) || {};
    assert('on production the owner\'s saves are stored as sent, old items included',
      r.statusCode === 200 && d.statusCode === 200 && same(ids(e), ['own-h1', 'old-h2']) && same(l.drivers, ['Own Driver Nine', 'Test Driver Two'])
      && same(ids(dl.companies), ['own-co1', 'old-co2']) && same(dl.employees, ['Test Employee Two']), J({ e: ids(e), l, dl: ids(dl.companies) }));
  }

  origLog('\n[copies held only in a company\'s tables stay with it]');
  await reset();
  {
    await q(`INSERT INTO truck_division_entries (id, company_code, driver, customer, haul_fee, invoice_status) VALUES ('old-h1', $1, 'Test Driver One', 'Example Customer A', 100, 'Unpaid')`, [OTHER]);
    const r = await truckPut(OTHER, { entries: [JSON.parse(J(OLD.fct_truck_division[0])), JSON.parse(J(OLD.fct_truck_division[1])),
      haul('oth-h7', 'Test Driver Four', 'Own Customer', '70')], lists: { drivers: ['Test Driver Four'], customers: ['Own Customer'], units: [], rates: {} } });
    const e = val(await own(OTHER, 'fct_truck_division')) || [];
    assert('Truck Tracking: a haul held only in its table is kept beside its own, an old one it does not hold is not',
      leftOut(r) && same(ids(e), ['old-h1', 'oth-h7']), J(ids(e)));
  }
  await reset();
  {
    await q(`INSERT INTO dust_companies (id, company_code, name, tier) VALUES ('old-co1', $1, 'Example Customer A', '')`, [OTHER]);
    await q(`INSERT INTO dropdown_lists (company_code, list_name, value, sort_order) VALUES ($1, 'dust_employees', 'Test Employee One', 0)`, [OTHER]);
    const d = await dustPut(OTHER, { lists: { ...emptyDustLists, companies: JSON.parse(J(OLD.dust_lists.companies)),
      employees: ['Test Employee One', 'Test Employee Two'] } });
    const dl = val(await own(OTHER, 'dust_lists')) || {};
    assert('Dust Control: a customer and an employee held only in its tables are kept, the old ones it does not hold are not',
      d.statusCode === 200 && same(ids(dl.companies), ['old-co1']) && same(dl.employees, ['Test Employee One']), `${d.statusCode} ${J(dl)}`);
  }

  origLog('\n[a lagging mirror still catches up]');
  await reset();
  {
    const ten = Array.from({ length: 10 }, (_, i) => haul('oth-m' + i, 'Test Driver Four', 'Own Customer', '70'));
    await setOwn(OTHER, 'fct_truck_division', ten);
    await setOwn(OTHER, 'fct_truck_division_lists', { drivers: ['Test Driver Four'], customers: ['Own Customer'], units: [], rates: {} });
    for (const h of ten.slice(0, 5)) {
      await q(`INSERT INTO truck_division_entries (id, company_code, driver, customer, haul_fee, invoice_status) VALUES ($1, $2, 'Test Driver Four', 'Own Customer', 70, 'Unpaid')`, [h.id, OTHER]);
    }
    await truckGet(OTHER); await settle();
    const tde = await col(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [OTHER]);
    assert('a mirror holding half of its own hauls is re-synced (its own rows are not counted as another company\'s)', tde.length === 10, J(tde.length));
  }

  origLog('\n[well pads, men and payroll rows another company holds are left alone]');
  await reset();
  {
    await q(`INSERT INTO dust_companies (id, company_code, name, tier) VALUES ('shared-co1', $1, 'Example Customer A', '')`, [OWNER]);
    await q(`INSERT INTO dust_company_locations (id, dust_company_id, name, state, sort_order) VALUES ('shared-loc1', 'shared-co1', 'Example Pad 1', 'PA', 0)`);
    await q(`INSERT INTO dust_company_personnel (id, dust_company_id, name, sort_order) VALUES ('shared-man1', 'shared-co1', 'Test Man One', 0)`);
    const d = await dustPut(OTHER, { lists: { ...emptyDustLists, companies: [{ id: 'oth-co8', name: 'Own Customer', tier: '',
      locations: [{ id: 'shared-loc1', name: 'Changed Pad', state: 'OH' }], men: [{ id: 'shared-man1', name: 'Changed Man' }] }] } });
    await settle();
    const loc = await q(`SELECT dust_company_id, name, state FROM dust_company_locations WHERE id = 'shared-loc1'`);
    const man = await q(`SELECT dust_company_id, name FROM dust_company_personnel WHERE id = 'shared-man1'`);
    assert('a well pad and a company man under ids another company\'s customer holds are not written',
      d.statusCode === 200 && same(loc, [{ dust_company_id: 'shared-co1', name: 'Example Pad 1', state: 'PA' }])
      && same(man, [{ dust_company_id: 'shared-co1', name: 'Test Man One' }]), J({ loc, man }));
  }
  await reset();
  {
    await q(`INSERT INTO dust_companies (id, company_code, name, tier) VALUES ('shared-co1', $1, 'Example Customer A', '')`, [OWNER]);
    await q(`INSERT INTO dust_companies (id, company_code, name, tier) VALUES ('oth-co7', $1, 'Example Customer A', '')`, [OTHER]);
    await q(`INSERT INTO dust_company_locations (id, dust_company_id, name, state, sort_order) VALUES
             ('oth-loc1', 'oth-co7', 'Own Pad 1', 'PA', 0), ('oth-loc2', 'oth-co7', 'Own Pad 2', 'PA', 1)`);
    const d = await dustPut(OTHER, { lists: { ...emptyDustLists, companies: [
      { id: 'shared-co1', name: 'Example Customer A', tier: '', locations: [], men: [] },
      { id: 'oth-co7', name: 'Example Customer A', tier: '', locations: [], men: [] }] } });
    await settle();
    const locs = await col(`SELECT id FROM dust_company_locations WHERE dust_company_id = 'oth-co7' ORDER BY id`);
    assert('a customer under an id another company holds does not make room for itself by deleting the company\'s own of that name',
      d.statusCode === 200 && same(locs, ['oth-loc1', 'oth-loc2']), `${d.statusCode} ${J(locs)}`);
  }
  await reset();
  {
    await q(`INSERT INTO truck_division_entries (id, company_code, driver, customer, haul_fee, invoice_status) VALUES ('tst-990002-row', $1, 'Owner Driver', 'Owner Customer', 55, 'Unpaid')`, [OWNER]);
    await TS.insertTruckingRow(sql, OTHER, { id: 990002, company_code: OTHER, username: 'tdriver', entry_type: 'daily', division: 'trucking',
      work_date: '2026-07-06', job_id: 'Own Customer', job_label: 'Own Customer', start_time: '07:00', end_time: '15:00',
      computed_hours: 8, notes: '', truck_unit: '', truck_description: '' });
    await settle();
    const row = await q(`SELECT company_code, driver, haul_fee::float AS fee FROM truck_division_entries WHERE id = 'tst-990002-row'`);
    assert('payroll never writes another company\'s haul row under the same id',
      same(row, [{ company_code: OWNER, driver: 'Owner Driver', fee: 55 }]), J(row));
  }

  origLog('\n[the words each page is told are exact]');
  await reset(); onPreview();
  {
    const r = await truckGet(MAIN);
    const d = await dustGet(MAIN);
    const tp = await truckPut(MAIN, { entries: JSON.parse(J(r.body.entries)), lists: JSON.parse(J(r.body.lists)) });
    const dp = await dustPut(MAIN, { settings: { ub_rate: 0.75, ub_rate_base: 0.5 }, lists: JSON.parse(J(d.body.lists)) });
    assert('a preview\'s Truck Tracking refusal says the page goes back to the saved records within a minute, word for word',
      tp.statusCode === 409 && tp.body.detail === TRUCK_PREVIEW_WORDS, J(tp.body));
    assert('and its Dust Control refusal says what it always said, word for word',
      dp.statusCode === 409 && dp.body.detail === PREVIEW_WORDS, J(dp.body));
    let OR = {};
    try { OR = require(path.join(ROOT, 'api', 'lib', 'own-records.js')); } catch (_) { /* before the module: fails here */ }
    assert('(the module) the three lines are exported as written here',
      OR.PREVIEW_REFUSAL === PREVIEW_WORDS && OR.TRUCK_PREVIEW_REFUSAL === TRUCK_PREVIEW_WORDS && OR.OLD_HAULS_LEFT_OUT === LEFT_OUT_WORDS);
  }
  await reset(); onProd();
  {
    // A tab of another company opened before this change: it holds the old
    // hauls, edits one, and adds one of its own.
    const edited = { ...JSON.parse(J(OLD.fct_truck_division[0])), haul_fee: '120' };
    const tp = await truckPut(ZZ, { entries: [edited, ...JSON.parse(J(OLD.fct_truck_division.slice(1))), haul('zz-h5', 'Test Driver Four', 'Own Customer', '70')],
      lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    await settle();
    assert('another company\'s save that carried old hauls is told, in plain words, that those were not saved and the rest was',
      leftOut(tp), `${tp.statusCode} ${J(tp.body)}`);
    assert('and the rest is stored', same(ids(val(await own(ZZ, 'fct_truck_division'))), ['zz-h5']), J(ids(val(await own(ZZ, 'fct_truck_division')))));
    const tp2 = await truckPut(ZZ, { entries: [haul('zz-h5', 'Test Driver Four', 'Own Customer', '75')], lists: { drivers: ['Test Driver Four'], customers: ['Own Customer'], units: [], rates: {} } });
    assert('(control) a save of its own hauls alone is answered as before', tp2.statusCode === 200 && tp2.body.ok === true, `${tp2.statusCode} ${J(tp2.body)}`);
  }

  origLog('\n[a payroll approval before the copy does not keep the old hauls out]');
  const tsEntry = (id, over = {}) => ({
    id, company_code: MAIN, username: 'testdriverone', entry_type: 'daily', division: 'trucking',
    work_date: '2026-07-06', job_id: 'Example Customer A', job_label: 'Example Customer A',
    start_time: '07:00', end_time: '15:00', computed_hours: 8, notes: '', truck_unit: '', truck_description: '', ...over,
  });
  let readOwnRec = async () => [];
  try { ({ readOwn: readOwnRec } = require(path.join(ROOT, 'api', 'lib', 'own-records.js'))); } catch (_) { /* before the module: fails below */ }
  await reset(); onPreview();
  {
    const row = await TS.insertTruckingRow(sql, MAIN, tsEntry(9401));
    await settle();
    assert('on a preview, payroll prices the main workspace\'s haul and names its driver from the old lists, as it always did',
      row && Number(row.haul_fee) === 100 && row.driver === 'Test Driver One', J(row && { fee: row.haul_fee, driver: row.driver }));
    const mine = val(await own(MAIN, 'fct_truck_division')) || [];
    const shown = await readOwnRec(sql, MAIN, 'fct_truck_division');
    assert('the preview then shows the old hauls with the approved one after them, and copies nothing',
      shown.readThrough === true && same(ids(shown[0] && shown[0].value), [...OLD_IDS, ...ids(mine)])
      && mine.length === 1 && /^tst-9401-/.test(mine[0].id) && !(await own(MAIN, 'old_records_copied')), J({ shown: ids(shown[0] && shown[0].value), mine: ids(mine) }));
    const tp = await truckPut(MAIN, { entries: JSON.parse(J((shown[0] || {}).value || [])), lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    assert('and still refuses its Truck Tracking save there', tp.statusCode === 409 && tp.body.detail === TRUCK_PREVIEW_WORDS, `${tp.statusCode} ${J(tp.body)}`);
    onProd();
    const got = await readOwnRec(sql, MAIN, 'fct_truck_division');
    const after = val(await own(MAIN, 'fct_truck_division')) || [];
    const mark = val(await own(MAIN, 'old_records_copied')) || {};
    assert('on production the old hauls are then copied in, the approved haul kept after them',
      same(ids(after), [...OLD_IDS, ...ids(mine)]) && same(ids(got[0] && got[0].value), ids(after))
      && typeof mark.fct_truck_division === 'string' && !/held/.test(mark.fct_truck_division), J({ after: ids(after), mark }));
    await settle();
    await setOwn(MAIN, 'fct_truck_division', after.filter(e => !/^tst-/.test(e.id)));
    const again = await readOwnRec(sql, MAIN, 'fct_truck_division');
    assert('and stay once the approved haul has gone', same(ids(again[0] && again[0].value), OLD_IDS), J(ids(again[0] && again[0].value)));
  }
  await reset(); onProd();
  {
    // On the live site, approved before anything read Truck Tracking.
    await TS.insertTruckingRow(sql, MAIN, tsEntry(9402));
    await settle();
    const mine = val(await own(MAIN, 'fct_truck_division')) || [];
    const got = await readOwnRec(sql, MAIN, 'fct_truck_division');
    const mark = val(await own(MAIN, 'old_records_copied')) || {};
    assert('a live approval before any Truck Tracking read: the next read copies the old hauls in beside it, never "held its own"',
      mine.length === 1 && same(ids(got[0] && got[0].value), [...OLD_IDS, mine[0].id]) && !/held/.test(mark.fct_truck_division || 'held'),
      J({ got: ids(got[0] && got[0].value), mark }));
  }
  await reset(); onProd();
  {
    // (control) a haul list with a haul of its own beside a payroll row is its own.
    await setOwn(MAIN, 'fct_truck_division', [haul('main-h1', 'Own Driver Nine', 'Own Customer', '70'),
      haul('tst-9403-row', 'Own Driver Nine', 'Own Customer', '70')]);
    const got = await readOwnRec(sql, MAIN, 'fct_truck_division');
    const mark = val(await own(MAIN, 'old_records_copied')) || {};
    assert('(control) a haul list holding a haul of its own beside payroll\'s is never written over',
      same(ids(got[0] && got[0].value), ['main-h1', 'tst-9403-row']) && /^held its own since /.test(mark.fct_truck_division || ''), J({ got: ids(got[0] && got[0].value), mark }));
  }

  origLog('\n[a record of the wrong kind is not one of its own]');
  await reset(); onProd();
  {
    await setOwn(MAIN, 'fct_truck_division', null);
    await setOwn(MAIN, 'fct_truck_division_lists', null);
    await setOwn(MAIN, 'dust_settings', []);
    const r = await truckGet(MAIN);
    const d = await dustGet(MAIN);
    await settle();
    const mark = val(await own(MAIN, 'old_records_copied')) || {};
    assert('a main-workspace haul list and rosters holding JSON null are given the old records on production, as before',
      same(ids(r.body.entries), OLD_IDS) && same(val(await own(MAIN, 'fct_truck_division')), OLD.fct_truck_division)
      && same(val(await own(MAIN, 'fct_truck_division_lists')), OLD.fct_truck_division_lists), J({ e: ids(r.body.entries) }));
    assert('and settings that are not a record are too', same(val(await own(MAIN, 'dust_settings')), OLD.dust_settings) && d.body.settings.ub_rate === 0.5,
      J({ s: val(await own(MAIN, 'dust_settings')), ub: d.body.settings.ub_rate }));
    assert('recorded as copies, not as records it held',
      ['fct_truck_division', 'fct_truck_division_lists', 'dust_settings'].every(k => typeof mark[k] === 'string' && !/held/.test(mark[k])), J(mark));
  }

  origLog('\n[an Intercompany billing save takes no old haul a company does not hold]');
  const icEntry = (sourceId, fee, over = {}) => ({ id: 'ice-' + sourceId, source: 'trucking', source_id: sourceId,
    company_id: 'pc-1', company_name: 'Example Partner', customer: 'Example Partner', total_hours: '8', haul_fee: fee,
    total: 8 * Number(fee), sent_at: '2026-07-06T00:00:00.000Z', sent_by: 'ownrec', invoice_status: 'Unpaid', ...over });
  await reset(); onProd();
  {
    // The old tab's Intercompany sync, beside its save: one entry for each
    // billable haul it holds.
    const ic = await dataPut(OTHER, 'fct_intercompany_billing_entries', { value: [icEntry('old-h1', '120'), icEntry('old-h3', '80'), icEntry('oth-h1', '70')] });
    await settle();
    const stored = val(await own(OTHER, 'fct_intercompany_billing_entries')) || [];
    assert('another company\'s Intercompany billing save leaves out the entries for old hauls it does not hold',
      ic.statusCode === 200 && same(stored.map(e => e.source_id), ['oth-h1']), `${ic.statusCode} ${J(ic.body)} ${J(stored.map(e => e.source_id))}`);
    const tp = await truckPut(OTHER, { entries: [{ ...JSON.parse(J(OLD.fct_truck_division[0])), haul_fee: '120' }, haul('oth-h1', 'Test Driver Four', 'Example Partner', '70')],
      lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    await settle();
    assert('so its next Truck Tracking save still does not take the old haul as its own',
      leftOut(tp) && same(ids(val(await own(OTHER, 'fct_truck_division'))), ['oth-h1']), `${tp.statusCode} ${J(ids(val(await own(OTHER, 'fct_truck_division'))))}`);
    const only = await dataPut(ZZ, 'fct_intercompany_billing_entries', { value: [icEntry('old-h2', '90')] });
    assert('a save of old entries alone makes no list for a company that has none',
      only.statusCode === 200 && !(await own(ZZ, 'fct_intercompany_billing_entries')), `${only.statusCode} ${J(only.body)}`);
  }
  await reset(); onProd();
  {
    // A copy it already holds in its list (written before this change) stays.
    await setOwn(OTHER, 'fct_intercompany_billing_entries', [icEntry('old-h2', '90')]);
    const ic = await dataPut(OTHER, 'fct_intercompany_billing_entries', { value: [icEntry('old-h2', '95'), icEntry('old-h3', '80')] });
    const stored = val(await own(OTHER, 'fct_intercompany_billing_entries')) || [];
    assert('(control) an entry for an old haul its list already holds stays, edited; one it does not is left out',
      ic.statusCode === 200 && same(stored.map(e => [e.source_id, e.haul_fee]), [['old-h2', '95']]), `${ic.statusCode} ${J(stored)}`);
  }

  origLog('\n[a preview changes no trucking entry in the owner\'s Intercompany list before the copy]');
  await reset(); ownerPreview();
  {
    const kept = [icEntry('old-h1', '100'), { id: 'ice-lab1', source: 'labor', source_id: 'lab-1', company_name: 'Example Partner', total: 400 }];
    await setOwn(OWNER, 'fct_intercompany_billing_entries', kept);
    const tp = await truckPut(OWNER, { entries: [{ ...JSON.parse(J(OLD.fct_truck_division[0])), haul_fee: '150' }, ...JSON.parse(J(OLD.fct_truck_division.slice(1)))],
      lists: JSON.parse(J(OLD.fct_truck_division_lists)) });
    const ic1 = await dataPut(OWNER, 'fct_intercompany_billing_entries', { value: [icEntry('old-h1', '150'), kept[1]] });
    const ic2 = await dataPut(OWNER, 'fct_intercompany_billing_entries', { value: [...kept, icEntry('own-h9', '70')] });
    await settle();
    assert('the Truck Tracking edit refused there does not reach the Intercompany list: a changed or new trucking entry is refused in the same words',
      tp.statusCode === 409 && ic1.statusCode === 409 && ic1.body.detail === TRUCK_PREVIEW_WORDS && ic2.statusCode === 409
      && same(val(await own(OWNER, 'fct_intercompany_billing_entries')), kept), J({ tp: tp.statusCode, ic1: ic1.body, ic2: ic2.statusCode }));
    const ic5 = await dataPut(OWNER, 'fct_intercompany_billing_entries', { value: [kept[1]] });
    assert('and so is one that removes a trucking entry', ic5.statusCode === 409 && ic5.body.detail === TRUCK_PREVIEW_WORDS
      && same(val(await own(OWNER, 'fct_intercompany_billing_entries')), kept), `${ic5.statusCode} ${J(ic5.body)}`);
    const ic3 = await dataPut(OWNER, 'fct_intercompany_billing_entries', { value: [kept[0], { ...kept[1], total: 450 }] });
    assert('(control) a save that leaves its trucking entries as they are goes through',
      ic3.statusCode === 200 && (val(await own(OWNER, 'fct_intercompany_billing_entries')) || [])[1].total === 450, `${ic3.statusCode} ${J(ic3.body)}`);
    const ic6 = await dataPut(OWNER, 'fct_intercompany_billing_entries',
      { value: [{ ...kept[0], invoice_status: 'Paid', date_paid: '2026-07-20' }, { ...kept[1], total: 450 }] });
    assert('(control) and so does one that changes only the Intercompany page\'s own fields of a trucking entry (invoice status, date paid)',
      ic6.statusCode === 200 && (val(await own(OWNER, 'fct_intercompany_billing_entries')) || [])[0].invoice_status === 'Paid', `${ic6.statusCode} ${J(ic6.body)}`);
    process.env.VERCEL_ENV = 'production';
    await truckGet(OWNER);
    await settle();
    process.env.VERCEL_ENV = 'preview';
    const ic4 = await dataPut(OWNER, 'fct_intercompany_billing_entries',
      { value: [icEntry('old-h1', '150', { invoice_status: 'Paid', date_paid: '2026-07-20' }), { ...kept[1], total: 450 }] });
    assert('(control) once the copy is made on the live site, a preview\'s change to a trucking entry goes through',
      ic4.statusCode === 200 && (val(await own(OWNER, 'fct_intercompany_billing_entries')) || [])[0].haul_fee === '150', `${ic4.statusCode} ${J(ic4.body)}`);
  }

  origLog('\n[the main workspace\'s payroll and job picker before any Truck Tracking read]');
  await reset(); onProd();
  {
    const jobs = (await truckingJobs(sql, MAIN)).map(j => j.label);
    assert('on production the trucking job picker offers the main workspace its old customers, and that read makes the copy',
      ['Example Customer A', 'Example Customer B', 'Example Customer C'].every(c => jobs.includes(c))
      && same(val(await own(MAIN, 'fct_truck_division_lists')), OLD.fct_truck_division_lists), J(jobs));
  }
  await reset(); onProd();
  {
    // No driver to match, so the haul's price is the first read of the lists.
    const row = await TS.insertTruckingRow(sql, MAIN, tsEntry(9404, { username: '' }));
    assert('on production payroll prices the main workspace\'s haul from its old customer prices before anything else read them',
      row && Number(row.haul_fee) === 100 && same(val(await own(MAIN, 'fct_truck_division_lists')), OLD.fct_truck_division_lists),
      J(row && row.haul_fee));
    await settle();
  }

  origLog('\n[the main workspace keeps its cached margin on production]');
  await reset(); onProd();
  {
    await setOwn(MAIN, 'dust_settings', { ub_rate: 0.5 });
    await q(`INSERT INTO dust_settings (company_code, ub_rate) VALUES ($1, 0.5)`, [MAIN]);
    const r = await dustPut(MAIN, { settings: { ub_rate: 0.5, ub_rate_base: 0.5, profit_margin: JSON.parse(J(OLD.dust_settings.profit_margin)) } });
    await settle();
    const s = val(await own(MAIN, 'dust_settings')) || {};
    assert('a margin with the old record\'s figures, sent by the main workspace\'s browser, is stored on production',
      r.statusCode === 200 && same(s.profit_margin, OLD.dust_settings.profit_margin), `${r.statusCode} ${J(s)}`);
  }

  origLog('\n[with no settings record, the UB rate in its table stands]');
  await reset();
  {
    await setOwn(ZZ, 'dust_lists', { ...JSON.parse(J(OLD.dust_lists)), employees: [], companies: [
      { id: 'zz-co1', name: 'Own Customer One', tier: '', v1_rate: 10, v2_rate: 5, locations: [], men: [] },
      { id: 'zz-co2', name: 'Own Customer Two', tier: '', v1_rate: 10, v2_rate: 5, locations: [], men: [] }] });
    await q(`INSERT INTO dust_settings (company_code, ub_rate) VALUES ($1, 0.3)`, [ZZ]);
    const g = await dustGet(ZZ);
    await settle();
    const table = await col(`SELECT ub_rate::float FROM dust_settings WHERE company_code = $1`, [ZZ]);
    assert('a company with lists of its own, tables behind them and no settings record is served the UB rate its table holds, and keeps it',
      g.statusCode === 200 && g.body.settings.ub_rate === 0.3 && same(table, [0.3]), J({ ub: g.body.settings && g.body.settings.ub_rate, table }));
  }

  origLog('\n[two reads at once: the copy and the held mark are each decided once]');
  await reset(); onProd();
  {
    // Another read decides the key between this read's first look and its
    // copy statement.
    const mark = (k, v) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, jsonb_build_object($2::text, $3::text), NOW())
      ON CONFLICT (key) DO UPDATE SET value = app_data.value || EXCLUDED.value`, [MAIN + ':old_records_copied', k, v]);
    const before = (re, landed) => (strings, ...values) => re.test(strings.join(''))
      ? landed().then(() => sql(strings, ...values)) : sql(strings, ...values);
    const got = await readOwnRec(before(/WITH mark AS/, () => mark('fct_truck_division_lists', 'decided by another read')), MAIN, 'fct_truck_division_lists');
    assert('a copy another read decided first is not made again by this one',
      !(await own(MAIN, 'fct_truck_division_lists')) && !(got[0] && got[0].value), J({ got, own: await own(MAIN, 'fct_truck_division_lists') }));
    await setOwn(MAIN, 'dust_settings', { ub_rate: 0.25 });
    const heldLog = [];
    const keep = console.log;
    console.log = (...a) => { if (/already holds its own/.test(a.join(' '))) heldLog.push(a.join(' ')); keep(...a); };
    try {
      await readOwnRec(before(/held its own since/, () => mark('dust_settings', 'held its own since earlier')), MAIN, 'dust_settings');
    } finally { console.log = keep; }
    assert('a held record another read noted first is not logged again by this one', heldLog.length === 0, J(heldLog));
  }

  origLog('\n[below level 3, a save keeps the rates of its customers another company\'s rows hold the ids of]');
  await reset(); ownerOn();
  {
    await setOwn(OWNER, 'fct_intercompany_companies', [{ id: 'pc-a', name: 'Example Customer A', divisions: ['dust'] }]);
    await q(`INSERT INTO dust_companies (id, company_code, name, tier, v1_rate, v2_rate) VALUES ('old-co1', $1, 'Example Customer A', '', 100, 50)`, [OTHER]);
    await q(`INSERT INTO dust_companies (id, company_code, name, tier, v1_rate) VALUES ('own-co2', $1, 'Own Customer', '', 70)`, [OWNER]);
    for (const e of OLD.dust_lists.equipment) {
      await q(`INSERT INTO dust_equipment (id, company_code, name, unit_number, vehicle_rate) VALUES ($1, $2, $3, $4, $5)`,
        [e.id, OWNER, e.name, e.unit_number, e.vehicle_rate]);
    }
    await q(`INSERT INTO dust_settings (company_code, ub_rate) VALUES ($1, 0.5)`, [OWNER]);
    const lvl2 = payAt(OWNER, 'dust', 'level2');
    const g = await call(dustConfig, OWNER, 'GET', {}, lvl2);
    await settle();
    const shown = ((g.body && g.body.lists && g.body.lists.companies) || []).find(c => c.id === 'old-co1') || {};
    const lists = JSON.parse(J(g.body.lists));
    lists.materials = [...(lists.materials || []), 'Own Material'];
    const p = await call(dustConfig, OWNER, 'PUT', { body: { lists } }, lvl2);
    await settle();
    const co = ((val(await own(OWNER, 'dust_lists')) || {}).companies || []).find(c => c.id === 'old-co1') || {};
    const other = await q(`SELECT v1_rate::float AS v1, v2_rate::float AS v2 FROM dust_companies WHERE id = 'old-co1' AND company_code = $1`, [OTHER]);
    assert('(setup) level 2 is shown that customer without its rates', shown.v1_rate == null && shown._money_hidden === true, J(shown));
    assert('its save keeps that customer\'s rates in its own record', p.statusCode === 200 && co.v1_rate === 100 && co.v2_rate === 50
      && (val(await own(OWNER, 'dust_lists')) || {}).materials.includes('Own Material'), `${p.statusCode} ${J(p.body)} ${J(co)}`);
    assert('and the other company\'s row is left as it was', same(other, [{ v1: 100, v2: 50 }]), J(other));
  }

  origLog('\n[the main workspace\'s Dust Control records saved through /api/data]');
  await reset(); ownerPreview();
  {
    const lvl3 = payAt(OWNER, 'dust', 'level3');
    const before = await ownerState();
    const pl = await dataPut(OWNER, 'dust_lists', { value: { employees: ['Test Employee Nine'] } }, lvl3);
    const ps = await dataPut(OWNER, 'dust_settings', { value: { ub_rate: 7 } }, lvl3);
    await settle();
    assert('from a preview, a level 3 save of its Dust Control lists or settings through /api/data is refused in plain words',
      pl.statusCode === 409 && pl.body.detail === PREVIEW_WORDS && ps.statusCode === 409 && ps.body.detail === PREVIEW_WORDS,
      J({ pl: [pl.statusCode, pl.body], ps: [ps.statusCode, ps.body] }));
    assert('and writes nothing', same(await ownerState(), before), J((await ownerState()).keys.map(k => k.key)));
    process.env.VERCEL_ENV = 'production';
    const pp = await dataPut(OWNER, 'dust_settings', { value: { ub_rate: 7 } }, lvl3);
    await settle();
    const mark = val(await own(OWNER, 'old_records_copied')) || {};
    assert('on production the copy is made first and the save lands on it (recorded as a copy, not as a record it held)',
      pp.statusCode === 200 && same(val(await own(OWNER, 'dust_settings')), { ub_rate: 7 })
      && typeof mark.dust_settings === 'string' && !/held/.test(mark.dust_settings), J({ pp: pp.statusCode, mark }));
  }

  origLog('\n[the server\'s write stamps on payroll\'s rows: never shown, and a save is weighed without them]');
  // Payroll's writes stamp the entries they write (api/lib/blob-entries.js:
  // _c, _t, _l, ...); no page is sent them, so none sends them back.
  const STAMP_KEYS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
  const stampedOf = e => STAMP_KEYS.filter(k => e && Object.prototype.hasOwnProperty.call(e, k));
  const STAMPS_AT = { _c: '2026-07-06T12:00:00.000000Z', _t: '2026-07-06T12:00:00.000000Z', _l: '2026-07-06T12:00:00.000000Z' };
  await reset(); onPreview();
  {
    await TS.insertTruckingRow(sql, MAIN, tsEntry(9406));
    await settle();
    const mine = val(await own(MAIN, 'fct_truck_division')) || [];
    // The approval's own stamps, or (should it write none) the same by hand.
    if (!mine.some(e => stampedOf(e).length)) await setOwn(MAIN, 'fct_truck_division', mine.map(e => ({ ...e, ...STAMPS_AT })));
    const r = await truckGet(MAIN);
    const entries = (r.body && r.body.entries) || [];
    assert('on a preview, the main workspace is shown the old hauls with its approved one, without the server\'s write stamps',
      r.statusCode === 200 && same(ids(entries), [...OLD_IDS, ...ids(mine)]) && entries.every(e => !stampedOf(e).length),
      J(entries.map(e => [e.id, stampedOf(e)])));
    assert('(control) the stored approved haul keeps its stamps', (val(await own(MAIN, 'fct_truck_division')) || []).every(e => stampedOf(e).length));
  }
  await reset(); ownerPreview();
  {
    // The owner's Intercompany list before the copy, its trucking entry
    // stamped by payroll: a save that sends it back as read is no change.
    const kept = [{ ...icEntry('tst-990002-row', '100'), ...STAMPS_AT }, { id: 'ice-lab2', source: 'labor', source_id: 'lab-2', company_name: 'Example Partner', total: 400 }];
    await setOwn(OWNER, 'fct_intercompany_billing_entries', kept);
    const asRead = kept.map(e => Object.fromEntries(Object.entries(e).filter(([k]) => !STAMP_KEYS.includes(k))));
    const ic = await dataPut(OWNER, 'fct_intercompany_billing_entries', { value: [asRead[0], { ...asRead[1], total: 450 }] });
    assert('on a preview before the copy, a trucking entry sent back as read (without its stamps) is no change: the save goes through',
      ic.statusCode === 200 && (val(await own(OWNER, 'fct_intercompany_billing_entries')) || [])[1].total === 450, `${ic.statusCode} ${J(ic.body)}`);
    const ic2 = await dataPut(OWNER, 'fct_intercompany_billing_entries', { value: [{ ...asRead[0], haul_fee: '150' }, { ...asRead[1], total: 450 }] });
    assert('(control) a change to its haul part is still refused there', ic2.statusCode === 409 && ic2.body.detail === TRUCK_PREVIEW_WORDS, `${ic2.statusCode} ${J(ic2.body)}`);
  }
  await reset(); onProd();
  {
    // Another company's list as stored, its entry stamped; an old tab sends
    // it back as read, beside an entry for an old haul it does not hold.
    const kept = [{ ...icEntry('tst-990003-row', '70'), ...STAMPS_AT }];
    await setOwn(OTHER, 'fct_intercompany_billing_entries', kept);
    const before = await own(OTHER, 'fct_intercompany_billing_entries');
    const asRead = { ...icEntry('tst-990003-row', '70') };
    const ic = await dataPut(OTHER, 'fct_intercompany_billing_entries', { value: [icEntry('old-h1', '120'), asRead] });
    const after = await own(OTHER, 'fct_intercompany_billing_entries');
    assert('an old tab\'s Intercompany save that leaves the stored list as it is (stamps aside) writes nothing: the stamps stay',
      ic.statusCode === 200 && same(val(after), kept) && at(after) === at(before), J({ s: ic.statusCode, v: val(after) }));
  }
  await reset(); onProd();
  {
    // The same for a Truck Tracking save from an old tab: what it leaves of
    // the stored haul list is the list as stored, stamps aside.
    const mine = [{ ...haul('tst-990004-row', 'Own Driver Nine', 'Own Customer', '70'), ...STAMPS_AT }, haul('oth-h7', 'Own Driver Nine', 'Own Customer', '70')];
    await setOwn(OTHER, 'fct_truck_division', mine);
    const lists = { drivers: ['Own Driver Nine'], customers: ['Own Customer'], units: [], rates: {} };
    await setOwn(OTHER, 'fct_truck_division_lists', lists);
    const before = await own(OTHER, 'fct_truck_division');
    const asRead = mine.map(e => Object.fromEntries(Object.entries(e).filter(([k]) => !STAMP_KEYS.includes(k))));
    const tp = await truckPut(OTHER, { entries: [JSON.parse(J(OLD.fct_truck_division[0])), ...asRead], lists });
    await settle();
    const after = await own(OTHER, 'fct_truck_division');
    assert('an old tab\'s Truck Tracking save that leaves the stored hauls as they are (stamps aside) does not write them: the stamps stay',
      leftOut(tp) && same(val(after), mine) && at(after) === at(before), J({ s: tp.statusCode, v: ids(val(after)), stamps: (val(after) || []).map(stampedOf) }));
  }

  origLog('\n[the old rows themselves]');
  {
    await settle();
    const after = await oldSnapshot();
    assert('the four bare rows are byte for byte as they were, after every case', same(after, OLD_AT_START),
      J(after.map(r => r.key + ' ' + r.at)));
  }

  await reset();
  await settle();
  await restorePrior();
  {
    const left = await col(`SELECT key FROM app_data WHERE key = ANY($1)`, [OLD_KEYS]);
    assert('the four bare rows are put back as they were before this suite (none on a fresh database)',
      left.length === PRIOR.length, J(left));
  }
  origLog('\n────────────────────────────────────────');
  origLog(`  ${passed} passed, ${failed} failed`);
  origLog('────────────────────────────────────────');
})()
  .then(async () => { await settle(); await pool.end(); process.exit(failed ? 1 : 0); })
  .catch(async err => { console.error(err); try { await settle(); await restorePrior(); await pool.end(); } catch (_) {} process.exit(1); });
