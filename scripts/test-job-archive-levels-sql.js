#!/usr/bin/env node
'use strict';
/**
 * Who archives and restores a job by saving its record, over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-job-archive-levels-sql.js
 *
 * The pages offer Archive Job and Restore on Turf alone, to level 3 and admin
 * (tracker.html, perm.canDeleteProject; a platform admin is admin there).
 * Paving, Kiewit Pinetree and Kiewit Mansio keep no archive: an archived
 * record leaves their job list (paving.html _jobFileAs), and nothing there
 * brings it back. The server held a job's whole save to the archive it was
 * read under (archivedAt) but never to who sent it: a Paving level 1 that
 * read a job and saved it back on its version with archived: true took it
 * off every list for good. The owner's call (26 December): archived or
 * restored by a save only by Turf level 3 and admin; in the other three
 * divisions by no one, admins included. Checked here, through the real data
 * handler, its sign-in read from real users rows:
 *
 *   A  archive by a whole save on the version read, in each division, by
 *      every level (sales, 1, 2, 3, admin), a platform admin and two logins
 *      at different levels in different divisions: written for Turf level 3,
 *      admin and the platform admin; for everyone else refused (403, in
 *      plain words), the record as it was, the attempt logged with the login
 *      and the key. Each of the three ways a job's save is written: the keep
 *      of money below level 3 (and a costFree save at admin), the save with
 *      its bid, and the save of a record without one;
 *   B  restore by a whole save, the same logins: the same answer;
 *   C  ordinary saves, at every level that may save a job: a status change,
 *      a Field Type and Scope of Work, a sales login's save, a save of a job
 *      restored earlier (it carries the old archive's name): as before;
 *   D  saves from a tab whose copy is from before an archive or a restore
 *      someone else made (or from before an older archive): 409 Archived as
 *      before, never this refusal, at every level;
 *   E  the other ways: a partial update naming the archive (400 at every
 *      level), a save that names no version (it only makes a record: a
 *      Conflict over one, as before), a delete (level 3 and admin, archived
 *      or not, as before), a save over a deleted job (409 Deleted), an old
 *      page's archive (the reload line), Mathis's marked whole save (Turf
 *      level 3 and admin) and its archive and restore cards' policy (Turf
 *      level 3 and admin, refused elsewhere);
 *   F  the job indexes, in all four divisions: a save below level 3 keeps
 *      the lists as stored and moves the stamp (a job it leaves off `ids`,
 *      or names under `archived`, stays on the timesheet job picker), a job
 *      the stored lists miss listed again where its record files it (Turf:
 *      an archived one under `archived`; the other divisions, which keep no
 *      list of archived jobs, with the jobs; a job of the old single list
 *      with no record yet), an index made where none is
 *      stored as before; a partial update naming `ids` or `archived` below
 *      level 3 refused (403) and logged; level 3 and admin as before (Turf's
 *      each job filed by its record).
 *
 * Company ARCLVTEST; invented names and round figures; every row it stores is
 * deleted at the end. No model, no network.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'job-archive-levels-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
const PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV);

const pool = new Pool({ connectionString: URL_, max: 4 });
// The read that files Turf's index by the jobs' records (api/data/[key].js
// fileJobsByRecord), failed on purpose where a check asks.
let failFiling = false;
const shim = async (strings, ...values) => {
  if (typeof strings === 'string') return pool.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (failFiling && /AS archived FROM app_data/.test(text)) throw new Error('stand-in: the read of the records failed');
  return pool.query(text, values).then(r => r.rows);
};
const SYNC = path.join(ROOT, 'api/lib/sync-normalized.js');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: () => shim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt   = require('jsonwebtoken');
const auth  = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx  = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const JOBS  = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/jobs.js'));
const dataH = require(path.join(ROOT, 'api/data/[key].js'));
const MATHIS_CALL = Symbol.for('fct.mathis-call');

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const section = t => console.log('\n' + t);
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
// What the handler logs, kept for the checks and not printed.
let logged = [];
const CONSOLE_OUT = { warn: console.warn, error: console.error };
const quiet = async fn => {
  console.warn = (...a) => logged.push(a.join(' '));
  console.error = (...a) => logged.push(a.join(' '));
  try { return await fn(); } finally { Object.assign(console, CONSOLE_OUT); }
};

const CO = 'ARCLVTEST';
const S = key => `${CO}:${key}`;
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const NAME = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const PFX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin'];
const KEY = (d, id) => `${PFX[d]}project_${id}`;
const TURF_INDEX = 'fct_projects_index';

// One login per level in each division, a platform admin, and two logins at
// different levels in different divisions.
const PEOPLE = {};
for (const d of DIVS) for (const t of TIERS) PEOPLE[`${d}.${t}`] = { roles: { [d]: t } };
Object.assign(PEOPLE, {
  plat: { roles: null, platform: true },
  // Turf level 3, below level 3 everywhere else.
  'mix.turf3': { roles: { turf: 'level3', paving: 'level1', kiewit: 'level2', mansio: 'level1' } },
  // Admin of the other three, Turf level 2.
  'mix.others': { roles: { turf: 'level2', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  // A reader of the timesheet job picker (api/timesheet-jobs.js), which lists a division's index `ids`.
  'ts.reader': { roles: { timesheet: 'level1', turf: 'level1' } },
});
const TOKENS = {}, IDS = {};
// The logins in division `d`: each of its levels, the platform admin and the two mixed ones.
const loginsIn = d => TIERS.map(t => `${d}.${t}`).concat(['plat', 'mix.turf3', 'mix.others']);
// Who archives and restores in `d`, as the owner answered: Turf level 3 and admin.
const MAY = (d, who) => d === 'turf' && ['turf.level3', 'turf.admin', 'plat', 'mix.turf3'].includes(who);
// Logins with no access to `d`: the sales level outside Turf and Paving reads as none (auth.js).
const noAccess = (d, who) => (who === `${d}.sales` && !['turf', 'paving'].includes(d));
const idOf = (...parts) => parts.join('-').replace(/[^a-zA-Z0-9_-]/g, '_');

async function cleanUp() {
  for (const t of ['record_tombstones', 'record_tombstone_rejects']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Archive Co', '{turf,paving,kiewit,mansio}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const role = p.platform ? 'admin' : 'level1';
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, role, p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role,
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; } };
}
// A request to the data handler as a job page sends one (its build in the
// header), as login `as`; `mathis` marks it as Mathis's action layer does.
async function call(method, key, { as, body, query, rev, mathis } = {}) {
  const res = fakeRes();
  const req = { method, query: Object.assign({ key }, query || {}), body: body || {},
    headers: { authorization: 'Bearer ' + TOKENS[as], 'x-fct-page-rev': rev || PAGE_REV } };
  if (mathis) req[MATHIS_CALL] = true;
  await quiet(() => dataH(req, res));
  return { code: res.statusCode, body: res.body };
}

const VERSION = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const seed = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - interval '1 minute')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value)]);
const row = async key => (await q(`SELECT value, ${VERSION} AS version FROM app_data WHERE key = $1`, [S(key)]))[0] || null;
const blob = async key => { const r = await row(key); return r ? r.value : undefined; };
// The job as login `as` reads it with its version (a job page's read); where
// the login may not read it, as stored (a hand-made request).
async function readAs(as, key) {
  const r = await call('GET', key, { as, query: { versions: '1' } });
  if (r.code === 200 && r.body && r.body.value && r.body.version) return { value: r.body.value, version: r.body.version, read: true };
  const s = await row(key);
  return { value: s.value, version: s.version, read: false };
}
// The Turf jobs the timesheet job picker lists (api/timesheet-jobs.js reads the index's `ids`).
async function picker(division) {
  const h = require(path.join(ROOT, 'api/timesheet-jobs.js'));
  const res = fakeRes();
  await quiet(() => h({ method: 'GET', query: { division }, body: {}, headers: { authorization: 'Bearer ' + TOKENS['ts.reader'] } }, res));
  return res.statusCode === 200 && res.body && Array.isArray(res.body.jobs) ? res.body.jobs.map(j => j.id) : [res.statusCode, res.body];
}
// A job page's whole save on the version it read.
const save = (as, key, value, base, extra) => call('PUT', key, { as, query: { versions: '1' }, body: Object.assign({ value, baseVersion: base }, extra || {}) });

let seq = 0;
const JOB = (id, extra) => Object.assign({
  id, 'project-name': `Willow Bend Fields ${++seq}`, 'job-number': `WB-${100 + seq}`, status: 'In Progress', client: 'Cy Lumen Parks',
  bidItems: [{ id: 'b-' + id, cost_code: 'Turf', sub_code: 'Install', quantity: '100', unit: 'SF', unit_cost: '5' }],
}, extra || {});
const ARCHIVE_A = '2026-11-01T10:00:00.000Z';
const NEW_ARCHIVE = '2026-12-26T09:00:00.000Z';
const RESTORE_A = '2026-11-15T10:00:00.000Z';
const NEW_RESTORE = '2026-12-26T09:30:00.000Z';
const ARCHIVED = (id, extra) => JOB(id, Object.assign({ archived: true, archivedAt: ARCHIVE_A, archivedBy: 'Pat Example' }, extra || {}));
const archivedCopy = (v, who) => Object.assign({}, v, { archived: true, archivedAt: NEW_ARCHIVE, archivedBy: who });
const restoredCopy = (v, who) => Object.assign({}, v, { archived: false, restoredAt: NEW_RESTORE, restoredBy: who });
const WORDS = /is not something your login can do here/;
const refusedHere = (r, d, change) => r.code === 403 && r.body && r.body.error === 'Refused' && WORDS.test(r.body.detail || '')
  && (d === 'turf' ? /in Turf Management a job is .* by level 3 and admin only/ : new RegExp(`${NAME[d]} keeps no job archive`)).test(r.body.detail || '')
  && new RegExp(change === 'restore' ? '^Restoring an archived job' : '^Archiving a job').test(r.body.detail || '');
const is409 = (r, re) => r.code === 409 && r.body && r.body.error === 'Archived' && (!re || re.test(r.body.detail || ''));
const show = r => `${r.code} ${JSON.stringify(r.body)}`;

// ── A: archive ──────────────────────────────────────────────────────────────
async function archiveByLevel() {
  section('A. Archive by a whole save on its version: Turf level 3 and admin only; no one in Paving, Kiewit Pinetree or Kiewit Mansio');
  for (const d of DIVS) {
    for (const as of loginsIn(d)) {
      const key = KEY(d, idOf('a', d, as));
      await seed(key, JOB(idOf('a', d, as)));
      const before = await row(key);
      const r = await readAs(as, key);
      logged = [];
      const p = await save(as, key, archivedCopy(r.value, as), r.version);
      const after = await row(key);
      if (MAY(d, as)) {
        ok(`${NAME[d]}, ${as}: archived (200)`, p.code === 200 && after.value.archived === true && after.value.archivedAt === NEW_ARCHIVE, show(p));
      } else if (noAccess(d, as)) {
        ok(`${NAME[d]}, ${as} (no access there): refused, the job as it was`, p.code === 403 && after.version === before.version && after.value.archived !== true, show(p));
      } else {
        ok(`${NAME[d]}, ${as}: refused (403, "${d === 'turf' ? 'level 3 and admin only' : 'keeps no job archive'}"), the job as it was`,
          refusedHere(p, d, 'archive') && after.version === before.version && after.value.archived !== true && !('archivedAt' in after.value), show(p));
      }
    }
  }
  // The refusal logged: the login and the key.
  {
    const key = KEY('paving', 'a-log');
    await seed(key, JOB('a-log'));
    const r = await readAs('paving.level1', key);
    logged = [];
    const p = await save('paving.level1', key, archivedCopy(r.value, 'paving.level1'), r.version);
    ok('the reviewer\'s case: Paving level 1 reads the job and saves it archived on its version: 403, logged with the login and the key',
      refusedHere(p, 'paving', 'archive') && logged.some(l => /refused an archive of fct_paving_project_a-log/.test(l) && /paving\.level1/.test(l)), [show(p), logged]);
    ok('…and the job stays on Paving\'s job list (its record not archived)', (await blob(key)).archived !== true);
  }
  // Each way a job's save is written: with its bid (an admin outside Turf),
  // without one, and with money kept (costFree, as a page below level 3 sends).
  for (const d of ['paving', 'kiewit', 'mansio']) {
    const key = KEY(d, idOf('a-nobid', d));
    const v = JOB(idOf('a-nobid', d)); delete v.bidItems;
    await seed(key, v);
    const r = await readAs(`${d}.admin`, key);
    const p = await save(`${d}.admin`, key, archivedCopy(r.value, 'admin'), r.version);
    ok(`${NAME[d]} admin, a job with no bid: refused (403), not archived`, refusedHere(p, d, 'archive') && (await blob(key)).archived !== true, show(p));
    const key2 = KEY(d, idOf('a-free', d));
    await seed(key2, JOB(idOf('a-free', d)));
    const r2 = await readAs(`${d}.admin`, key2);
    const p2 = await save(`${d}.admin`, key2, archivedCopy(r2.value, 'admin'), r2.version, { costFree: true });
    ok(`${NAME[d]} admin, a save that keeps money (costFree): refused (403), not archived`, refusedHere(p2, d, 'archive') && (await blob(key2)).archived !== true, show(p2));
  }
  // Archived and edited in one save, as a stale or hand-made copy would: refused whole.
  {
    const key = KEY('turf', 'a-edit');
    await seed(key, JOB('a-edit'));
    const r = await readAs('turf.level2', key);
    const p = await save('turf.level2', key, Object.assign(archivedCopy(r.value, 'turf.level2'), { status: 'Complete' }), r.version);
    const after = await blob(key);
    ok('Turf level 2, archived with a change of status in the same save: refused whole (the status as it was)',
      refusedHere(p, 'turf', 'archive') && after.archived !== true && after.status === 'In Progress', show(p));
  }
  // On a version that has moved since: refused all the same, not sent round a read.
  {
    const key = KEY('paving', 'a-stale');
    await seed(key, JOB('a-stale'));
    const r = await readAs('paving.level2', key);
    await save('paving.admin', key, Object.assign({}, (await readAs('paving.admin', key)).value, { status: 'Complete' }), (await row(key)).version);
    const p = await save('paving.level2', key, archivedCopy(r.value, 'paving.level2'), r.version);
    ok('Paving level 2, archived on a version a colleague\'s save has moved: 403 (not a Conflict to read again and resend)',
      refusedHere(p, 'paving', 'archive') && (await blob(key)).archived !== true, show(p));
  }
}

// ── B: restore ──────────────────────────────────────────────────────────────
async function restoreByLevel() {
  section('B. Restore by a whole save on its version: Turf level 3 and admin only; no one elsewhere');
  for (const d of DIVS) {
    for (const as of loginsIn(d)) {
      const key = KEY(d, idOf('r', d, as));
      await seed(key, ARCHIVED(idOf('r', d, as)));
      const before = await row(key);
      const r = await readAs(as, key);
      const p = await save(as, key, restoredCopy(r.value, as), r.version);
      const after = await row(key);
      if (MAY(d, as)) {
        ok(`${NAME[d]}, ${as}: restored (200), its archive's name kept`, p.code === 200 && after.value.archived === false && after.value.archivedAt === ARCHIVE_A, show(p));
      } else if (noAccess(d, as)) {
        ok(`${NAME[d]}, ${as} (no access there): refused, still archived`, p.code === 403 && after.version === before.version && after.value.archived === true, show(p));
      } else {
        ok(`${NAME[d]}, ${as}: refused (403), still archived`,
          refusedHere(p, d, 'restore') && after.version === before.version && after.value.archived === true && !('restoredAt' in after.value), show(p));
      }
    }
  }
  {
    const key = KEY('kiewit', 'r-log');
    await seed(key, ARCHIVED('r-log'));
    const r = await readAs('kiewit.admin', key);
    logged = [];
    const p = await save('kiewit.admin', key, restoredCopy(r.value, 'kiewit.admin'), r.version);
    ok('Kiewit Pinetree admin\'s restore: 403, logged with the login and the key',
      refusedHere(p, 'kiewit', 'restore') && logged.some(l => /refused a restore of fct_kiewit_project_r-log/.test(l) && /kiewit\.admin/.test(l)), [show(p), logged]);
  }
}

// ── C: ordinary saves ───────────────────────────────────────────────────────
async function ordinarySaves() {
  section('C. Ordinary saves, the archive as stored: as before, at every level that saves a job');
  for (const d of DIVS) {
    for (const as of loginsIn(d)) {
      if (noAccess(d, as)) continue;
      const key = KEY(d, idOf('c', d, as));
      await seed(key, JOB(idOf('c', d, as)));
      const r = await readAs(as, key);
      const p = await save(as, key, Object.assign({}, r.value, { status: 'Complete' }), r.version);
      const after = await blob(key);
      ok(`${NAME[d]}, ${as}: a status change saved (200), not archived`, p.code === 200 && after.status === 'Complete' && after.archived !== true, show(p));
    }
  }
  // Field Type and Scope of Work, at level 2 (Turf and Paving carry Field Type).
  for (const d of ['turf', 'paving']) {
    const key = KEY(d, idOf('c-ft', d));
    await seed(key, JOB(idOf('c-ft', d)));
    const r = await readAs(`${d}.level2`, key);
    const p = await save(`${d}.level2`, key, Object.assign({}, r.value, { 'field-type': 'Soccer', 'scope-of-work': 'Sod and seed' }), r.version);
    const after = await blob(key);
    ok(`${NAME[d]} level 2: Field Type and Scope of Work saved`, p.code === 200 && after['field-type'] === 'Soccer' && after['scope-of-work'] === 'Sod and seed', show(p));
  }
  // A job restored earlier carries its old archive's name: its saves are edits.
  for (const d of DIVS) {
    const key = KEY(d, idOf('c-back', d));
    await seed(key, JOB(idOf('c-back', d), { archived: false, archivedAt: ARCHIVE_A, archivedBy: 'Pat Example', restoredAt: RESTORE_A, restoredBy: 'Pat Example' }));
    for (const as of [`${d}.level1`, `${d}.level2`, `${d}.admin`]) {
      const r = await readAs(as, key);
      const p = await save(as, key, Object.assign({}, r.value, { status: `Done by ${as}` }), r.version);
      const after = await blob(key);
      ok(`${NAME[d]}, ${as}: a save of a job restored before (its archive's name carried): saved, not archived`,
        p.code === 200 && after.status === `Done by ${as}` && after.archived === false && after.archivedAt === ARCHIVE_A, show(p));
    }
  }
  // A change saved into an archived job: over an archived record a whole save
  // lands only as its restore, whoever sends it (409 Archived, as before).
  {
    const key = KEY('turf', 'c-arcsave');
    await seed(key, ARCHIVED('c-arcsave'));
    const r = await readAs('turf.level2', key);
    const p = await save('turf.level2', key, Object.assign({}, r.value, { status: 'Complete' }), r.version);
    ok('Turf level 2, a change saved into an archived job: 409 Archived as before (not this refusal)', is409(p, /was archived/), show(p));
  }
}

// ── D: old tabs ─────────────────────────────────────────────────────────────
async function oldTabs() {
  section('D. A tab whose copy is from before an archive or a restore someone else made: 409 Archived as before, never 403');
  // Turf: archived by level 3 after the tab read it.
  for (const as of ['turf.sales', 'turf.level1', 'turf.level2', 'turf.level3', 'turf.admin', 'plat', 'mix.others']) {
    const key = KEY('turf', idOf('d1', as));
    await seed(key, JOB(idOf('d1', as)));
    const tab = await readAs(as, key);
    const l3 = await readAs('turf.level3', key);
    const a = await save('turf.level3', key, archivedCopy(l3.value, 'turf.level3'), l3.version);
    const p = await save(as, key, Object.assign({}, tab.value, { status: 'Complete' }), tab.version);
    const after = await blob(key);
    ok(`Turf, ${as}: its copy from before level 3's archive saved: 409 Archived, the job still archived`,
      a.code === 200 && is409(p, /was archived/) && after.archived === true && after.status === 'In Progress', [show(a), show(p)]);
  }
  // Turf: restored by admin after the tab read it archived.
  for (const as of ['turf.level1', 'turf.level2', 'turf.level3']) {
    const key = KEY('turf', idOf('d2', as));
    await seed(key, ARCHIVED(idOf('d2', as)));
    const tab = await readAs(as, key);
    const ad = await readAs('turf.admin', key);
    const r = await save('turf.admin', key, restoredCopy(ad.value, 'turf.admin'), ad.version);
    const p = await save(as, key, Object.assign({}, tab.value, { status: 'Complete' }), tab.version);
    const after = await blob(key);
    ok(`Turf, ${as}: its archived copy from before admin's restore saved: 409 Archived ("restored"), the job still restored`,
      r.code === 200 && is409(p, /restored from the archive since/) && after.archived === false && after.status === 'In Progress', [show(r), show(p)]);
    // …and that copy re-archived by its own name (a copy from before the restore): 409 too.
    const p2 = await save(as, key, Object.assign({}, tab.value), tab.version);
    ok(`Turf, ${as}: that archived copy sent again as it was read: 409 Archived, not this refusal`, is409(p2), show(p2));
  }
  // Paving, Kiewit, Mansio: a record archived there before this change (the
  // gap), or restored since by hand: a tab's copy from before either.
  for (const d of ['paving', 'kiewit', 'mansio']) {
    for (const as of [`${d}.level1`, `${d}.level2`, `${d}.level3`, `${d}.admin`, 'plat']) {
      const key = KEY(d, idOf('d3', d, as));
      await seed(key, JOB(idOf('d3', d, as)));
      const tab = await readAs(as, key);
      await seed(key, ARCHIVED(idOf('d3', d, as), { 'project-name': tab.value['project-name'], 'job-number': tab.value['job-number'] }));
      const p = await save(as, key, Object.assign({}, tab.value, { status: 'Complete' }), tab.version);
      ok(`${NAME[d]}, ${as}: its copy from before an archive made there: 409 Archived, still archived`,
        is409(p, /was archived/) && (await blob(key)).archived === true, show(p));
      await seed(key, JOB(idOf('d3', d, as), { 'project-name': tab.value['project-name'], 'job-number': tab.value['job-number'],
        archived: false, archivedAt: ARCHIVE_A, archivedBy: 'Pat Example', restoredAt: RESTORE_A, restoredBy: 'Pat Example' }));
      const p2 = await save(as, key, Object.assign({}, tab.value, { archived: true, archivedAt: ARCHIVE_A, archivedBy: 'Pat Example' }), tab.version);
      ok(`${NAME[d]}, ${as}: a copy from before that job's restore (archived under the old name): 409 Archived, not archived again`,
        is409(p2) && (await blob(key)).archived === false, show(p2));
    }
  }
  // A copy from before an older archive: the record archived again since under another name.
  {
    const key = KEY('turf', 'd4');
    await seed(key, JOB('d4', { archived: true, archivedAt: NEW_ARCHIVE, archivedBy: 'Pat Example', restoredAt: RESTORE_A }));
    const tabValue = JOB('d4', { archived: false, archivedAt: ARCHIVE_A, restoredAt: RESTORE_A });
    const v = (await row(key)).version;
    const p = await save('turf.level2', key, tabValue, v);
    ok('Turf level 2, a copy restored from an older archive over a record archived again since: 409 Archived, not this refusal', is409(p, /was archived/), show(p));
  }
}

// ── E: the other ways ───────────────────────────────────────────────────────
async function otherWays() {
  section('E. The other ways a job\'s archive could change');
  // A partial update naming the archive: 400 at every level.
  for (const [d, as] of [['turf', 'turf.level2'], ['turf', 'turf.admin'], ['paving', 'paving.admin'], ['mansio', 'mansio.level1']]) {
    const key = KEY(d, idOf('e-patch', d, as));
    await seed(key, JOB(idOf('e-patch', d, as)));
    const p = await call('PATCH', key, { as, body: { fields: { archived: true, archivedAt: NEW_ARCHIVE }, baseVersion: (await row(key)).version } });
    ok(`${NAME[d]}, ${as}: a partial update setting the archive: 400, not archived`, p.code === 400 && (await blob(key)).archived !== true, show(p));
  }
  // A save that names no version only makes a record: over one, a Conflict as before.
  {
    const key = KEY('paving', 'e-nobase');
    await seed(key, JOB('e-nobase'));
    const r = await readAs('paving.level1', key);
    const p = await call('PUT', key, { as: 'paving.level1', query: { versions: '1' }, body: { value: archivedCopy(r.value, 'paving.level1') } });
    ok('Paving level 1, an archived copy with no version over the record: 409 Conflict as before, not archived', p.code === 409 && p.body.error === 'Conflict' && (await blob(key)).archived !== true, show(p));
  }
  // A delete: level 3 and admin in the division, archived or not, as before.
  {
    const key = KEY('turf', 'e-del');
    await seed(key, ARCHIVED('e-del'));
    const v = (await row(key)).version;
    const l2 = await call('PUT', key, { as: 'turf.level2', body: { value: null, baseVersion: v } });
    ok('Turf level 2, a delete of an archived job: refused as before', l2.code === 403 && (await blob(key)).archived === true, show(l2));
    const l3 = await call('PUT', key, { as: 'turf.level3', body: { value: null, baseVersion: v } });
    ok('Turf level 3, Delete for Good of an archived job: deleted as before', l3.code === 200 && (await blob(key)) === null, show(l3));
    // …and a save over the deleted job, archived or restored: 409 Deleted, at any level.
    for (const as of ['turf.level3', 'turf.level2']) {
      const r = await save(as, key, ARCHIVED('e-del', { archived: false, restoredAt: NEW_RESTORE }), v);
      ok(`${as}: a restored copy saved over the deleted job: 409 Deleted (the deleted-job guard), not this refusal`,
        r.code === 409 && r.body.error === 'Deleted' && (await blob(key)) === null, show(r));
    }
    const pk = KEY('paving', 'e-del');
    await seed(pk, ARCHIVED('e-del'));
    const pd = await call('PUT', pk, { as: 'paving.admin', body: { value: null, baseVersion: (await row(pk)).version } });
    ok('Paving admin, a delete of a job left archived there: deleted (Delete Project is admin and level 3\'s, archived or not)', pd.code === 200 && (await blob(pk)) === null, show(pd));
    const pr = await save('paving.admin', pk, ARCHIVED('e-del', { archived: false, restoredAt: NEW_RESTORE }), (await row(pk)).version);
    ok('…and a restored copy saved over it: 409 Deleted, nothing brought back', pr.code === 409 && pr.body.error === 'Deleted' && (await blob(pk)) === null, show(pr));
  }
  // A page from before the current build: the reload line, at every level, as before.
  {
    const key = KEY('turf', 'e-old');
    await seed(key, JOB('e-old'));
    const r = await readAs('turf.level3', key);
    const p = await call('PUT', key, { as: 'turf.level3', rev: '4', query: { versions: '1' }, body: { value: archivedCopy(r.value, 'turf.level3'), baseVersion: r.version } });
    ok('Turf level 3 on a page from before the build: its archive refused with the reload line, as before', p.code === 409 && /out of date|Reload/i.test(JSON.stringify(p.body)) && (await blob(key)).archived !== true, show(p));
  }
  // Mathis's marked whole save: Turf level 3 and admin only.
  for (const [d, as, may] of [['turf', 'turf.level3', true], ['turf', 'turf.admin', true], ['turf', 'turf.level2', false], ['turf', 'mix.others', false],
    ['paving', 'paving.admin', false], ['kiewit', 'kiewit.admin', false], ['mansio', 'mansio.admin', false], ['paving', 'plat', false]]) {
    const key = KEY(d, idOf('e-m', d, as));
    await seed(key, JOB(idOf('e-m', d, as)));
    const s = await row(key);
    const p = await call('PUT', key, { as, mathis: true, query: { versions: '1' }, body: { value: archivedCopy(s.value, as), baseVersion: s.version } });
    ok(`Mathis's archive card's save, ${NAME[d]}, ${as}: ${may ? 'archived' : 'refused (403)'}`,
      may ? p.code === 200 && (await blob(key)).archived === true : p.code === 403 && (await blob(key)).archived !== true, show(p));
  }
  // The archive and restore cards' policy: Turf level 3 and admin, refused elsewhere.
  for (const d of DIVS) {
    for (const as of loginsIn(d)) {
      const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[as] } }, fakeRes());
      const authz = mctx.authzFrom(payload);
      const pol = JOBS.archivePolicy(authz, d);
      ok(`Mathis's archive and restore cards, ${NAME[d]}, ${as}: ${MAY(d, as) ? 'offered' : 'refused'}`, Boolean(pol.ok) === MAY(d, as), pol);
    }
  }
}

// ── F: Turf's job index ─────────────────────────────────────────────────────
async function turfIndex() {
  section('F. The job indexes: a save below level 3 keeps the lists as stored (the stamp moves); a merge of the lists below level 3 is refused; level 3 and admin as before');
  const live = 'f-live', gone = 'f-arc';
  await seed(KEY('turf', live), JOB(live));
  await seed(KEY('turf', gone), ARCHIVED(gone));
  const STORED = { ids: [live], archived: [gone], _ts: 1000 };
  const idx = () => blob(TURF_INDEX);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // The same index, its keys in any order (jsonb stores them in its own).
  const sameIndex = (a, b) => Boolean(a && b) && same(a.ids, b.ids) && same(a.archived || null, b.archived || null) && a._ts === b._ts;
  // Level 3: each job filed by its record whatever list the save names it under.
  for (const as of ['turf.level3', 'turf.admin', 'plat']) {
    await seed(TURF_INDEX, STORED);
    const p = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [gone], archived: [live], _ts: 2000 } } });
    const v = await idx();
    ok(`${as}: a live job named under archived and an archived one under the jobs: each filed by its record`,
      p.code === 200 && !p.body.listKept && same(v.ids, [live]) && same(v.archived, [gone]) && v._ts === 2000, [show(p), v]);
  }
  // Below level 3: the lists as stored, whatever it names where; the stamp moved, answered ok.
  for (const as of ['turf.level1', 'turf.level2', 'turf.sales', 'mix.others']) {
    await seed(TURF_INDEX, STORED);
    const p = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [gone], archived: [live], _ts: 2000 } } });
    const v = await idx();
    ok(`${as}: a live job named under archived and an archived one under the jobs: the lists as stored, the stamp moved`,
      p.code === 200 && p.body.listKept === true && same(v.ids, [live]) && same(v.archived, [gone]) && v._ts === 2000, [show(p), v]);
  }
  for (const as of ['turf.level1', 'turf.level2', 'turf.sales', 'mix.others']) {
    await seed(TURF_INDEX, STORED);
    failFiling = true;
    let p;
    try { p = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [], archived: [live, gone], _ts: 3000 } } }); }
    finally { failFiling = false; }
    const v = await idx();
    ok(`${as}: its save while the records cannot be read: the lists as stored, the stamp moved, answered ok`,
      p.code === 200 && p.body.listKept === true && same(v.ids, [live]) && same(v.archived, [gone]) && v._ts === 3000, [show(p), v]);
    await seed(TURF_INDEX, STORED);
    const p2 = await call('PUT', TURF_INDEX, { as, body: { value: { archived: [live, gone], _ts: 4000 } } });
    const v2 = await idx();
    ok(`${as}: a save with no list of jobs (ids): the lists as stored, the stamp moved, answered ok`,
      p2.code === 200 && p2.body.listKept === true && same(v2.ids, [live]) && same(v2.archived, [gone]) && v2._ts === 4000, [show(p2), v2]);
  }
  // A job left off both lists, and both lists empty (review A-R2): kept, and the job picker keeps it.
  const third = 'f-third';
  await seed(KEY('turf', third), JOB(third));
  const THREE = { ids: [live, third], archived: [gone], _ts: 1000 };
  for (const as of ['turf.level1', 'turf.level2', 'turf.sales']) {
    for (const [what, sent] of [['a live job left off both lists', { ids: [live], archived: [gone] }], ['both lists empty', { ids: [], archived: [] }]]) {
      await seed(TURF_INDEX, THREE);
      const p = await call('PUT', TURF_INDEX, { as, body: { value: Object.assign({ _ts: 4500 }, sent) } });
      const v = await idx();
      const pick = await picker('turf');
      ok(`${as}: ${what}: the lists as stored, the job still on the timesheet job picker`,
        p.code === 200 && p.body.listKept === true && same(v.ids, [live, third]) && same(v.archived, [gone]) && v._ts === 4500
          && Array.isArray(pick) && pick.includes(third) && pick.includes(live) && !pick.includes(gone), [show(p), v, pick]);
    }
  }
  // A job its scan of the records found that the stored lists have not, live: listed again (as an old page's save is).
  for (const as of ['turf.level1', 'turf.sales']) {
    await seed(TURF_INDEX, { ids: [live], archived: [gone], _ts: 1000 });
    const p = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [live, third, 'f-nothing'], archived: [gone], _ts: 4600 } } });
    const v = await idx();
    ok(`${as}: a live job the stored lists miss is listed again; a job with no record is not`,
      p.code === 200 && same(v.ids, [live, third]) && same(v.archived, [gone]) && v._ts === 4600, [show(p), v]);
  }
  // A job the stored lists have not, found by its page's scan of the records:
  // listed again where its record files it, so the page's next read does not
  // find it missing and save again (every open page reading the jobs again
  // after each save, for as long as they stay open).
  {
    const lost = 'f-lost-arc', lostLive = 'f-lost-live';
    await seed(KEY('turf', lost), ARCHIVED(lost));
    await seed(KEY('turf', lostLive), JOB(lostLive));
    for (const as of ['turf.level1', 'turf.level2']) {
      await seed(TURF_INDEX, { ids: [live], archived: [gone], _ts: 1000 });
      const p = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [live], archived: [gone, lost, lostLive], _ts: 4610 } } });
      const v = await idx();
      ok(`${as}: an archived job the stored lists miss is listed again under archived; a live one it names there, with the jobs`,
        p.code === 200 && same(v.ids, [live, lostLive]) && same(v.archived, [gone, lost]) && v._ts === 4610, [show(p), v]);
      const again = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [live, lostLive], archived: [gone, lost], _ts: 4620 } } });
      const v2 = await idx();
      ok(`${as}:   its next save lists nothing twice`, again.code === 200 && same(v2.ids, [live, lostLive]) && same(v2.archived, [gone, lost]), [show(again), v2]);
      await seed(TURF_INDEX, { ids: [live], archived: [gone], _ts: 1000 });
      const p3 = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [live, lost], archived: [gone], _ts: 4630 } } });
      const v3 = await idx();
      ok(`${as}: an archived job the stored lists miss, named with the jobs: listed again under archived, not with the jobs`,
        p3.code === 200 && same(v3.ids, [live]) && same((v3.archived || []).slice().sort(), [gone, lost].sort()), [show(p3), v3]);
    }
    // Paving keeps no list of archived jobs: a record archived there (the old gap) that the stored list misses is listed with the jobs, as its page's save stored it before.
    const pa = 'pv-live', pz = 'pv-arc';
    await seed(KEY('paving', pa), JOB(pa));
    await seed(KEY('paving', pz), ARCHIVED(pz));
    await seed('fct_paving_projects_index', { ids: [pa], _ts: 1000 });
    const pp = await call('PUT', 'fct_paving_projects_index', { as: 'paving.level1', body: { value: { ids: [pa, pz], _ts: 4640 } } });
    const pv = await blob('fct_paving_projects_index');
    ok('Paving: paving.level1: a job its scan lists that the stored list misses (archived by the old gap): listed again with the jobs',
      pp.code === 200 && same(pv.ids, [pa, pz]) && !pv.archived && pv._ts === 4640, [show(pp), pv]);
  }
  // A job of the old single list with no record of its own yet: its page's scan
  // puts it back on its list at every read (tracker.html loadProjects, pass 1),
  // so it is listed again; an id on no list, and a deleted job, are not.
  for (const [d, as] of [['turf', 'turf.sales'], ['turf', 'turf.level1'], ['paving', 'paving.sales'], ['kiewit', 'kiewit.level2']]) {
    const IX = `${PFX[d]}projects_index`, OLD = `${PFX[d]}projects`;
    const a = `${d}-ol-live`, legacy = `${d}-ol-legacy`, dead = `${d}-ol-dead`;
    await seed(KEY(d, a), JOB(a));
    await seed(KEY(d, dead), null);
    await q('DELETE FROM app_data WHERE key = $1', [S(KEY(d, legacy))]);
    await seed(OLD, [{ id: legacy, 'project-name': 'Cedar Hollow Lot', dailyRows: [] }, { id: dead, 'project-name': 'Gone Field', dailyRows: [] }]);
    await seed(IX, d === 'turf' ? { ids: [a], archived: [], _ts: 1000 } : { ids: [a], _ts: 1000 });
    const p = await call('PUT', IX, { as, body: { value: Object.assign({ ids: [a, legacy, dead, `${d}-ol-made-up`], _ts: 4650 }, d === 'turf' ? { archived: [] } : {}) } });
    const v = await blob(IX);
    ok(`${NAME[d]}: ${as}: a job of the old single list with no record listed again; a deleted one and a made-up id not`,
      p.code === 200 && p.body.listKept === true && same(v.ids, [a, legacy]) && v._ts === 4650, [show(p), v]);
    await q('DELETE FROM app_data WHERE key = $1', [S(OLD)]);
  }
  // No index stored at all: its save makes one, as before (filed by the records).
  {
    await q('DELETE FROM app_data WHERE key = $1', [S(TURF_INDEX)]);
    const p = await call('PUT', TURF_INDEX, { as: 'turf.level1', body: { value: { ids: [live, gone], archived: [], _ts: 4700 } } });
    const v = await idx();
    ok('turf.level1: no index stored: its save makes one, each job filed by its record',
      p.code === 200 && !p.body.listKept && v && same(v.ids, [live]) && same(v.archived, [gone]) && v._ts === 4700, [show(p), v]);
    // An index in the older shape (a bare list of ids): made over as before.
    await seed(TURF_INDEX, [live]);
    const p2 = await call('PUT', TURF_INDEX, { as: 'turf.level2', body: { value: { ids: [live, gone], archived: [], _ts: 4800 } } });
    const v2 = await idx();
    ok('turf.level2: an index in the older shape (a bare list): its save makes it over, each job filed by its record',
      p2.code === 200 && !p2.body.listKept && v2 && same(v2.ids, [live]) && same(v2.archived, [gone]) && v2._ts === 4800, [show(p2), v2]);
  }
  // Level 3 and admin: as before (stored as the page sent it where it cannot be filed).
  for (const as of ['turf.level3', 'plat']) {
    await seed(TURF_INDEX, STORED);
    failFiling = true;
    let p;
    try { p = await call('PUT', TURF_INDEX, { as, body: { value: { ids: [live, 'f-new'], archived: [gone], _ts: 5000 } } }); }
    finally { failFiling = false; }
    const v = await idx();
    ok(`${as}: its save while the records cannot be read: stored as sent, as before`, p.code === 200 && !p.body.listKept && same(v.ids, [live, 'f-new']) && v._ts === 5000, [show(p), v]);
  }
  // Paving, Kiewit Pinetree and Kiewit Mansio: below level 3 the lists as stored; level 3 and admin as sent, as before.
  for (const d of ['paving', 'kiewit', 'mansio']) {
    const IX = `${PFX[d]}projects_index`;
    const a = `${d}-x1`, b = `${d}-x2`;
    await seed(KEY(d, a), JOB(a));
    await seed(KEY(d, b), JOB(b));
    const below = ['level1', 'level2'].concat(d === 'paving' ? ['sales'] : []).map(t => `${d}.${t}`).concat(['mix.turf3']);
    for (const as of below) {
      await seed(IX, { ids: [a, b], _ts: 1000 });
      const p = await call('PUT', IX, { as, body: { value: { ids: [a], archived: [b], _ts: 6000 } } });
      const v = await blob(IX);
      ok(`${NAME[d]}: ${as}: a job put under archived and off the jobs: the lists as stored, the stamp moved`,
        p.code === 200 && p.body.listKept === true && same(v.ids, [a, b]) && !v.archived && v._ts === 6000, [show(p), v]);
    }
    for (const as of [`${d}.level3`, `${d}.admin`, 'mix.others']) {
      await seed(IX, { ids: [a, b], _ts: 1000 });
      const p = await call('PUT', IX, { as, body: { value: { ids: [a, b, `${d}-new`], _ts: 6100 } } });
      const v = await blob(IX);
      ok(`${NAME[d]}: ${as}: its save stored as sent, as before`, p.code === 200 && !p.body.listKept && same(v.ids, [a, b, `${d}-new`]) && v._ts === 6100, [show(p), v]);
    }
  }
  // A partial update of a job index naming its lists (review A-R1): refused below
  // level 3, the index as it was, the attempt logged; level 3 and admin as before.
  const merges = [
    ['turf.level1', TURF_INDEX], ['turf.level2', TURF_INDEX], ['turf.sales', TURF_INDEX], ['mix.others', TURF_INDEX],
    ['paving.level1', 'fct_paving_projects_index'], ['paving.sales', 'fct_paving_projects_index'],
    ['kiewit.level2', 'fct_kiewit_projects_index'], ['mansio.level1', 'fct_mansio_projects_index'], ['mix.turf3', 'fct_paving_projects_index'],
  ];
  for (const [as, IX] of merges) {
    const was = IX === TURF_INDEX ? THREE : { ids: ['m-1', 'm-2'], _ts: 1000 };
    for (const fields of [{ ids: IX === TURF_INDEX ? [live] : ['m-1'], archived: IX === TURF_INDEX ? [gone, third] : ['m-2'] }, { ids: [] }, { archived: ['m-1'] }]) {
      await seed(IX, was);
      logged = [];
      const p = await call('PATCH', IX, { as, body: { fields } });
      const v = await blob(IX);
      ok(`${as}: a partial update of ${IX} naming ${Object.keys(fields).join(' and ')}: refused (403), the index as it was, logged`,
        p.code === 403 && p.body && p.body.error === 'Refused' && /level 3 and admin only/.test(p.body.detail || '') && sameIndex(v, was)
          && logged.some(l => l.includes('refused a merge of the job lists') && l.includes(IX) && l.includes(as)), [show(p), v, logged]);
      // The job the merge would have put under archived, still on the timesheet job picker.
      if (IX === TURF_INDEX && fields.archived && fields.archived.includes(third)) {
        const pick = await picker('turf');
        ok(`${as}: after its merge, the timesheet job picker still lists every live job`, Array.isArray(pick) && pick.includes(third) && pick.includes(live), pick);
      }
    }
  }
  // A merge naming neither list: as before, at any level.
  {
    await seed(TURF_INDEX, THREE);
    const p = await call('PATCH', TURF_INDEX, { as: 'turf.level1', body: { fields: { _ts: 7000 } } });
    const v = await idx();
    ok('turf.level1: a partial update of the index\'s stamp alone: merged as before', p.code === 200 && same(v.ids, [live, third]) && v._ts === 7000, [show(p), v]);
  }
  for (const [as, IX] of [['turf.level3', TURF_INDEX], ['plat', TURF_INDEX], ['paving.level3', 'fct_paving_projects_index'], ['mansio.admin', 'fct_mansio_projects_index']]) {
    const was = IX === TURF_INDEX ? THREE : { ids: ['m-1', 'm-2'], _ts: 1000 };
    await seed(IX, was);
    const p = await call('PATCH', IX, { as, body: { fields: { ids: IX === TURF_INDEX ? [live, third, 'm-3'] : ['m-1', 'm-2', 'm-3'] } } });
    const v = await blob(IX);
    ok(`${as}: a partial update of ${IX}'s jobs: merged as before`, p.code === 200 && v.ids.includes('m-3'), [show(p), v]);
  }
}

(async () => {
  try {
    await setUp();
    await archiveByLevel();
    await restoreByLevel();
    await ordinarySaves();
    await oldTabs();
    await otherWays();
    await turfIndex();
  } catch (err) {
    failed++;
    console.log('  \u2717 the run stopped: ' + (err && err.stack || err));
  } finally {
    try { await cleanUp(); } catch { /* left for the next run's setUp */ }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
