#!/usr/bin/env node
'use strict';
/**
 * GET /api/company/ticket-leftovers over a real Postgres, signed in from real
 * users rows: the truck ticket leftovers of each job division (rows of the
 * second copy, trucking_entries, that the division's stored list does not
 * hold), and the copies kept whole of the ones a save set aside
 * (trucking_entries_cleared). Manage System → Data Check lists them.
 *
 * Run: PG_TEST_URL=postgres://user:pass@localhost/some_test node scripts/test-ticket-leftovers-sql.js
 *
 * It seeds, beside what must not be taken for a leftover — a ticket on the
 * list, a division with no stored list (the second copy is the list there),
 * a stored value that is not a list, another company's leftover on a code
 * that a LIKE pattern of this one would match — and checks:
 *   - both lists, per division, with the counts, the job's name from the
 *     caller's own company only, the cost row, the last backup that held the
 *     ticket, when and why a copy was set aside, and whether it is back on the
 *     list; divisions outside the four only counted;
 *   - only a company admin (or a platform admin) gets an answer, and only for
 *     the divisions they can open; everyone else 403 with no ticket in it;
 *   - anything but GET is 405;
 *   - it cannot write: the same answers on read-only sessions; a recording of
 *     every statement (SELECT only); a digest of the tables before and after;
 *     and a copy with one INSERT added, which the first two catch;
 *   - a database that fails answers 500 "could not be run", never ok, also
 *     when only one statement fails;
 *   - more than the cap: the count whole, the list cut, "truncated";
 *   - big lists (three of 2,000 tickets with 30 backups each, an emptied list
 *     with 1,000 leftovers, 1,000 kept copies) answer whole and in under
 *     1.5 s: each list and backup is read once, not once per ticket.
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
process.env.JWT_SECRET   = 'ticket-leftovers-sql-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';

let passed = 0, failed = 0;
const ok = (label, cond, detail) => {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : '')); }
};

const pool   = new Pool({ connectionString: URL_, max: 4 });
// Every session read-only: a statement that writes fails.
const roPool = new Pool({ connectionString: URL_, max: 2, options: '-c default_transaction_read_only=on' });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

// The Neon driver, played by pg. `mode` decides how each statement runs:
//   'rw' an ordinary session; 'ro' a read-only one; 'record' recorded, then
//   read-only; 'fail' the check's statements throw (the sign-in's read runs);
//   'failKept' only the statement over the kept copies' list throws.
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
  const own = /trucking_entries|fct_trucking/.test(text);
  if (mode === 'record') recorded.push(text);
  if (mode === 'fail' && own) return Promise.reject(new Error('connection lost'));
  if (mode === 'failKept' && /FROM trucking_entries_cleared c\s+LEFT JOIN/.test(text)) return Promise.reject(new Error('statement timeout'));
  return (mode === 'rw' ? pool : roPool).query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => shim };
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');

const FILE = path.join(ROOT, 'api/company/ticket-leftovers.js');
const SRC  = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '';
function handlerFrom(src, tag) {
  const m = new Module(FILE.replace(/\.js$/, `.${tag}.js`), module);
  m.filename = m.id;
  m.paths = Module._nodeModulePaths(path.dirname(FILE));
  m._compile(src, m.filename);
  return m.exports;
}

const A = 'CO_A';   // holds `_`, which a LIKE pattern reads as any one character
const B = 'COXA';   // so 'CO_A:%' would match this company's keys too
const ALL = ['turf', 'paving', 'kiewit', 'mansio', 'dust', 'timesheet'];

// users.role as the Users tab stores it for a role map (api/company/users.js deriveLegacyRole).
const USERS_SRC = fs.readFileSync(path.join(ROOT, 'api/company/users.js'), 'utf8');
const storedRole = new Function(`${(/function deriveLegacyRole\(divisionRoles\) \{[\s\S]*?\n\}/.exec(USERS_SRC) || [''])[0]}; return deriveLegacyRole;`)();

// [username, company, users.role, division_roles, platform admin]
const PEOPLE = [
  ['a.admin',    A, 'admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', dust: 'admin' }, false],
  ['a.turfonly', A, 'admin', { turf: 'admin' }, false],
  ['a.plat',     A, 'level1', null, true],
  ['a.kwadmin',  A, storedRole({ turf: 'no_access', kiewit: 'admin' }), { turf: 'no_access', kiewit: 'admin' }, false],
  ['a.divadmin', A, storedRole({ turf: 'level3', paving: 'admin', kiewit: 'admin', mansio: 'admin' }), { turf: 'level3', paving: 'admin', kiewit: 'admin', mansio: 'admin' }, false],
  ['a.l3',       A, 'level3', { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' }, false],
  ['a.l2',       A, 'level2', { turf: 'level2', paving: 'level2' }, false],
  ['a.l1',       A, 'level1', { turf: 'level1', paving: 'level1' }, false],
  ['a.sales',    A, 'level1', { turf: 'sales', paving: 'sales' }, false],
  ['x.admin',    B, 'admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' }, false],
];
const LOWER = ['a.divadmin', 'a.l3', 'a.l2', 'a.l1', 'a.sales'];
const TOK = {};

async function cleanUp() {
  for (const co of [A, B]) {
    await q('DELETE FROM app_data WHERE split_part(key, \':\', 1) = $1', [co]);
    await q('DELETE FROM app_data_snapshots WHERE company_code = $1', [co]);
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q('DELETE FROM trucking_entries WHERE company_code = $1', [co]);
    await q('DELETE FROM trucking_entries_cleared WHERE company_code = $1', [co]);
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}

const put = (key, value, at) => q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3)',
  [key, JSON.stringify(value), at || '2026-12-22T08:00:00Z']);
const copy = (co, key, value, at) => q(`INSERT INTO app_data_snapshots (key, taken_at, company_code, value, value_hash, source_updated_at)
  VALUES ($1, $2, $3, $4::jsonb, md5($4::jsonb::text), $2)`, [key, at, co, JSON.stringify(value)]);
const row = (co, d, id, extra) => {
  const r = Object.assign({ tr_number: null, driver: null, truck_type: 'Tri-Axle 12', project_id: '', date: '2026-12-01',
    material_hauled: 'Stone', loads: 10, rate: 100, hours: 5, status: 'pending', tr_row_id: null }, extra || {});
  return q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date, material_hauled,
    loads, rate, hours, status, tr_row_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
  [id, co, d, r.tr_number, r.driver, r.truck_type, r.project_id, r.date, r.material_hauled, r.loads, r.rate, r.hours, r.status, r.tr_row_id]);
};
const kept = (co, d, id, entry, reason, at, savedAt) => q(`INSERT INTO trucking_entries_cleared
  (company_code, division, id, entry, list_saved_at, cleared_at, cleared_by, reason) VALUES ($1, $2, $3, $4::jsonb, $5, $6, NULL, $7)`,
[co, d, id, JSON.stringify(Object.assign({ id }, entry)), savedAt || null, at, reason]);
const cost = (co, d, rowId, proj) => q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, rate, labor_hours)
  VALUES ($1, $2, $3, $4, '2026-12-01', 'Test Foreman One', 30, 8)`, [rowId, proj, co, d]);
const KEY = (co, d) => `${co}:fct_trucking:${d}`;
const T = (id, extra) => Object.assign({ id, tr_number: 'TR-' + id, driver: 'Test Driver One', truck_type: 'Tri-Axle 12', project_id: '' }, extra || {});
const MARKUP = '<img src=x onerror="alert(1)">';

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
  // Jobs: A's job-100 and B's job-100 and job-200 (A has no job-200).
  await put(`${A}:fct_project_job-100`, { id: 'job-100', 'project-name': 'Sample Field Job A', 'job-number': 'SF-A' });
  await put(`${B}:fct_project_job-100`, { id: 'job-100', 'project-name': 'Sample Field Job X', 'job-number': 'SF-X' });
  await put(`${B}:fct_project_job-200`, { id: 'job-200', 'project-name': 'Sample Field Job Y', 'job-number': 'SF-Y' });
  await put(`${A}:fct_paving_project_job-500`, { id: 'job-500', 'project-name': 'Sample Field Job P', 'job-number': 'SF-P' });

  // Turf: the list holds k1; lo-t1 (cost row, A's job-100, held by the Dec 20 backup), lo-t2 (markup typed in it,
  // no job), lo-t3 (job-200, which only B has) are leftovers.
  await put(KEY(A, 'turf'), [T('k1')], '2026-12-21T10:00:00Z');
  await row(A, 'turf', 'k1', { tr_number: 'TR-k1' });
  await row(A, 'turf', 'lo-t1', { tr_number: 'TR-0007', driver: 'Test Driver Seven', project_id: 'job-100', tr_row_id: 'r-lo-t1', date: '2026-11-03' });
  await cost(A, 'turf', 'r-lo-t1', 'job-100');
  await row(A, 'turf', 'lo-t2', { tr_number: MARKUP, driver: MARKUP, material_hauled: MARKUP, date: '2026-11-04', tr_row_id: 'r-none' });
  await row(A, 'turf', 'lo-t3', { tr_number: 'TR-0009', project_id: 'job-200', date: '2026-11-05' });
  await copy(A, KEY(A, 'turf'), [T('k1'), T('lo-t1')], '2026-12-20T09:45:00Z');
  await copy(A, KEY(A, 'turf'), [T('k1'), T('lo-t1'), T('lo-t3')], '2026-12-10T09:45:00Z');
  await copy(A, KEY(A, 'turf'), { not: 'a list' }, '2026-12-21T09:45:00Z');
  // A's turf copies set aside: lo-old by a save (left-on-write), k1 by an earlier one and on the list again since.
  await kept(A, 'turf', 'lo-old', { tr_number: 'TR-0003', driver: 'Test Driver Three', project_id: 'job-100', tr_row_id: 'r-lo-t1',
    date: '2026-10-01', loads: '4.00', hours: '2.0000' }, 'left-on-write', '2026-12-18T12:00:00Z', '2026-12-18T11:59:00Z');
  await kept(A, 'turf', 'k1', { tr_number: 'TR-k1', driver: 'Test Driver One', date: '2026-12-01' }, 'left-on-write', '2026-12-05T12:00:00Z');
  // Paving: an empty list, lo-p1 beside it.
  await put(KEY(A, 'paving'), [], '2026-12-19T10:00:00Z');
  await row(A, 'paving', 'lo-p1', { tr_number: 'TR-0001', driver: 'Test Driver Two', project_id: 'job-500' });
  // Kiewit: no list row: its second copy is the list, no leftover; one kept copy all the same.
  await row(A, 'kiewit', 'kw1', { tr_number: 'TR-kw1' });
  await kept(A, 'kiewit', 'kc1', { tr_number: 'TR-kc1' }, 'left-on-write', '2026-12-02T12:00:00Z');
  // Mansio: a stored value that is not a list: left alone, no error.
  await put(KEY(A, 'mansio'), { bad: true }, '2026-12-19T10:00:00Z');
  await row(A, 'mansio', 'mn1', { tr_number: 'TR-mn1' });
  // Dust (outside the four): an empty list and one row beside it.
  await put(KEY(A, 'dust'), [], '2026-12-19T10:00:00Z');
  await row(A, 'dust', 'du1', { tr_number: 'TR-du1' });

  // Company B: its own turf leftover, on an empty list; its own kept copy.
  await put(KEY(B, 'turf'), [], '2026-12-19T10:00:00Z');
  await row(B, 'turf', 'xb1', { tr_number: 'TR-XB1', driver: 'Test Driver Other', project_id: 'job-100' });
  await kept(B, 'turf', 'xb-old', { tr_number: 'TR-XB0', driver: 'Test Driver Other' }, 'left-on-write', '2026-12-18T12:00:00Z');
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
const div = (body, d) => ((body && body.divisions) || []).find(x => x.division === d) || null;
const tickets = (body, d, which) => ((div(body, d) || {})[which] || {}).tickets || [];
const idsOf = list => list.map(t => t.id);

async function digest() {
  const rows = await q(`SELECT
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM app_data t) AS app_data,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM app_data_snapshots t) AS snapshots,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM daily_tracking t) AS daily,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM trucking_entries t) AS tickets,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM trucking_entries_cleared t) AS kept,
    (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM record_tombstones t) AS tombstones`);
  return JSON.stringify(rows[0]);
}

const SECRET_WORDS = ['lo-t1', 'lo-t2', 'lo-t3', 'lo-old', 'lo-p1', 'kc1', 'xb1', 'xb-old', 'Test Driver', 'Sample Field Job', 'TR-0'];
const leaks = body => SECRET_WORDS.filter(w => JSON.stringify(body || {}).includes(w));
const FORBIDDEN = /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|COPY|LOCK|GRANT|REVOKE|VACUUM|CALL|DO)\b|nextval|setval|set_config|pg_advisory/i;
// A read: a SELECT, or a WITH whose parts are all reads (a writing part names one of the FORBIDDEN words).
const writeLike = list => list.filter(t => !/^\s*(SELECT|WITH)\b/i.test(t) || FORBIDDEN.test(t.replace(/'[^']*'/g, "''")));

(async () => {
  console.log('The route');
  ok('api/company/ticket-leftovers.js exists', Boolean(SRC), FILE);
  if (!SRC) {
    await pool.end(); await roPool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  }
  const handler = require(FILE);
  // A stored value that is not a list never reaches an array function: each one reads through the CASE, whatever
  // order the planner runs the conditions in (this Postgres runs the jsonb_typeof test first, so the seed below
  // alone would not show the CASE missing).
  const elems = (SRC.match(/jsonb_array_(elements|length)\(/g) || []).length;
  const guarded = (SRC.match(/jsonb_array_(elements|length)\(CASE WHEN jsonb_typeof\((a|s)\.value\) = 'array' THEN \2\.value ELSE '\[\]'::jsonb END\)/g) || []).length
    + (SRC.match(/CASE WHEN jsonb_typeof\(a\.value\) = 'array' THEN jsonb_array_length\(a\.value\) END/g) || []).length;
  ok(`  every array function in it (${elems}) reads through the CASE guard`, elems >= 5 && guarded === elems, { elems, guarded });
  const dev = fs.readFileSync(path.join(ROOT, 'scripts/dev-server.js'), 'utf8');
  ok('  the dev server serves it', /app\.all\('\/api\/company\/ticket-leftovers', require\('\.\.\/api\/company\/ticket-leftovers'\)\)/.test(dev));
  try {
    await seed();
    const before = await digest();
    const answers = [];
    const ask = async (label, as, method, token) => {
      const r = await call(handler, as, method, token);
      answers.push([label, as, method, token, r]);
      return r;
    };

    console.log('\nWhat a company admin sees');
    const r = await ask('admin', 'a.admin');
    ok('200, ok, no-store; the four job divisions in order, with their names', r.code === 200 && r.body && r.body.ok === true
      && /no-store/.test(r.headers['cache-control'] || '') && same((r.body.divisions || []).map(d => [d.division, d.label]),
      [['turf', 'Turf'], ['paving', 'Paving'], ['kiewit', 'Kiewit Pinetree'], ['mansio', 'Kiewit Mansio']])
      && r.body.cap === handler._test.CAP && !Number.isNaN(Date.parse(r.body.checkedAt)), r);
    const turf = div(r.body, 'turf') || {};
    ok('Turf: a list of 1 stored, saved Dec 21; 3 still there, oldest first: lo-t1, lo-t2, lo-t3 (k1 is on the list)',
      turf.listStored === true && turf.listCount === 1 && turf.listSavedAt === '2026-12-21T10:00:00.000Z'
      && turf.stillThere && turf.stillThere.count === 3 && turf.stillThere.truncated === false
      && same(idsOf(tickets(r.body, 'turf', 'stillThere')), ['lo-t1', 'lo-t2', 'lo-t3']), turf);
    const t1 = tickets(r.body, 'turf', 'stillThere')[0] || {};
    ok('  lo-t1 whole: its number, driver, truck, date, material, loads, hours, status; A\'s own job name and number; its cost row there; held by the Dec 20 backup',
      same(t1, { id: 'lo-t1', trNumber: 'TR-0007', jobId: 'job-100', jobName: 'Sample Field Job A', jobNumber: 'SF-A', driver: 'Test Driver Seven',
        truck: 'Tri-Axle 12', date: '2026-11-03', material: 'Stone', loads: '10.00', hours: '5.0000', status: 'pending', costRow: true,
        heldAt: '2026-12-20T09:45:00.000Z' }), t1);
    const t2 = tickets(r.body, 'turf', 'stillThere')[1] || {};
    ok('  lo-t2: what was typed in it given back as it was (the page escapes it); no cost row (its link names no row there); no backup held it',
      t2.trNumber === MARKUP && t2.driver === MARKUP && t2.material === MARKUP && t2.costRow === false && t2.heldAt === null && t2.jobName === '', t2);
    const t3 = tickets(r.body, 'turf', 'stillThere')[2] || {};
    ok('  lo-t3: job-200, which only the other company has: no job name or number (never theirs); held by the Dec 10 backup',
      t3.jobId === 'job-200' && t3.jobName === '' && t3.jobNumber === '' && t3.heldAt === '2026-12-10T09:45:00.000Z', t3);
    const aside = tickets(r.body, 'turf', 'setAside');
    ok('Turf set aside: 2 copies, newest first: lo-old (Dec 18), k1 (Dec 5)', turf.setAside && turf.setAside.count === 2
      && same(idsOf(aside), ['lo-old', 'k1']), turf.setAside);
    ok('  lo-old whole: its fields from the copy, the job\'s name, its cost row still there, when and why, the list\'s save time, not back on the list',
      same(aside[0], { id: 'lo-old', trNumber: 'TR-0003', jobId: 'job-100', jobName: 'Sample Field Job A', jobNumber: 'SF-A', driver: 'Test Driver Three',
        truck: '', date: '2026-10-01', material: '', loads: '4.00', hours: '2.0000', status: '', costRow: true,
        setAsideAt: '2026-12-18T12:00:00.000Z', reason: 'left-on-write', listSavedAt: '2026-12-18T11:59:00.000Z', backOnList: false }), aside[0]);
    ok('  k1: back on the list since', aside[1] && aside[1].backOnList === true && aside[1].costRow === false, aside[1]);
    const pav = div(r.body, 'paving') || {};
    ok('Paving: an empty list stored; lo-p1 still there with its Paving job\'s name; nothing set aside',
      pav.listStored === true && pav.listCount === 0 && pav.stillThere.count === 1 && same(idsOf(tickets(r.body, 'paving', 'stillThere')), ['lo-p1'])
      && tickets(r.body, 'paving', 'stillThere')[0].jobName === 'Sample Field Job P' && pav.setAside.count === 0 && pav.setAside.tickets.length === 0, pav);
    const kw = div(r.body, 'kiewit') || {};
    ok('Kiewit Pinetree: no list stored (its second copy is the list): no leftover; its one kept copy listed all the same',
      kw.listStored === false && kw.listCount === null && kw.listSavedAt === null && kw.stillThere.count === 0 && kw.stillThere.tickets.length === 0
      && kw.setAside.count === 1 && same(idsOf(kw.setAside.tickets), ['kc1']), kw);
    const mn = div(r.body, 'mansio') || {};
    ok('Kiewit Mansio: a stored value that is not a list: no leftover, no error', mn.listStored === false && mn.listCount === null
      && mn.stillThere.count === 0 && mn.setAside.count === 0, mn);
    ok('Other divisions counted only: Dust Control 1 on an empty list', same(r.body.otherDivisions,
      [{ division: 'dust', label: 'Dust Control', count: 1, onEmptyList: true }]), r.body.otherDivisions);
    ok('nothing of the other company in it', !/xb1|xb-old|Test Driver Other|Sample Field Job [XY]|SF-[XY]/.test(JSON.stringify(r.body)), r.body);

    console.log('\nWho gets an answer');
    const plat = await ask('platform admin', 'a.plat');
    ok('a platform admin: the same answer', plat.code === 200 && same(plat.body, r.body), plat.body);
    const only = await ask('Turf-only admin', 'a.turfonly');
    ok('an admin of Turf alone: Turf alone; Dust not counted for them', only.code === 200
      && same((only.body.divisions || []).map(d => d.division), ['turf']) && same(div(only.body, 'turf'), turf)
      && same(only.body.otherDivisions, []), only.body);
    const kwa = await ask('Kiewit admin', 'a.kwadmin');
    ok('an admin of Kiewit with no Turf access (as the Users tab stores it): Kiewit Pinetree alone', kwa.code === 200
      && same((kwa.body.divisions || []).map(d => d.division), ['kiewit']), kwa.body);
    for (const u of LOWER) {
      const w = await ask(u, u);
      ok(`${u}: 403, "Company admin access required", no ticket in it`, w.code === 403 && w.body && w.body.ok === false
        && w.body.error === 'Company admin access required' && !leaks(w.body).length, w);
    }
    const none = await ask('no token', null, 'GET', '');
    ok('no sign-in: 401, no ticket in it', none.code === 401 && !leaks(none.body).length, none);
    const forged = jwt.sign({ userId: 1, username: 'a.admin', companyCode: A, role: 'admin' }, 'another-secret');
    const bad = await ask('forged token', null, 'GET', 'Bearer ' + forged);
    ok('a token signed with another secret: 401', bad.code === 401 && !leaks(bad.body).length, bad);
    const x = await ask('other company admin', 'x.admin');
    ok('the other company\'s admin: their own leftover and kept copy only; none of A\'s',
      x.code === 200 && same(idsOf(tickets(x.body, 'turf', 'stillThere')), ['xb1']) && same(idsOf(tickets(x.body, 'turf', 'setAside')), ['xb-old'])
      && tickets(x.body, 'turf', 'stillThere')[0].jobName === 'Sample Field Job X'
      && !/lo-t|lo-old|lo-p1|kc1|Sample Field Job A|Test Driver Seven/.test(JSON.stringify(x.body)), x.body);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const w = await ask(m, 'a.admin', m);
      ok(`${m}: 405, Allow: GET, nothing listed`, w.code === 405 && w.headers.allow === 'GET' && w.body && w.body.ok === false && !leaks(w.body).length, w);
    }

    console.log('\nNo way to write');
    const after = await digest();
    ok('(c) the lists, backups, cost rows, second copies, kept copies and tombstones are as they were, byte for byte', after === before, { before, after });
    mode = 'ro';
    const diffs = [];
    for (const [label, as, method, token, was] of answers) {
      const now = await call(handler, as, method, token);
      if (now.code !== was.code || !same(now.body, was.body)) diffs.push({ label, was: [was.code, strip(was.body)], now: [now.code, strip(now.body)] });
    }
    ok(`(a) on read-only sessions all ${answers.length} answers are the same`, !diffs.length, diffs);
    mode = 'record'; recorded = [];
    for (const [, as, method, token] of answers) await call(handler, as, method, token);
    const own = recorded.filter(t => /trucking_entries|fct_trucking/.test(t));
    const bad1 = writeLike(own);
    ok(`(b) every statement of the check (${own.length}) is a read (SELECT, or WITH ... SELECT) that writes nothing`, own.length >= 20 && !bad1.length, bad1);
    ok('  every one binds the company whole (no LIKE on a key)', own.every(t => !/\bLIKE\b/i.test(t)), own.filter(t => /\bLIKE\b/i.test(t)));
    const at = SRC.indexOf('    const per = await counts(sql, co);');
    ok('  (the place to put the control\'s INSERT is there)', at > 0);
    const mutant = handlerFrom(SRC.slice(0, at)
      + "    await sql`INSERT INTO trucking_entries_cleared (company_code, division, id, entry) VALUES (${co}, 'turf', 'probe', '{}'::jsonb)`;\n"
      + SRC.slice(at), 'insert');
    mode = 'ro';
    const mr = await call(mutant, 'a.admin');
    ok('(d) a copy with one INSERT: the read-only sessions refuse it, so its answer differs', mr.code !== r.code || !same(mr.body, r.body), mr);
    mode = 'record'; recorded = [];
    await call(mutant, 'a.admin');
    ok('  and the recording names its INSERT', writeLike(recorded).some(t => /INSERT INTO trucking_entries_cleared/.test(t)), recorded.length);
    mode = 'rw';
    ok('  (the control wrote nothing either)', (await digest()) === before);

    console.log('\nA database that fails');
    mode = 'fail';
    const f = await call(handler, 'a.admin');
    ok('500, ok:false, "could not be run", no divisions, no-store', f.code === 500 && f.body && f.body.ok === false
      && /^The check could not be run: connection lost/.test(f.body.error) && !('divisions' in f.body)
      && /no-store/.test(f.headers['cache-control'] || ''), f);
    mode = 'failKept';
    const f2 = await call(handler, 'a.admin');
    ok('only the kept copies\' statement failing: 500 "could not be run", never an ok with that list empty', f2.code === 500 && f2.body
      && f2.body.ok === false && /^The check could not be run: statement timeout/.test(f2.body.error) && !('divisions' in f2.body), f2);
    mode = 'rw';

    console.log('\nMore than the cap');
    const CAP = handler._test.CAP;
    await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, date, status)
             SELECT 'cap-' || lpad(g::text, 5, '0'), $1, 'paving', 'TR-C' || g, '2026-01-01'::date + (g % 300), 'pending'
               FROM generate_series(1, $2::int) g`, [A, CAP + 5]);
    const big = await call(handler, 'a.admin');
    const bp = div(big.body, 'paving') || {};
    ok(`Paving with ${CAP + 6} leftovers: the count whole (${CAP + 6}), ${CAP} listed, marked truncated`, big.code === 200
      && bp.stillThere.count === CAP + 6 && bp.stillThere.tickets.length === CAP && bp.stillThere.truncated === true
      && div(big.body, 'turf').stillThere.truncated === false && div(big.body, 'turf').stillThere.tickets.length === 3, [big.code, bp.stillThere && bp.stillThere.count]);

    console.log('\nBig lists (review R6B-2): each list and each backup read once, not once per ticket');
    // Three divisions with a list of 2,000 tickets, the second copy alike plus 30 leftovers, and 30 nightly backups
    // (backup k also holding leftover k); Kiewit Mansio emptied with 1,000 leftovers that all 30 backups still hold;
    // 1,000 kept copies in Turf, 100 of them back on the list. Read one ticket at a time this took many seconds.
    for (const t of ['trucking_entries', 'trucking_entries_cleared', 'app_data_snapshots']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [A]);
    await q(`DELETE FROM app_data WHERE split_part(key, ':', 1) = $1 AND split_part(key, ':', 2) = 'fct_trucking'`, [A]);
    const N = 2000;
    const DAY = 24 * 3600 * 1000, now = Date.parse('2026-12-29T09:45:00Z');
    const day = k => new Date(now - (k + 1) * DAY).toISOString();
    for (const d of ['turf', 'paving', 'kiewit']) {
      const list = Array.from({ length: N }, (_, i) => ({ id: `${d}-${i}`, tr_number: `TR-${i}` }));
      await put(KEY(A, d), list, '2026-12-29T10:00:00Z');
      await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, date, status)
               SELECT $2 || '-' || g, $1, $2, 'TR-' || g, '2026-12-01', 'pending' FROM generate_series(0, $3::int) g`, [A, d, N + 29]);
      for (let k = 0; k < 30; k++) await copy(A, KEY(A, d), list.concat([{ id: `${d}-${N + k}` }]), day(k));
    }
    await put(KEY(A, 'mansio'), [], '2026-12-29T10:00:00Z');
    await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, date, status)
             SELECT 'mansio-' || g, $1, 'mansio', 'TR-' || g, '2026-12-01', 'pending' FROM generate_series(0, 999) g`, [A]);
    const gone = Array.from({ length: 1000 }, (_, i) => ({ id: `mansio-${i}` }));
    for (let k = 0; k < 30; k++) await copy(A, KEY(A, 'mansio'), gone, day(k));
    await q(`INSERT INTO trucking_entries_cleared (company_code, division, id, entry, list_saved_at, cleared_at, reason)
             SELECT $1, 'turf', CASE WHEN g < 100 THEN 'turf-' || g ELSE 'kx-' || g END,
                    jsonb_build_object('id', CASE WHEN g < 100 THEN 'turf-' || g ELSE 'kx-' || g END, 'tr_number', 'TR-K' || g),
                    NULL, '2026-12-28T12:00:00Z'::timestamptz - (g || ' minutes')::interval, 'left-on-write'
               FROM generate_series(0, 999) g`, [A]);
    const times = [];
    let bigA = null;
    for (let i = 0; i < 2; i++) {
      const t0 = Date.now();
      bigA = await call(handler, 'a.admin');
      times.push(Date.now() - t0);
    }
    const bt = div(bigA.body, 'turf') || {}, bm = div(bigA.body, 'mansio') || {};
    const held = id => ((tickets(bigA.body, 'turf', 'stillThere').concat(tickets(bigA.body, 'mansio', 'stillThere'))).find(t => t.id === id) || {}).heldAt;
    ok('the answer is whole: 30 still there in each of Turf, Paving and Kiewit Pinetree; 1,000 on Kiewit Mansio\'s empty list, all listed; 1,000 kept copies in Turf, 100 back on the list',
      bigA.code === 200 && ['turf', 'paving', 'kiewit'].every(d => (div(bigA.body, d) || {}).stillThere.count === 30
        && tickets(bigA.body, d, 'stillThere').length === 30 && tickets(bigA.body, d, 'stillThere')[0].id === `${d}-${N}`)
      && bm.stillThere.count === 1000 && bm.stillThere.tickets.length === 1000 && bm.stillThere.truncated === false
      && bt.setAside.count === 1000 && bt.setAside.tickets.length === 1000 && bt.setAside.tickets.filter(t => t.backOnList).length === 100
      && bt.setAside.tickets.filter(t => t.backOnList).every(t => /^turf-\d+$/.test(t.id)),
      [bigA.code, bigA.body && (bigA.body.divisions || []).map(d => [d.division, d.stillThere.count, d.setAside.count])]);
    ok('  each leftover\'s last backup that held it: turf-2005 the backup of Dec 23 (the only one holding it); mansio-0 the newest, Dec 28',
      held(`turf-${N + 5}`) === day(5) && held('mansio-0') === day(0),
      [held(`turf-${N + 5}`), day(5), held('mansio-0'), day(0)]);
    ok(`  answered in under 1.5 s (best of two: ${Math.min(...times)} ms)`, Math.min(...times) < 1500, times);
  } finally {
    mode = 'rw';
    await cleanUp();
    await pool.end();
    await roPool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => { console.error(err); try { mode = 'rw'; await cleanUp(); } catch {} process.exit(1); });
