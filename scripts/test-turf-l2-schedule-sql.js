#!/usr/bin/env node
'use strict';
/**
 * Who changes a job's construction schedule, by division (owner's call,
 * 2026-12-23: "match the pages"), against a real Postgres: the real
 * api/data/[key].js, real sign-in tokens, the real requireAuth reading each
 * users row.
 *
 * The Turf page shows level 2 no Construction tab (tracker.html
 * perm.visibleTabs: Project Dashboard, Schedule, Purchase Orders, Procurement,
 * Trucking, Documents), so the server takes no change to a Turf schedule
 * (fct_conschedule_<job>) from Turf level 2, as it takes none from level 1.
 * Kiewit Pinetree's and Kiewit Mansio's pages show level 2 the tab, and their
 * level 2 saves as before.
 *
 *   Turf level 2        a whole save (with versions=1, as the page sends it,
 *                       and without), one that would make a schedule where
 *                       there is none, and a partial update: 403, "Your
 *                       level in this division cannot change a construction
 *                       schedule.", nothing stored (no row made, the version
 *                       as it was) *
 *                       an account with no per-division map whose role is
 *                       level 2, and a login moved from level 3 to level 2
 *                       after its read: the same *
 *                       a login that is level 2 in Turf and level 3 in
 *                       Kiewit: Turf refused *, Kiewit saved
 *                       its delete: 403, as before (guard)
 *                       its reads (the single read, with versions, and the
 *                       batch read): as stored, the PM with it (guard)
 *                       a page of build 4 saving only the one-time cleanup:
 *                       ok, nothing written; a real change from it: the
 *                       reload line (guard, as before: the build check comes
 *                       first)
 *   Turf sales          saves, the stored PM kept (guard)
 *   Turf level 3,       save and merge (guard); level 3 deletes (guard)
 *   admin, platform
 *   Kiewit Pinetree     level 2 saves and merges its division's schedule
 *   and Kiewit Mansio   (guard); level 2's delete is refused (guard)
 *   level 1             refused in every division, as before (guard)
 *   templates           fct_conschedule_templates is no job's schedule:
 *                       Turf level 2's change to one is refused by the
 *                       templates' own rule, in its own words, as before
 *                       (guard)
 *   a job whose id      fct_conschedule_<id>_templates is that job's
 *   ends in _templates  schedule, under every schedule rule: Turf level 2
 *                       and level 1 refused (save, merge, delete, a new
 *                       one), the sales level sent it without the PM, a
 *                       save that names no version not written over it *;
 *                       sales and level 3 save it (guard)
 *   a merge naming no   Turf level 2 and level 1: the plain refusal, not
 *   version             the request for a version *; level 3: asked for
 *                       the version, as before (guard)
 *
 * Starred checks fail on the code before (0cfb1082): Turf level 2's save and
 * merge were taken, a schedule key ending in _templates was under no
 * schedule rule, and a merge naming no version was asked for one first.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-turf-l2-schedule-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own (TL2SCHED).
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'turf-l2-schedule-test-secret';
delete process.env.ANTHROPIC_API_KEY;

const CO = 'TL2SCHED';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handler gets: each statement as the neon driver sends it.
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const neonShim = { neon: () => async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return (await pool.query(text, values)).rows;
} };
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return neonShim;
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const H = { data: require(path.join(ROOT, 'api/data/[key].js')) };
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
// The build the pages send now.
const PAGE_REV = '8';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const J = v => JSON.stringify(v, (k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const clone = v => JSON.parse(JSON.stringify(v));
// What the handler logs, kept for the checks that read it.
let logged = [];
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = (...a) => { logged.push(a.join(' ')); };
  console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
const versionOf = async key => {
  const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0].v : null;
};
// A save names the version the page read it at, read here just before, as a
// page holds the version of its last read (none where there is no record:
// a save that makes one).
async function call(method, query, body, user, rev = PAGE_REV) {
  if ((method === 'PUT' || method === 'PATCH') && isObj(body) && !('baseVersion' in body) && JV.isVersionedKey(query.key)) {
    const v = await versionOf(query.key);
    if (v) body = Object.assign({}, body, { baseVersion: v });
  }
  const res = fakeRes();
  const headers = { authorization: 'Bearer ' + user.token };
  if (rev !== null) headers['x-fct-page-rev'] = String(rev);
  try {
    await quiet(() => H.data({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// Each a users row; `role` is the account-wide role an account with no
// per-division map is read by.
const PEOPLE = {
  T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_SALES: { turf: 'sales' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  K_L1: { kiewit: 'level1' }, K_L2: { kiewit: 'level2' }, M_L1: { mansio: 'level1' }, M_L2: { mansio: 'level2' },
  // Each division by its own level.
  T2_K3: { turf: 'level2', kiewit: 'level3' }, T3_K2: { turf: 'level3', kiewit: 'level2' },
  // Level 3 in Turf, moved down to level 2 after its read.
  T_DOWN: { turf: 'level3' },
  LEGACY_L2: { role: 'level2', map: null },
  PLAT: null,
};
const U = {};
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Schedule Levels Test', $2)`, [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const legacy = !plat && 'map' in roles;
    const username = ('tl2sched_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : legacy ? roles.role : 'level1', plat, plat || legacy ? null : JSON.stringify(roles)]);
    // The token's claims are re-read from the row on every request (requireAuth).
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}
const setRoles = (who, roles) => q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify(roles), U[who].id]);

// ── Stored values ────────────────────────────────────────────────────────
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW() - interval '1 minute'`, [CO + ':' + key, JSON.stringify(value)]);
const drop = key => q(`DELETE FROM app_data WHERE key = $1`, [CO + ':' + key]);
const stored = async key => {
  const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0].value : undefined;
};
const snap = async key => J({ value: await stored(key), v: await versionOf(key) });

const JOB = 'tl2job';
const KEYS = { turf: 'fct_conschedule_' + JOB, kiewit: 'fct_kiewit_conschedule_' + JOB, mansio: 'fct_mansio_conschedule_' + JOB };
const PM_NAME = 'Robin Example';
const SCHED = () => ({
  v: 1, workWeek: 5,
  header: { heading: 'Example Park District', projectTitle: 'East Field', pm: PM_NAME, company: CO, date: '2027-01-04', notes: 'Gate on Elm' },
  rows: [
    { id: 'r1', kind: 'task', code: 'MB', description: 'Mobilize', status: 'Not Yet Started', start: '2027-03-01', end: '2027-03-03', pct: 0, deps: [] },
    { id: 'r2', kind: 'task', code: 'GR', description: 'Grade', status: 'Not Yet Started', start: '2027-03-04', end: '2027-03-09', pct: 0, deps: [] },
  ],
  projectId: JOB,
});
// What the page sends: the schedule as it holds it, with one change.
const EDITED = (words = 'Fine grade') => { const s = SCHED(); s.rows[1].description = words; s.updatedAt = new Date().toISOString(); return s; };
const SENTENCE = 'Your level in this division cannot change a construction schedule.';
const DELETE_WORDS = 'Your level in this division cannot delete a construction schedule.';

async function testTurfLevel2Refused() {
  console.log('\n[Turf level 2 (no Construction tab on its page): no change to a Turf schedule is taken]');
  const key = KEYS.turf;
  // Each check starts from the schedule as seeded: one the old code took does
  // not spill into the next.
  const reseed = async () => { await put(key, SCHED()); return snap(key); };
  let before = await reseed();
  logged = [];
  let r = await call('PUT', { key }, { value: EDITED() }, U.T_L2);
  assert('* T_L2 saves a Turf schedule: 403, in plain words', r.statusCode === 403 && r.body && r.body.error === SENTENCE, show(r));
  assert('* …nothing stored: the schedule and its version as they were', (await snap(key)) === before, await snap(key));
  assert('* …the refusal logged with the key and who', logged.some(w => w.includes(`refused a save of ${key}`) && w.includes('tl2sched_t_l2')), logged.join(' / '));

  before = await reseed();
  r = await call('PUT', { key, versions: '1' }, { value: EDITED('Grade and roll') }, U.T_L2);
  assert('* T_L2 saves it as the page does (versions=1): 403, the same words, nothing stored', r.statusCode === 403
    && r.body.error === SENTENCE && (await snap(key)) === before, show(r));

  before = await reseed();
  r = await call('PUT', { key }, { value: SCHED() }, U.T_L2);
  assert('* T_L2 saves it unchanged: 403, nothing stored (not even its version moved)', r.statusCode === 403 && (await snap(key)) === before, show(r));

  before = await reseed();
  r = await call('PATCH', { key }, { fields: { rows: EDITED().rows } }, U.T_L2);
  assert('* T_L2 merges rows into it: 403, the same words, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  before = await reseed();
  r = await call('PATCH', { key }, { fields: { workWeek: 6 } }, U.T_L2);
  assert('* T_L2 merges a setting into it: 403, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  // One that names no version (no page sends one) is told the same, not
  // asked for a version first.
  before = await reseed();
  r = await call('PATCH', { key }, { fields: { workWeek: 3 }, baseVersion: null }, U.T_L2);
  assert('* T_L2 merges a setting naming no version: 403, the same words (not "Send baseVersion"), nothing stored', r.statusCode === 403
    && r.body.error === SENTENCE && (await snap(key)) === before, show(r));

  // A job with no schedule yet: none made.
  const fresh = 'fct_conschedule_tl2fresh';
  await drop(fresh);
  r = await call('PUT', { key: fresh }, { value: Object.assign(SCHED(), { projectId: 'tl2fresh' }) }, U.T_L2);
  assert('* T_L2 saves a schedule for a job that has none: 403, no record made', r.statusCode === 403 && r.body.error === SENTENCE
    && (await stored(fresh)) === undefined, show(r));

  before = await reseed();
  r = await call('PUT', { key }, { value: null }, U.T_L2);
  assert('T_L2 deletes it: 403, the delete words as before, nothing stored (guard)', r.statusCode === 403 && r.body.error === DELETE_WORDS
    && (await snap(key)) === before, show(r));

  console.log('\n[the same level reached another way]');
  before = await reseed();
  r = await call('PUT', { key }, { value: EDITED() }, U.LEGACY_L2);
  assert('* an account with no per-division map whose role is level 2: 403, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE
    && (await snap(key)) === before, show(r));
  // Read at level 3, moved down to level 2 before the save: the level now is the one weighed.
  before = await reseed();
  const read = await call('GET', { key, versions: '1' }, undefined, U.T_DOWN);
  await setRoles('T_DOWN', { turf: 'level2' });
  r = await call('PUT', { key, versions: '1' }, { value: EDITED('Grade, moved down'), baseVersion: read.body.version }, U.T_DOWN);
  assert('* a login moved from level 3 to level 2 after its read: 403, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE
    && (await snap(key)) === before, show(r));
  await setRoles('T_DOWN', { turf: 'level3' });
  before = await reseed();
  r = await call('PUT', { key }, { value: EDITED() }, U.T2_K3);
  assert('* level 2 in Turf, level 3 in Kiewit: the Turf schedule refused, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE
    && (await snap(key)) === before, show(r));
  await put(KEYS.kiewit, SCHED());
  r = await call('PUT', { key: KEYS.kiewit }, { value: EDITED('Grade, Kiewit') }, U.T2_K3);
  assert('…and its Kiewit schedule saved, by its Kiewit level (guard)', r.statusCode === 200 && (await stored(KEYS.kiewit)).rows[1].description === 'Grade, Kiewit', show(r));

  console.log('\n[Turf level 2 still reads the schedule as stored (guard)]');
  await reseed();
  const one = await call('GET', { key }, undefined, U.T_L2);
  assert('T_L2 reads it: 200, as stored, the PM with it, no mark', one.statusCode === 200 && J(one.body.value) === J(SCHED())
    && !('pmHidden' in one.body.value), show(one));
  const withV = await call('GET', { key, versions: '1' }, undefined, U.T_L2);
  assert('T_L2 reads it with its version (what a page holds to save on): 200, as stored, the version given', withV.statusCode === 200
    && J(withV.body.value) === J(SCHED()) && withV.body.version === (await versionOf(key)), show(withV));
  const b = await call('GET', { key: '_batch', keys: [key, 'fct_conschedule_tl2fresh'].join(',') }, undefined, U.T_L2);
  assert('T_L2 reads it in a batch read (the bid\'s completion badges, the job summary): as stored', b.statusCode === 200
    && J(b.body.values[key]) === J(SCHED()), show(b));

  console.log('\n[a Turf level 2 page from before build 5 (as before: its build is checked first)]');
  // A schedule with the old "Task" code a page clears as it opens it.
  const OLD = () => Object.assign(SCHED(), { rows: [Object.assign(SCHED().rows[0], { code: 'Task' }), SCHED().rows[1]] });
  await put(key, OLD());
  before = await snap(key);
  const cleaned = clone(OLD()); cleaned.rows[0].code = '';
  r = await call('PUT', { key }, { value: cleaned }, U.T_L2, '4');
  assert('build 4, T_L2, only the one-time cleanup: 200 {ok:true}, nothing written, no sign-out (guard)', r.statusCode === 200
    && J(r.body) === J({ ok: true }) && (await snap(key)) === before && !r.headers['set-cookie'], show(r));
  const changed = clone(cleaned); changed.rows[1].description = 'Fine grade';
  r = await call('PUT', { key }, { value: changed }, U.T_L2, '4');
  assert('build 4, T_L2, a real change: refused with the reload line, as any build 4 page (guard), nothing written',
    r.statusCode === 401 && (await snap(key)) === before, show(r));
}

async function testOthersSave() {
  const key = KEYS.turf;
  console.log('\n[Turf: sales, level 3, admin and a platform admin save as before (guard)]');
  await put(key, SCHED());
  let r = await call('PUT', { key }, { value: Object.assign(EDITED('Grade by sales'), { header: Object.assign(SCHED().header, { pm: '' }) }) }, U.T_SALES);
  let after = await stored(key);
  assert('T_SALES (its page has the tab) saves: 200, its change taken, the stored PM kept', r.statusCode === 200
    && after.rows[1].description === 'Grade by sales' && after.header.pm === PM_NAME, `${show(r)} ${J(after)}`);
  for (const who of ['T_L3', 'T_ADMIN', 'PLAT']) {
    await put(key, SCHED());
    r = await call('PUT', { key }, { value: EDITED('Grade by ' + who) }, U[who]);
    assert(`${who} saves: 200, taken`, r.statusCode === 200 && (await stored(key)).rows[1].description === 'Grade by ' + who, show(r));
    r = await call('PATCH', { key }, { fields: { workWeek: 6 } }, U[who]);
    assert(`${who} merges: 200, taken`, r.statusCode === 200 && (await stored(key)).workWeek === 6, show(r));
  }
  await put(key, SCHED());
  r = await call('PUT', { key }, { value: EDITED('Grade, level 3 in Turf') }, U.T3_K2);
  assert('level 3 in Turf, level 2 in Kiewit: the Turf schedule saved', r.statusCode === 200 && (await stored(key)).rows[1].description === 'Grade, level 3 in Turf', show(r));
  r = await call('PUT', { key }, { value: null }, U.T_L3);
  assert('T_L3 deletes it: 200, deleted', r.statusCode === 200 && (await stored(key)) === null, show(r));

  console.log('\n[Kiewit Pinetree and Kiewit Mansio: level 2 (its page has the tab) saves as before (guard)]');
  for (const [d, who, l1] of [['kiewit', 'K_L2', 'K_L1'], ['mansio', 'M_L2', 'M_L1']]) {
    const k = KEYS[d];
    await put(k, SCHED());
    r = await call('PUT', { key: k, versions: '1' }, { value: EDITED('Grade, ' + d) }, U[who]);
    assert(`${who} saves its division's schedule: 200, taken`, r.statusCode === 200 && (await stored(k)).rows[1].description === 'Grade, ' + d, show(r));
    r = await call('PATCH', { key: k }, { fields: { workWeek: 6 } }, U[who]);
    assert(`${who} merges into it: 200, taken`, r.statusCode === 200 && (await stored(k)).workWeek === 6, show(r));
    const fresh = KEYS[d].replace(JOB, 'tl2new');
    await drop(fresh);
    r = await call('PUT', { key: fresh }, { value: Object.assign(SCHED(), { projectId: 'tl2new' }) }, U[who]);
    assert(`${who} makes a schedule for a job with none: 200, made`, r.statusCode === 200 && isObj(await stored(fresh)), show(r));
    const before = await snap(k);
    r = await call('PUT', { key: k }, { value: null }, U[who]);
    assert(`${who} deletes it: 403, the delete words, nothing stored`, r.statusCode === 403 && r.body.error === DELETE_WORDS && (await snap(k)) === before, show(r));
    r = await call('PUT', { key: k }, { value: EDITED('Grade, level 1') }, U[l1]);
    assert(`${l1} saves it: 403, the same words as before, nothing stored`, r.statusCode === 403 && r.body.error === SENTENCE && (await snap(k)) === before, show(r));
    r = await call('PATCH', { key: k }, { fields: { workWeek: 7 } }, U[l1]);
    assert(`${l1} merges into it: 403, nothing stored`, r.statusCode === 403 && r.body.error === SENTENCE && (await snap(k)) === before, show(r));
  }
  r = await call('PUT', { key: KEYS.kiewit }, { value: EDITED('Grade, Kiewit level 2') }, U.T3_K2);
  assert('level 3 in Turf, level 2 in Kiewit: its Kiewit schedule saved', r.statusCode === 200
    && (await stored(KEYS.kiewit)).rows[1].description === 'Grade, Kiewit level 2', show(r));

  console.log('\n[Turf level 1: refused as before (guard)]');
  await put(key, SCHED());
  const before = await snap(key);
  r = await call('PUT', { key }, { value: EDITED() }, U.T_L1);
  assert('T_L1 saves it: 403, the same words, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  r = await call('PATCH', { key }, { fields: { workWeek: 6 } }, U.T_L1);
  assert('T_L1 merges into it: 403, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  r = await call('PATCH', { key }, { fields: { workWeek: 6 }, baseVersion: null }, U.T_L1);
  assert('* T_L1 merges naming no version: 403, the same words, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  r = await call('PATCH', { key }, { fields: { workWeek: 6 }, baseVersion: null }, U.T_L3);
  assert('T_L3 merges naming no version: asked for the version, as before (guard)', r.statusCode === 400 && r.body.error === JV.NEEDS_BASE_VERSION
    && (await snap(key)) === before, show(r));
}

async function testTemplates() {
  console.log('\n[the templates list is no job\'s schedule: its own rule, as before (guard)]');
  const key = 'fct_conschedule_templates';
  await drop(key);
  const op = { op: 'add', list: '', entry: { id: 'tl2tpl', name: 'Example template', rows: SCHED().rows } };
  let r = await call('POST', { key }, { ops: [op], atomic: true, rid: 'tl2.tpl.1' }, U.T_L2);
  assert('T_L2 adds a construction template: refused in the templates\' own words, nothing stored', r.statusCode === 403
    && /Construction templates are changed by sales, level 3 and admin only/.test(JSON.stringify(r.body)) && (await stored(key)) === undefined, show(r));
  r = await call('POST', { key }, { ops: [op], atomic: true, rid: 'tl2.tpl.2' }, U.T_L3);
  assert('T_L3 adds one: taken (control)', r.statusCode === 200 && JSON.stringify(await stored(key)).includes('Example template'), show(r));
}

async function testTemplatesSuffix() {
  console.log('\n[a job whose id ends in "_templates" has a schedule like any other: every schedule rule holds for it]');
  // Only fct_(kiewit_|mansio_)conschedule_templates is the templates list;
  // fct_conschedule_<id>_templates is the schedule of job <id>_templates.
  ok3('* the schedule key helper: fct_conschedule_tl2x_templates (and Kiewit\'s, Mansio\'s) is a schedule; the three templates lists are not',
    JV.isScheduleKey('fct_conschedule_tl2x_templates') && JV.isScheduleKey('fct_kiewit_conschedule_tl2x_templates') && JV.isScheduleKey('fct_mansio_conschedule_tl2x_templates')
      && ['fct_conschedule_templates', 'fct_kiewit_conschedule_templates', 'fct_mansio_conschedule_templates'].every(k => !JV.isScheduleKey(k)));
  const WG = require(path.join(ROOT, 'api/lib/wipe-guard.js'));
  const spec = WG.wipeSpecFor('fct_conschedule_tl2x_templates');
  ok3('* the wipe check weighs it as schedule rows, the templates list as templates', spec && spec.what('fct_conschedule_tl2x_templates') === 'schedule rows'
    && WG.wipeSpecFor('fct_conschedule_templates').what('fct_conschedule_templates') === 'schedule templates');
  const key = 'fct_conschedule_tl2x_templates';
  const seed = async () => { await put(key, Object.assign(SCHED(), { projectId: 'tl2x_templates' })); return snap(key); };
  let before = await seed();
  let r = await call('PUT', { key }, { value: Object.assign(EDITED('Grade, by level 2'), { projectId: 'tl2x_templates' }) }, U.T_L2);
  assert('* T_L2 saves it: 403, the same words, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  r = await call('PATCH', { key }, { fields: { workWeek: 4 } }, U.T_L2);
  assert('* T_L2 merges into it: 403, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  r = await call('PUT', { key }, { value: null }, U.T_L2);
  assert('* T_L2 deletes it: 403, the delete words, nothing stored', r.statusCode === 403 && r.body.error === DELETE_WORDS && (await snap(key)) === before, show(r));
  r = await call('PUT', { key }, { value: Object.assign(EDITED('Grade, by level 1'), { projectId: 'tl2x_templates' }) }, U.T_L1);
  assert('* T_L1 saves it: 403, nothing stored', r.statusCode === 403 && r.body.error === SENTENCE && (await snap(key)) === before, show(r));
  const fresh = 'fct_conschedule_tl2y_templates';
  await drop(fresh);
  r = await call('PUT', { key: fresh }, { value: Object.assign(SCHED(), { projectId: 'tl2y_templates' }) }, U.T_L2);
  assert('* T_L2 makes one for a job that has none: 403, no record made', r.statusCode === 403 && (await stored(fresh)) === undefined, show(r));
  const sales = await call('GET', { key }, undefined, U.T_SALES);
  assert('* T_SALES reads it: sent without the PM, marked so, as any schedule', sales.statusCode === 200 && isObj(sales.body.value)
    && isObj(sales.body.value.header) && !('pm' in sales.body.value.header) && sales.body.value.pmHidden === true, show(sales));
  r = await call('PUT', { key }, { value: Object.assign(EDITED('Grade, by sales'), { projectId: 'tl2x_templates' }) }, U.T_SALES);
  const kept = await stored(key);
  assert('T_SALES saves it: taken, the stored PM kept (guard)', r.statusCode === 200 && kept.rows[1].description === 'Grade, by sales' && kept.header.pm === PM_NAME, show(r));
  r = await call('PUT', { key }, { value: Object.assign(EDITED('Grade, by level 3'), { projectId: 'tl2x_templates' }) }, U.T_L3);
  assert('T_L3 saves it on the version it read: taken (guard)', r.statusCode === 200 && (await stored(key)).rows[1].description === 'Grade, by level 3', show(r));
  before = await snap(key);
  r = await call('PUT', { key }, { value: Object.assign(EDITED('Grade, no version'), { projectId: 'tl2x_templates' }), baseVersion: null }, U.T_L3);
  assert('* T_L3 saves it naming no version, over a stored one: not written (it carries a version, as every schedule does)', r.statusCode !== 200
    && (await snap(key)) === before, show(r));
  r = await call('PUT', { key }, { value: null }, U.T_L3);
  assert('T_L3 deletes it: taken (guard)', r.statusCode === 200 && (await stored(key)) === null, show(r));
  await drop(key); await drop(fresh);
}
function ok3(label, cond) { assert(label, Boolean(cond)); }

(async () => {
  try { await setup(); }
  catch (err) { console.error('setup failed:', err.stack || err.message); await pool.end(); process.exit(1); }
  for (const part of [testTurfLevel2Refused, testOthersSave, testTemplates, testTemplatesSuffix]) {
    try { await part(); }
    catch (err) { failed++; console.error(`  ✗ ${part.name} threw: ${err.stack || err.message}`); }
  }
  try { await teardown(); } catch { /* best effort */ }
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
