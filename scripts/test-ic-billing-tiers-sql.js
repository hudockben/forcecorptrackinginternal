#!/usr/bin/env node
'use strict';
/**
 * Who is sent the intercompany billing list, against a real Postgres: the
 * real api/data/[key].js, real sign-in tokens, the real requireAuth reading
 * each users row.
 *
 * The three lists Trucking and Dust Control send their rows into
 * (fct_intercompany_billing_entries, fct_intercompany_companies,
 * fct_intercompany_removed_entries) are read and saved under a grant in any
 * of the divisions that send to them, not only Intercompany's own
 * (api/lib/auth.js CROSS_DIVISION_CONTRIBUTORS). The billing list is every
 * haul's fee and total and Dust Control's amounts.
 *
 *   a Paving login, any level      no page of Paving's reads or writes these
 *   (sales included)               lists: refused (403) on a read, a save and
 *                                  a merge, left out of a batch read and named
 *                                  under `refused`, and a save of it changes
 *                                  nothing stored (before: the whole list,
 *                                  amounts and all, and a forced empty save
 *                                  wiped it)
 *   Turf, or sales in Turf         no grant in a division that sends:
 *                                  refused the same way
 *   a sales value set by hand      no screen gives one there (api/company/
 *   in Trucking or Dust Control    users.js), and api/lib/auth.js reads one
 *                                  set on the account directly as no access
 *                                  there: refused the same way, as it is the
 *                                  haul log and the dust rows themselves
 *   Trucking, Dust Control,        every level reads the lists as stored,
 *   Intercompany                   amounts intact, and sends a row as their
 *                                  pages do (a read, then a save carrying the
 *                                  stamp it read): the entry is stored whole
 *                                  and the removed-entries list stays
 *                                  readable to the senders
 *   Paving or sales beside one     a login that also holds Trucking, Dust
 *   of those                       Control or Intercompany at level 1 or up
 *                                  reads and sends as that division does
 *   Mathis                         the Intercompany digest only to a login
 *                                  holding Intercompany; the Intercompany
 *                                  dataset also to Trucking and Dust Control
 *                                  (decision 9), without money below level 3,
 *                                  and its readBlob reads the three lists as
 *                                  their pages do, never the rates
 *   pages                          no page a Paving login opens names one of
 *                                  the lists; trucking.html and dust.html
 *                                  still do
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-ic-billing-tiers-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ic-billing-tiers-test-secret';

const CO = 'ICBTIERS';
const pool = new Pool({ connectionString: URL, max: 10 });

const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return (await pool.query(text, values)).rows;
    } };
  }
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const data = require(path.join(ROOT, 'api/data/[key].js'));
const auth = require(path.join(ROOT, 'api/lib/auth.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 400)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => data({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, null for a platform admin, or { legacy: role,
// divisions } for an account with no map (its level everywhere is
// users.role, which is never 'sales').
const PEOPLE = {
  P_SALES: { paving: 'sales' }, P_L1: { paving: 'level1' }, P_L2: { paving: 'level2' },
  P_L3: { paving: 'level3' }, P_ADMIN: { paving: 'admin' },
  // Sales in Turf, level 3 in Paving: neither reads these lists.
  TS_P_L3: { turf: 'sales', paving: 'level3' },
  LEGACY_PAVING: { legacy: 'level3', divisions: ['paving'] },
  T_L3: { turf: 'level3' },
  // A sales value in a sending division: no page gives one there
  // (api/company/users.js), so it is set on the row directly, and it counts
  // as no access there (api/lib/auth.js accessFromRow).
  TRK_SALES_ROW: { trucking: 'sales' }, DUST_SALES_ROW: { dust: 'sales' },
  TRK_L1: { trucking: 'level1' }, TRK_L2: { trucking: 'level2' }, TRK_L3: { trucking: 'level3' }, TRK_ADMIN: { trucking: 'admin' },
  DUST_L1: { dust: 'level1' }, DUST_L2: { dust: 'level2' }, DUST_L3: { dust: 'level3' },
  IC_L1: { intercompany: 'level1' }, IC_L3: { intercompany: 'level3' },
  // Sales in Paving beside a sending division: the sending division answers.
  PS_TRK_L1: { paving: 'sales', trucking: 'level1' },
  PS_DUST_L2: { paving: 'sales', dust: 'level2' },
  PL1_IC_L1: { paving: 'level1', intercompany: 'level1' },
  LEGACY_TRK: { legacy: 'level1', divisions: ['trucking'] },
  PLAT: null,
};
const REFUSED = ['P_SALES', 'P_L1', 'P_L2', 'P_L3', 'P_ADMIN', 'TS_P_L3', 'LEGACY_PAVING', 'T_L3', 'TRK_SALES_ROW', 'DUST_SALES_ROW'];
const ALLOWED = ['TRK_L1', 'TRK_L2', 'TRK_L3', 'TRK_ADMIN', 'DUST_L1', 'DUST_L2', 'DUST_L3', 'IC_L1', 'IC_L3',
  'PS_TRK_L1', 'PS_DUST_L2', 'PL1_IC_L1', 'LEGACY_TRK', 'PLAT'];
const U = {};
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'IC Billing Tiers Test', $2)`,
    [CO, ['turf', 'paving', 'trucking', 'dust', 'intercompany']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec === null, legacy = Boolean(spec && spec.legacy);
    const roles = plat || legacy ? null : spec;
    const role = plat ? 'admin' : legacy ? spec.legacy : 'level1';
    const username = ('icbt_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles, divisions)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb, $6) RETURNING id`,
      [username, CO, role, plat, roles ? JSON.stringify(roles) : null, legacy ? spec.divisions : null]);
    U[name] = { id: row.id, name, roles, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

// ── Stored values ────────────────────────────────────────────────────────
const BILL = 'fct_intercompany_billing_entries';
const COS = 'fct_intercompany_companies';
const REMOVED = 'fct_intercompany_removed_entries';
const KEYS = [BILL, COS, REMOVED];
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const read = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].value : undefined; };

const BILLING = () => [
  { id: 'b1', source: 'trucking', source_id: 'tr1', company_id: 'c1', company_name: 'EES', task_number: 'T-1',
    actual_date: '2026-12-10', driver: 'Driver A', unit: '12', total_hours: 8, haul_fee: 121, total: 968, customer: 'EES',
    sent_at: '2026-12-10T15:00:00.000Z', invoice_sent_date: '2026-12-12' },
  { id: 'b2', source: 'dust', source_id: 'du1', company_id: 'c2', company_name: 'Hill Co', actual_date: '2026-12-11',
    total_hours: 6, total: 1440, vehicle1: 'Water Truck', v1_unit: 'hr', v1_rate: 140, v1_total: 840,
    gallons_ub: 200, ub_total: 600, sent_at: '2026-12-11T15:00:00.000Z' },
  { id: 'b3', source: 'dust-other-billing', source_id: 'ob1', company_id: 'c2', company_name: 'Hill Co', actual_date: '2026-12-12',
    total: 2210, price_per_unit: 11.05, gallons_bags: 200, material_total: 2210, trucking_rate: 0, trucking_total: 0,
    sent_at: '2026-12-12T15:00:00.000Z' },
  { id: 'b4', source: 'dust-ees-other', source_id: 'ee1', company_id: 'c1', company_name: 'EES', actual_date: '2026-12-13',
    total_hours: 5, rate: 95, total: 475, sent_at: '2026-12-13T15:00:00.000Z' },
];
const COMPANIES = () => [
  { id: 'c1', name: 'EES', divisions: ['trucking', 'dust'], notes: '' },
  { id: 'c2', name: 'Hill Co', divisions: ['dust'], notes: '' },
];
const REMOVED_LIST = () => [
  { source: 'trucking', source_id: 'tr9', company_name: 'EES', actual_date: '2026-12-01', removed_at: '2026-12-02T12:00:00.000Z' },
];
const MONEY_FIELDS = ['haul_fee', 'total', 'v1_rate', 'v1_total', 'ub_total', 'price_per_unit', 'material_total', 'rate'];

async function seed() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await put(BILL, BILLING());
  await put(COS, COMPANIES());
  await put(REMOVED, REMOVED_LIST());
  await put('fct_paving_cost_rows', []);
}

// Compared with each object's keys sorted: jsonb keeps its own key order.
const stable = v => JSON.stringify(v, (k, val) => (val && typeof val === 'object' && !Array.isArray(val)
  ? Object.keys(val).sort().reduce((o, kk) => { o[kk] = val[kk]; return o; }, {})
  : val));
const same = (a, b) => stable(a) === stable(b);
// Every money figure an entry stored carries, as it was stored.
const moneyIntact = list => Array.isArray(list) && list.length === BILLING().length && BILLING().every(e => {
  const got = list.find(x => x && x.id === e.id);
  return got && MONEY_FIELDS.every(f => !(f in e) || got[f] === e[f]);
});
const anyMoney = body => MONEY_FIELDS.some(f => JSON.stringify(body || {}).includes(`"${f}"`));

// ── A Trucking or Dust page's send, as trucking.html and dust.html make it ─
// _readIcBilling / _writeIcBilling: a read, the row added, a save carrying
// the stamp it read. And the removed-entries read each sync starts with.
async function send(user, entry) {
  const r0 = await call('GET', { key: REMOVED }, undefined, user);
  const r1 = await call('GET', { key: BILL }, undefined, user);
  if (r1.statusCode !== 200) return { removed: r0, read: r1, write: null };
  const list = Array.isArray(r1.body.value) ? r1.body.value.slice() : [];
  list.unshift(entry);
  const w = await call('PUT', { key: BILL }, { value: list, baseUpdatedAt: r1.body.updated_at }, user);
  return { removed: r0, read: r1, write: w };
}

async function main() {
  await setup();

  console.log('\n[a Paving login, sales included, Turf, and a sales value set by hand in Trucking or Dust Control: not sent the lists, nor saving them]');
  for (const name of REFUSED) {
    await seed();
    const u = U[name];
    for (const key of KEYS) {
      const r = await call('GET', { key }, undefined, u);
      assert(`${name}: GET ${key} refused`, r.statusCode === 403 && !anyMoney(r.body), show(r));
    }
    const b = await call('GET', { key: '_batch', keys: KEYS.concat('fct_paving_cost_rows').join(',') }, undefined, u);
    const vals = (b.body && b.body.values) || {};
    assert(`${name}: a batch read leaves the three out`, b.statusCode === 200 && KEYS.every(k => !(k in vals)) && !anyMoney(vals), show(b));
    assert(`${name}: and names them under refused`,
      Array.isArray(b.body && b.body.refused) && KEYS.every(k => b.body.refused.includes(k)), show(b));

    // A save of the list it was never sent: an entry of its own over
    // everyone's, a forced empty list, a merge.
    const own = [{ id: 'x1', source: 'trucking', source_id: 'zz', total: 1 }];
    const p1 = await call('PUT', { key: BILL }, { value: own }, u);
    assert(`${name}: a save over the billing list is refused`, p1.statusCode === 403, show(p1));
    const p2 = await call('PUT', { key: BILL, force: '1' }, { value: [] }, u);
    assert(`${name}: a forced empty save is refused`, p2.statusCode === 403, show(p2));
    const p3 = await call('PUT', { key: REMOVED, force: '1' }, { value: [] }, u);
    assert(`${name}: the removed-entries list is not saved`, p3.statusCode === 403, show(p3));
    const p4 = await call('PUT', { key: COS, force: '1' }, { value: [] }, u);
    assert(`${name}: the company list is not saved`, p4.statusCode === 403, show(p4));
    const p5 = await call('PATCH', { key: COS }, { fields: { x: 1 } }, u);
    assert(`${name}: nor merged into`, p5.statusCode === 403, show(p5));
    assert(`${name}: the billing list is as stored`, same(await read(BILL), BILLING()), JSON.stringify(await read(BILL)));
    assert(`${name}: the removed entries are as stored`, same(await read(REMOVED), REMOVED_LIST()));
    assert(`${name}: the companies are as stored`, same(await read(COS), COMPANIES()));
  }

  console.log('\n[Trucking, Dust Control and Intercompany, every level: the lists as stored, and a send works]');
  for (const name of ALLOWED) {
    await seed();
    const u = U[name];
    const g = await call('GET', { key: BILL }, undefined, u);
    assert(`${name}: reads the billing list, every amount as stored`, g.statusCode === 200 && moneyIntact(g.body.value), show(g));
    assert(`${name}: nothing in it marked as hidden`, !g.body.moneyHidden, show(g));
    const c = await call('GET', { key: COS }, undefined, u);
    assert(`${name}: reads the company list`, c.statusCode === 200 && same(c.body.value, COMPANIES()), show(c));
    const b = await call('GET', { key: '_batch', keys: KEYS.join(',') }, undefined, u);
    assert(`${name}: a batch read carries all three`,
      b.statusCode === 200 && moneyIntact(b.body.values[BILL]) && same(b.body.values[REMOVED], REMOVED_LIST()) && !b.body.refused, show(b));

    const entry = { id: 'n-' + name, source: 'trucking', source_id: 'new-' + name, company_id: 'c1', company_name: 'EES',
      actual_date: '2026-12-18', total_hours: 4, haul_fee: 121, total: 484, sent_at: '2026-12-18T15:00:00.000Z' };
    // The haul it bills is in the haul log as the entry has it, as a page's
    // send is: below level 2 no entry stands that the log's row does not
    // build (api/lib/haul-log-level.js; below).
    await put('fct_truck_division', [{ id: 'new-' + name, actual_date: '2026-12-18', total_hours: 4, haul_fee: 121 }]);
    const s = await send(u, entry);
    assert(`${name}: a send reads the removed entries`, s.removed.statusCode === 200 && same(s.removed.body.value, REMOVED_LIST()), show(s.removed));
    assert(`${name}: and its save is taken`, s.write && s.write.statusCode === 200, s.write ? show(s.write) : show(s.read));
    const after = await read(BILL);
    assert(`${name}: the new entry is stored whole, the others as they were`,
      Array.isArray(after) && after.length === BILLING().length + 1 && same(after[0], entry) && same(after.slice(1), BILLING()),
      JSON.stringify(after));
    // A send from a copy read before another's save: answered 409 (the page
    // reads again and retries), nothing overwritten.
    const stale = await call('PUT', { key: BILL }, { value: BILLING(), baseUpdatedAt: s.read.body.updated_at }, u);
    assert(`${name}: a send on an old copy is answered Conflict, nothing lost`,
      stale.statusCode === 409 && stale.body.error === 'Conflict' && (await read(BILL)).length === BILLING().length + 1, show(stale));
  }

  console.log('\n[below level 2 in Truck Tracking (Dust Control and Intercompany logins included): no entry for a haul the log does not hold]');
  // A Truck Tracking login is answered 409 Partly saved (its page reads the
  // rows again); one from another division's page a plain OK.
  for (const [name, kept, said] of [['TRK_L1', false, 409], ['PS_TRK_L1', false, 409], ['LEGACY_TRK', false, 409], ['TRK_L2', true, 200],
                                    ['DUST_L1', false, 200], ['IC_L1', false, 200], ['DUST_L3', false, 200], ['TRK_L3', true, 200]]) {
    await seed();
    const entry = { id: 'u-' + name, source: 'trucking', source_id: 'unheld-' + name, company_id: 'c1', company_name: 'EES',
      actual_date: '2026-12-18', total_hours: 4, haul_fee: 121, total: 484, sent_at: '2026-12-18T15:00:00.000Z' };
    const s = await send(U[name], entry);
    const after = await read(BILL);
    assert(`${name}: a send for a haul the log does not hold is ${kept ? 'stored' : 'left out (the rest as stored)'}, answered ${said}`,
      s.write && s.write.statusCode === said && (said === 200 || (s.write.body.saved === true && s.write.body.leftOut === 1)) && (kept
        ? after.length === BILLING().length + 1 && same(after[0], entry)
        : same(after, BILLING())), JSON.stringify([s.write && s.write.statusCode, s.write && s.write.body, after]));
  }

  console.log('\n[Intercompany removes an entry: the senders still read that it was removed]');
  {
    await seed();
    const ic = U.IC_L1;
    const r = await call('GET', { key: REMOVED }, undefined, ic);
    const list = r.body.value.concat({ source: 'dust', source_id: 'du1', company_name: 'Hill Co', actual_date: '2026-12-11', removed_at: '2026-12-18T12:00:00.000Z' });
    const w = await call('PUT', { key: REMOVED }, { value: list, baseUpdatedAt: r.body.updated_at }, ic);
    assert('Intercompany level 1 records a removal', w.statusCode === 200, show(w));
    for (const name of ['TRK_L1', 'DUST_L1', 'PS_DUST_L2']) {
      const g = await call('GET', { key: REMOVED }, undefined, U[name]);
      assert(`${name} reads it`, g.statusCode === 200 && g.body.value.some(t => t.source === 'dust' && t.source_id === 'du1'), show(g));
    }
  }

  console.log('\n[Mathis: the Intercompany digest to Intercompany; the dataset to the senders too, money by level]');
  {
    const mathisData = require(path.join(ROOT, 'api/lib/mathis-data'));
    const ctx = require(path.join(ROOT, 'api/lib/mathis-context.js'));
    const accessOf = async name => {
      const [row] = await q(`SELECT u.division_roles, u.divisions, u.role, u.is_platform_admin, c.allowed_divisions
                             FROM users u JOIN companies c ON c.code = u.company_code WHERE u.id = $1`, [U[name].id]);
      return Object.assign({ companyCode: CO, userId: U[name].id }, auth.accessFromRow(row));
    };
    const offered = authz => mathisData.catalogFor(authz).some(d => d && d.key === 'intercompany_billing');
    for (const name of ['P_SALES', 'P_L1', 'P_L3', 'P_ADMIN', 'TRK_SALES_ROW', 'DUST_SALES_ROW']) {
      const a = await accessOf(name);
      assert(`${name}: not offered the Intercompany dataset`, !offered(a));
      assert(`${name}: nor the Intercompany digest`, !ctx.resolveDivision('intercompany', a));
    }
    // Decision 9: the senders' logins read the list their pages read.
    for (const name of ['TRK_L1', 'DUST_L2', 'PS_TRK_L1']) {
      const a = await accessOf(name);
      assert(`${name}: offered the Intercompany dataset (decision 9)`, offered(a));
      assert(`${name}: not the Intercompany digest`, !ctx.resolveDivision('intercompany', a));
    }
    for (const name of ['IC_L1', 'IC_L3', 'PL1_IC_L1']) {
      const a = await accessOf(name);
      assert(`${name}: offered the Intercompany dataset`, offered(a));
      assert(`${name}: and the digest`, ctx.resolveDivision('intercompany', a) === 'intercompany');
    }

    // Mathis reads these lists as the pages do (readBlob), real logins.
    await seed();
    await put('fct_intercompany_rates', { truck: 100 });
    const sqlTag = async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return (await pool.query(text, values)).rows;
    };
    const blob = async (name, key) => {
      const authz = await accessOf(name);
      return (await quiet(() => ctx.readBlob({ sql: sqlTag, companyCode: CO, authz }, key))).status;
    };
    for (const name of ['TRK_L1', 'DUST_L1', 'PS_TRK_L1']) {
      assert(`${name}: Mathis reads the billing list`, await blob(name, BILL) === 'ok');
      assert(`${name}: and the company list`, await blob(name, COS) === 'ok');
      assert(`${name}: never the intercompany rates`, await blob(name, 'fct_intercompany_rates') === 'denied');
    }
    for (const name of ['P_L3', 'P_SALES', 'TRK_SALES_ROW', 'DUST_SALES_ROW', 'T_L3']) {
      assert(`${name}: Mathis does not read the billing list`, await blob(name, BILL) === 'denied');
      assert(`${name}: nor the company list`, await blob(name, COS) === 'denied');
    }
    assert('IC_L1: the rates still read', await blob('IC_L1', 'fct_intercompany_rates') === 'ok');

    // What each reads of it.
    const ask = async (name, input) => quiet(async () => mathisData.runQuery({ authz: await accessOf(name), sql: sqlTag, companyCode: CO },
      Object.assign({ dataset: 'intercompany_billing' }, input)));
    const t3 = await ask('TRK_L3', { columns: ['date', 'source', 'customer_total', 'driver'], limit: 50 });
    const rows = (t3 && t3.digest && t3.digest.rows) || [];
    assert('TRK_L3: the trucking entry\'s charge and driver shown', rows.some(r => r.source === 'Trucking' && r.customer_total === 968 && r.driver === 'Driver A'), JSON.stringify(t3));
    assert('  every dust entry\'s charge and driver held', rows.filter(r => r.source !== 'Trucking').length === 3
      && rows.filter(r => r.source !== 'Trucking').every(r => r.customer_total === null && r.driver === null) && t3.digest.heldFigures.length > 0, JSON.stringify(rows));
    const amt = await ask('TRK_L3', { metrics: [{ fn: 'sum', field: 'ic_amount' }] });
    assert('  the IC amount refused for level, naming Intercompany', amt.error && /level 3 or admin in Intercompany; this login does not hold Intercompany/.test(amt.error), JSON.stringify(amt));
    const d2 = await ask('DUST_L2', { metrics: [{ fn: 'sum', field: 'customer_total' }] });
    assert('DUST_L2: a charge total refused, naming level 2 in Dust Control', d2.error && !d2.digest && /level 2 in Dust Control/.test(d2.error), JSON.stringify(d2));
    const l1 = await ask('IC_L1', { metrics: [{ fn: 'sum', field: 'customer_total' }] });
    assert('IC_L1: a charge total refused too (decision 9)', l1.error && !l1.digest, JSON.stringify(l1));
    const i3 = await ask('IC_L3', { metrics: [{ fn: 'sum', field: 'ic_amount' }, { fn: 'sum', field: 'customer_total' }] });
    assert('IC_L3: the IC amount (8 h × $100 + 840 + 200 gal × the dust UB rate + 2210 + 475) and charges read',
      i3.digest && i3.digest.totals.sum_customer_total === 968 + 1440 + 2210 + 475 && typeof i3.digest.totals.sum_ic_amount === 'number', JSON.stringify(i3.digest && i3.digest.totals));
  }

  console.log('\n[pages: none a Paving login opens names the lists; the senders\' pages do]');
  {
    const src = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const names = s => KEYS.filter(k => s.includes(k));
    const paving = src('paving.html');
    const loaded = [...paving.matchAll(/<script[^>]*src="([a-z0-9-]+\.js)/g)].map(m => m[1]);
    assert('paving.html loads its scripts from the site', loaded.length > 3, loaded.join(', '));
    for (const f of ['paving.html'].concat(loaded)) {
      assert(`${f} names none of the three lists`, names(src(f)).length === 0, names(src(f)).join(', '));
    }
    assert('trucking.html reads and saves the billing list and reads the other two',
      names(src('trucking.html')).length === 3, names(src('trucking.html')).join(', '));
    assert('dust.html too', names(src('dust.html')).length === 3, names(src('dust.html')).join(', '));
    assert('the senders are Trucking, Dust Control and Intercompany, and not Paving',
      ['trucking', 'dust', 'intercompany'].every(d => auth.CROSS_DIVISION_CONTRIBUTORS.includes(d))
        && !auth.CROSS_DIVISION_CONTRIBUTORS.includes('paving'), JSON.stringify(auth.CROSS_DIVISION_CONTRIBUTORS));
  }
}

main()
  .catch(err => { failed++; console.error('crashed:', err && err.stack || err); })
  .finally(async () => {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
