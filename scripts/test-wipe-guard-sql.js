#!/usr/bin/env node
'use strict';
/**
 * A save that would wipe a list is refused, over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-wipe-guard-sql.js
 *
 * Screens that keep a list as one stored value and save it whole took a read
 * that failed for an empty list: the screen showed nothing, someone added an
 * entry, and the page saved its list of one over the stored one. Reproduced
 * in a browser for the crew scheduler's bookings (one failed re-read before a
 * save, and every booking on every date was gone while the screen said
 * "Saved"), the job pages' trucking entries, the CRM lists, a job's
 * construction schedule, the quarry's sales and lists and the intercompany
 * companies. A tab keeps the page it loaded, so the server tells such a save
 * from an ordinary one by what it keeps of what is stored
 * (api/lib/wipe-guard.js). Checked here, through the real handlers:
 *
 *   - what a page that read nothing sends — none of the stored entries, and
 *     the one just added — is refused (409, error 'Reload', a detail that
 *     says what would have been lost and to reload), on every list guarded,
 *     and the stored list is left as it was; so is a save keeping less than
 *     half while adding;
 *   - ordinary saves go as before: an add, an edit, a delete, several
 *     deletes at once, a whole list deleted row by row, contacts re-imported
 *     with new ids, ids a page minted at load for entries stored without one,
 *     a template applied over a schedule with only empty rows;
 *   - where a screen can change what it shows after a failed read (a unit, a
 *     locked month) or re-read before each save (the scheduler), a save that
 *     drops most of the list is refused whether or not it adds;
 *   - on the quarry tabs, only the tab's own rows are weighed: payroll's and
 *     the scale house's rows, written meanwhile, neither make an up-to-date
 *     tab's save look like a wipe nor hide one;
 *   - what a page drops on purpose as it saves is not counted as stored: CRM
 *     touches and status changes past the page's age-out (730 and 400 days,
 *     counted from 2 days short of those), and royalty owners with no rate
 *     and no floor, which the quarry page drops at every read. A tab on the
 *     old page, which sends neither ?force=1 nor a base, saves; a copy
 *     missing what colleagues logged since is still refused;
 *   - those entries still count toward the size floors, so a small list
 *     holding some of them — an owner with a rate beside one without, five
 *     recent touches beside two old ones — is still guarded against a tab
 *     that had not read it, the loss counted in what counts; and since a
 *     CRM log is only ever added to, a save keeping none of even one recent
 *     entry is refused there (other lists keep the 2-entry floor);
 *   - ?force=1 and a baseUpdatedAt that matches let a deliberate replace
 *     through; a stale base is still answered Conflict;
 *   - a merge (PATCH) that would wipe is refused too;
 *   - the trucking endpoint (/api/trucking) refuses the same save, and still
 *     refuses an empty list as before;
 *   - a stored value the server cannot read is not taken for an empty one:
 *     nothing is saved (503);
 *   - nor is a save stored as the page sent it when the payroll-row guard's
 *     own read fails, on /api/data and /api/truck-division: nothing is saved
 *     (503), and the payroll and scale-house rows written after the tab read
 *     the list stay stored, a withdrawn one not put back;
 *   - lists not guarded save as before;
 *   - every refusal is logged, one line, with what would have been lost.
 *
 * Only this test's rows (company TESTWIPE) are written, and they are taken off.
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script writes to app_data. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}
const CO = 'TESTWIPE';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

const db = new Client({ connectionString: url });
// A read of the stored value that fails, for the checks that need it: every
// read of the key `failReadOf`, or only the payroll-row guard's own read of
// the key `failGuardReadOf` (made from api/lib/injected-blob-guard.js).
let failReadOf = null, failGuardReadOf = null;
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return db.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  if (/^\s*SELECT value FROM app_data WHERE key = \$1\s*$/.test(text)
      && ((failReadOf && vals[0] === failReadOf)
        || (failGuardReadOf && vals[0] === failGuardReadOf && /injected-blob-guard\.js/.test(new Error().stack)))) {
    return Promise.reject(new Error('connection lost (test)'));
  }
  return db.query(text, vals).then(r => r.rows);
};

const PAYLOAD = { companyCode: CO, isPlatformAdmin: true, userId: 1, username: 'tester', role: 'admin',
  allowedDivisions: ['turf', 'paving', 'kiewit'] };
const AUTH = path.resolve(__dirname, '../api/lib/auth.js');
const SYNC = path.resolve(__dirname, '../api/lib/sync-normalized.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async () => PAYLOAD,
  requireDivision: async req => ({ payload: PAYLOAD, division: (req.query && req.query.division) || 'turf' }),
  hasDivisionAccess: () => true,
  hasAnyDivisionAccess: () => true,
});
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === AUTH) return authStub;
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return orig.apply(this, arguments);
};
process.env.DATABASE_URL = url;
const dataHandler = require(path.resolve(__dirname, '../api/data/[key].js'));
const truckingHandler = require(path.resolve(__dirname, '../api/trucking.js'));
const truckDivisionHandler = require(path.resolve(__dirname, '../api/truck-division.js'));

const FROM = { referer: 'https://app.example.test/tracker.html', 'user-agent': 'TestBrowser/1.0' };
const run = (handler, method, query, body) => new Promise((resolve, reject) => {
  const req = { method, query: query || {}, headers: Object.assign({ authorization: 'Bearer t' }, FROM), body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const put = (key, value, query, extra) => run(dataHandler, 'PUT', Object.assign({ key }, query || {}), Object.assign({ value }, extra || {}));
const patch = (key, fields) => run(dataHandler, 'PATCH', { key }, { fields });
const getData = key => run(dataHandler, 'GET', { key }, null);
const putTrucking = (division, list, query) => run(truckingHandler, 'PUT', Object.assign({ division }, query || {}), { truckingEntries: list });
const putTruckDivision = (entries, lists) => run(truckDivisionHandler, 'PUT', {}, { entries, lists });
const seed = (key, value) => db.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stored = async key => {
  const r = await db.query(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.rows.length ? r.rows[0].value : undefined;
};
const wipeLog = [];
const warnAsBefore = console.warn;
console.warn = (...args) => {
  const line = args.map(String).join(' ');
  if (line.startsWith('[wipe-guard]')) wipeLog.push(line); else warnAsBefore.apply(console, args);
};
const errorAsBefore = console.error;
console.error = (...args) => {
  const line = args.map(String).join(' ');
  if (line.startsWith('[wipe-guard]') || line.startsWith('[data] read prev failed') || line.startsWith('[data] read before merge')
      || line.startsWith('[trucking] read before save') || line.startsWith('[injected-blob-guard] PUT')
      || line.startsWith('[truck-division] injected-row write guard failed')) wipeLog.push(line);
  else errorAsBefore.apply(console, args);
};
const isWipe = r => r.code === 409 && r.body && r.body.error === 'Reload' && r.body.wipe
  && /Not saved/.test(r.body.detail || '') && /Reload the page/.test(r.body.detail || '');
const ok = r => r.code === 200 && r.body && r.body.ok === true;

// Made-up entries.
const person = (i, extra) => Object.assign({ id: 'p' + i, name: 'Person ' + i, email: `p${i}@example.test`, phone: '' }, extra || {});
const people = n => Array.from({ length: n }, (_, i) => person(i + 1));
const sale = (i, extra) => Object.assign({ id: 'sale-' + i, date: '2026-11-0' + ((i % 9) + 1), customerName: 'Customer ' + i, tons: 10 + i, pricePerTon: 12 }, extra || {});
const task = (i, extra) => Object.assign({ id: 'cs' + i, kind: 'task', status: 'Not Yet Started', description: 'Task ' + i, start: '', end: '', duration: String(i), pct: 0 }, extra || {});
const blankTask = i => ({ id: 'blank' + i, kind: 'task', status: 'Not Yet Started', description: '', start: '', end: '', duration: '', pct: 0, deps: [] });
const booking = (i, date, extra) => Object.assign({ id: 'b' + i, resource: 'Man ' + (i % 7), kind: 'emp', division: 'turf', jobId: 'j' + (i % 4), jobName: 'Job ' + (i % 4), costCode: 'Install', half: false, _d: date }, extra || {});
const schedule = (n, extraTimes) => {
  const assignments = {};
  for (let i = 1; i <= n; i++) {
    const d = '2026-11-' + String((i % 20) + 1).padStart(2, '0');
    const { _d, ...b } = booking(i, d);
    (assignments[d] = assignments[d] || []).push(b);
  }
  return { version: 1, assignments, siteTimes: extraTimes || { '2026-11-03': { 'turf:j1': '07:00' }, '2026-11-04': { 'turf:j2': '06:30' } } };
};
const tr = (i, extra) => Object.assign({ id: 'tr' + i, tr_number: 'TR-' + String(i).padStart(4, '0'), driver: 'Driver ' + i, project_id: 'j1', date: '2026-12-02', loads: '3', status: 'pending' }, extra || {});
// A CRM log's entries, `at` the given days (and hours) ago.
const ago = (days, hours = 0) => new Date(Date.now() - days * 864e5 - hours * 36e5).toISOString();
const touch = (id, at) => ({ id, at, person_id: 'P1', opp_id: '', company: 'Acme Turf', channel: 'Call', note: 'touch ' + id,
  next_step: '', next_step_date: '', by: 'office' });
const move = (id, at) => ({ id, at, opp_id: 'O1', opp_name: 'Deal', company: 'Acme Turf', field: 'Stage',
  from: 'Prospecting', to: 'Proposal', by: 'office' });
const owner = (id, name, rate, floor = 0) => ({ id, name, rate, floor });

async function cleanUp() {
  await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await db.query(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]).catch(() => {});
  // What /api/truck-division mirrors its save into.
  for (const table of ['truck_division_entries', 'truck_division_units', 'dropdown_lists']) {
    await db.query(`DELETE FROM ${table} WHERE company_code = $1`, [CO]).catch(() => {});
  }
}

(async () => {
  await db.connect();
  try {
    await cleanUp();

    console.log('\n[a page that read nothing saves its one new entry: refused, the list kept]');
    const failedReadCases = [
      ['fct_crm_people', people(12), [person(99, { name: 'New contact' })]],
      ['fct_paving_crm_companies', people(4), [person(98, { name: 'New company' })]],
      ['fct_crm_touches', people(3), [person(97)]],
      ['fct_conschedule_job1', { v: 1, header: { heading: 'Job 1' }, rows: Array.from({ length: 12 }, (_, i) => task(i + 1)) },
        { v: 1, header: { heading: 'Job 1' }, rows: [blankTask(1)] }],
      ['fct_kiewit_conschedule_job7', { v: 1, header: {}, rows: [task(1), task(2), task(3)] },
        { v: 1, header: {}, rows: [Object.assign(blankTask(9), { description: 'typed into the empty row' })] }],
      ['fct_conschedule_templates', [{ id: 't1', name: 'Field build', rows: [task(1)] }],
        [{ id: 't2', name: 'New template', rows: [task(2)] }]],
      ['fct_scale_manual', people(5), [person(50)]],
      ['fct_quarry_sales', Array.from({ length: 16 }, (_, i) => sale(i + 1)), [sale(100)]],
      ['fct_quarry_inventory', { basis: 'final', openings: [{ id: 'o1', tons: 500 }, { id: 'o2', tons: 300 }], adjustments: [{ id: 'a1', tons: -5 }] },
        { basis: 'final', openings: [{ id: 'o9', tons: 10 }], adjustments: [] }],
      ['fct_quarry_lists', { customer: [{ id: 'c1', name: 'Alder' }, { id: 'c2', name: 'Birch' }], product: [{ id: 'q1', name: '2A Stone' }], equipment: [], tasks: [], employees: [], location: [{ id: 'l1', name: 'North Pit' }] },
        { customer: [{ id: 'c9', name: 'New customer' }], product: [], equipment: [], tasks: [], employees: [], location: [] }],
      ['fct_quarry_royalty', { 'North Pit': [{ id: 'own1', name: 'Hale Trust', rate: 5 }, { id: 'own2', name: 'County', rate: 1 }] },
        { 'North Pit': [{ id: 'own9', name: 'New owner', rate: 2 }] }],
      ['fct_quarry_royalty_periods', { '2026-09': { lockedAt: 'x' }, '2026-10': { lockedAt: 'y' } }, { '2026-11': { lockedAt: 'z' } }],
      ['fct_quarry_salestax_periods', { '2026-09': { lockedAt: 'x' }, '2026-10': { lockedAt: 'y' } }, { '2026-11': { lockedAt: 'z' } }],
      ['fct_quarry_monthly_fixed', { 'North Pit': { '2026-10': 9000, '2026-11': 8500 }, 'River Pit': { '2026-11': 4000 } }, { 'River Pit': { '2026-01': 7000 } }],
      ['fct_soe_units', { 'Turf||Install': 'SF', 'Turf||Infill': 'TON', 'Base||Stone': 'TON' }, { 'Turf||Install': 'SY' }],
      ['fct_scheduler_assignments', schedule(30), { version: 1, assignments: { '2026-12-01': [{ id: 'cnew1', resource: 'Man 1', kind: 'emp', jobId: 'j1' }] }, siteTimes: {} }],
      ['fct_scheduler_crews', { version: 1, crews: [{ id: 'cr1', name: 'A', members: [] }, { id: 'cr2', name: 'B', members: [] }, { id: 'cr3', name: 'C', members: [] }] },
        { version: 1, crews: [{ id: 'cr9', name: 'New crew', members: [] }] }],
      ['fct_intercompany_companies', [{ id: 'ic1', name: 'Nu Logistics' }, { id: 'ic2', name: 'River Haul' }], [{ id: 'ic9', name: 'Added' }]],
      ['fct_lucius_locations', [{ name: 'Area A', lat: 1, lng: 2, radiusMiles: 10 }, { name: 'Area B', lat: 3, lng: 4, radiusMiles: 5 }], [{ name: 'Area C', lat: 5, lng: 6, radiusMiles: 5 }]],
    ];
    const details = {};
    for (const [key, before, sent] of failedReadCases) {
      await seed(key, before);
      const r = await put(key, sent);
      assert(`${key}: refused (409 Reload, with the counts)`, isWipe(r), JSON.stringify(r));
      assert(`${key}: the stored list is as it was`, same(await stored(key), before));
      details[key] = (r.body && r.body.detail) || '';
    }
    const doubled = Object.keys(details).filter(k => /\bsaved saved\b/.test(details[k]));
    assert('no refusal says "saved" twice (the message puts "saved" before what it names)', doubled.length === 0,
      JSON.stringify(doubled.map(k => details[k])));
    assert('the crews refusal names them once: "erased 3 saved crews"', /erased 3 saved crews that/.test(details.fct_scheduler_crews), details.fct_scheduler_crews);
    assert('the locations refusal: "erased 2 saved locations"', /erased 2 saved locations that/.test(details.fct_lucius_locations), details.fct_lucius_locations);
    assert('Paving\'s companies are named without schools (it has none)',
      /erased 4 saved companies that/.test(details.fct_paving_crm_companies), details.fct_paving_crm_companies);
    await seed('fct_crm_companies', people(4));
    const turfCompanies = await put('fct_crm_companies', [person(98)]);
    assert('Turf\'s companies list holds its schools, and says so',
      /erased 4 saved companies and schools that/.test(turfCompanies.body && turfCompanies.body.detail), JSON.stringify(turfCompanies.body));
    const peopleRefusal = await (async () => { await seed('fct_crm_people', people(12)); return put('fct_crm_people', [person(99)]); })();
    assert('the detail names what would have been lost',
      /erased 12 saved contacts/.test(peopleRefusal.body && peopleRefusal.body.detail), JSON.stringify(peopleRefusal.body));
    assert('the counts: 12 stored, none kept, 1 added',
      same(peopleRefusal.body && peopleRefusal.body.wipe, { stored: 12, kept: 0, added: 1 }), JSON.stringify(peopleRefusal.body));

    console.log('\n[keeping less than half while adding: refused]');
    await seed('fct_crm_people', people(12));
    const fiveOfTwelve = await put('fct_crm_people', [...people(5), person(77)]);
    assert('5 of 12 contacts kept, one added: refused', isWipe(fiveOfTwelve), JSON.stringify(fiveOfTwelve));
    const sixOfTwelve = await put('fct_crm_people', [...people(6), person(77)]);
    assert('6 of 12 kept, one added: saved (half is kept)', ok(sixOfTwelve), JSON.stringify(sixOfTwelve));

    console.log('\n[ordinary saves go as before]');
    await seed('fct_crm_people', people(12));
    assert('add one contact', ok(await put('fct_crm_people', [...people(12), person(13)])));
    assert('edit one contact', ok(await put('fct_crm_people', [...people(12).slice(0, 11), person(12, { phone: '555' })])));
    assert('delete one contact', ok(await put('fct_crm_people', people(11))));
    await seed('fct_crm_people', people(12));
    assert('eight deletes in one save (nothing added)', ok(await put('fct_crm_people', people(4))));
    await seed('fct_crm_people', people(3));
    assert('the last contacts deleted one by one: 3 -> 2', ok(await put('fct_crm_people', people(2))));
    assert('2 -> 1', ok(await put('fct_crm_people', people(1))));
    assert('1 -> none', ok(await put('fct_crm_people', [])));
    assert('then one added to the empty list', ok(await put('fct_crm_people', [person(40)])));
    await seed('fct_crm_people', people(12));
    const reimported = people(12).map((p, i) => Object.assign({}, p, { id: 'new' + i }));
    assert('the same 12 contacts re-imported with new ids (Replace all of the same file)', ok(await put('fct_crm_people', reimported)));
    await seed('fct_quarry_sales', Array.from({ length: 12 }, (_, i) => { const { id, ...s } = sale(i + 1); return s; }));
    const minted = Array.from({ length: 12 }, (_, i) => Object.assign(sale(i + 1), { id: 'minted-' + i }));
    minted[3].tons = 99;
    assert('sales stored without ids, given ids at load, one edited', ok(await put('fct_quarry_sales', minted)));
    await seed('fct_quarry_sales', Array.from({ length: 16 }, (_, i) => sale(i + 1)));
    assert('Delete N Rows: 16 sales down to 3', ok(await put('fct_quarry_sales', Array.from({ length: 3 }, (_, i) => sale(i + 1)))));
    await seed('fct_conschedule_job2', { v: 1, header: {}, rows: [blankTask(1), blankTask(2)] });
    assert('a template applied over a schedule of two empty rows',
      ok(await put('fct_conschedule_job2', { v: 1, header: {}, rows: [task(31), task(32), task(33)] })));
    await seed('fct_conschedule_job3', { v: 1, header: {}, rows: Array.from({ length: 12 }, (_, i) => task(i + 1)) });
    assert('a schedule cleared (every row deleted, nothing added)',
      ok(await put('fct_conschedule_job3', { v: 1, header: {}, rows: [] })));
    await seed('fct_scheduler_assignments', schedule(60));
    const moved = schedule(60);
    // A crew of eight moved to another job: new ids.
    let n = 0;
    for (const d of Object.keys(moved.assignments)) {
      moved.assignments[d] = moved.assignments[d].map(b => (n++ < 8 ? Object.assign({}, b, { id: 'mv' + n, jobId: 'j9' }) : b));
    }
    assert('a crew of eight moved to another job (60 bookings)', ok(await put('fct_scheduler_assignments', moved)));
    await seed('fct_scheduler_assignments', schedule(8));
    const small = schedule(8);
    const d0 = Object.keys(small.assignments)[0];
    small.assignments[d0] = small.assignments[d0].map(b => Object.assign({}, b, { id: 'mv-' + b.id }));
    const otherDays = Object.keys(small.assignments).slice(1, 6);
    otherDays.forEach(d => { small.assignments[d] = small.assignments[d].map(b => Object.assign({}, b, { id: 'mv-' + b.id, jobId: 'j8' })); });
    assert('a company just starting (8 bookings) moves most of them', ok(await put('fct_scheduler_assignments', small)));
    await seed('fct_quarry_royalty_periods', { '2026-08': { a: 1 }, '2026-09': { a: 1 }, '2026-10': { a: 1 } });
    assert('a locked month unlocked', ok(await put('fct_quarry_royalty_periods', { '2026-08': { a: 1 }, '2026-09': { a: 1 } })));
    assert('a month locked', ok(await put('fct_quarry_royalty_periods', { '2026-08': { a: 1 }, '2026-09': { a: 1 }, '2026-11': { a: 2 } })));
    await seed('fct_soe_units', { a: 'SF', b: 'SY', c: 'TON', d: 'EA', e: 'LF', f: 'SF', g: 'SY' });
    assert('a unit changed', ok(await put('fct_soe_units', { a: 'SY', b: 'SY', c: 'TON', d: 'EA', e: 'LF', f: 'SF', g: 'SY' })));
    assert('a unit cleared', ok(await put('fct_soe_units', { a: 'SY', b: 'SY', c: 'TON', d: 'EA', e: 'LF', f: 'SF' })));

    console.log('\n[where the screen can change what it shows after a failed read: refused even without an add]');
    await seed('fct_soe_units', { a: 'SF', b: 'SY', c: 'TON', d: 'EA', e: 'LF', f: 'SF', g: 'SY' });
    const sameUnit = await put('fct_soe_units', { a: 'SF' });
    assert('a unit set again to what it was, after a failed read (7 stored): refused', isWipe(sameUnit), JSON.stringify(sameUnit));
    await seed('fct_quarry_royalty_periods', { '2026-05': {}, '2026-06': {}, '2026-07': {}, '2026-08': {}, '2026-09': {}, '2026-10': {} });
    const relock = await put('fct_quarry_royalty_periods', { '2026-10': { lockedAt: 'again' } });
    assert('a locked month locked again after a failed read (6 locked): refused', isWipe(relock), JSON.stringify(relock));
    await seed('fct_scheduler_assignments', schedule(30));
    // The scheduler's failed re-read: the merge against "nothing stored"
    // leaves only the booking this tab edited, its id unchanged.
    const one = schedule(30);
    const firstDay = Object.keys(one.assignments)[0];
    const kept = Object.assign({}, one.assignments[firstDay][0], { costCode: 'Edited' });
    const reread = await put('fct_scheduler_assignments', { version: 1, assignments: { [firstDay]: [kept] }, siteTimes: {} });
    assert('the scheduler saving only its one edited booking over 30 (+2 site times): refused', isWipe(reread), JSON.stringify(reread));
    assert('every booking kept', same(await stored('fct_scheduler_assignments'), schedule(30)));

    console.log('\n[the quarry tabs weigh their own rows only]');
    const own = Array.from({ length: 12 }, (_, i) => ({ id: 'd' + i, date: '2026-11-10', hours: 8 }));
    const payroll = Array.from({ length: 20 }, (_, i) => ({ id: `tsq-${i}-row`, date: '2026-11-11', hours: 4 }));
    await seed('fct_quarry_daily', [...own, ...payroll]);
    const upToDate = own.map((r, i) => (i === 0 ? Object.assign({}, r, { hours: 9 }) : r));
    assert('an up-to-date daily tab edits one of its rows after payroll added 20: saved',
      ok(await put('fct_quarry_daily', upToDate)));
    const dailyNow = await stored('fct_quarry_daily');
    assert('payroll\'s rows are still stored after it', payroll.every(p => dailyNow.some(r => r.id === p.id)));
    await seed('fct_quarry_daily', [...own, ...payroll]);
    const wipeOwn = await put('fct_quarry_daily', [{ id: 'dnew', date: '2026-12-01', hours: 8 }]);
    assert('a daily tab that read nothing saves one new row: refused (payroll\'s rows do not hide it)', isWipe(wipeOwn), JSON.stringify(wipeOwn));
    const formRows = Array.from({ length: 9 }, (_, i) => ({ id: `qss-${i}-row`, tons: 3 }));
    await seed('fct_quarry_sales', [...Array.from({ length: 5 }, (_, i) => sale(i + 1)), ...formRows]);
    const salesWipe = await put('fct_quarry_sales', [sale(100)]);
    assert('a sales tab that read nothing, the form rows the majority: refused', isWipe(salesWipe), JSON.stringify(salesWipe));

    console.log('\n[the CRM logs: entries past the page\'s age-out are not counted]');
    // Every "Log it" and status move drops, in the same save, the entries past
    // 730 (touches) or 400 days (moves). What a tab on the old page sends:
    // no ?force=1, no base.
    for (const [key, noun, entry, age] of [['fct_crm_touches', 'touches', touch, 730], ['fct_crm_status_log', 'status changes', move, 400]]) {
      for (const [old, n] of [[4, 6], [5, 5], [7, 12]]) {
        const log = Array.from({ length: n }, (_, i) => entry(`${key}-${i}`, i < old ? ago(age + 5 + i) : ago(3 + i)));
        await seed(key, log);
        const sent = [...log.slice(old), entry(`${key}-new`, ago(0))];
        const r = await put(key, sent);
        assert(`${noun}: a save that ages ${old} of ${n} stored out and adds one, from an old tab: saved`, ok(r), JSON.stringify(r));
        assert('  stored: the recent ones and the new one', same(await stored(key), sent), JSON.stringify((await stored(key) || []).map(e => e.id)));
      }
      // A copy missing what colleagues logged since is still refused, its
      // age-out or not.
      const oldSix = Array.from({ length: 6 }, (_, i) => entry(`${key}-old${i}`, ago(age + 70 + i)));
      const colleagues = Array.from({ length: 10 }, (_, i) => entry(`${key}-col${i}`, ago(0, i + 1)));
      await seed(key, [...oldSix, ...colleagues]);
      const behind = await put(key, [entry(`${key}-mine`, ago(0))]);
      assert(`${noun}: a save from a copy without the 10 colleagues logged since, its age-out dropping 6 old: refused`, isWipe(behind), JSON.stringify(behind));
      assert('  the counts are the 10, not the 6 aged out', same(behind.body && behind.body.wipe, { stored: 10, kept: 0, added: 1 }),
        JSON.stringify(behind.body));
      assert('  stored as it was', same(await stored(key), [...oldSix, ...colleagues]));
      const mine = [entry(`${key}-m1`, ago(4)), entry(`${key}-m2`, ago(4))];
      await seed(key, [...oldSix, ...mine, ...colleagues]);
      const behind2 = await put(key, [...mine, entry(`${key}-mine2`, ago(0))]);
      assert(`${noun}: the same keeping its own 2 of the 12 recent: refused`, isWipe(behind2), JSON.stringify(behind2));
      assert('  stored as it was', same(await stored(key), [...oldSix, ...mine, ...colleagues]));
    }
    assert('a touches refusal names what would be lost: "erased 10 saved logged touches"',
      await (async () => {
        await seed('fct_crm_touches', [touch('o1', ago(800)), touch('o2', ago(800)), ...Array.from({ length: 10 }, (_, i) => touch('c' + i, ago(1)))]);
        const r = await put('fct_crm_touches', [touch('n', ago(0))]);
        return /erased 10 saved logged touches that/.test(r.body && r.body.detail);
      })());
    // Counted from 2 days short of the page's age, so a clock up to 2 days
    // ahead of the server's drops only what is not counted.
    for (const [key, entry, age] of [['fct_crm_touches', touch, 730], ['fct_crm_status_log', move, 400]]) {
      const two = at => [entry('b1', at), entry('b2', at)];
      const cases = [
        [`${age - 2} days less an hour`, ago(age - 3, 23), false],
        [`${age - 2} days and an hour`, ago(age - 2, 1), true],
        [`${age} days less an hour (the page keeps them)`, ago(age - 1, 23), true],
        [`${age} days and an hour (the page drops them)`, ago(age, 1), true],
      ];
      for (const [label, at, saves] of cases) {
        await seed(key, two(at));
        const r = await put(key, [entry('b9', ago(0))]);
        assert(`${key}: both stored entries ${label} old, a save without them: ${saves ? 'saved' : 'refused'}`,
          saves ? ok(r) : isWipe(r), JSON.stringify(r));
      }
    }
    await seed('fct_crm_touches', [{ id: 'x1', person_id: 'P1', note: 'no time' }, touch('x2', 'not a date')]);
    assert('touches whose time cannot be read count: a save without them is refused',
      isWipe(await put('fct_crm_touches', [touch('x9', ago(0))])));
    await seed('fct_paving_crm_touches', [touch('p1', ago(800)), touch('p2', ago(800))]);
    assert('Paving\'s touches the same: two past the age, a save without them saved', ok(await put('fct_paving_crm_touches', [touch('p9', ago(0))])));
    await seed('fct_kiewit_crm_status_log', [move('k1', ago(450)), move('k2', ago(450))]);
    assert('Kiewit\'s status changes the same', ok(await put('fct_kiewit_crm_status_log', [move('k9', ago(0))])));
    await seed('fct_crm_people', [person(1, { at: ago(900) }), person(2, { at: ago(900) })]);
    assert('the other CRM lists count every entry, whatever its time: refused',
      isWipe(await put('fct_crm_people', [person(3)])));

    console.log('\n[royalty owners with no rate and no floor, which the page drops at its read, are not counted]');
    // quarry.html saves a new owner at once with rate and floor 0, and drops
    // every such owner from its copy at the next read.
    await seed('fct_quarry_royalty', { 'North Pit': [owner('a', 'Hale Family Trust', 0), owner('b', 'County Land Co', 0)] });
    const named = await put('fct_quarry_royalty', { 'North Pit': [owner('n1', 'Royalty', 0)] });
    assert('two owners named, no rate or floor yet, then "+ Add owner" from the page that dropped them: saved', ok(named), JSON.stringify(named));
    await seed('fct_quarry_royalty', { 'North Pit': [owner('a', 'Hale', 0)], 'River Pit': [owner('b', 'River Estate', 0)] });
    const split = await put('fct_quarry_royalty', { 'River Pit': [owner('n2', 'Royalty', 0)] });
    assert('one such owner on each of two pits, an add on River Pit: saved', ok(split), JSON.stringify(split));
    await seed('fct_quarry_royalty', { 'North Pit': [{ id: 'a', name: 'No rate typed' }, { id: 'b', name: 'Junk', rate: 'n/a', floor: null },
      { id: 'c', name: 'Cleared', rate: '0', floor: '' }, { id: 'd', name: 'Rounds to nothing', rate: 0.00004, floor: 0 }] });
    const junk = await put('fct_quarry_royalty', { 'North Pit': [owner('n3', 'Royalty', 0)] });
    assert('a rate or floor missing, not a number, or 0 at four places counts as none: saved', ok(junk), JSON.stringify(junk));
    const rated = { 'North Pit': [owner('a', 'A', 5), owner('b', 'B', 2)], 'River Pit': [owner('c', 'C', 4)] };
    await seed('fct_quarry_royalty', rated);
    const blind = await put('fct_quarry_royalty', { 'North Pit': [owner('n4', 'Royalty', 0)] });
    assert('an add from a failed read over 3 owners with rates: still refused', isWipe(blind)
      && same(blind.body.wipe, { stored: 3, kept: 0, added: 1 }), JSON.stringify(blind));
    assert('  stored as it was', same(await stored('fct_quarry_royalty'), rated));
    await seed('fct_quarry_royalty', { 'North Pit': [owner('a', 'A', 0, 1.25), owner('b', 'B', '0', '0.5')] });
    assert('owners with a floor and no rate count: refused',
      isWipe(await put('fct_quarry_royalty', { 'North Pit': [owner('n5', 'Royalty', 0)] })));
    // result.json "royaltymixed": North Pit has 3 owners with rates, River Pit
    // 4 named whose rates are not in yet.
    const mixed = {
      'North Pit': [owner('n1', 'Hale Family Trust', 5), owner('n2', 'County Land Co', 2), owner('n3', 'Energy Rights LLC', 1)],
      'River Pit': [owner('r1', 'Riverside Estate', 0), owner('r2', 'Mill Creek Assoc', 0), owner('r3', 'Township', 0), owner('r4', 'Ward Heirs', 0)],
    };
    await seed('fct_quarry_royalty', mixed);
    const mixedAdd = await put('fct_quarry_royalty', { 'North Pit': [...mixed['North Pit'], owner('n9', 'Royalty', 0)] });
    assert('"royaltymixed": "+ Add owner" on North Pit from the page, which holds its 3: saved', ok(mixedAdd), JSON.stringify(mixedAdd));
    await seed('fct_quarry_royalty', mixed);
    const mixedBlind = await put('fct_quarry_royalty', { 'River Pit': [owner('n10', 'Royalty', 0)] });
    assert('  an add over it from a failed read: refused, the 3 with rates counted',
      isWipe(mixedBlind) && same(mixedBlind.body.wipe, { stored: 3, kept: 0, added: 1 }), JSON.stringify(mixedBlind));

    console.log('\n[entries not counted still hold a small list above the size floors]');
    // A page that read the list had them too. Without them a list of one
    // owner with a rate and one without, or of five recent touches and two
    // old, fell under the floors (2 to replace, 6 to halve), and a tab that
    // had not read it erased what counts. The loss is counted in what counts.
    const hale = { 'North Pit': [owner('h1', 'Hale Family Trust', 5), owner('h2', 'County Land Co', 0)] };
    await seed('fct_quarry_royalty', hale);
    const haleBlind = await put('fct_quarry_royalty', { 'North Pit': [owner('n11', 'Royalty', 0)] });
    assert('royalty: an owner with a rate beside one without, an add from a failed read: refused',
      isWipe(haleBlind) && same(haleBlind.body.wipe, { stored: 1, kept: 0, added: 1 }), JSON.stringify(haleBlind));
    assert('  stored as it was', same(await stored('fct_quarry_royalty'), hale));
    assert('  the refusal names the one owner with a rate', /erased 1 saved royalty owners that/.test(haleBlind.body && haleBlind.body.detail));
    const haleAdd = { 'North Pit': [owner('h1', 'Hale Family Trust', 5), owner('n12', 'Royalty', 0)] };
    const haleOk = await put('fct_quarry_royalty', haleAdd);
    assert('  "+ Add owner" from the page, which holds Hale and dropped the other at its read: saved',
      ok(haleOk) && same(await stored('fct_quarry_royalty'), haleAdd), JSON.stringify(haleOk));
    const sixOwners = {
      'North Pit': [owner('s1', 'A', 5), owner('s2', 'B', 2), owner('s3', 'C', 1)],
      'River Pit': [owner('s4', 'D', 0), owner('s5', 'E', 0), owner('s6', 'F', 0)],
    };
    await seed('fct_quarry_royalty', sixOwners);
    const sixBehind = await put('fct_quarry_royalty', { 'North Pit': [owner('s1', 'A', 5), owner('n13', 'Royalty', 0)] });
    assert('royalty: 3 owners with rates and 3 without, a save keeping 1 of the 3 and adding one: refused',
      isWipe(sixBehind) && same(sixBehind.body.wipe, { stored: 3, kept: 1, added: 1 }), JSON.stringify(sixBehind));
    assert('  stored as it was', same(await stored('fct_quarry_royalty'), sixOwners));
    const sixAdd = { 'North Pit': [...sixOwners['North Pit'], owner('n14', 'Royalty', 0)] };
    assert('  "+ Add owner" from the page, which holds the 3: saved', ok(await put('fct_quarry_royalty', sixAdd))
      && same(await stored('fct_quarry_royalty'), sixAdd));
    const sevenNone = { 'North Pit': Array.from({ length: 7 }, (_, i) => owner('z' + i, 'Owner ' + i, 0)) };
    await seed('fct_quarry_royalty', sevenNone);
    const noneLost = await put('fct_quarry_royalty', { 'North Pit': [owner('n15', 'Royalty', 0)] });
    assert('royalty: 7 owners, none with a rate or floor, an add from a failed read: saved (nothing that counts is lost)',
      ok(noneLost), JSON.stringify(noneLost));
    for (const [key, noun, entry, age] of [['fct_crm_touches', 'touches', touch, 730], ['fct_crm_status_log', 'status changes', move, 400]]) {
      const recent = Array.from({ length: 5 }, (_, i) => entry(`${key}-r${i}`, ago(1 + i)));
      const old2 = [entry(`${key}-o1`, ago(age + 10)), entry(`${key}-o2`, ago(age + 11))];
      await seed(key, [...old2, ...recent]);
      const behind = await put(key, [...recent.slice(0, 2), entry(`${key}-s`, ago(0))]);
      assert(`${noun}: 5 recent and 2 old, a save from a copy holding 2 of the 5, its age-out dropping the 2 old: refused`,
        isWipe(behind) && same(behind.body.wipe, { stored: 5, kept: 2, added: 1 }), JSON.stringify(behind));
      assert('  stored as it was', same(await stored(key), [...old2, ...recent]));
      const upToDate = [...recent, entry(`${key}-u`, ago(0))];
      assert(`${noun}: the same log, the page's own save holding the 5 and ageing out the 2: saved`,
        ok(await put(key, upToDate)) && same(await stored(key), upToDate));
      const one = entry(`${key}-one`, ago(2));
      const old6 = Array.from({ length: 6 }, (_, i) => entry(`${key}-oo${i}`, ago(age + 20 + i)));
      await seed(key, [...old6, one]);
      const blindOne = await put(key, [entry(`${key}-b`, ago(0))]);
      assert(`${noun}: 1 recent and 6 old, an add from a failed read: refused`,
        isWipe(blindOne) && same(blindOne.body.wipe, { stored: 1, kept: 0, added: 1 }), JSON.stringify(blindOne));
      assert('  stored as it was', same(await stored(key), [...old6, one]));
      const keepsOne = [one, entry(`${key}-b2`, ago(0))];
      assert(`${noun}: the same log, the page's own save holding the 1: saved`,
        ok(await put(key, keepsOne)) && same(await stored(key), keepsOne));
      // A log is only ever added to: a save that keeps none of even one
      // recent entry is from a tab without it. Here a colleague's save aged
      // the old ones out, and their call is all that is stored.
      const theirs = [entry(`${key}-theirs`, ago(0, 2))];
      await seed(key, theirs);
      const staleOne = await put(key, [entry(`${key}-mine`, ago(0))]);
      assert(`${noun}: a colleague's one recent entry alone, a save from a copy without it: refused`,
        isWipe(staleOne) && same(staleOne.body.wipe, { stored: 1, kept: 0, added: 1 }), JSON.stringify(staleOne));
      assert('  stored as it was', same(await stored(key), theirs));
      const withTheirs = [...theirs, entry(`${key}-mine2`, ago(0))];
      assert(`${noun}: the same, from the page that holds it: saved`, ok(await put(key, withTheirs)) && same(await stored(key), withTheirs));
      await seed(key, []);
      assert(`${noun}: the first entry of an empty log: saved`, ok(await put(key, [entry(`${key}-first`, ago(0))])));
    }
    assert('a one-entry refusal on a log names it: "erased 1 saved logged touches"',
      await (async () => {
        await seed('fct_crm_touches', [touch('only', ago(1))]);
        const r = await put('fct_crm_touches', [touch('n1', ago(0))]);
        return /erased 1 saved logged touches that/.test(r.body && r.body.detail);
      })());
    await seed('fct_crm_people', [person(1)]);
    assert('the other CRM lists keep the 2-entry floor: one contact, a save without it, saved',
      ok(await put('fct_crm_people', [person(2)])));

    console.log('\n[a deliberate replace goes through with ?force=1 or a base that matches]');
    await seed('fct_crm_people', people(12));
    assert('Replace all with ?force=1', ok(await put('fct_crm_people', [person(200), person(201)], { force: '1' })));
    await seed('fct_crm_people', people(12));
    const read = await getData('fct_crm_people');
    assert('the same with the updated_at it read as baseUpdatedAt',
      ok(await put('fct_crm_people', [person(202)], null, { baseUpdatedAt: read.body.updated_at })));
    await seed('fct_crm_people', people(12));
    const stale = await put('fct_crm_people', [person(203)], null, { baseUpdatedAt: '2020-01-01T00:00:00.000Z' });
    assert('a stale base is still answered Conflict', stale.code === 409 && stale.body.error === 'Conflict', JSON.stringify(stale));

    console.log('\n[a merge that would wipe is refused]');
    await seed('fct_scheduler_assignments', schedule(30));
    const merge = await patch('fct_scheduler_assignments', { assignments: {} });
    assert('PATCH { assignments: {} } over 30 bookings: refused', isWipe(merge), JSON.stringify(merge));
    assert('the bookings are as they were', same(await stored('fct_scheduler_assignments'), schedule(30)));
    const harmless = await patch('fct_scheduler_assignments', { version: 2 });
    assert('a merge that leaves the bookings: saved', ok(harmless), JSON.stringify(harmless));

    console.log('\n[the trucking endpoint]');
    const trucking = Array.from({ length: 14 }, (_, i) => tr(i + 1));
    await seed('fct_trucking:turf', trucking);
    const trWipe = await putTrucking('turf', [tr(99)]);
    assert('a trucking tab that read nothing saves its one new entry: refused', isWipe(trWipe), JSON.stringify(trWipe));
    assert('the 14 entries are as they were', same(await stored('fct_trucking:turf'), trucking));
    assert('an entry added', ok(await putTrucking('turf', [...trucking, tr(15)])));
    assert('one deleted', ok(await putTrucking('turf', trucking.slice(1))));
    await seed('fct_trucking:paving', [tr(1), tr(2)]);
    const empty = await putTrucking('paving', []);
    assert('an empty list over two: refused as before', empty.code === 409 && empty.body.error === 'Refusing to wipe trucking entries', JSON.stringify(empty));
    await seed('fct_trucking:paving', [tr(1), tr(2), tr(3)]);
    assert('with ?force=1 a replace goes through', ok(await putTrucking('paving', [tr(9)], { force: '1' })));

    console.log('\n[a stored value that cannot be read is not taken for an empty one]');
    await seed('fct_crm_people', people(12));
    failReadOf = CO + ':fct_crm_people';
    const unread = await put('fct_crm_people', [person(1)]);
    failReadOf = null;
    assert('the save is refused (503), not let through', unread.code === 503 && unread.body.error === 'Unavailable', JSON.stringify(unread));
    assert('the contacts are as they were', same(await stored('fct_crm_people'), people(12)));
    await seed('fct_trucking:turf', trucking);
    failReadOf = CO + ':fct_trucking:turf';
    const unreadTr = await putTrucking('turf', [tr(99)]);
    failReadOf = null;
    assert('the same on the trucking endpoint', unreadTr.code === 503, JSON.stringify(unreadTr));

    console.log('\n[the payroll-row guard\'s own read fails: nothing is saved]');
    // The tab read its rows before payroll approved four timesheets; the
    // wipe check's read works (it leaves payroll's rows out by design), the
    // guard's own read, made after it, does not.
    const own3 = [{ id: 'd01', date: '2026-11-10', hours: 8 }, { id: 'd02', date: '2026-11-11', hours: 7 }, { id: 'd03', date: '2026-11-12', hours: 9 }];
    const tsq = [301, 302, 303, 304].map(e => ({ id: `tsq-${e}-1796000000000`, date: '2026-11-12', hours: 8 }));
    const edited = own3.map(r => (r.id === 'd02' ? Object.assign({}, r, { hours: 7.5 }) : r));
    await seed('fct_quarry_daily', [...own3, ...tsq]);
    failGuardReadOf = CO + ':fct_quarry_daily';
    const guardDown = await put('fct_quarry_daily', edited);
    failGuardReadOf = null;
    assert('a Daily edit from a tab that has not seen 4 payroll rows: refused (503 Unavailable), not stored as sent',
      guardDown.code === 503 && guardDown.body && guardDown.body.error === 'Unavailable' && /nothing was saved/.test(guardDown.body.detail || ''),
      JSON.stringify(guardDown));
    assert('  the 4 payroll rows are still stored, and the rest as it was', same(await stored('fct_quarry_daily'), [...own3, ...tsq]),
      JSON.stringify((await stored('fct_quarry_daily') || []).map(r => r.id)));
    // Payroll withdrew a row after the tab read it.
    const withdrawn = { id: 'tsq-601-1796000000000', date: '2026-11-12', hours: 6 };
    await seed('fct_quarry_daily', own3);
    failGuardReadOf = CO + ':fct_quarry_daily';
    const back = await put('fct_quarry_daily', [...edited, withdrawn]);
    failGuardReadOf = null;
    assert('a Daily edit from a tab still holding a withdrawn payroll row: refused (503), the row not put back',
      back.code === 503 && same(await stored('fct_quarry_daily'), own3), JSON.stringify(back));
    // The scale house's loads on Sales Tracking.
    const qss = [7001, 7002, 7003, 7004, 7005, 7006].map(n => ({ id: `qss-${n}-row`, tons: 18, pricePerTon: 12 }));
    await seed('fct_quarry_sales', [sale(1), sale(2), ...qss]);
    failGuardReadOf = CO + ':fct_quarry_sales';
    const salesDown = await put('fct_quarry_sales', [sale(1), sale(2, { tons: 23 }), qss[0]]);
    failGuardReadOf = null;
    assert('a Sales edit from a tab that has not seen 5 loads: refused (503), the 6 loads still stored',
      salesDown.code === 503 && same(await stored('fct_quarry_sales'), [sale(1), sale(2), ...qss]), JSON.stringify(salesDown));
    const tso = { id: 'tso-77-1', date: '2026-11-12', customer: 'CNX', gallons_bags: '400', price_per_unit: '2.5' };
    const obOwn = { id: 'ob-1', date: '2026-11-10', customer: 'CNX', gallons_bags: '100', price_per_unit: '2.5' };
    await seed('dust_other_billing_rows', [obOwn, tso]);
    failGuardReadOf = CO + ':dust_other_billing_rows';
    const obDown = await put('dust_other_billing_rows', [Object.assign({}, obOwn, { gallons_bags: '120' })]);
    failGuardReadOf = null;
    assert('the same on Dust Other Billing: refused (503), payroll\'s row still stored',
      obDown.code === 503 && same(await stored('dust_other_billing_rows'), [obOwn, tso]), JSON.stringify(obDown));
    // As before when the guard can read.
    await seed('fct_quarry_daily', [...own3, ...tsq]);
    const guarded = await put('fct_quarry_daily', edited);
    assert('the same Daily edit with the guard\'s read working: saved', ok(guarded), JSON.stringify(guarded));
    assert('  the edit stored, the 4 payroll rows kept', same(await stored('fct_quarry_daily'), [...edited, ...tsq]),
      JSON.stringify(await stored('fct_quarry_daily')));
    await seed('fct_quarry_daily', own3);
    assert('  and a withdrawn row not put back', ok(await put('fct_quarry_daily', [...edited, withdrawn]))
      && same(await stored('fct_quarry_daily'), edited));
    assert('a refused save is logged with what failed',
      wipeLog.some(l => l.startsWith('[injected-blob-guard] PUT fct_quarry_daily connection lost (test)')), wipeLog.slice(-6).join(' | '));

    // /api/truck-division saves the rows and the lists in one request.
    const office = (id, extra) => Object.assign({ id, task_number: id, actual_date: '2026-11-20', driver: 'Nick', total_hours: '8',
      haul_fee: '121', customer: 'Kinkead', notes: '' }, extra || {});
    const tst = { id: 'tst-42-1796000000000', task_number: 'TR-0042', actual_date: '2026-11-21', driver: 'Mike Barr', total_hours: '12.5',
      haul_fee: '121', customer: 'Antero', notes: '' };
    const tdLists = { drivers: ['Nick', 'Mike Barr'], customers: ['Kinkead', 'Antero'], units: [] };
    const tdSent = [office('TR-1001', { notes: 'called ahead' }), office('TR-1002')];
    const tdListsSent = Object.assign({}, tdLists, { drivers: [...tdLists.drivers, 'New Driver'] });
    await seed('fct_truck_division', [office('TR-1001'), office('TR-1002'), tst]);
    await seed('fct_truck_division_lists', tdLists);
    failGuardReadOf = CO + ':fct_truck_division';
    const tdDown = await putTruckDivision(tdSent, tdListsSent);
    failGuardReadOf = null;
    assert('/api/truck-division: a save from a tab that has not seen a payroll row: refused (503 Unavailable)',
      tdDown.code === 503 && tdDown.body && tdDown.body.error === 'Unavailable', JSON.stringify(tdDown));
    assert('  the rows are as they were, the payroll row with them', same(await stored('fct_truck_division'), [office('TR-1001'), office('TR-1002'), tst]),
      JSON.stringify((await stored('fct_truck_division') || []).map(r => r.id)));
    assert('  and so are the lists: nothing of the save was written', same(await stored('fct_truck_division_lists'), tdLists));
    const tdOk = await putTruckDivision(tdSent, tdListsSent);
    // It writes its tables after it has answered (here they refuse a company
    // that is not on file, as the trucking endpoint's do above): let that
    // finish, so its queries and this test's do not share the connection.
    await new Promise(r => setTimeout(r, 300));
    assert('the same save with the guard\'s read working: saved', ok(tdOk), JSON.stringify(tdOk));
    assert('  the edit stored, the payroll row kept, and the lists', same(await stored('fct_truck_division'), [...tdSent, tst])
      && same(await stored('fct_truck_division_lists'), tdListsSent), JSON.stringify(await stored('fct_truck_division')));

    console.log('\n[lists not guarded save as before]');
    await seed('fct_inventory', people(6));
    assert('fct_inventory (its page refuses an unloaded save itself)', ok(await put('fct_inventory', [person(70)])));
    await seed('fct_presence', { u1: { ts: 1 }, u2: { ts: 2 } });
    assert('fct_presence (a heartbeat, replaced whole)', ok(await put('fct_presence', { u3: { ts: 3 } })));
    await seed('fct_crm_news', { items: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }] });
    assert('fct_crm_news (written by the server)', ok(await put('fct_crm_news', { items: [{ id: 'n9' }] })));
    await seed('fct_lists', { employees: [{ name: 'A' }, { name: 'B' }], suppliers: [{ name: 'S' }] });
    assert('fct_lists (its own check refuses only an emptied list)', ok(await put('fct_lists', { employees: [{ name: 'C' }], suppliers: [{ name: 'S' }] })));

    console.log('\n[every refusal is logged]');
    const before = wipeLog.length;
    await seed('fct_crm_opportunities', people(9));
    await put('fct_crm_opportunities', [person(300)]);
    const line = wipeLog.slice(before).find(l => l.startsWith('[wipe-guard] refused'));
    assert('one line: the key, what it keeps of what is stored, the account, the page and the browser',
      Boolean(line) && /fct_crm_opportunities/.test(line) && /keeps 0 of 9 stored, 1 new/.test(line)
        && /user tester \(TESTWIPE\)/.test(line) && /tracker\.html/.test(line) && /TestBrowser/.test(line), line);
  } finally {
    await cleanUp();
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
