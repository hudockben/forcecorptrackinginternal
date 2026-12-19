#!/usr/bin/env node
'use strict';
/**
 * A division's lists saved below level 3 (R2's first half), against a real
 * Postgres: the real api/data/[key].js, real sign-in tokens, the real
 * requireAuth reading each users row.
 *
 * Each job division keeps one lists record (fct_lists, fct_paving_lists,
 * fct_kiewit_lists, fct_mansio_lists), saved whole: the employee roster with
 * its pay rates, the equipment list with its machine rates, the suppliers with
 * their details, and the plain pick lists. From a caller below level 3 in the
 * key's division (level 1, level 2, sales; each division by its own level,
 * after the caller's access to it):
 *
 *   employees, equipment   as stored, whatever was sent (rates blanked or
 *   (equipmentList)        changed, men and machines added or dropped); none
 *                          taken where none are stored
 *   suppliers              each stored one whole (its state, address, phone
 *                          and website never the caller's); a name not stored
 *                          (spaces trimmed, case aside) added as sent, once;
 *                          a nameless one not added
 *   the other lists        as sent, under the list-wipe check (a CRM list
 *                          emptied is refused 409; one the merge keeps is not)
 *   ?force=1               the same keep (only the wipe check is skipped)
 *   not a record           (null, a list, text) refused 403, also with force
 *   a merge (PATCH)        of employees, equipment or suppliers refused 403;
 *                          of the other lists as before
 *   compare-and-set        a save landing between the read and the write is
 *                          read again and kept; six rounds lost: 503 with the
 *                          page's 'Unavailable' detail; a read that fails:
 *                          503, nothing written
 *   baseUpdatedAt          Procurement's supplier add: written on the stamp
 *                          it read, or 409 (also when a save lands between
 *                          the check and the write)
 *   the mirror             (syncForKey) is handed what was stored
 *
 * Level 3, admin and a platform admin save as before: as sent.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-lists-merge-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'lists-merge-test-secret';

const CO = 'R15LISTS';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
// `hook` (when set) is told of each statement after it ran, and may throw in
// its place: the races below land another save between a handler's read and
// its write.
let hook = null;
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
// The mirror writes, as asked for (key and value).
const mirrored = [];
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      const rows = (await pool.query(text, values)).rows;
      if (hook) await hook(text, values, rows);
      return rows;
    } };
  }
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async (sql, co, key, value) => { if (co === CO) mirrored.push({ key, value }); } };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const data = require(path.join(ROOT, 'api/data/[key].js'));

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
// JSON with each object's keys in order: Postgres keeps a jsonb object's keys
// in its own order, so two values are compared by what they hold.
const J = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const same = (a, b) => J(a) === J(b);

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
const put = (key, value, user, extra) => call('PUT', Object.assign({ key }, (extra && extra.query) || {}),
  Object.assign({ value }, (extra && extra.body) || {}), user);
const patch = (key, fields, user) => call('PATCH', { key }, { fields }, user);
const getIt = (key, user) => call('GET', { key }, {}, user);

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, null for a platform admin, or { legacy: role }
// for an account with no map (at users.role in every division it reaches).
const PEOPLE = {
  T_SALES: { turf: 'sales' }, T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  PLAT: null,
  P_SALES: { paving: 'sales' }, P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' },
  K_L1: { kiewit: 'level1' }, K_L2: { kiewit: 'level2' }, K_ADMIN: { kiewit: 'admin' },
  M_L2: { mansio: 'level2' }, M_L3: { mansio: 'level3' },
  // Level 3 in Turf, level 2 in Paving: each division by its own level.
  MIXED: { turf: 'level3', paving: 'level2' },
  // Level 2 in Turf, no role in Paving, and users.role level 3 (below): Turf
  // by its own level; Paving refused for want of access, before any level.
  T_L2_ROLE3: { turf: 'level2' },
  LEGACY_L2: { legacy: 'level2' }, LEGACY_L3: { legacy: 'level3' },
};
const U = {};
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Lists Merge Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec === null, legacy = Boolean(spec && spec.legacy);
    const roles = plat || legacy ? null : spec;
    const role = plat ? 'admin' : legacy ? spec.legacy : name === 'T_L2_ROLE3' ? 'level3' : 'level1';
    const username = ('r15lst_' + name).toLowerCase();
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
const read = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const stampOf = async key => { const r = await q(`SELECT updated_at::text AS t FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].t : null; };
const dropKey = key => q(`DELETE FROM app_data WHERE key = $1`, [CO + ':' + key]);

// A division's lists as the office keeps them.
const STORED = () => ({
  employees: [
    { name: 'Ann', non_prevailing_rate: 31, prevailing_rate: 52.5, job_class: 'Laborer' },
    { name: 'Dale', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' },
    'Old Hand',
  ],
  equipment: [{ name: 'Excavator 320', unit_cost: 85 }, { name: 'Tri-Axle 12', unit_cost: 95, register: true }, 'Laser'],
  suppliers: [
    { name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' },
    'Stone Co',
    { name: 'Turf World', state: 'NJ', address: '9 Field Ln', phone: '555-0199', website: '' },
  ],
  field_types: ['Turf', 'Track'],
  job_classes: ['Laborer', 'Trucking'],
  cost_codes: [{ value: '01', description: 'Site' }, { value: '02', description: 'Base' }],
  crm_sources: ['Referral', 'Website', 'Trade Show'],
  _crm_lists_seeded: true,
});

// What a page below level 3 sends: its own copy, stale or without rates.
// Rates blanked, changed and typed in; a man and a machine added, one of each
// dropped; suppliers' details blanked and changed; a supplier as a later read
// sends it ({ name } only); the same names again in another case and spacing;
// two new suppliers (one sent twice) and one with no name; a field type
// added, a cost code renamed, a CRM value added.
const SENT = () => ({
  employees: [
    { name: 'Ann', job_class: 'Foreman' },
    { name: 'Dale', non_prevailing_rate: 0, prevailing_rate: 0, job_class: 'Trucking' },
    { name: 'Zed', non_prevailing_rate: 99, prevailing_rate: 120, job_class: 'Laborer' },
  ],
  equipment: [{ name: 'Excavator 320', unit_cost: 999 }, { name: 'Tri-Axle 12' }, { name: 'Gold Loader', unit_cost: 5 }],
  suppliers: [
    { name: 'Acme Supply', state: '', address: '', phone: '', website: '' },
    { name: 'stone  co ' },
    { name: 'Turf World', state: 'DE', address: 'Elsewhere', phone: '000', website: 'evil.test' },
    { name: '  TURF   world' },
    { name: 'New Rock', state: 'OH', address: '4 Pit Rd', phone: '555-0222', website: 'newrock.test' },
    'Gravel Bros',
    { name: 'new rock', state: 'XX' },
    { name: '   ', state: 'ZZ' },
    { state: 'QQ' },
  ],
  field_types: ['Turf', 'Track', 'Sod'],
  job_classes: ['Laborer', 'Trucking'],
  cost_codes: [{ value: '01', description: 'Site work' }, { value: '02', description: 'Base' }],
  crm_sources: ['Referral', 'Website', 'Trade Show', 'Walk-in'],
  _crm_lists_seeded: true,
});
// What is stored after such a save below level 3.
const MERGED = () => Object.assign(SENT(), {
  employees: STORED().employees,
  equipment: STORED().equipment,
  suppliers: STORED().suppliers.concat([
    { name: 'New Rock', state: 'OH', address: '4 Pit Rd', phone: '555-0222', website: 'newrock.test' },
    'Gravel Bros',
  ]),
});

const KEYS = [
  { key: 'fct_lists',        below: ['T_SALES', 'T_L1', 'T_L2'], top: ['T_L3', 'T_ADMIN', 'PLAT'] },
  { key: 'fct_paving_lists', below: ['P_SALES', 'P_L2'],         top: ['P_L3', 'PLAT'] },
  { key: 'fct_kiewit_lists', below: ['K_L1', 'K_L2'],            top: ['K_ADMIN'] },
  { key: 'fct_mansio_lists', below: ['M_L2'],                    top: ['M_L3'] },
];
const OK_KEPT = r => r.statusCode === 200 && r.body && r.body.ok === true;
const lastMirror = key => [...mirrored].reverse().find(m => m.key === key);

(async () => {
  try {
    await setup();

    // ── Each key, each level below 3 ──────────────────────────────────────
    for (const { key, below, top } of KEYS) {
      for (const who of below) {
        console.log(`\n[${key}, ${who}: a stale copy saved, rates blanked and changed, men, machines and suppliers added]`);
        await seedKey(key, STORED());
        mirrored.length = 0;
        const r = await put(key, SENT(), U[who]);
        const v = await read(key);
        assert('answered ok (200), so an open tab does not retry', OK_KEPT(r), show(r));
        assert('the employees as stored: every rate, Ann\'s class, Old Hand, no Zed', same(v.employees, STORED().employees), J(v.employees));
        assert('the equipment as stored: every rate, the register mark, Laser, no Gold Loader', same(v.equipment, STORED().equipment), J(v.equipment));
        assert('every stored supplier whole (details and all), then New Rock as sent and Gravel Bros, once each; no nameless one',
          same(v.suppliers, MERGED().suppliers), J(v.suppliers));
        assert('the other lists as sent: a field type added, a cost code renamed, a CRM value added',
          same(v.field_types, SENT().field_types) && same(v.cost_codes, SENT().cost_codes) && same(v.crm_sources, SENT().crm_sources)
          && v._crm_lists_seeded === true, J(v));
        assert('nothing else: the record is exactly the merge', same(v, MERGED()), J(v));
        const m = lastMirror(key);
        assert('the mirror is handed what was stored, not what was sent', m && same(m.value, MERGED()), m && J(m.value));
      }
      for (const who of top) {
        console.log(`\n[${key}, ${who}: the same save]`);
        await seedKey(key, STORED());
        const r = await put(key, SENT(), U[who]);
        const v = await read(key);
        assert('stored as sent, as before (200)', r.statusCode === 200 && same(v, SENT()), show(r) + ' ' + J(v));
      }
    }

    // ── A copy with no rates at all (what a page reads once rates are not sent) ──
    console.log('\n[fct_lists, level 2: every list as a page below level 3 would read it, with no rates or details]');
    await seedKey('fct_lists', STORED());
    const redacted = Object.assign(STORED(), {
      employees: STORED().employees.map(e => (typeof e === 'string' ? e : { name: e.name, job_class: e.job_class })),
      equipment: STORED().equipment.map(e => (typeof e === 'string' ? e : { name: e.name })),
      suppliers: STORED().suppliers.map(s => (typeof s === 'string' ? s : { name: s.name })),
    });
    let r = await put('fct_lists', redacted, U.T_L2);
    assert('answered ok (200)', OK_KEPT(r), show(r));
    assert('stored exactly as before: no rate, no supplier detail blanked', same(await read('fct_lists'), STORED()), J(await read('fct_lists')));

    // ── force=1 ───────────────────────────────────────────────────────────
    console.log('\n[fct_lists, sales, ?force=1]');
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', SENT(), U.T_SALES, { query: { force: '1' } });
    assert('the same keep: employees, equipment and suppliers as above', OK_KEPT(r) && same(await read('fct_lists'), MERGED()), show(r) + ' ' + J(await read('fct_lists')));
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', { field_types: ['Turf'] }, U.T_L1, { query: { force: '1' } });
    let v = await read('fct_lists');
    assert('a record with one list, forced: that list as sent, the other plain lists dropped (as before)',
      OK_KEPT(r) && same(v.field_types, ['Turf']) && v.crm_sources === undefined && v.cost_codes === undefined, show(r) + ' ' + J(v));
    assert('…and the employees, equipment and suppliers as stored', same(v.employees, STORED().employees)
      && same(v.equipment, STORED().equipment) && same(v.suppliers, STORED().suppliers), J(v));

    // ── The list-wipe check, on what would be stored ─────────────────────
    console.log('\n[fct_lists, level 2: the list-wipe check weighs what would be stored]');
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', Object.assign(SENT(), { crm_sources: [] }), U.T_L2);
    assert('a CRM list emptied is refused (409, says which)', r.statusCode === 409 && r.body.error === 'Refusing to wipe lists'
      && /crm_sources \(3\)/.test(r.body.detail), show(r));
    assert('…nothing stored', same(await read('fct_lists'), STORED()));
    const noRoster = SENT(); delete noRoster.employees; delete noRoster.equipment; noRoster.suppliers = [];
    r = await put('fct_lists', noRoster, U.T_L2);
    v = await read('fct_lists');
    assert('a save with no employees or equipment, and no suppliers, is not taken for a wipe: they are kept (200)',
      OK_KEPT(r) && same(v.employees, STORED().employees) && same(v.equipment, STORED().equipment) && same(v.suppliers, STORED().suppliers), show(r) + ' ' + J(v));
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', Object.assign(SENT(), { crm_sources: [] }), U.T_L2, { query: { force: '1' } });
    v = await read('fct_lists');
    assert('forced, the CRM list is emptied (as before), the employees kept', OK_KEPT(r) && same(v.crm_sources, []) && same(v.employees, STORED().employees), show(r) + ' ' + J(v));

    // ── Not a record ─────────────────────────────────────────────────────
    console.log('\n[fct_lists, level 2: a whole save that is not a record]');
    for (const [label, value, force] of [['null', null, false], ['null, forced', null, true], ['a list, forced', [], true], ['text', 'lists', false]]) {
      await seedKey('fct_lists', STORED());
      r = await put('fct_lists', value, U.T_L2, force ? { query: { force: '1' } } : undefined);
      assert(`${label}: refused (403, says level 3 and admin), nothing stored`, r.statusCode === 403 && r.body.error === 'Refused'
        && /level 3 and admin only/.test(r.body.detail) && same(await read('fct_lists'), STORED()), show(r));
    }
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', null, U.T_L3, { query: { force: '1' } });
    assert('(control) level 3, forced: null stored, as before', r.statusCode === 200 && (await read('fct_lists')) === null, show(r));

    // ── No lists stored yet ──────────────────────────────────────────────
    console.log('\n[fct_kiewit_lists, level 1: no lists stored yet]');
    await dropKey('fct_kiewit_lists');
    r = await put('fct_kiewit_lists', SENT(), U.K_L1);
    v = await read('fct_kiewit_lists');
    assert('answered ok (200)', OK_KEPT(r), show(r));
    assert('no employees and no equipment taken from the caller', v && v.employees === undefined && v.equipment === undefined, J(v));
    assert('its suppliers added, each name once, no nameless one', v && same(v.suppliers, [SENT().suppliers[0], SENT().suppliers[1],
      SENT().suppliers[2], SENT().suppliers[4], 'Gravel Bros']), v && J(v.suppliers));
    assert('the other lists as sent', v && same(v.field_types, SENT().field_types) && same(v.cost_codes, SENT().cost_codes), J(v));

    // ── Merges ───────────────────────────────────────────────────────────
    console.log('\n[a merge (PATCH) below level 3]');
    for (const [k, fields] of [['employees', { employees: [] }], ['equipment', { equipment: [{ name: 'X', unit_cost: 1 }] }],
      ['suppliers', { suppliers: [{ name: 'Acme Supply' }] }], ['equipmentList', { equipmentList: [] }], ['employees beside a CRM list', { employees: [], crm_sources: ['A'] }]]) {
      await seedKey('fct_lists', STORED());
      r = await patch('fct_lists', fields, U.T_L2);
      assert(`of ${k}: refused (403), nothing stored`, r.statusCode === 403 && r.body.error === 'Refused' && /level 3 and admin only/.test(r.body.detail)
        && same(await read('fct_lists'), STORED()), show(r));
    }
    await seedKey('fct_paving_lists', STORED());
    r = await patch('fct_paving_lists', { equipment: [] }, U.P_SALES);
    assert('Paving\'s sales, of equipment: refused (403)', r.statusCode === 403 && same(await read('fct_paving_lists'), STORED()), show(r));
    await seedKey('fct_lists', STORED());
    r = await patch('fct_lists', { crm_sources: ['Referral'] }, U.T_SALES);
    v = await read('fct_lists');
    assert('of a CRM list: merged, as before (200)', r.statusCode === 200 && same(v.crm_sources, ['Referral']) && same(v.employees, STORED().employees), show(r));
    await seedKey('fct_lists', STORED());
    r = await patch('fct_lists', { employees: [{ name: 'Ann', non_prevailing_rate: 40 }] }, U.T_L3);
    assert('(control) level 3, of employees: merged, as before (200)', r.statusCode === 200
      && same((await read('fct_lists')).employees, [{ name: 'Ann', non_prevailing_rate: 40 }]), show(r));

    // ── Each division by its own level, access first ─────────────────────
    console.log('\n[each division by the caller\'s own level in it]');
    await seedKey('fct_lists', STORED()); await seedKey('fct_paving_lists', STORED());
    r = await put('fct_lists', SENT(), U.MIXED);
    assert('level 3 in Turf: Turf\'s lists as sent', r.statusCode === 200 && same(await read('fct_lists'), SENT()), show(r));
    r = await put('fct_paving_lists', SENT(), U.MIXED);
    assert('…level 2 in Paving: Paving\'s kept', OK_KEPT(r) && same(await read('fct_paving_lists'), MERGED()), show(r));
    await seedKey('fct_lists', STORED()); await seedKey('fct_paving_lists', STORED());
    r = await put('fct_lists', SENT(), U.T_L2_ROLE3);
    assert('level 2 in Turf whose account says level 3: Turf\'s kept (the division\'s role, not the account\'s)', OK_KEPT(r) && same(await read('fct_lists'), MERGED()), show(r));
    r = await put('fct_paving_lists', SENT(), U.T_L2_ROLE3);
    assert('…no role in Paving: refused for want of access (403), before any level is read', r.statusCode === 403 && same(await read('fct_paving_lists'), STORED()), show(r));
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', SENT(), U.LEGACY_L2);
    assert('an account with no role map, level 2: kept', OK_KEPT(r) && same(await read('fct_lists'), MERGED()), show(r));
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', SENT(), U.LEGACY_L3);
    assert('an account with no role map, level 3: as sent', r.statusCode === 200 && same(await read('fct_lists'), SENT()), show(r));

    // ── Procurement's supplier add (baseUpdatedAt) ───────────────────────
    console.log('\n[fct_lists, level 2: Procurement adds a supplier, sending the stamp it read]');
    await seedKey('fct_lists', STORED());
    let got = await getIt('fct_lists', U.T_L2);
    const fresh = got.body.value;
    const added = Object.assign({}, fresh, { suppliers: fresh.suppliers.concat([{ name: 'Mulch Mart', state: '', address: '', phone: '', website: '' }]) });
    r = await put('fct_lists', added, U.T_L2, { body: { baseUpdatedAt: got.body.updated_at } });
    v = await read('fct_lists');
    assert('written (200): the supplier added, the rest as stored', OK_KEPT(r)
      && same(v, Object.assign(STORED(), { suppliers: STORED().suppliers.concat([{ name: 'Mulch Mart', state: '', address: '', phone: '', website: '' }]) })), show(r) + ' ' + J(v));
    r = await put('fct_lists', added, U.T_L2, { body: { baseUpdatedAt: got.body.updated_at } });
    assert('the same stamp again, now stale: 409 Conflict, so it reads again', r.statusCode === 409 && r.body.error === 'Conflict', show(r));
    // A save landing between the stamp's check and the write.
    got = await getIt('fct_lists', U.T_L2);
    let bumped = false;
    hook = async (text, values) => {
      if (!bumped && /^SELECT updated_at FROM app_data WHERE key = \$1$/.test(text.trim()) && values[0] === CO + ':fct_lists') {
        bumped = true;
        await q(`UPDATE app_data SET value = jsonb_set(value, '{crm_sources}', '["Referral","Website","Trade Show","Fair"]'::jsonb), updated_at = NOW() WHERE key = $1`, [CO + ':fct_lists']);
      }
    };
    r = await put('fct_lists', Object.assign({}, got.body.value, { suppliers: got.body.value.suppliers.concat([{ name: 'Late Supply' }]) }), U.T_L2,
      { body: { baseUpdatedAt: got.body.updated_at } });
    hook = null;
    v = await read('fct_lists');
    assert('a save landing between the stamp\'s check and the write: 409, the other save kept, nothing of this one',
      bumped && r.statusCode === 409 && r.body.error === 'Conflict' && same(v.crm_sources, ['Referral', 'Website', 'Trade Show', 'Fair'])
      && !v.suppliers.some(s => s && s.name === 'Late Supply'), show(r) + ' ' + J(v));

    // ── Compare-and-set ──────────────────────────────────────────────────
    console.log('\n[fct_lists, level 2: a level 3 re-prices a man between the read and the write]');
    await seedKey('fct_lists', STORED());
    let rounds = 0;
    const casRead = (text, values) => /SELECT value, updated_at, updated_at::text AS t FROM app_data WHERE key = \$1/.test(text) && values[0] === CO + ':fct_lists';
    hook = async (text, values) => {
      if (casRead(text, values) && rounds++ === 0) {
        await q(`UPDATE app_data SET value = jsonb_set(value, '{employees,0,non_prevailing_rate}', '44'::jsonb), updated_at = NOW() WHERE key = $1`, [CO + ':fct_lists']);
      }
    };
    r = await put('fct_lists', SENT(), U.T_L2);
    hook = null;
    v = await read('fct_lists');
    assert('read again and written (200, two rounds)', OK_KEPT(r) && rounds === 2, show(r) + ' rounds ' + rounds);
    assert('Ann\'s new rate (44), as the level 3 set it in between, is kept', v.employees[0].non_prevailing_rate === 44 && same(v.employees.slice(1), STORED().employees.slice(1)), J(v.employees));
    assert('…and the save\'s own changes taken', same(v.crm_sources, SENT().crm_sources) && same(v.suppliers, MERGED().suppliers), J(v));

    console.log('\n[fct_lists, level 2: saved by others between every read and write]');
    await seedKey('fct_lists', STORED());
    rounds = 0;
    hook = async (text, values) => {
      if (casRead(text, values)) { rounds++; await q(`UPDATE app_data SET updated_at = NOW() WHERE key = $1`, [CO + ':fct_lists']); }
    };
    r = await put('fct_lists', SENT(), U.T_L2);
    hook = null;
    assert('six rounds, then refused 503 with the page\'s \'Unavailable\' and a detail to show', rounds === 6 && r.statusCode === 503
      && r.body.error === 'Unavailable' && /lists/.test(r.body.detail) && /not saved/.test(r.body.detail), show(r) + ' rounds ' + rounds);
    assert('…nothing of it stored', same(await read('fct_lists'), STORED()));

    console.log('\n[fct_lists, level 2: the stored lists cannot be read]');
    await seedKey('fct_lists', STORED());
    const stamp = await stampOf('fct_lists');
    hook = async (text, values) => { if (casRead(text, values)) throw new Error('read failed'); };
    r = await put('fct_lists', SENT(), U.T_L2);
    hook = null;
    assert('refused 503 (the server could not check the save), nothing written', r.statusCode === 503 && r.body.error === 'Unavailable'
      && (await stampOf('fct_lists')) === stamp && same(await read('fct_lists'), STORED()), show(r));
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  } finally {
    hook = null;
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
