#!/usr/bin/env node
'use strict';
/**
 * GET /api/company/hidden-archived-jobs over a real Postgres, signed in from
 * real users rows: the Paving, Kiewit Pinetree and Kiewit Mansio jobs whose
 * record is marked archived, which no page there can show or restore.
 *
 * Run: PG_TEST_URL=postgres://user:pass@localhost/some_test node scripts/test-hidden-archived-jobs-sql.js
 *
 * Until 26 December a hand-made save could mark a job archived in any
 * division; only Turf keeps an archive. This seeds such jobs beside what must
 * not be taken for them — a live job, a deleted one (JSON null), `"true"` as
 * a string, an archived Turf job, another company's archived job, a company
 * whose code holds `_` beside one that code would match as a LIKE pattern —
 * and checks:
 *   - it lists exactly the caller's company's archived jobs, with the window
 *     the backups give (from the company's last run at which the job was not
 *     archived), the Daily Tracking counts, and the ids an index lists
 *     archived — never another company's job behind an id it shares, never
 *     a value that cannot be a job id;
 *   - only a company admin (or a platform admin) gets an answer, and only for
 *     the divisions they can open; everyone else 403 with no job in the body;
 *     who is a company admin follows the Users tab: Turf admin, an admin with
 *     no Turf role, or a platform admin;
 *   - anything but GET is 405 and changes nothing;
 *   - it cannot write, four ways: the same answers on read-only sessions; a
 *     recording of every statement (SELECT or WITH only); a digest of the
 *     tables before and after; and a copy of the handler with one INSERT
 *     added, which the first two catch;
 *   - a database that fails answers 500 "could not be run", never ok — when
 *     every statement fails, and when only one of the two does.
 * Invented names only. Only this test's companies' rows are written, and they
 * are taken off again.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET   = 'hidden-archived-sql-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';

let passed = 0, failed = 0;
const ok = (label, cond, detail) => {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : '')); }
};

const pool   = new Pool({ connectionString: URL_, max: 4 });
// Every session read-only: a statement that writes fails.
const roPool = new Pool({ connectionString: URL_, max: 2, options: '-c default_transaction_read_only=on' });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

// The Neon driver, played by pg. `mode` decides how each statement runs:
//   'rw'     on an ordinary session;
//   'ro'     on a read-only session;
//   'record' recorded, then on a read-only session;
//   'fail'   the check's own statements throw (the sign-in's read still runs);
//   'fail1'  only the check's first statement (the jobs, read with the backups);
//   'fail2'  only its second (the ids in the indexes' archived lists).
// On Neon each statement is its own request, so one can fail alone.
let mode = 'rw';
let recorded = [];
const toText = (strings, values) => {
  if (typeof strings === 'string') return { text: strings, values: values[0] || [] };
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return { text, values };
};
const shim = (strings, ...vals) => {
  const { text, values } = toText(strings, vals);
  if (mode === 'record') recorded.push(text);
  if (mode === 'fail' && /\bapp_data\b/.test(text)) return Promise.reject(new Error('connection lost'));
  if (mode === 'fail1' && /app_data_snapshots/.test(text)) return Promise.reject(new Error('statement timeout'));
  if (mode === 'fail2' && /jsonb_array_elements/.test(text)) return Promise.reject(new Error('statement timeout'));
  return (mode === 'rw' ? pool : roPool).query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => shim };
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');

const FILE = path.join(ROOT, 'api/company/hidden-archived-jobs.js');
const SRC  = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '';
// A copy of the handler from changed source, as if it were the file itself.
function handlerFrom(src, tag) {
  const m = new Module(FILE.replace(/\.js$/, `.${tag}.js`), module);
  m.filename = m.id;
  m.paths = Module._nodeModulePaths(path.dirname(FILE));
  m._compile(src, m.filename);
  return m.exports;
}

const A = 'CO_A';   // holds `_`, which a LIKE pattern reads as any one character
const B = 'COXA';   // so 'CO_A:%' would match this company's keys too
const ALL = ['turf', 'paving', 'kiewit', 'mansio', 'timesheet'];
const PFX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const KEY = (co, d, id) => `${co}:${PFX[d]}project_${id}`;
const IDX = (co, d) => `${co}:${PFX[d]}projects_index`;
const JOB = (id, n, extra) => Object.assign({ id, 'project-name': `Sample Field Job ${n}`, 'job-number': `SF-${n}`, status: 'In Progress' }, extra || {});

// users.role as the Users tab stores it for a role map (api/company/users.js
// deriveLegacyRole, lifted from its source so the seed follows the real rule).
const USERS_SRC = fs.readFileSync(path.join(ROOT, 'api/company/users.js'), 'utf8');
const storedRole = new Function(`${(/function deriveLegacyRole\(divisionRoles\) \{[\s\S]*?\n\}/.exec(USERS_SRC) || [''])[0]}; return deriveLegacyRole;`)();
const STORED = roles => storedRole(roles);

// Who signs in. [username, company, users.role, division_roles, platform admin]
// A company admin, by the Users tab's rule as the server reads an account
// (api/lib/auth.js accessFromRow: the Turf role when there is one, else
// users.role): Turf admin, or an admin with no Turf role, or a platform admin.
const PEOPLE = [
  ['a.admin',     A, 'admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', timesheet: 'level2' }, false],
  ['a.nomansio',  A, 'admin', { turf: 'admin', paving: 'admin', kiewit: 'admin' }, false],
  ['a.pavingonly', A, 'admin', { paving: 'admin' }, false],
  ['a.turfonly',  A, 'admin', { turf: 'admin' }, false],
  ['a.plat',      A, 'level1', null, true],
  // An admin of Kiewit with no Turf access, as the Users tab stores it: a
  // company admin by that rule, for Kiewit alone.
  ['a.kwadmin',   A, STORED({ turf: 'no_access', kiewit: 'admin' }), { turf: 'no_access', kiewit: 'admin' }, false],
  // A division admin whose Turf role is below admin is not a company admin:
  // as the Users tab stores it, and with users.role set to admin by hand
  // (the Turf role still decides).
  ['a.divadmin',  A, STORED({ turf: 'level3', paving: 'admin', kiewit: 'admin', mansio: 'admin' }), { turf: 'level3', paving: 'admin', kiewit: 'admin', mansio: 'admin' }, false],
  ['a.divadmin.byhand', A, 'admin', { turf: 'level3', paving: 'admin', kiewit: 'admin', mansio: 'admin' }, false],
  // A state the Users tab never stores (it stores admin for this map):
  // users.role level 3 set by hand. With no Turf role, users.role decides.
  ['a.handset',   A, 'level3', { paving: 'admin', kiewit: 'admin', mansio: 'admin' }, false],
  ['a.full',      A, 'level3', { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' }, false],
  ['x.admin',     B, 'admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' }, false],
];
for (const d of ['paving', 'kiewit', 'mansio']) {
  // users.role holds no 'sales'; the division's role does.
  for (const lvl of ['sales', 'level1', 'level2', 'level3']) PEOPLE.push([`a.${d}.${lvl}`, A, lvl === 'sales' ? 'level1' : lvl, { [d]: lvl }, false]);
}
const LOWER = PEOPLE.map(p => p[0]).filter(u => /^a\.(divadmin|handset|full|paving\.|kiewit\.|mansio\.)/.test(u));
const TOK = {};

async function cleanUp() {
  for (const co of [A, B]) {
    await q('DELETE FROM app_data WHERE split_part(key, \':\', 1) = $1', [co]);
    await q('DELETE FROM app_data_snapshots WHERE company_code = $1', [co]);
    await q('DELETE FROM list_counts WHERE company_code = $1', [co]);
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q('DELETE FROM record_tombstones WHERE company_code = $1', [co]);
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}

const put = (key, value, at) => q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3)',
  [key, JSON.stringify(value), at || '2026-12-22T08:00:00Z']);
const copy = (co, key, value, at) => q(`INSERT INTO app_data_snapshots (key, taken_at, company_code, value, value_hash, source_updated_at)
  VALUES ($1, $2, $3, $4::jsonb, md5($4::jsonb::text), $2)`, [key, at, co, JSON.stringify(value)]);
// A backup run that copied nothing of this company still records its counts.
const run = (co, at) => q('INSERT INTO list_counts (company_code, taken_at, measure, n) VALUES ($1, $2, $3, 1)', [co, at, 'fct_lists.employees']);
const entry = (co, d, proj, rowId, date) => q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, rate, labor_hours)
  VALUES ($1, $2, $3, $4, $5, 'Test Foreman One', 30, 8)`, [rowId, proj, co, d, date]);

const SAVED = { hp1: '2026-12-21T15:00:00.000Z', hk1: '2026-12-15T12:00:00.000Z', hk2: '2026-12-23T08:00:00.000Z', hm1: '2026-12-06T08:00:00.000Z' };
async function seed() {
  await cleanUp();
  for (const co of [A, B]) {
    await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [co, `Sample Company ${co}`, ALL]);
  }
  for (const [u, co, role, roles, plat] of PEOPLE) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [u, co, role, roles ? JSON.stringify(roles) : null, plat]))[0].id;
    TOK[u] = jwt.sign({ userId: id, username: u, companyCode: co, role, divisionRoles: roles || undefined, isPlatformAdmin: plat }, process.env.JWT_SECRET);
  }

  // Company A. An archived Paving job with what its sender wrote, nightly
  // copies either side of the archive, and Daily Tracking entries.
  const hp1 = JOB('hp1', 'A', { archived: true, archivedAt: '2026-12-20T15:00:00.000Z', archivedBy: 'Test Foreman One' });
  await put(KEY(A, 'paving', 'hp1'), hp1, SAVED.hp1);
  await copy(A, KEY(A, 'paving', 'hp1'), JOB('hp1', 'A'), '2026-12-10T09:45:00Z');
  await copy(A, KEY(A, 'paving', 'hp1'), JOB('hp1', 'A', { status: 'Complete' }), '2026-12-19T09:45:00Z');
  await copy(A, KEY(A, 'paving', 'hp1'), hp1, '2026-12-21T09:45:00Z');
  // The Dec 20 run found the job unchanged, so copied nothing of it; it
  // recorded A's counts. B's later run that night is not A's.
  await run(A, '2026-12-20T09:45:00Z');
  await run(B, '2026-12-20T21:00:00Z');
  await copy(B, KEY(B, 'paving', 'other1'), JOB('other1', 'Y'), '2026-12-20T22:00:00Z');
  await entry(A, 'paving', 'hp1', 'hp1-r1', '2026-06-10');
  await entry(A, 'paving', 'hp1', 'hp1-r2', '2026-06-02');
  await entry(A, 'paving', 'hp1', 'hp1-r3', '2026-06-20');
  // Not its entries: another division's and another company's, on the same id.
  await entry(A, 'turf', 'hp1', 'hp1-turf', '2026-05-01');
  await entry(B, 'paving', 'hp1', 'hp1-other', '2026-05-02');
  // An archived Kiewit job with nothing else: no name of who or when, no
  // copies, no entries, not on its index.
  await put(KEY(A, 'kiewit', 'hk1'), JOB('hk1', 'K', { archived: true }), SAVED.hk1);
  // An archived Kiewit job archived after the last run: its only copy is not
  // archived. The company's later runs found it unchanged; the latest of
  // them (a copy of another of A's records, Dec 22) is where its window
  // starts.
  await put(KEY(A, 'kiewit', 'hk2'), JOB('hk2', 'K2', { archived: true }), SAVED.hk2);
  await copy(A, KEY(A, 'kiewit', 'hk2'), JOB('hk2', 'K2'), '2026-12-18T09:45:00Z');
  await run(A, '2026-12-21T09:45:00Z');
  // An archived Mansio job that says it was restored once before; its only
  // copy already archived.
  const hm1 = JOB('hm1', 'M', { archived: true, archivedAt: '2026-12-05T10:00:00.000Z', archivedBy: '', restoredAt: '2026-11-02T10:00:00.000Z' });
  await put(KEY(A, 'mansio', 'hm1'), hm1, SAVED.hm1);
  await copy(A, KEY(A, 'mansio', 'hm1'), hm1, '2026-12-06T09:45:00Z');
  // A run before that copy says nothing of the job: no copy had it not
  // archived, so its earlier state is not known.
  await run(A, '2026-12-05T09:45:00Z');
  await entry(A, 'mansio', 'hm1', 'hm1-r1', '2026-07-04');
  // Not hidden: a live job, a deleted one, a string "true", Turf's archive,
  // a key that only looks like a job's.
  await put(KEY(A, 'paving', 'live1'), JOB('live1', 'B', { archived: false }));
  await copy(A, KEY(A, 'paving', 'live1'), JOB('live1', 'B', { archived: false }), '2026-12-22T09:45:00Z');
  await put(KEY(A, 'paving', 'del1'), null);
  await copy(A, KEY(A, 'paving', 'del1'), JOB('del1', 'D', { archived: true }), '2026-12-01T09:45:00Z');
  await put(KEY(A, 'paving', 'str1'), JOB('str1', 'S', { archived: 'true' }));
  await put(KEY(A, 'turf', 'turf1'), JOB('turf1', 'T', { archived: true }));
  await put(`${A}:fct_paving_project_odd1:x`, JOB('odd1', 'O', { archived: true }));
  await put(`${A}:fct_dust_project_dust1`, JOB('dust1', 'U', { archived: true }));
  // The indexes. Paving's lists live1 and hp1 as archived, which only a
  // hand-made index save could have done — and B's job id hx1, which A has
  // no record of; a number; and values that cannot be job ids, as a Paving
  // level 3 can store them today.
  await put(IDX(A, 'paving'), { ids: ['hp1', 'live1', 'str1'], _ts: 1,
    archived: ['live1', 'hp1', 'hx1', 7, '"><img src=x onerror="window.__hit=9">', '<svg onload=alert(1)>', 'two words', '', null, { id: 'obj' }] });
  await put(IDX(A, 'kiewit'), { ids: [], _ts: 1 });
  await put(IDX(A, 'mansio'), { ids: ['hm1'], _ts: 1 });

  // Company B: its own archived Paving job, and an index naming one that
  // does not exist.
  await put(KEY(B, 'paving', 'hx1'), JOB('hx1', 'X', { archived: true, archivedBy: 'Test Driver One' }));
  await put(IDX(B, 'paving'), { ids: ['hx1'], archived: ['zz9'], _ts: 1 });
}

function fakeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    end() { return this; },
  };
}
const quietly = async fn => {
  const e = console.error, w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
};
async function call(handler, as, method = 'GET', token) {
  const res = fakeRes();
  const headers = {};
  if (token !== undefined) headers.authorization = token;
  else if (as) headers.authorization = 'Bearer ' + TOK[as];
  await quietly(() => handler({ method, headers, query: {}, body: {} }, res));
  return { code: res.statusCode, body: res.body, headers: res.headers };
}
const strip = b => (b && typeof b === 'object' ? Object.assign({}, b, { checkedAt: undefined }) : b);
const same = (x, y) => JSON.stringify(strip(x)) === JSON.stringify(strip(y));

async function digest() {
  const rows = await q(`SELECT
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM app_data t) AS app_data,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM app_data_snapshots t) AS snapshots,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM daily_tracking t) AS daily,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM record_tombstones t) AS tombstones,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM list_counts t) AS counts`);
  return JSON.stringify(rows[0]);
}

const SECRET_WORDS = ['hp1', 'hk1', 'hk2', 'hm1', 'live1', 'hx1', 'zz9', 'Sample Field Job', 'SF-', 'Test Foreman One', 'Test Driver One'];
const leaks = body => SECRET_WORDS.filter(w => JSON.stringify(body || {}).includes(w));

const FORBIDDEN = /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|COPY|LOCK|GRANT|REVOKE|VACUUM|CALL|DO)\b|nextval|setval|set_config|pg_advisory/i;
const writeLike = list => list.filter(t => !/^\s*(SELECT|WITH)\b/i.test(t) || FORBIDDEN.test(t.replace(/'[^']*'/g, "''")));

(async () => {
  console.log('The route');
  ok('api/company/hidden-archived-jobs.js exists', Boolean(SRC), FILE);
  if (!SRC) {
    await pool.end(); await roPool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  }
  const handler = require(FILE);
  ok('  its backup window is the nightly backup’s', handler._test.BACKUP_DAYS === require(path.join(ROOT, 'api/lib/data-backup.js')).RETAIN_DAYS,
    handler._test.BACKUP_DAYS);

  await seed();
  const before = await digest();
  const answers = [];   // [label, as, method, answer] for the read-only rerun
  const ask = async (label, as, method, token) => {
    const r = await call(handler, as, method, token);
    answers.push([label, as, method, token, r]);
    return r;
  };

  try {
    console.log('\nWhat it lists, for a company admin of A');
    const r = await ask('a.admin', 'a.admin');
    const b = r.body || {};
    ok('200 ok, with when it checked and how far the backups go', r.code === 200 && b.ok === true
      && Math.abs(Date.parse(b.checkedAt) - Date.now()) < 60000 && b.backupDays === 30, { code: r.code, b });
    ok('  not kept by the browser', /no-store/.test(r.headers['cache-control'] || ''), r.headers);
    const divs = b.divisions || [];
    ok('  Paving, Kiewit Pinetree and Kiewit Mansio, in that order', JSON.stringify(divs.map(d => [d.division, d.label]))
      === JSON.stringify([['paving', 'Paving'], ['kiewit', 'Kiewit Pinetree'], ['mansio', 'Kiewit Mansio']]), divs.map(d => d.label));
    const D = Object.fromEntries(divs.map(d => [d.division, d]));
    const allIds = divs.flatMap(d => (d.jobs || []).map(j => j.id));
    ok('  exactly the four archived jobs, newest save first in each division', JSON.stringify(allIds) === JSON.stringify(['hp1', 'hk2', 'hk1', 'hm1']), allIds);
    const hp = ((D.paving || {}).jobs || [])[0] || {};
    ok('the Paving job as stored: name, number, status, what its sender wrote', hp.name === 'Sample Field Job A' && hp.jobNumber === 'SF-A'
      && hp.status === 'In Progress' && hp.archivedAt === '2026-12-20T15:00:00.000Z' && hp.archivedBy === 'Test Foreman One' && hp.restoredAt === null, hp);
    ok('  last saved when its record was', hp.lastSavedAt === SAVED.hp1, hp.lastSavedAt);
    ok('  archived between the runs of Dec 20 and Dec 21: the Dec 20 run copied nothing of it (not its last copy, Dec 19; not B’s later run)',
      hp.backupNotArchivedAt === '2026-12-20T09:45:00.000Z' && hp.backupArchivedAt === '2026-12-21T09:45:00.000Z', hp);
    ok('  its 3 Daily Tracking entries, first and last day (not another division’s or company’s)',
      hp.entries === 3 && hp.firstEntry === '2026-06-02' && hp.lastEntry === '2026-06-20', hp);
    ok('  on its job index', hp.onIndex === true, hp.onIndex);
    const hk = ((D.kiewit || {}).jobs || []).find(j => j.id === 'hk1') || {};
    ok('the bare Kiewit job: nothing written, no copies, no entries, off its index', hk.id === 'hk1' && hk.archivedAt === null
      && hk.archivedBy === null && hk.backupNotArchivedAt === null && hk.backupArchivedAt === null && hk.entries === 0
      && hk.firstEntry === null && hk.lastEntry === null && hk.onIndex === false && hk.lastSavedAt === SAVED.hk1, hk);
    const hk2 = ((D.kiewit || {}).jobs || []).find(j => j.id === 'hk2') || {};
    ok('the Kiewit job archived after the last run: after the company’s latest run (Dec 22), not its own last copy (Dec 18)',
      hk2.backupNotArchivedAt === '2026-12-22T09:45:00.000Z' && hk2.backupArchivedAt === null && hk2.lastSavedAt === SAVED.hk2, hk2);
    const hm = ((D.mansio || {}).jobs || [])[0] || {};
    ok('the Mansio job: its older restore as written, archived before its only copy, 1 entry', hm.id === 'hm1'
      && hm.restoredAt === '2026-11-02T10:00:00.000Z' && hm.archivedAt === '2026-12-05T10:00:00.000Z' && hm.archivedBy === ''
      && hm.backupNotArchivedAt === null && hm.backupArchivedAt === '2026-12-06T09:45:00.000Z'
      && hm.entries === 1 && hm.firstEntry === '2026-07-04' && hm.onIndex === true, hm);
    ok('the ids Paving’s index lists as archived, once each (hp1, listed above, is not repeated); B’s id read as A’s, which has none; the number as text',
      JSON.stringify((D.paving || {}).indexOnly) === JSON.stringify([
        { id: '7', name: '', jobNumber: '', status: '', record: null, onIndex: false },
        { id: 'hx1', name: '', jobNumber: '', status: '', record: null, onIndex: false },
        { id: 'live1', name: 'Sample Field Job B', jobNumber: 'SF-B', status: 'In Progress', record: 'object', onIndex: true }])
      && !((D.kiewit || {}).indexOnly || []).length && !((D.mansio || {}).indexOnly || []).length, (D.paving || {}).indexOnly);
    const text = JSON.stringify(b);
    ok('not listed: the live job, the deleted one, "true" as a string, Turf’s archive, a key that only looks like a job’s, Dust',
      !/"id":"(live1|del1|str1|turf1|odd1|dust1)"/.test(text.replace(/"indexOnly":\[[^\]]*\]/g, '')), text);
    ok('  nothing that cannot be a job id: no markup, no words, no blanks, no objects', !/img|svg|onerror|onload|two words|"id":""|"obj"/.test(text), text);
    ok('never company B’s job, though "CO_A" read as a LIKE pattern matches COXA, and A’s index names its id',
      !/Sample Field Job X|SF-X|Test Driver One|other1|zz9/.test(text) && !(((D.paving || {}).jobs) || []).some(j => j.id === 'hx1'), text);

    console.log('\nCompany B’s own admin');
    const x = await ask('x.admin', 'x.admin');
    const xp = ((x.body && x.body.divisions) || []).find(d => d.division === 'paving') || {};
    ok('sees only its job', x.code === 200 && JSON.stringify(((x.body && x.body.divisions) || []).flatMap(d => (d.jobs || []).map(j => j.id))) === '["hx1"]'
      && (xp.jobs || [])[0].archivedBy === 'Test Driver One', x.body);
    ok('  and the id its index names that no record has', JSON.stringify(xp.indexOnly) === JSON.stringify([{ id: 'zz9', name: '', jobNumber: '', status: '', record: null, onIndex: false }]), xp.indexOnly);
    ok('  nothing of A’s', !/hp1|hk1|hk2|hm1|live1|Sample Field Job (A|B|K|K2|M)"/.test(JSON.stringify(x.body)), x.body);

    console.log('\nWho gets an answer');
    const plat = await ask('a.plat', 'a.plat');
    ok('a platform admin: all three divisions, the same jobs', plat.code === 200 && same(plat.body, b), plat.body);
    const nm = await ask('a.nomansio', 'a.nomansio');
    ok('a company admin without Mansio: no Mansio section', nm.code === 200
      && JSON.stringify(nm.body.divisions.map(d => d.division)) === '["paving","kiewit"]' && !JSON.stringify(nm.body).includes('hm1'), nm.body);
    const po = await ask('a.pavingonly', 'a.pavingonly');
    ok('a company admin of Paving alone: Paving only', po.code === 200 && JSON.stringify(po.body.divisions.map(d => d.division)) === '["paving"]', po.body);
    const kw = await ask('a.kwadmin', 'a.kwadmin');
    ok('a Kiewit admin with no Turf access, as the Users tab stores it (users.role ' + STORED({ turf: 'no_access', kiewit: 'admin' }) + '): a company admin by that rule, Kiewit only',
      kw.code === 200 && JSON.stringify((kw.body.divisions || []).map(d => d.division)) === '["kiewit"]'
      && JSON.stringify(kw.body.divisions[0].jobs.map(j => j.id)) === '["hk2","hk1"]' && !/hp1|hm1|live1/.test(JSON.stringify(kw.body)), kw.body);
    ok('  (the seeds are as the Users tab stores them: a.divadmin as level3; a.handset is not)', STORED({ turf: 'level3', paving: 'admin' }) === 'level3'
      && STORED({ paving: 'admin', kiewit: 'admin', mansio: 'admin' }) === 'admin');
    const to = await ask('a.turfonly', 'a.turfonly');
    ok('a company admin of Turf alone: an answer with no divisions, not an error', to.code === 200 && to.body.ok === true
      && Array.isArray(to.body.divisions) && to.body.divisions.length === 0, to.body);
    for (const u of LOWER) {
      const l = await ask(u, u);
      ok(`${u}: 403, no job in the answer`, l.code === 403 && l.body && l.body.ok === false && l.body.error === 'Company admin access required'
        && !leaks(l.body).length && /no-store/.test(l.headers['cache-control'] || ''), { code: l.code, body: l.body, leaks: leaks(l.body) });
    }
    const none = await ask('no token', null, 'GET', '');
    ok('no token: 401, nothing else', none.code === 401 && !leaks(none.body).length, none);
    const bad = await ask('a bad token', null, 'GET', 'Bearer not-a-token');
    ok('a bad token: 401', bad.code === 401 && !leaks(bad.body).length, bad);

    console.log('\nOnly GET');
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const w = await ask(m, 'a.admin', m);
      ok(`${m}: 405, Allow: GET, nothing listed`, w.code === 405 && w.headers.allow === 'GET' && w.body && w.body.ok === false && !leaks(w.body).length, w);
    }

    console.log('\nNo way to write');
    const after = await digest();
    ok('(c) app_data, the backups, the run counts, Daily Tracking and the tombstones are as they were, byte for byte', after === before, { before, after });
    // (a) Every request again, every session read-only.
    mode = 'ro';
    const diffs = [];
    for (const [label, as, method, token, was] of answers) {
      const now = await call(handler, as, method, token);
      if (now.code !== was.code || !same(now.body, was.body)) diffs.push({ label, was: [was.code, strip(was.body)], now: [now.code, strip(now.body)] });
    }
    ok(`(a) on read-only sessions all ${answers.length} answers are the same`, !diffs.length, diffs);
    // (b) Every statement it sends, recorded.
    mode = 'record'; recorded = [];
    for (const [, as, method, token] of answers) await call(handler, as, method, token);
    const bad1 = writeLike(recorded);
    ok(`(b) every statement it sent (${recorded.length}) is a SELECT or WITH that writes nothing`, recorded.length >= 20 && !bad1.length, bad1);
    ok('  including the check’s own', recorded.some(t => /app_data_snapshots/.test(t)) && recorded.some(t => /jsonb_array_elements/.test(t)), recorded.length);
    // (d) The control: one INSERT added, and both catch it.
    const at = SRC.indexOf('    const [jobs, listed] = divs.length');
    ok('  (the place to put the control’s INSERT is there)', at > 0);
    const mutant = handlerFrom(SRC.slice(0, at)
      + "    await sql`INSERT INTO app_data (key, value) VALUES (${co + ':fct_probe_write'}, '{}'::jsonb) ON CONFLICT (key) DO NOTHING`;\n"
      + SRC.slice(at), 'insert');
    mode = 'ro';
    const mr = await call(mutant, 'a.admin');
    ok('(d) a copy with one INSERT: the read-only sessions refuse it, so its answer differs', mr.code !== r.code || !same(mr.body, r.body), mr);
    mode = 'record'; recorded = [];
    await call(mutant, 'a.admin');
    ok('  and the recording names its INSERT', writeLike(recorded).some(t => /INSERT INTO app_data/.test(t)), recorded);
    mode = 'rw';
    ok('  (the control wrote nothing either)', (await digest()) === before);

    console.log('\nThe company bound whole');
    const likeSrc = SRC.replace("split_part(a.key, ':', 1) = ${co}::text", "a.key LIKE ${co}::text || ':%'");
    ok('  (the bound is where this test expects it)', likeSrc !== SRC);
    const lr = await call(handlerFrom(likeSrc, 'like'), 'a.admin');
    ok('a copy that binds the company with LIKE lists COXA’s job to CO_A — which the check above refuses', JSON.stringify(lr.body).includes('Test Driver One'), lr.body);
    const idxAt = "LEFT JOIN app_data r ON r.key = ${co}::text || ':fct_' || x.division || '_project_' || e.id";
    const idxSrc = SRC.replace(idxAt, "LEFT JOIN app_data r ON r.key LIKE '%:fct_' || x.division || '_project_' || e.id");
    ok('  (the index ids’ record lookup is where this test expects it)', idxSrc !== SRC);
    const ir = await call(handlerFrom(idxSrc, 'idxkey'), 'a.admin');
    ok('a copy that looks up an index id’s record in any company shows COXA’s job name and number to CO_A — which the checks above refuse',
      /Sample Field Job X/.test(JSON.stringify(ir.body)) && /SF-X/.test(JSON.stringify(ir.body)), ir.body);

    console.log('\nA database that fails');
    mode = 'fail';
    const f = await call(handler, 'a.admin');
    ok('500, ok:false, "could not be run", no divisions', f.code === 500 && f.body && f.body.ok === false
      && /^The check could not be run: connection lost/.test(f.body.error) && !('divisions' in f.body)
      && /no-store/.test(f.headers['cache-control'] || ''), f);
    // One statement failing alone: never an empty "ok", which the page would
    // show as "none".
    const one = r => r.code === 500 && r.body && r.body.ok === false && /^The check could not be run: statement timeout/.test(r.body.error)
      && !('divisions' in r.body) && /no-store/.test(r.headers['cache-control'] || '');
    mode = 'fail1';
    const f1 = await call(handler, 'a.admin');
    ok('only the jobs’ statement failing: 500, "could not be run", no divisions', one(f1), f1);
    mode = 'fail2';
    const f2 = await call(handler, 'a.admin');
    ok('only the index ids’ statement failing: 500, "could not be run", no divisions', one(f2), f2);
    // The controls: a copy that swallows one statement's error answers ok
    // with that part empty, and these two checks are what refuse it.
    const both = '[await archivedJobs(sql, co, divs), await indexOnly(sql, co, divs)]';
    ok('  (the two statements are run where this test expects)', SRC.includes(both));
    mode = 'fail1';
    const s1 = await call(handlerFrom(SRC.replace(both, '[await archivedJobs(sql, co, divs).catch(() => []), await indexOnly(sql, co, divs)]'), 'swallow1'), 'a.admin');
    ok('  a copy that swallows the jobs’ statement’s error answers ok — which the first check refuses', s1.code === 200 && s1.body && s1.body.ok === true && !one(s1), s1.code);
    mode = 'fail2';
    const s2 = await call(handlerFrom(SRC.replace(both, '[await archivedJobs(sql, co, divs), await indexOnly(sql, co, divs).catch(() => [])]'), 'swallow2'), 'a.admin');
    ok('  a copy that swallows the index ids’ statement’s error answers ok — which the second check refuses', s2.code === 200 && s2.body && s2.body.ok === true && !one(s2), s2.code);
    mode = 'rw';
  } finally {
    mode = 'rw';
    await cleanUp();
    await pool.end();
    await roPool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => { console.error(err); try { await cleanUp(); } catch {} process.exit(1); });
