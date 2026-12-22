#!/usr/bin/env node
'use strict';
/**
 * A division's lists saved whole, against a real Postgres: the real
 * api/data/[key].js, real sign-in tokens, the real requireAuth reading each
 * users row.
 *
 * Each job division keeps one lists record (fct_lists, fct_paving_lists,
 * fct_kiewit_lists, fct_mansio_lists): the employee roster with its pay
 * rates, the equipment list with its machine rates, the suppliers with their
 * details, and the plain pick lists.
 *
 * This suite pinned S7 (money part 2): a whole save below level 3 merged
 * into the stored record, keeping the rates and the stored suppliers, in a
 * compare-and-set loop. G5 (Mathis actions PR 5) removed that branch: since
 * build 6 a page changes the lists one entry at a time through the list
 * endpoint, which keeps the same rules, and an older page's whole copy took
 * back a colleague's changes. So it now pins what G5 answers instead:
 *
 *   a page before build 8  every whole save and merge refused 409 Reload
 *   (MIN_LIST_REV)         (the words an old page shows as not kept), at
 *                          every level, ?force=1 and Procurement's old
 *                          supplier add (baseUpdatedAt) included; nothing
 *                          stored, nothing handed to the mirror; never a 403
 *   build 8, below level 3 403 in S7's whole words, nothing stored; access
 *                          to the division first; each division by the
 *                          caller's own level in it
 *   build 8, level 3 up    on the version it read: stored as sent; on
 *                          another: 409 Conflict; naming none over a stored
 *                          record: 409 Conflict; the list-wipe check as before
 *   baseUpdatedAt          from build 8: 400, send baseVersion
 *   keepLists              S7's merge, kept exported should G5 be rolled
 *                          back, does what it did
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
// The build a page names: the job floor (5), which G5 no longer takes a
// whole list save from, and the list floor (8), which it does.
let PAGE_REV = '1', LIST_REV = '8';
try {
  const PR = require(path.join(ROOT, 'api/lib/page-rev.js'));
  PAGE_REV = String(PR.MIN_PAGE_REV);
  if (PR.MIN_LIST_REV) LIST_REV = String(PR.MIN_LIST_REV);
} catch { /* none */ }
const { keepLists } = require(path.join(ROOT, 'api/lib/lists-keep.js'));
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
async function call(method, query, body, user, rev) {
  const res = fakeRes();
  const headers = { authorization: 'Bearer ' + user.token };
  if (rev !== null) headers['x-fct-page-rev'] = rev || LIST_REV;
  try {
    await quiet(() => data({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}
// extra: { query, body, rev } (rev: the build the page names; null for none).
const put = (key, value, user, extra) => call('PUT', Object.assign({ key }, (extra && extra.query) || {}),
  Object.assign({ value }, (extra && extra.body) || {}), user, extra && extra.rev);
const patch = (key, fields, user, extra) => call('PATCH', { key }, Object.assign({ fields }, (extra && extra.body) || {}), user, extra && extra.rev);
const getIt = (key, user, rev) => call('GET', { key }, {}, user, rev);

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
// The version a page of build 8 reads with the record (api/lib/job-version.js).
const versionOf = async key => { const r = await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].v : null; };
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
const lastMirror = key => [...mirrored].reverse().find(m => m.key === key);
const RELOAD = 'This page is out of date, so the change was not saved. Reload the page, then make the change again.';
const WHOLE = 'The lists can be replaced or cleared by level 3 and admin only, so this was not saved.';
const isReload = r => r.statusCode === 409 && r.body && r.body.error === 'Reload' && r.body.detail === RELOAD;
const isWhole = r => r.statusCode === 403 && r.body && r.body.error === 'Refused' && r.body.detail === WHOLE;
const isConflict = r => r.statusCode === 409 && r.body && r.body.error === 'Conflict';
const onBase = async key => ({ body: { baseVersion: await versionOf(key) } });

(async () => {
  try {
    await setup();

    // ── Each key, each level, from a page before build 8 ──────────────────
    for (const { key, below, top } of KEYS) {
      for (const who of below.concat(top)) {
        console.log(`\n[${key}, ${who}: a whole save, and a merge, from pages before build 8]`);
        let all = true; const seen = [];
        for (const [from, rev] of [['build 7', '7'], ['build 5', PAGE_REV], ['build 2', '2'], ['no build named', null]]) {
          await seedKey(key, STORED());
          mirrored.length = 0;
          const r = await put(key, SENT(), U[who], { rev });
          const f = await put(key, SENT(), U[who], { rev, query: { force: '1' } });
          const m = await patch(key, { crm_sources: ['Walk-in'] }, U[who], { rev });
          const ok = isReload(r) && isReload(f) && isReload(m) && same(await read(key), STORED()) && !mirrored.length;
          if (!ok) { all = false; seen.push(`${from}: ${show(r)} ${show(f)} ${show(m)}`); }
        }
        assert('refused 409 Reload (never a 403), forced or not, saved or merged; nothing stored, nothing mirrored', all, seen.join(' | '));
      }
    }

    // ── Build 8, below level 3 ────────────────────────────────────────────
    for (const { key, below } of KEYS) {
      console.log(`\n[${key}, below level 3, from build 8]`);
      const seen = [];
      for (const who of below) {
        for (const [what, extra] of [['as sent', {}], ['on the version it read', await onBase(key)], ['forced', { query: { force: '1' } }]]) {
          await seedKey(key, STORED());
          const base = what === 'on the version it read' ? await onBase(key) : extra;
          const r = await put(key, SENT(), U[who], base);
          if (!(isWhole(r) && same(await read(key), STORED()))) seen.push(`${who} ${what}: ${show(r)}`);
        }
        await seedKey(key, STORED());
        const m = await patch(key, { crm_sources: ['Walk-in'] }, U[who], await onBase(key));
        if (!(m.statusCode === 403 && same(await read(key), STORED()))) seen.push(`${who} merge: ${show(m)}`);
      }
      assert(`${below.join(', ')}: a whole save (as sent, on its version, forced) refused 403 in the whole words; a merge 403; nothing stored`, !seen.length, seen.join(' | '));
    }
    console.log('\n[fct_lists, level 2, from build 8: a whole save that is not a record]');
    for (const [label, value, force] of [['null', null, false], ['null, forced', null, true], ['a list, forced', [], true], ['text', 'lists', false]]) {
      await seedKey('fct_lists', STORED());
      const r = await put('fct_lists', value, U.T_L2, force ? { query: { force: '1' } } : undefined);
      assert(`${label}: refused (403, the whole words), nothing stored`, isWhole(r) && same(await read('fct_lists'), STORED()), show(r));
    }

    // ── Each division by the caller's own level, access first ─────────────
    console.log('\n[each division by the caller\'s own level in it, from build 8]');
    await seedKey('fct_lists', STORED()); await seedKey('fct_paving_lists', STORED());
    let r = await put('fct_lists', SENT(), U.MIXED, await onBase('fct_lists'));
    assert('level 3 in Turf: Turf\'s lists as sent, on the version read', r.statusCode === 200 && same(await read('fct_lists'), SENT()), show(r));
    r = await put('fct_paving_lists', SENT(), U.MIXED, await onBase('fct_paving_lists'));
    assert('…level 2 in Paving: refused there (403)', isWhole(r) && same(await read('fct_paving_lists'), STORED()), show(r));
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', SENT(), U.T_L2_ROLE3, await onBase('fct_lists'));
    assert('level 2 in Turf whose account says level 3: refused (the division\'s role, not the account\'s)', isWhole(r) && same(await read('fct_lists'), STORED()), show(r));
    r = await put('fct_paving_lists', SENT(), U.T_L2_ROLE3, await onBase('fct_paving_lists'));
    assert('…no role in Paving: refused for want of access (403), before any level is read', r.statusCode === 403 && r.body.detail !== WHOLE
      && same(await read('fct_paving_lists'), STORED()), show(r));
    r = await put('fct_paving_lists', SENT(), U.T_L2_ROLE3, { rev: '7' });
    assert('…and from build 7, refused for want of access too (a 403 the page has always had)', r.statusCode === 403, show(r));
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', SENT(), U.LEGACY_L2, await onBase('fct_lists'));
    assert('an account with no role map, level 2: refused', isWhole(r) && same(await read('fct_lists'), STORED()), show(r));
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', SENT(), U.LEGACY_L3, await onBase('fct_lists'));
    assert('an account with no role map, level 3: as sent', r.statusCode === 200 && same(await read('fct_lists'), SENT()), show(r));

    // ── Level 3 and up, from build 8 ──────────────────────────────────────
    for (const { key, top } of KEYS) {
      console.log(`\n[${key}, ${top.join(', ')}, from build 8]`);
      const seen = [];
      for (const who of top) {
        await seedKey(key, STORED());
        mirrored.length = 0;
        const stale = await versionOf(key);
        const ok = await put(key, SENT(), U[who], { body: { baseVersion: stale } });
        const mirror = lastMirror(key);
        if (!(ok.statusCode === 200 && same(await read(key), SENT()) && mirror && same(mirror.value, SENT()))) seen.push(`${who} on its version: ${show(ok)}`);
        const again = await put(key, STORED(), U[who], { body: { baseVersion: stale } });
        if (!(isConflict(again) && same(await read(key), SENT()))) seen.push(`${who} on an older version: ${show(again)}`);
        const none = await put(key, STORED(), U[who]);
        if (!(isConflict(none) && same(await read(key), SENT()))) seen.push(`${who} naming none: ${show(none)}`);
      }
      assert('on the version read: stored as sent, the mirror handed it; on an older one, or naming none over the record: 409 Conflict, nothing written', !seen.length, seen.join(' | '));
    }
    console.log('\n[fct_kiewit_lists, Kiewit admin, from build 8: no lists stored yet]');
    await dropKey('fct_kiewit_lists');
    r = await put('fct_kiewit_lists', SENT(), U.K_ADMIN);
    assert('a save naming no version makes the record, as sent', r.statusCode === 200 && same(await read('fct_kiewit_lists'), SENT()), show(r));
    await dropKey('fct_kiewit_lists');
    r = await put('fct_kiewit_lists', SENT(), U.K_L1);
    assert('…below level 3, refused (403), nothing made', isWhole(r) && (await read('fct_kiewit_lists')) === undefined, show(r));

    // ── The list-wipe check, on a save of build 8 on its version ──────────
    console.log('\n[fct_lists, level 3, from build 8: the list-wipe check as before]');
    await seedKey('fct_lists', STORED());
    r = await put('fct_lists', Object.assign(SENT(), { crm_sources: [] }), U.T_L3, await onBase('fct_lists'));
    assert('a CRM list emptied is refused (409, says which), nothing stored', r.statusCode === 409 && r.body.error === 'Refusing to wipe lists'
      && /crm_sources \(3\)/.test(r.body.detail) && same(await read('fct_lists'), STORED()), show(r));
    r = await put('fct_lists', Object.assign(SENT(), { crm_sources: [] }), U.T_L3, Object.assign({ query: { force: '1' } }, await onBase('fct_lists')));
    assert('forced: emptied', r.statusCode === 200 && same((await read('fct_lists')).crm_sources, []), show(r));

    // ── A merge from build 8 ──────────────────────────────────────────────
    console.log('\n[a merge (PATCH) from build 8]');
    await seedKey('fct_lists', STORED());
    r = await patch('fct_lists', { employees: [{ name: 'Ann', non_prevailing_rate: 40 }] }, U.T_L3, await onBase('fct_lists'));
    assert('level 3, on the version read: merged (200)', r.statusCode === 200
      && same((await read('fct_lists')).employees, [{ name: 'Ann', non_prevailing_rate: 40 }]) && same((await read('fct_lists')).suppliers, STORED().suppliers), show(r));
    r = await patch('fct_lists', { crm_sources: ['Referral'] }, U.T_L3);
    assert('…naming no version, over the record: 409 Conflict, nothing merged', isConflict(r) && same((await read('fct_lists')).crm_sources, STORED().crm_sources), show(r));
    await seedKey('fct_lists', STORED());
    r = await patch('fct_lists', { crm_sources: ['Referral'] }, U.T_SALES, await onBase('fct_lists'));
    assert('Turf sales, of a CRM list, on the version read: refused (403; a merge is weighed as the whole record), nothing stored',
      r.statusCode === 403 && same(await read('fct_lists'), STORED()), show(r));

    // ── Procurement's old supplier add (baseUpdatedAt) ────────────────────
    console.log('\n[fct_lists: Procurement adds a supplier, sending the stamp it read]');
    for (const who of ['T_L2', 'T_L3']) {
      await seedKey('fct_lists', STORED());
      const got = await getIt('fct_lists', U[who], PAGE_REV);
      const fresh = got.body.value;
      const added = Object.assign({}, fresh, { suppliers: fresh.suppliers.concat([{ name: 'Mulch Mart', state: '', address: '', phone: '', website: '' }]) });
      r = await put('fct_lists', added, U[who], { rev: PAGE_REV, body: { baseUpdatedAt: got.body.updated_at } });
      assert(`${who}, from a page of build 5: refused 409 Reload (the page shows the supplier was not added), nothing stored`,
        isReload(r) && same(await read('fct_lists'), STORED()), show(r));
    }
    const at = (await getIt('fct_lists', U.T_L3)).body.updated_at;
    r = await put('fct_lists', STORED(), U.T_L3, { body: { baseUpdatedAt: at } });
    assert('level 3, from build 8: 400, send baseVersion; nothing written', r.statusCode === 400 && /baseVersion/.test(r.body.error)
      && same(await read('fct_lists'), STORED()), show(r));

    // ── keepLists, kept exported should G5 be rolled back ─────────────────
    console.log('\n[keepLists (S7\'s merge), still exported]');
    assert('a level 2 copy merged into the stored lists: rates and stored suppliers kept, new names added once', same(keepLists(SENT(), STORED()), MERGED()),
      J(keepLists(SENT(), STORED())));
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
