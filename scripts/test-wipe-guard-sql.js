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
 *   - ?force=1 and a baseVersion that matches let a deliberate replace
 *     through; a stale base is still answered Conflict;
 *   - a merge (PATCH) that would wipe is refused too;
 *   - the trucking endpoint (/api/trucking) refuses the same save, and still
 *     refuses an empty list as before;
 *   - a stored value the server cannot read is not taken for an empty one:
 *     nothing is saved (503);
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
// A read of the stored value that fails, for the one check that needs it.
let failReadOf = null;
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return db.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  // (Also the read with its version, which a list saved on its version is
  // read with since G5: api/lib/job-version.js readVersioned.)
  if (failReadOf && (/^\s*SELECT value FROM app_data WHERE key = \$1\s*$/.test(text)
      || /^\s*SELECT value, to_char\(updated_at[^)]*\) AS version\s+FROM app_data WHERE key = \$1\s*$/.test(text)) && vals[0] === failReadOf) {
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

// The pages send their build: a schedule save from no build (an old page) is
// refused 401 before anything is weighed (api/lib/page-rev.js). G5 changed
// it from build 5 to build 8: from G5 a list (the CRM's, the templates, the
// scale entries and units, Lucius) is saved whole only by a page of build 8
// (MIN_LIST_REV), on the version it read, as the CSV "Replace all" sends it;
// put() below names that version for a list key, as such a page does.
const JV = require(path.resolve(__dirname, '../api/lib/job-version.js'));
const PAGE_REV = require(path.resolve(__dirname, '../api/lib/page-rev.js'));
const FROM = { referer: 'https://app.example.test/tracker.html', 'user-agent': 'TestBrowser/1.0',
  'x-fct-page-rev': String(Math.max(PAGE_REV.MIN_PAGE_REV, PAGE_REV.MIN_LIST_REV || 0)) };
// Sales Tracking is saved one line at a time since the Quarry page's build 1
// (7B-2, api/lib/quarry-entries.js): a whole save of it is what a tab opened
// before that sends, with no build, and is refused before the wipe guard is
// reached ("This page is out of date…"), whatever it keeps. Sent as such a
// tab sends it here.
const NO_BUILD = new Set(['fct_quarry_sales']);
const isOldTab = r => r.code === 409 && r.body && r.body.error === 'Reload' && !r.body.wipe
  && r.body.detail === PAGE_REV.RELOAD.detail;
const run = (handler, method, query, body) => new Promise((resolve, reject) => {
  const headers = Object.assign({ authorization: 'Bearer t' }, FROM);
  if (query && NO_BUILD.has(query.key)) delete headers['x-fct-page-rev'];
  const req = { method, query: query || {}, headers, body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const LE = require(path.resolve(__dirname, '../api/lib/list-entries.js'));
const put = async (key, value, query, extra) => {
  const body = Object.assign({ value }, extra || {});
  if (LE.isListKey(key) && body.baseVersion === undefined && body.baseUpdatedAt === undefined) body.baseVersion = await versionOf(key);
  return run(dataHandler, 'PUT', Object.assign({ key }, query || {}), body);
};
const patch = (key, fields) => run(dataHandler, 'PATCH', { key }, { fields });
const getData = key => run(dataHandler, 'GET', { key }, null);
const putTrucking = (division, list, query) => run(truckingHandler, 'PUT', Object.assign({ division }, query || {}), { truckingEntries: list });
const seed = (key, value) => db.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
// A job's construction schedule is saved on the version the page read (G1b):
// the version a read with versions=1 hands out.
const versionOf = async key => {
  const r = await db.query(`SELECT ${JV.VERSION_SQL} AS version FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.rows.length ? r.rows[0].version : null;
};
const onVersion = async key => (JV.isScheduleKey(key) ? { baseVersion: await versionOf(key) } : null);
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
      || line.startsWith('[trucking] read before save')) wipeLog.push(line);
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

async function cleanUp() {
  await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await db.query(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]).catch(() => {});
  await db.query(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]).catch(() => {});
}

(async () => {
  await db.connect();
  // The company: a trucking ticket's delete leaves a tombstone, which names it.
  await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Wipe Test') ON CONFLICT (code) DO NOTHING`, [CO]);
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
    for (const [key, before, sent] of failedReadCases) {
      await seed(key, before);
      const r = await put(key, sent, null, await onVersion(key));
      assert(`${key}: refused (409 Reload, with the counts)`, isWipe(r), JSON.stringify(r));
      assert(`${key}: the stored list is as it was`, same(await stored(key), before));
    }
    await seed('fct_quarry_sales', Array.from({ length: 16 }, (_, i) => sale(i + 1)));
    const oldSales = await put('fct_quarry_sales', [sale(100)]);
    assert('fct_quarry_sales: refused before the wipe guard, as a tab from before the one-line page (409 Reload, out of date)',
      isOldTab(oldSales), JSON.stringify(oldSales));
    assert('fct_quarry_sales: the stored list is as it was', same(await stored('fct_quarry_sales'), Array.from({ length: 16 }, (_, i) => sale(i + 1))));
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
    // Sales Tracking: these were whole saves of an ordinary kind; a page sends
    // them as one-line ops now (the server gives a line stored without an id
    // its own at the first read, and Delete N Rows is one multi-op), and the
    // old tab's whole save is refused whatever it keeps.
    await seed('fct_quarry_sales', Array.from({ length: 12 }, (_, i) => { const { id, ...s } = sale(i + 1); return s; }));
    const minted = Array.from({ length: 12 }, (_, i) => Object.assign(sale(i + 1), { id: 'minted-' + i }));
    minted[3].tons = 99;
    assert('sales stored without ids, given ids at load by an old tab, one edited: refused as an old tab', isOldTab(await put('fct_quarry_sales', minted)));
    await seed('fct_quarry_sales', Array.from({ length: 16 }, (_, i) => sale(i + 1)));
    assert('an old tab\'s Delete N Rows, 16 sales down to 3: refused as an old tab, all 16 kept',
      isOldTab(await put('fct_quarry_sales', Array.from({ length: 3 }, (_, i) => sale(i + 1)))) && (await stored('fct_quarry_sales')).length === 16);
    await seed('fct_conschedule_job2', { v: 1, header: {}, rows: [blankTask(1), blankTask(2)] });
    assert('a template applied over a schedule of two empty rows',
      ok(await put('fct_conschedule_job2', { v: 1, header: {}, rows: [task(31), task(32), task(33)] }, null, await onVersion('fct_conschedule_job2'))));
    await seed('fct_conschedule_job3', { v: 1, header: {}, rows: Array.from({ length: 12 }, (_, i) => task(i + 1)) });
    assert('a schedule cleared (every row deleted, nothing added)',
      ok(await put('fct_conschedule_job3', { v: 1, header: {}, rows: [] }, null, await onVersion('fct_conschedule_job3'))));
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
    assert('a sales tab that read nothing, the form rows the majority: refused (as an old tab, before the wipe guard)', isOldTab(salesWipe), JSON.stringify(salesWipe));

    console.log('\n[a deliberate replace goes through with ?force=1 or a base that matches]');
    await seed('fct_crm_people', people(12));
    assert('Replace all with ?force=1', ok(await put('fct_crm_people', [person(200), person(201)], { force: '1' })));
    // G5 changed these from the stamp (baseUpdatedAt), which a list key
    // answers 400 from build 8, to the version the page read. A version is
    // not leave to drop entries, as a matching stamp was: the wipe check
    // weighs a save on its version as it does a schedule's (G1), so the
    // page's Replace all sends ?force=1 with it.
    await seed('fct_crm_people', people(12));
    const read = await getData('fct_crm_people');
    const noForce = await put('fct_crm_people', [person(202)], null, { baseVersion: await versionOf('fct_crm_people') });
    assert('on the version it read, without ?force=1: still weighed, and refused', read.code === 200 && isWipe(noForce), JSON.stringify(noForce));
    assert('…with ?force=1 (what Replace all sends): through',
      ok(await put('fct_crm_people', [person(202)], { force: '1' }, { baseVersion: await versionOf('fct_crm_people') })));
    await seed('fct_crm_people', people(12));
    const stale = await put('fct_crm_people', [person(203)], null, { baseVersion: '2020-01-01T00:00:00.000000Z' });
    assert('a stale base is still answered Conflict', stale.code === 409 && stale.body.error === 'Conflict', JSON.stringify(stale));

    console.log('\n[a merge that would wipe is refused]');
    // The crew Scheduler's bookings take no partial update at all
    // (api/lib/scheduler-entries.js): refused before any merge.
    await seed('fct_scheduler_assignments', schedule(30));
    const merge = await patch('fct_scheduler_assignments', { assignments: {} });
    assert('PATCH { assignments: {} } over 30 bookings: refused', merge.code === 400 || isWipe(merge), JSON.stringify(merge));
    assert('the bookings are as they were', same(await stored('fct_scheduler_assignments'), schedule(30)));
    // The merge's own wipe check, on a guarded list that is patched.
    const months = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`2026-${String(i + 1).padStart(2, '0')}`, 1000 * (i + 1)]));
    await seed('fct_quarry_monthly_fixed', { 'North Pit': months(8) });
    const fixedWipe = await patch('fct_quarry_monthly_fixed', { 'North Pit': {} });
    assert('PATCH emptying 8 monthly fixed costs: refused', isWipe(fixedWipe), JSON.stringify(fixedWipe));
    assert('the monthly fixed costs are as they were', same(await stored('fct_quarry_monthly_fixed'), { 'North Pit': months(8) }));
    const harmless = await patch('fct_quarry_monthly_fixed', { 'River Pit': { '2026-01': 7000 } });
    assert('a merge that leaves them: saved', ok(harmless), JSON.stringify(harmless));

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
    await db.query(`DELETE FROM companies WHERE code = $1`, [CO]).catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
