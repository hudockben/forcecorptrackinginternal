#!/usr/bin/env node
'use strict';
/**
 * Pay rates, machine rates and supplier details are not sent below level 3
 * (R2's second half), against a real Postgres: the real api/data/[key].js and
 * api/po-catalog.js, real sign-in tokens, the real requireAuth reading each
 * users row.
 *
 *   GET /api/data/fct_[div_]lists     below level 3 in the key's division
 *   GET /api/data/_batch              (level 1, level 2, sales; each division
 *                                     by its own level, checked after the
 *                                     caller's access to it):
 *                                       employees  each man without his rates,
 *                                                  under any name the pages or
 *                                                  the server have stored them
 *                                                  (non_prevailing_rate,
 *                                                  prevailing_rate, rate,
 *                                                  pw_rate, non_pw_rate,
 *                                                  pwRate, nonPwRate); his
 *                                                  name and class as stored
 *                                       equipment, each machine without its
 *                                       equipmentList  rate (unit_cost,
 *                                                  unitCost, register_rate)
 *                                                  nor the mark that the
 *                                                  division typed its own
 *                                                  (own_rate), the rest of
 *                                                  it as stored
 *                                       suppliers  each one as its name alone
 *                                       a name stored as a bare string stays
 *                                       one; every other list as stored;
 *                                       updated_at as stored; nothing stored
 *                                       changed by the read.
 *                                     Level 3, admin and a platform admin:
 *                                     the record byte for byte as stored.
 *                                     No record stored: null at every level.
 *                                     Cache-Control: private, no-store, for
 *                                     every caller.
 *   round trips below level 3         what was read saved back whole: a CRM
 *                                     value added (Turf, by level 2 and
 *                                     sales), a field type added (Paving), a
 *                                     supplier added by Procurement with the
 *                                     stamp it read, the suppliers as a page
 *                                     fills them in (blank details): every
 *                                     rate and every supplier's details as
 *                                     stored. Since G5 the save itself is
 *                                     refused (from a page before build 8,
 *                                     409 Reload; from build 8, 403): such a
 *                                     page changes the lists one entry at a
 *                                     time (test-g5-gate-sql.js).
 *   GET /api/po-catalog               each vendor as its name and the
 *                                     divisions that list it, at every level:
 *                                     no state, phone or address.
 *
 * Every check of a read fails on the code before (it sent the rates and the
 * details below level 3, and the catalogue sent the details to anyone); the
 * round trips' own checks of what they read do too. That their saves leave
 * the stored rates was api/lib/lists-keep.js's (S7), and is G5's refusal
 * since: the round trips are kept as a guard.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-lists-redaction-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'lists-redaction-test-secret';

const CO = 'R15LREDACT';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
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
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  catalog: require(path.join(ROOT, 'api/po-catalog.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// JSON with each object's keys in order: Postgres keeps a jsonb object's keys
// in its own order, so two values are compared by what they hold.
const J = v => JSON.stringify(v, (k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const same = (a, b) => J(a) === J(b);
const NO_STORE = r => /no-store/.test(String(r.headers['cache-control'] || ''));

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user, rev) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': rev || PAGE_REV, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}
const getIt = (key, user) => call(H.data, 'GET', { key }, undefined, user);
const batch = (keys, user) => call(H.data, 'GET', { key: '_batch', keys: keys.join(',') }, undefined, user);
const put = (key, value, user, body, rev) => call(H.data, 'PUT', { key }, Object.assign({ value }, body || {}), user, rev);
// The version a page of build 8 reads with the lists, to save them on.
const onVersion = async key => {
  const r = await q(`SELECT ${require(path.join(ROOT, 'api/lib/job-version.js')).VERSION_SQL} AS version FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return { baseVersion: r.length ? r[0].version : null };
};
const RELOAD_LINE = 'This page is out of date, so the change was not saved. Reload the page, then make the change again.';
const isReload = r => r.statusCode === 409 && r.body && r.body.error === 'Reload' && r.body.detail === RELOAD_LINE;

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, null for a platform admin, or { legacy: role }
// for an account with no map (at users.role in every division it reaches).
const PEOPLE = {
  T_SALES: { turf: 'sales' }, T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  PLAT: null,
  P_SALES: { paving: 'sales' }, P_L1: { paving: 'level1' }, P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' },
  K_L1: { kiewit: 'level1' }, K_L2: { kiewit: 'level2' }, K_ADMIN: { kiewit: 'admin' },
  M_L1: { mansio: 'level1' }, M_L2: { mansio: 'level2' }, M_L3: { mansio: 'level3' },
  // Level 3 in Turf, level 2 in Paving: each division by its own level.
  MIXED: { turf: 'level3', paving: 'level2' },
  // Level 2 in Turf, no role in Paving, and users.role level 3 (below): Turf
  // by its own level; Paving refused for want of access, before any level.
  T_L2_ROLE3: { turf: 'level2' },
  LEGACY_L2: { legacy: 'level2' }, LEGACY_L3: { legacy: 'level3' },
  // Purchasing alone, level 1: every job division's purchase orders, and so
  // the catalogue of every division's vendors.
  PURCH: { purchase_orders: 'level1' },
};
const U = {};
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Lists Redaction Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio', 'purchase_orders']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec === null, legacy = Boolean(spec && spec.legacy);
    const roles = plat || legacy ? null : spec;
    const role = plat ? 'admin' : legacy ? spec.legacy : name === 'T_L2_ROLE3' ? 'level3' : 'level1';
    const username = ('r15lrd_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, role, plat, roles ? JSON.stringify(roles) : null]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

// ── Stored values ────────────────────────────────────────────────────────
const seedKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stored = async key => {
  const r = await q(`SELECT value, updated_at FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0] : null;
};
const dropKey = key => q(`DELETE FROM app_data WHERE key = $1`, [CO + ':' + key]);

// A division's lists as the office keeps them: today's names and older ones
// (an employee priced under `rate`/`pw_rate`/`non_pw_rate`, another under
// `pwRate`/`nonPwRate`, a machine under `unitCost`, Turf's oldest machine
// list), a register machine with a rate of the division's own beside the
// sheet's (own_rate, register_rate), names stored as bare strings, a supplier
// with a key of its own and one with no name.
const STORED = () => ({
  employees: [
    { name: 'Ann', non_prevailing_rate: 31, prevailing_rate: 52.5, job_class: 'Laborer' },
    { name: 'Dale', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' },
    { name: 'Gus', rate: 28.75, pw_rate: 61.25, non_pw_rate: 28.75, job_class: 'Operator' },
    { name: 'Hal', pwRate: 58.5, nonPwRate: 33.25 },
    'Old Hand',
  ],
  equipment: [
    { name: 'Excavator 320', unit_cost: 85 },
    { name: 'Tri-Axle 12', unit_cost: 95, register: true, own_rate: true, register_rate: 90 },
    { name: 'Roller 4', unitCost: 41.5 },
    'Laser',
  ],
  equipmentList: [{ name: 'Old Loader', unit_cost: 66.25 }, 'Old Saw'],
  suppliers: [
    { name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' },
    'Stone Co',
    { name: 'Turf World', state: 'NJ', address: '9 Field Ln', phone: '555-0199', website: '', account: 'TW-77' },
    { state: 'QQ', phone: '555-0404' },
  ],
  field_types: ['Turf', 'Track'],
  job_classes: ['Laborer', 'Trucking'],
  cost_codes: [{ value: '01', description: 'Site' }, { value: '02', description: 'Base' }],
  infill_types: ['SBR'],
  crm_sources: ['Referral', 'Website', 'Trade Show'],
  _crm_lists_seeded: true,
});
// What is read below level 3.
const SHOWN = () => Object.assign(STORED(), {
  employees: [
    { name: 'Ann', job_class: 'Laborer' },
    { name: 'Dale', job_class: 'Trucking' },
    { name: 'Gus', job_class: 'Operator' },
    { name: 'Hal' },
    'Old Hand',
  ],
  equipment: [{ name: 'Excavator 320' }, { name: 'Tri-Axle 12', register: true }, { name: 'Roller 4' }, 'Laser'],
  equipmentList: [{ name: 'Old Loader' }, 'Old Saw'],
  suppliers: [{ name: 'Acme Supply' }, 'Stone Co', { name: 'Turf World' }, {}],
});
// What is read below level 3 by a login the CRM is not sent to (level 1 and
// 2: auth.js crmReaderIn): the CRM's pick lists left out too (owner's call,
// 2026-12-22), the mark that they were filled kept.
const CRM_LIST_NAMES = ['crm_contact_types', 'crm_org_types', 'crm_field_types', 'crm_turf_products', 'crm_sources', 'crm_loss_reasons', 'crm_lead_contacts'];
const SHOWN_NO_CRM = () => { const v = SHOWN(); for (const k of CRM_LIST_NAMES) delete v[k]; return v; };
// Who of those below level 3 the CRM is sent to: sales, in Turf and Paving.
const CRM_BELOW = new Set(['T_SALES', 'P_SALES']);
const shownTo = who => (CRM_BELOW.has(who) ? SHOWN() : SHOWN_NO_CRM());
// Each figure and detail that is not sent below level 3, as it would be
// written in the answer.
const HIDDEN_TEXT = ['52.5', '61.25', '28.75', '58.5', '33.25', '41.5', '66.25', '"unit_cost"', '"unitCost"', '"register_rate"', '"own_rate"', '"rate"', '"pw_rate"',
  'prevailing_rate', 'pwRate', '1 Mill Rd', '555-0100', 'acme.test', '9 Field Ln', '555-0199', 'TW-77', '555-0404', '"state"', '"address"',
  '"phone"', '"website"'];
// The figures are looked for with the answer's times taken out (updated_at,
// a version, an age, any time written out in a string): a stamp such as
// 2026-12-24T10:24:52.512Z holds "52.5" as text. Every other entry (the
// keys, the details) is looked for in the whole answer.
const TIME_KEYS = new Set(['updated_at', 'updatedAt', 'version', 'versions', 'age', 'ages']);
const TIME_TEXT = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)?/g;
function withoutTimes(v) {
  if (v instanceof Date) return '<time>';
  if (Array.isArray(v)) return v.map(withoutTimes);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) if (!TIME_KEYS.has(k)) out[k] = withoutTimes(v[k]);
    return out;
  }
  return typeof v === 'string' ? v.replace(TIME_TEXT, '<time>') : v;
}
const isFigure = t => /^\d+(\.\d+)?$/.test(t);
const leaks = v => {
  const whole = JSON.stringify(v === undefined ? null : v);
  const figures = JSON.stringify(withoutTimes(v === undefined ? null : v));
  return HIDDEN_TEXT.filter(t => (isFigure(t) ? figures : whole).includes(t));
};

const KEYS = [
  { key: 'fct_lists',        d: 'turf',   below: ['T_SALES', 'T_L1', 'T_L2', 'LEGACY_L2', 'T_L2_ROLE3'], top: ['T_L3', 'T_ADMIN', 'PLAT', 'LEGACY_L3', 'MIXED'] },
  { key: 'fct_paving_lists', d: 'paving', below: ['P_SALES', 'P_L1', 'P_L2', 'MIXED'],                    top: ['P_L3', 'PLAT'] },
  { key: 'fct_kiewit_lists', d: 'kiewit', below: ['K_L1', 'K_L2'],                                         top: ['K_ADMIN', 'PLAT'] },
  { key: 'fct_mansio_lists', d: 'mansio', below: ['M_L1', 'M_L2'],                                         top: ['M_L3', 'PLAT'] },
];

async function testUnits() {
  console.log('\n[redactLists on its own]');
  const { redactLists } = require(path.join(ROOT, 'api/lib/money-redact.js'));
  assert('api/lib/money-redact.js has redactLists', typeof redactLists === 'function');
  if (typeof redactLists !== 'function') return;
  assert('null, a list, a string: as they are', redactLists(null) === null && redactLists('x') === 'x' && J(redactLists([{ unit_cost: 1 }])) === J([{ unit_cost: 1 }]));
  const s = STORED(), before = JSON.stringify(s);
  const shown = redactLists(s);
  assert('a record: as read below level 3', same(shown, SHOWN()), J(shown));
  assert('the stored record is not changed by reading it', JSON.stringify(s) === before);
  assert('a record with none of the three lists: as it is', same(redactLists({ field_types: ['A'] }), { field_types: ['A'] }));
  assert('a list that is not one (an object): as it is', same(redactLists({ employees: { a: 1 } }), { employees: { a: 1 } }));
  // SF-014: the mark that a machine has a rate of the division's own says
  // which machines have one, so it goes where the rate goes.
  const own = redactLists({ equipment: [{ name: 'Sample Loader 1', register: true, own_rate: true, unit_cost: 55, register_rate: 40 }] }).equipment[0];
  assert('a register machine with its own rate: its name and register mark, no own_rate (regression: before, own_rate: true was sent)',
    same(own, { name: 'Sample Loader 1', register: true }), J(own));
  // The leak check itself: a stamp's digits are not a rate; a rate, a key or a detail is.
  const at = '2026-12-24T10:24:52.512Z';
  assert('(a stamp holds a rate as text: the old whole-answer search found it)', JSON.stringify({ updated_at: at }).includes('52.5'));
  assert('the leak check: an answer whose updated_at, version and age hold rates as text, with no rate: nothing found',
    leaks({ value: { field_types: ['A'] }, updated_at: at, version: '2026-12-24T10:24:58.512345Z', age: 4152 }).length === 0
      && leaks({ values: { fct_lists: null }, updated_ats: { fct_lists: at }, note: `read at ${at}` }).length === 0,
    leaks({ value: {}, updated_at: at }).join(', '));
  assert('…a rate beside the stamp is still found, and so are a rate key and a detail',
    J(leaks({ updated_at: at, value: { employees: [{ name: 'A', hourly: 52.5 }] } })) === J(['52.5'])
      && leaks({ updated_at: at, value: { employees: [{ rate: 1 }], suppliers: [{ phone: '555-0100' }] } }).join() === '"rate",555-0100,"phone"',
    leaks({ updated_at: at, value: { employees: [{ rate: 1 }], suppliers: [{ phone: '555-0100' }] } }).join());
}

async function testReads() {
  for (const { key, d, below, top } of KEYS) {
    console.log(`\n[${key}: read below level 3 in ${d} without rates or supplier details; level 3 and up as stored]`);
    await seedKey(key, STORED());
    const s = await stored(key);
    for (const who of below) {
      const r = await getIt(key, U[who]);
      const v = r.body && r.body.value;
      assert(`${who} reads it: 200, no-store, updated_at as stored`, r.statusCode === 200 && NO_STORE(r)
        && new Date(r.body.updated_at).getTime() === new Date(s.updated_at).getTime(), show(r));
      assert(`${who}: each man without his rates, each machine without its rate, each supplier its name alone, the rest as stored${CRM_BELOW.has(who) ? '' : ', no CRM pick list (the filled mark kept)'}`,
        same(v, shownTo(who)) && (CRM_BELOW.has(who) || (!('crm_sources' in v) && v._crm_lists_seeded === true)), J(v));
      assert(`${who}: no rate or supplier detail anywhere in the answer`, leaks(r.body).length === 0, leaks(r.body).join(', '));
      const b = await batch([key, 'fct_soe_units'], U[who]);
      const bv = b.body && b.body.values && b.body.values[key];
      assert(`${who} through _batch: the same, no-store`, b.statusCode === 200 && NO_STORE(b) && same(bv, shownTo(who)) && leaks(b.body).length === 0, show(b));
    }
    for (const who of top) {
      const r = await getIt(key, U[who]);
      assert(`${who} reads it byte for byte as stored, no-store`, r.statusCode === 200 && NO_STORE(r)
        && JSON.stringify(r.body.value) === JSON.stringify(s.value), show(r));
      const b = await batch([key], U[who]);
      assert(`${who} through _batch: as stored, no-store`, b.statusCode === 200 && NO_STORE(b)
        && JSON.stringify(b.body.values[key]) === JSON.stringify(s.value), show(b));
    }
    const after = await stored(key);
    assert('nothing stored changed by the reads', JSON.stringify(after.value) === JSON.stringify(s.value)
      && new Date(after.updated_at).getTime() === new Date(s.updated_at).getTime());
    // No record stored: null to everyone, still no-store.
    await dropKey(key);
    for (const who of [below[0], top[0]]) {
      const r = await getIt(key, U[who]);
      assert(`no record stored: ${who} reads null, no-store`, r.statusCode === 200 && r.body.value === null && r.body.updated_at === null && NO_STORE(r), show(r));
    }
    await seedKey(key, STORED());
  }

  console.log('\n[each division by the caller\'s own level in it, after its access]');
  const b = await batch(['fct_lists', 'fct_paving_lists', 'fct_kiewit_lists'], U.MIXED);
  const vs = (b.body && b.body.values) || {};
  assert('level 3 in Turf, level 2 in Paving: Turf\'s as stored, Paving\'s without rates, details or CRM pick lists', b.statusCode === 200
    && same(vs.fct_lists, STORED()) && same(vs.fct_paving_lists, SHOWN_NO_CRM()), J(vs));
  assert('…Kiewit, which it has no role in, left out and named under refused', !('fct_kiewit_lists' in vs)
    && J(b.body.refused) === J(['fct_kiewit_lists']), show(b));
  let r = await getIt('fct_paving_lists', U.T_L2_ROLE3);
  assert('level 2 in Turf whose account says level 3, reading Paving (no role there): refused for want of access (403)', r.statusCode === 403, show(r));
  r = await batch(['fct_lists', 'fct_paving_lists'], U.T_L2_ROLE3);
  assert('…through _batch: Turf\'s without rates (its own level, not the account\'s), Paving\'s left out', r.statusCode === 200
    && same(r.body.values.fct_lists, SHOWN_NO_CRM()) && !('fct_paving_lists' in r.body.values) && J(r.body.refused) === J(['fct_paving_lists']), show(r));
}

async function testRoundTrips() {
  // G5 changed these round trips. Each was "taken (200)" with every rate
  // and supplier detail kept as stored (S7). From G5 a whole save of a list
  // is taken only from a page of build 8 (MIN_LIST_REV), and below level 3
  // not at all: an old page is refused with the reload line (409), a page of
  // build 8 with a 403 (it changes the lists one entry at a time, through
  // the endpoint, which keeps the same rules). Every read check stands, and
  // every rate and detail is still as stored.
  const asStored = (key, v) => same(v, STORED());
  const refusedBoth = async (key, sent, user, body) => {
    const old = await put(key, sent, user, body);
    const oldKept = asStored(key, (await stored(key)).value);
    const cur = await put(key, sent, user, Object.assign({}, body || {}, await onVersion(key)), '8');
    return { ok: isReload(old) && oldKept && cur.statusCode === 403 && asStored(key, (await stored(key)).value), detail: show(old) + ' ' + show(cur) };
  };
  console.log('\n[what level 2 and sales read, saved back whole: a CRM value added]');
  for (const who of ['T_L2', 'T_SALES']) {
    await seedKey('fct_lists', STORED());
    const got = await getIt('fct_lists', U[who]);
    const read = got.body.value;
    assert(`${who}: (the read) no rate or detail in what it holds`, leaks(read).length === 0, leaks(read).join(', '));
    // (Level 2 reads no CRM pick list: its value goes on a list of its own.)
    const sent = Object.assign({}, read, { crm_sources: (read.crm_sources || []).concat(['Walk-in']) });
    const w = await refusedBoth('fct_lists', sent, U[who]);
    assert(`${who}: refused (G5: from build 5, 409 Reload; from build 8, 403); every rate and detail as stored`, w.ok, w.detail);
  }

  console.log('\n[a page below level 3 fills each supplier in with blank details, then saves (the CRM\'s seed, the lists poll)]');
  await seedKey('fct_lists', STORED());
  {
    const got = await getIt('fct_lists', U.T_L1);
    const read = got.body.value;
    // What the job pages make of the lists they read (_readLists).
    const page = Object.assign({}, read, {
      suppliers: read.suppliers.map(s => (typeof s === 'string' ? { name: s, state: '', address: '', phone: '', website: '' } : { address: '', phone: '', website: '', ...s })),
      employees: read.employees.map(e => (typeof e === 'string' ? { name: e, non_prevailing_rate: 0, prevailing_rate: 0, job_class: '' } : e)),
      crm_org_types: ['School'],
    });
    const w = await refusedBoth('fct_lists', page, U.T_L1);
    assert('refused (G5), every rate and every supplier\'s details as stored', w.ok, w.detail);
  }

  console.log('\n[Paving level 2: a field type added to what it read]');
  await seedKey('fct_paving_lists', STORED());
  {
    const got = await getIt('fct_paving_lists', U.P_L2);
    assert('(the read) without rates, details or CRM pick lists', same(got.body.value, SHOWN_NO_CRM()), J(got.body.value));
    const w = await refusedBoth('fct_paving_lists', Object.assign({}, got.body.value, { field_types: ['Turf', 'Track', 'Mill'] }), U.P_L2);
    assert('refused (G5), every rate and detail as stored', w.ok, w.detail);
  }

  console.log('\n[Turf level 2: Procurement adds a supplier to what it read, with the stamp it read]');
  await seedKey('fct_lists', STORED());
  {
    const got = await getIt('fct_lists', U.T_L2);
    const read = got.body.value;
    assert('(the read) each supplier its name alone', same(read.suppliers, SHOWN().suppliers), J(read.suppliers));
    const entry = { name: 'Mulch Mart', state: '', address: '', phone: '', website: '' };
    const w = await put('fct_lists', Object.assign({}, read, { suppliers: read.suppliers.concat([entry]) }), U.T_L2, { baseUpdatedAt: got.body.updated_at });
    assert('from a page of build 5: refused 409 Reload (G5), every supplier and rate as stored', isReload(w) && asStored('fct_lists', (await stored('fct_lists')).value), show(w));
  }

  console.log('\n[level 3 saves what it read: as sent, on the version read (G5: from build 8)]');
  await seedKey('fct_lists', STORED());
  {
    const got = await getIt('fct_lists', U.T_L3);
    const sent = Object.assign({}, got.body.value, { employees: got.body.value.employees.map(e => (isObj(e) && e.name === 'Ann' ? Object.assign({}, e, { non_prevailing_rate: 33 }) : e)) });
    const w = await put('fct_lists', sent, U.T_L3, await onVersion('fct_lists'), '8');
    const v = (await stored('fct_lists')).value;
    assert('taken (200): Ann at 33, the rest as stored', w.statusCode === 200 && v.employees[0].non_prevailing_rate === 33
      && same(v.employees.slice(1), STORED().employees.slice(1)) && same(v.suppliers, STORED().suppliers), show(w));
  }
}

async function testCatalog() {
  console.log('\n[/api/po-catalog: each vendor by its name alone, at every level]');
  await dropKey('fct_kiewit_lists');
  await dropKey('fct_mansio_lists');
  await seedKey('fct_lists', STORED());
  await seedKey('fct_paving_lists', { suppliers: [{ name: 'acme supply', state: 'OH', address: '7 Pike', phone: '555-0777', website: 'x.test' }, { name: 'Paver Depot', state: 'PA', phone: '555-0888' }] });
  for (const who of ['T_ADMIN', 'T_L3', 'T_L2', 'T_L1', 'PURCH', 'PLAT']) {
    const r = await call(H.catalog, 'GET', {}, undefined, U[who]);
    const vendors = (r.body && r.body.vendors) || [];
    assert(`${who}: 200, vendors listed`, r.statusCode === 200 && vendors.length > 0, show(r));
    assert(`${who}: each vendor its name and divisions alone (no state, phone or address)`,
      vendors.every(v => J(Object.keys(v).sort()) === J(['divisions', 'name'])), J(vendors));
    assert(`${who}: no supplier detail anywhere in the answer`, !/555-0|1 Mill Rd|7 Pike|"state"|"phone"|"address"/.test(JSON.stringify(r.body)),
      (JSON.stringify(r.body).match(/.{0,40}(555-0|1 Mill Rd|7 Pike|"state"|"phone"|"address").{0,40}/) || [''])[0]);
  }
  const r = await call(H.catalog, 'GET', {}, undefined, U.PURCH);
  const names = (r.body.vendors || []).map(v => v.name + ':' + v.divisions.join('+'));
  assert('purchasing: the names merged across divisions, as before', J(names) === J(['Acme Supply:turf+paving', 'Paver Depot:paving', 'Stone Co:turf', 'Turf World:turf']), J(names));
}

(async () => {
  try {
    await setup();
    await testUnits();
    await testReads();
    await testRoundTrips();
    await testCatalog();
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
