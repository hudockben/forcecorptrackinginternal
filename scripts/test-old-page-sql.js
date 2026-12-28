#!/usr/bin/env node
'use strict';
/**
 * What a job page left open since before the current build may still do, on
 * the server, over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-old-page-sql.js
 *
 * A tab keeps running the page it loaded until it is reloaded. In December
 * 2026 old copies of Turf's jobs were saved over the stored ones: contract
 * amounts, bid lines and invoices the team had entered were gone. Two ways an
 * open tab does that were reproduced against the server as it stood, with the
 * pages from before two fixes (a page from before the failed-read fix saving
 * its own copy of every job after one failed read of the index; a page from
 * before the archive putting an archived job back and saving every job again
 * on each reload). The server took all of it: nothing in a save said how old
 * the page sending it was.
 *
 * Each job page now names its build on every request (X-FCT-Page-Rev), and
 * the server holds a page that names none, or an older one, to this
 * (api/lib/page-rev.js). Checked here:
 *
 *   - PUT and PATCH /api/data/<a job's record>, on all three divisions: a
 *     save, a delete and a partial update are refused (409 Reload) and the
 *     record is left as it was; from a page of the current build they go as
 *     before;
 *   - PUT /api/bid-items: a bid line is refused, the bid and the index's
 *     stamp left as they were. A page that names no build is answered 404
 *     with the same line (the pages from before the build was named save the
 *     whole job on a 404, and show that save's refusal: reload); one that
 *     names a build the server no longer takes, 409;
 *   - PUT /api/data/<a job index>: answered ok, the stamp moved, the list of
 *     jobs and of archived jobs left as stored — and no index made where
 *     there was none; from a current page the list is stored;
 *   - the other ways to the list of jobs, which no page has used in a long
 *     while, are shut to it too: a partial update of the index, a save of the
 *     old single list (a job on it with no record is still put back as a job
 *     by the pages), and a save of the jobs table (PUT /api/projects, whose
 *     whole-list form deletes the jobs left out);
 *   - what an out-of-date job page reads (named by its Referer): an archived
 *     job as a deleted one, in the batch read and read alone, and not listed
 *     among the stored jobs; the old single list as empty. A current page,
 *     another page (Intercompany reads job records too) and a request that
 *     names no page read all of it as stored;
 *   - what goes with a job is not deleted for it either: a whole job's daily
 *     entries (DELETE /api/daily-rows by job, and /api/projects), its
 *     documents and its Procurement rows, nor a sub code's entries across the
 *     jobs — the other half of each, the job's record or its bid lines, it
 *     cannot save. One daily entry at a time it still adds, changes and
 *     deletes — but adds none to a job that has no record (a job it made was
 *     refused, and its entries would be kept under a job no page lists):
 *     answered 404, which a page shows as not saved, where a 409 on a daily
 *     entry it takes for done;
 *   - nothing else is held back: a save of the pick lists, with no build
 *     named, goes as before;
 *   - every refusal is logged, one line each: what was refused, the account
 *     the tab is signed in as and its company, the build the page named and
 *     its browser — how the tabs still on an old build are found, when nobody
 *     can be asked to reload every device. What is let through logs nothing;
 *   - the three job pages name a build the server takes, on every request to
 *     this site's API and on no other;
 *   - build 5: builds 3 and 4 are out of date at every level, admin's and
 *     level 3's build 3 included (their job saves, bid lines, partial updates
 *     and their index's list are refused or held back, the job index names
 *     build 5 to everyone), and build 5 saves, naming the version it read;
 *   - a job's construction schedule and the division's bonus settings are
 *     held to the build too: an old page's schedule save is answered 401
 *     with the reload line and the cookie fct_signout_note=old-page (every
 *     old build signs out on a 401; the sign-in page then says why), its
 *     bonus save 409; build 5's land, with no cookie;
 *   - so are Cost Tracking's rows and the Scale of Economy units, which a
 *     page saves beside a job's record, in all four divisions: a save or a
 *     partial update from a page that names no build, an older one or none
 *     at all is refused (409 Reload) and logged, the record as stored; a job
 *     set Complete on such a page leaves the job and its rows as they were
 *     (its rows' save was taken while the job's was refused); a page of the
 *     current build saves them as before, below level 3 with the bid
 *     figures kept as stored; a write made on the server's own side (Mathis,
 *     which names the current build) is taken; a Procore estimate's import,
 *     which saves the job's record alone, is refused with it;
 *   - nor does Procurement take from such a page what it holds of the bid:
 *     the send it offers after an import (of an added line, or of lines the
 *     estimate only re-quantified) or after a bid line's refused edit is
 *     refused whole (409 Reload, the line as `message`, which the sheet
 *     shows), and so is a row's bid figures at send ("Use bid qty": 409
 *     stale_bid, which has the sheet put the row's cells back), on one row,
 *     on several, or on a row added; its other changes to the sheet are
 *     taken; a page of the current build, and Mathis, send and set them;
 *   - one daily entry at a time is taken from builds 2 to 5 as before, never
 *     answered 409; a whole job's entries go only for build 5;
 *   - what such a page sends that changes nothing is answered ok, nothing
 *     written: its job as it was sent it (the save that follows an Inventory
 *     entry's edit, which is taken), and a schedule with only the cleanup
 *     the page makes of it as it opens it (refused, that signed the tab out);
 *   - its save of the job index lists a job again that has a record, not
 *     deleted nor archived, which the stored list lost (kept as stored, the
 *     page saved its list again at every read of the jobs);
 *   - its save of the trucking list and of the inventory keeps an entry's
 *     link to a Daily Tracking row still there where it cuts it (it cuts the
 *     link before it deletes a sub code's rows, a delete that is refused),
 *     and a row deleted lets go of every entry linked to it.
 *
 * The real handlers run here, their SQL sent to Postgres through a stand-in
 * for the Neon driver; auth and the normalized mirror are stubbed. Only this
 * test's own rows (company TESTOLDPAGE) are written, and they are taken off.
 */

const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');
const Module = require('module');
const { Client } = require('pg');
const pageRev = require('../api/lib/page-rev');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script writes to app_data. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}
const CO = 'TESTOLDPAGE';
const REV = String(pageRev.MIN_PAGE_REV);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
// Equal whatever order their keys come in: Postgres hands a record back with
// its keys in its own order.
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

const db = new Client({ connectionString: url });
// Neon's tagged template, and its sql(text, params) form (the daily rows' bulk insert).
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return db.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return db.query(text, vals).then(r => r.rows);
};

const PAYLOAD = { companyCode: CO, isPlatformAdmin: true, userId: 1, username: 'tester', role: 'admin',
  allowedDivisions: ['turf', 'paving', 'kiewit', 'mansio'] };
const AUTH = path.resolve(__dirname, '../api/lib/auth.js');
const SYNC = path.resolve(__dirname, '../api/lib/sync-normalized.js');
const realAuth = require(AUTH);
// Who the handlers are told is signed in: the platform admin above, unless a
// check names another (as()).
const WHO = { payload: PAYLOAD };
const as = async (payload, fn) => { const was = WHO.payload; WHO.payload = payload; try { return await fn(); } finally { WHO.payload = was; } };
const authStub = Object.assign({}, realAuth, {
  requireAuth: async () => WHO.payload,
  requireDivision: async req => ({ payload: WHO.payload, division: (req.query && req.query.division) || 'turf' }),
  hasDivisionAccess: () => true,
  hasAnyDivisionAccess: () => true,
});
const PAGE_REV_FILE = require.resolve('../api/lib/page-rev');
// The rules as they will be once the server asks every level for the next
// build: the file itself, its MIN_PAGE_REV one more and its
// MIN_PAGE_REV_PRICING (the build taken from admin and level 3) the same. A
// page of today's build is then out of date at every level — and names its
// build, which no out-of-date page does yet.
const nextBuildRules = (() => {
  const src = fs.readFileSync(PAGE_REV_FILE, 'utf8');
  const min = /^const MIN_PAGE_REV = (\d+);$/m.exec(src);
  if (!min) throw new Error('api/lib/page-rev.js: no "const MIN_PAGE_REV = <n>;" line');
  // (A file from before the two builds has none: the check of it below fails.)
  const pricing = /^const MIN_PAGE_REV_PRICING = (\d+);$/m.exec(src);
  const next = Number(min[1]) + 1;
  let raised = src.replace(min[0], `const MIN_PAGE_REV = ${next};`);
  if (pricing) raised = raised.replace(pricing[0], `const MIN_PAGE_REV_PRICING = ${next};`);
  const m = new Module(PAGE_REV_FILE, module);
  m.filename = PAGE_REV_FILE;
  m.paths = Module._nodeModulePaths(path.dirname(PAGE_REV_FILE));
  m._compile(raised, PAGE_REV_FILE);
  return m.exports;
})();
let underNextBuild = false;   // a handler loaded while this is set gets those rules
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === AUTH) return authStub;
  if (resolved === SYNC) return { syncForKey: async () => {} };
  if (resolved === PAGE_REV_FILE && underNextBuild) return nextBuildRules;
  return orig.apply(this, arguments);
};
process.env.DATABASE_URL = url;
const dataHandler = require(path.resolve(__dirname, '../api/data/[key].js'));
const bidHandler  = require(path.resolve(__dirname, '../api/bid-items.js'));
const rowsHandler = require(path.resolve(__dirname, '../api/daily-rows.js'));
const jobsHandler = require(path.resolve(__dirname, '../api/projects.js'));
const docsHandler = require(path.resolve(__dirname, '../api/documents.js'));
const procHandler = require(path.resolve(__dirname, '../api/procurement.js'));
const truckHandler = require(path.resolve(__dirname, '../api/trucking.js'));
// The bid-line handler a second time, under the next build's rules.
const BID_FILE = path.resolve(__dirname, '../api/bid-items.js');
delete require.cache[BID_FILE];
underNextBuild = true;
const bidHandlerNext = require(BID_FILE);
underNextBuild = false;

// Who a request says it is from. A page of the current build names it; one
// left open since before names none (or an older one), and the browser says
// which page it is in the Referer.
const SITE = 'https://app.example.test';
const CURRENT = { 'x-fct-page-rev': REV, referer: SITE + '/tracker.html' };
const OLD_TURF = { referer: SITE + '/tracker.html' };
const NO_PAGE = {};
const run = (handler, method, query, body, from) => new Promise((resolve, reject) => {
  const req = { method, query: query || {}, headers: Object.assign({ authorization: 'Bearer t' }, from || {}), body: body || {} };
  // The headers it sets (a schedule refused from an old page sets a cookie),
  // kept off what JSON.stringify shows of the answer.
  const headers = {};
  const answered = (code, b) => { const r = { code, body: b }; Object.defineProperty(r, 'headers', { value: headers }); resolve(r); };
  const res = {
    setHeader(k, v) { headers[String(k).toLowerCase()] = v; }, status(c) { this._c = c; return this; },
    json(o) { answered(this._c || 200, o); return this; },
    end() { answered(this._c || 200, null); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const put   = (key, value, from)  => run(dataHandler, 'PUT', { key }, { value }, from);
const patch = (key, fields, from) => run(dataHandler, 'PATCH', { key }, { fields }, from);
const get   = (key, from, query)  => run(dataHandler, 'GET', Object.assign({ key }, query || {}), null, from);
const bid   = (jobKey, jobId, item, from) => run(bidHandler, 'PUT',
  { id: item.id, projectId: jobId, projectKey: jobKey }, { bidItem: item, ts: 777 }, from);
// A current page's save names the version it read (api/lib/job-version.js):
// read with versions=1, as the pages read it.
const CURRENT_READ = { 'x-fct-page-rev': REV };
const versionOf = async key => (await get(key, CURRENT_READ, { versions: '1' })).body.version || null;
const putV   = async (key, value, from, more) => run(dataHandler, 'PUT', { key }, Object.assign({ value, baseVersion: await versionOf(key) }, more || {}), from);
const patchV = async (key, fields, from) => run(dataHandler, 'PATCH', { key }, { fields, baseVersion: await versionOf(key) }, from);
const bidV   = async (jobKey, jobId, item, from, more) => run(bidHandler, 'PUT',
  { id: item.id, projectId: jobId, projectKey: jobKey }, Object.assign({ bidItem: item, ts: 777, baseVersion: await versionOf(jobKey) }, more || {}), from);
const seed = (key, value) => db.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stored = async key => {
  const r = await db.query(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.rows.length ? r.rows[0].value : undefined;
};
// The server logs every refusal ("[old-page] refused ..."). The lines are
// kept off this run's output and read where a check asks what fn logged; its
// other warnings go where they went.
const oldPageLog = [];
const warnAsBefore = console.warn;
console.warn = (...args) => {
  const line = args.map(String).join(' ');
  if (line.startsWith('[old-page]')) oldPageLog.push(line); else warnAsBefore.apply(console, args);
};
const logged = async fn => { const from = oldPageLog.length; await fn(); return oldPageLog.slice(from); };
const JOB = (id, name, extra) => Object.assign({ id, 'project-name': name, status: 'Complete', 'contract-amount': '250000',
  invoices: [{ id: 'i1', date: '2026-11-20', amount: '90000', number: '1001' }],
  bidItems: [{ id: 'b1-' + id, cost_code: 'Turf', sub_code: 'Install', quantity: '1000', unit: 'SF', unit_cost: '5', change_orders: [] },
             { id: 'b2-' + id, cost_code: 'Turf', sub_code: 'Infill', quantity: '500', unit: 'SF', unit_cost: '2', change_orders: [] }] }, extra || {});
// The copy an open tab holds: the job as it was before the team's entries.
const STALE = id => ({ id, 'project-name': 'Old copy', status: 'In Progress', 'contract-amount': '', bidItems: [] });
const told = (r, code) => r.code === code && r.body && r.body.error === 'Reload' && /out of date/.test(r.body.detail || '') && /Reload the page/.test(r.body.detail || '');
const isReload = r => told(r, 409);

async function cleanUp() {
  await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const table of ['daily_tracking', 'project_documents', 'procurement_items', 'projects', 'trucking_entries']) {
    await db.query(`DELETE FROM ${table} WHERE company_code = $1`, [CO]);
  }
  await db.query(`DELETE FROM companies WHERE code = $1`, [CO]);
}

(async () => {
  await db.connect();
  try {
    await cleanUp();

    console.log('\n[a job is saved only by a page of the current build]');
    const DIVS = [
      ['Turf', 'fct_project_', 'fct_projects_index', SITE + '/tracker.html'],
      ['Paving', 'fct_paving_project_', 'fct_paving_projects_index', SITE + '/paving.html'],
      ['Kiewit', 'fct_kiewit_project_', 'fct_kiewit_projects_index', SITE + '/kiewit-pinetree.html'],
      ['Mansio', 'fct_mansio_project_', 'fct_mansio_projects_index', SITE + '/kiewit-mansio.html'],
    ];
    for (const [div, prefix, indexKey, page] of DIVS) {
      const key = prefix + 'j1';
      const job = JOB('j1', div + ' job');
      // Each check on the job as the team left it, whatever the one before did.
      const fresh = async () => { await seed(key, job); await seed(indexKey, { ids: ['j1'], _ts: 1000 }); };
      const kept = async () => same(await stored(key), job);
      const old = { referer: page };

      await fresh();
      const whole = await put(key, STALE('j1'), old);
      assert(`${div}: a whole save of the job from a page that names no build is refused (409 Reload)`, isReload(whole), JSON.stringify(whole));
      assert(`${div}:   the record is as it was: contract, bid lines and invoices kept`, await kept(), JSON.stringify(await stored(key)));
      await fresh();
      const del = await put(key, null, old);
      assert(`${div}: so is its delete`, isReload(del) && await kept(), JSON.stringify(del));
      await fresh();
      const part = await patch(key, { invoices: [], invoiced: '' }, old);
      assert(`${div}: and a partial update (its invoices)`, isReload(part) && await kept(), JSON.stringify(part));
      await fresh();
      const line = await bid(key, 'j1', { id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '0', unit_cost: '0' }, old);
      assert(`${div}: a bid line from it is refused: 404, with the same line (such a page then saves the whole job, and shows that save's refusal)`,
        told(line, 404), JSON.stringify(line));
      assert(`${div}:   the bid as it was, and no line added`, await kept(), JSON.stringify((await stored(key) || {}).bidItems));
      assert(`${div}:   the index's stamp as it was`, (await stored(indexKey))._ts === 1000, JSON.stringify(await stored(indexKey)));
      // The build before the one taken from this caller (an admin:
      // MIN_PAGE_REV_PRICING) is the one a tab left open over the last raise
      // that concerned every level is running: the tabs that raise was made
      // for. Below level 3, build 4 (below).
      for (const [what, rev] of [['the build before the one taken from admin', String(pageRev.MIN_PAGE_REV_PRICING - 1)], ['an older build', '0'], ['a build that is no number', 'abc'], ['a negative one', '-1'], ['an empty one', '']]) {
        await fresh();
        const r = await put(key, STALE('j1'), { referer: page, 'x-fct-page-rev': rev });
        assert(`${div}: a page that names ${what} is refused too`, isReload(r) && await kept(), JSON.stringify(r));
      }
      await fresh();
      const noPage = await put(key, STALE('j1'), NO_PAGE);
      assert(`${div}: and a save that names no page at all (no Referer): the build is what counts`, isReload(noPage) && await kept(), JSON.stringify(noPage));

      // (control) A page of the current build saves as before.
      await fresh();
      const cur = { referer: page, 'x-fct-page-rev': REV };
      const edited = Object.assign({}, job, { 'contract-amount': '260000' });
      const ok = await putV(key, edited, cur);
      assert(`${div}: (control) a page of the current build saves the job`, ok.code === 200 && same(await stored(key), edited), JSON.stringify(ok));
      const okPatch = await patchV(key, { invoiced: '90000' }, cur);
      assert(`${div}: (control) and updates part of it`, okPatch.code === 200 && (await stored(key)).invoiced === '90000', JSON.stringify(okPatch));
      const okLine = await bidV(key, 'j1', { id: 'b2-j1', cost_code: 'Turf', sub_code: 'Infill', quantity: '650', unit: 'SF', unit_cost: '2' }, cur);
      const after = await stored(key);
      assert(`${div}: (control) and saves a bid line, the index's stamp moved`, okLine.code === 200
        && Number(after.bidItems.find(b => b.id === 'b2-j1').quantity) === 650 && (await stored(indexKey))._ts === 777, JSON.stringify(okLine));
      const newer = await putV(key, after, { referer: page, 'x-fct-page-rev': String(pageRev.MIN_PAGE_REV + 3) });
      assert(`${div}: (control) as does a page of a newer build than the server asks for`, newer.code === 200, JSON.stringify(newer));
      const okDel = await putV(prefix + 'j1', null, cur);
      assert(`${div}: (control) and deletes it`, okDel.code === 200 && (await stored(key)) === null, JSON.stringify(okDel));
    }

    console.log('\n[a bid line from a page that names a build the server no longer takes]');
    {
      await cleanUp();
      const job = JOB('j1', 'Job one');
      await seed('fct_project_j1', job);
      await seed('fct_projects_index', { ids: ['j1'], _ts: 1000 });
      const NEXT = String(pageRev.MIN_PAGE_REV + 1);
      const bidNext = (item, from) => run(bidHandlerNext, 'PUT',
        { id: item.id, projectId: 'j1', projectKey: 'fct_project_j1' }, { bidItem: item, ts: 777 }, from);
      const LINE = { id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '0', unit: 'SF', unit_cost: '0' };
      assert('(control) the rules of the next build ask for it, of admin too', nextBuildRules.MIN_PAGE_REV === pageRev.MIN_PAGE_REV + 1
        && nextBuildRules.MIN_PAGE_REV_PRICING === pageRev.MIN_PAGE_REV + 1
        && !nextBuildRules.isCurrentPage({ headers: { 'x-fct-page-rev': REV } }) && nextBuildRules.isCurrentPage({ headers: { 'x-fct-page-rev': NEXT } })
        && !nextBuildRules.isCurrentPage({ headers: { 'x-fct-page-rev': REV } }, PAYLOAD, 'turf') && nextBuildRules.isCurrentPage({ headers: { 'x-fct-page-rev': NEXT } }, PAYLOAD, 'turf'));
      const named = await bidNext(LINE, { referer: SITE + '/tracker.html', 'x-fct-page-rev': REV });
      assert('once the server asks for the next build, a bid line from a page of this one is refused 409: it names its build, and shows the reason itself',
        isReload(named) && same(await stored('fct_project_j1'), job), JSON.stringify(named));
      const unnamed = await bidNext(LINE, OLD_TURF);
      assert('  one from a page that names none is still answered 404', told(unnamed, 404) && same(await stored('fct_project_j1'), job), JSON.stringify(unnamed));
      assert('  the index\'s stamp as it was through both', (await stored('fct_projects_index'))._ts === 1000, JSON.stringify(await stored('fct_projects_index')));
      const next = await run(bidHandlerNext, 'PUT', { id: LINE.id, projectId: 'j1', projectKey: 'fct_project_j1' },
        { bidItem: Object.assign({}, LINE, { quantity: '1200', unit_cost: '5' }), ts: 777, baseVersion: await versionOf('fct_project_j1') },
        { referer: SITE + '/tracker.html', 'x-fct-page-rev': NEXT });
      assert('(control) and a page of the next build saves the line', next.code === 200
        && Number((await stored('fct_project_j1')).bidItems.find(b => b.id === 'b1-j1').quantity) === 1200, JSON.stringify(next));
    }

    // REGRESSION (job money, C3): the pages drew job money at every level up
    // to build 2. Build 3 draws it at level 3 and admin only, and sends
    // costFree below that, so the server takes job saves from build 3 on: a
    // Turf level 2 tab of build 2 still has a Unit Cost box, and its line
    // saves are refused with the Reload message rather than taken. The job
    // index's reads name the build (X-FCT-Min-Page-Rev), so a page of this
    // build or later can say it is out of date before a save is refused.
    // Build 5 (versions, api/lib/job-version.js): no build before it names
    // the version a save was read at, so none of them saves a job, at any
    // level, admin's build 3 included; the index names build 5 to everyone.
    console.log('\n[build 3: a page of build 2 is out of date, and the job index says which build is taken]');
    {
      assert('the server takes job saves from build 5 on, from admin and level 3 as from everyone (build 5: versions)',
        pageRev.MIN_PAGE_REV_PRICING === 5 && pageRev.MIN_PAGE_REV === 5, `${pageRev.MIN_PAGE_REV_PRICING} ${pageRev.MIN_PAGE_REV}`);
      await cleanUp();
      const job = JOB('j1', 'Job one');
      await seed('fct_project_j1', job);
      await seed('fct_projects_index', { ids: ['j1'], _ts: 1000 });
      const LINE = { id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '1500', unit: 'SF', unit_cost: '7' };
      const two = await bid('fct_project_j1', 'j1', LINE, { referer: SITE + '/tracker.html', 'x-fct-page-rev': '2' });
      assert('a bid line from a Turf page of build 2 is refused 409 Reload, the bid as it was',
        isReload(two) && same(await stored('fct_project_j1'), job), JSON.stringify(two));
      const twoJob = await put('fct_project_j1', Object.assign({}, job, { 'contract-amount': '1' }), { referer: SITE + '/tracker.html', 'x-fct-page-rev': '2' });
      assert('  and so is its save of the whole job', isReload(twoJob) && same(await stored('fct_project_j1'), job), JSON.stringify(twoJob));
      const three = await bid('fct_project_j1', 'j1', LINE, { referer: SITE + '/tracker.html', 'x-fct-page-rev': '3' });
      assert('an admin\'s page of build 3 is refused too, 409 Reload, the bid as it was (regression: before build 5, taken)',
        isReload(three) && same(await stored('fct_project_j1'), job), JSON.stringify(three));
      const five = await bidV('fct_project_j1', 'j1', LINE, { referer: SITE + '/tracker.html', 'x-fct-page-rev': '5' });
      assert('(control) an admin\'s page of build 5 saves the line', five.code === 200
        && Number((await stored('fct_project_j1')).bidItems.find(b => b.id === 'b1-j1').quantity) === 1500, JSON.stringify(five));
      // What a read answers in its headers.
      const getH = (key, from) => new Promise((resolve, reject) => {
        const headers = {};
        const req = { method: 'GET', query: { key }, headers: Object.assign({ authorization: 'Bearer t' }, from || {}), body: {} };
        const res = {
          setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); }, status(c) { this._c = c; return this; },
          json(o) { resolve({ code: this._c || 200, body: o, headers }); return this; },
          end() { resolve({ code: this._c || 200, body: null, headers }); return this; },
        };
        Promise.resolve(dataHandler(req, res)).catch(reject);
      });
      // G5 changed these from build 5: an admin may change the lists in
      // every division, and from G5 a page before build 8 (MIN_LIST_REV) is
      // refused its whole saves of a list, so the index asks that build of
      // anyone who may change one (test-g5-gate-sql.js; the job floor itself
      // stays 5, as the job saves above show).
      for (const key of ['fct_projects_index', 'fct_paving_projects_index', 'fct_kiewit_projects_index', 'fct_mansio_projects_index']) {
        const r = await getH(key, CURRENT);
        assert(`an admin's read of ${key} names build 8 (X-FCT-Min-Page-Rev), and the browser may read it`,
          r.code === 200 && r.headers['x-fct-min-page-rev'] === '8' && /X-FCT-Min-Page-Rev/.test(r.headers['access-control-expose-headers'] || ''),
          JSON.stringify(r.headers));
      }
      const old = await getH('fct_projects_index', OLD_TURF);
      assert('  a page that names no build reads it as before, the header with it', old.code === 200 && old.body && old.body.value
        && old.headers['x-fct-min-page-rev'] === '8', JSON.stringify(old));
      const other = await getH('fct_project_j1', CURRENT);
      assert('(control) a read of a job record does not name it', other.code === 200 && other.headers['x-fct-min-page-rev'] === undefined,
        JSON.stringify(other.headers));
    }

    // REGRESSION (job money, S8): build 4 draws, below level 3, what the
    // server sends that level where it holds job money back — a bid line's
    // priced mark and percent-complete weight — and sends no money with a
    // daily entry. A tab of build 3 below level 3 would read the lines as
    // unpriced once their prices are not sent, and offer to delete or re-code
    // a priced one: below level 3 the server took job saves from build 4 on,
    // and from build 3 at admin and level 3 (MIN_PAGE_REV_PRICING).
    // REGRESSION (versions, build 5): no build before 5 names the version a
    // save was read at, so builds 3 and 4 are out of date at every level now:
    // a level 3 tab of build 3, taken until build 5, is refused, and build 4
    // is old for everyone.
    console.log('\n[build 5: builds 3 and 4 are out of date at every level; build 5 saves]');
    {
      const L2 = { companyCode: CO, isPlatformAdmin: false, userId: 2, username: 'leveltwo', role: 'level2',
        divisionRoles: { turf: 'level2', paving: 'level2' }, allowedDivisions: ['turf', 'paving'] };
      const L3 = { companyCode: CO, isPlatformAdmin: false, userId: 3, username: 'levelthree', role: 'level2',
        divisionRoles: { turf: 'level3', paving: 'level2' }, allowedDivisions: ['turf', 'paving'] };
      const B = rev => ({ referer: SITE + '/tracker.html', 'x-fct-page-rev': rev });
      const BP = rev => ({ referer: SITE + '/paving.html', 'x-fct-page-rev': rev });
      const job = JOB('j1', 'Job one', { status: 'In Progress' });
      const pjob = JOB('p1', 'Paving one', { status: 'In Progress' });
      const fresh = async () => {
        await cleanUp();
        await seed('fct_project_j1', job);
        await seed('fct_projects_index', { ids: ['j1'], _ts: 1000 });
        await seed('fct_paving_project_p1', pjob);
        await seed('fct_paving_projects_index', { ids: ['p1'], _ts: 1000 });
      };
      // As the pages send them: below level 3 with costFree, and from build 5
      // on, the version the page read (an old build sends none).
      const putFrom = async (key, value, from) => run(dataHandler, 'PUT', { key },
        Object.assign({ value, costFree: true }, from['x-fct-page-rev'] === '5' ? { baseVersion: await versionOf(key) } : {}), from);
      const lineFrom = async (item, from) => run(bidHandler, 'PUT', { id: item.id, projectId: 'j1', projectKey: 'fct_project_j1' },
        Object.assign({ bidItem: item, ts: 777, costFree: true }, from['x-fct-page-rev'] === '5' ? { baseVersion: await versionOf('fct_project_j1') } : {}), from);
      const pinFrom = async (from) => run(dataHandler, 'PATCH', { key: 'fct_project_j1' },
        Object.assign({ fields: { pinned: true } }, from['x-fct-page-rev'] === '5' ? { baseVersion: await versionOf('fct_project_j1') } : {}), from);
      const noted = (j, note) => Object.assign({}, j, { notes: note });

      assert('(control) the rule: builds 3 and 4 are current for no one — admin, a Turf level 3 in Turf, level 2 — and build 5 for each',
        !pageRev.isCurrentPage({ headers: B('3') }, PAYLOAD, 'turf') && !pageRev.isCurrentPage({ headers: B('3') }, L3, 'turf')
        && !pageRev.isCurrentPage({ headers: B('4') }, PAYLOAD, 'turf') && !pageRev.isCurrentPage({ headers: B('4') }, L3, 'turf')
        && !pageRev.isCurrentPage({ headers: B('4') }, L2, 'turf') && !pageRev.isCurrentPage({ headers: B('3') })
        && pageRev.isCurrentPage({ headers: B('5') }, L2, 'turf') && pageRev.isCurrentPage({ headers: B('5') }, L3, 'turf')
        && pageRev.isCurrentPage({ headers: B('5') }, L3, 'paving') && pageRev.isCurrentPage({ headers: B('5') }, PAYLOAD, 'mansio')
        && typeof pageRev.minPageRevFor === 'function'
        && pageRev.minPageRevFor(L2, 'turf') === 5 && pageRev.minPageRevFor(L3, 'turf') === 5 && pageRev.minPageRevFor(PAYLOAD, 'mansio') === 5);

      await as(L2, async () => {
        await fresh();
        const r3 = await putFrom('fct_project_j1', noted(job, 'from build 3'), B('3'));
        assert('level 2: a job save from a page of build 3 is refused (409 Reload), the record as it was',
          isReload(r3) && same(await stored('fct_project_j1'), job), JSON.stringify(r3));
        const r4 = await putFrom('fct_project_j1', noted(job, 'from build 4'), B('4'));
        assert('level 2: so is one from build 4 (regression: before build 5, taken)',
          isReload(r4) && same(await stored('fct_project_j1'), job), JSON.stringify(r4));
        const r5 = await putFrom('fct_project_j1', noted(job, 'from build 5'), B('5'));
        const after = await stored('fct_project_j1');
        assert('level 2: (control) build 5 saves it, the bid prices as stored',
          r5.code === 200 && after.notes === 'from build 5' && same(after.bidItems, job.bidItems), JSON.stringify(r5) + ' ' + JSON.stringify(after));

        await fresh();
        const LINE = { id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '1200', unit: 'SF', change_orders: [] };
        const l3 = await lineFrom(LINE, B('3'));
        assert('level 2: a bid line from build 3 is refused (409 Reload), the bid as it was',
          isReload(l3) && same(await stored('fct_project_j1'), job), JSON.stringify(l3));
        const l4 = await lineFrom(LINE, B('4'));
        assert('level 2: so is one from build 4 (regression: before build 5, taken)',
          isReload(l4) && same(await stored('fct_project_j1'), job), JSON.stringify(l4));
        assert('level 2:   the index\'s stamp as it was', (await stored('fct_projects_index'))._ts === 1000);
        const l5 = await lineFrom(LINE, B('5'));
        const line = ((await stored('fct_project_j1')).bidItems || []).find(b => b.id === 'b1-j1');
        assert('level 2: (control) build 5 saves the line, its price as stored',
          l5.code === 200 && line && Number(line.quantity) === 1200 && line.unit_cost === '5', JSON.stringify(l5) + ' ' + JSON.stringify(line));

        await fresh();
        const p3 = await pinFrom(B('3'));
        assert('level 2: a partial update (a pin) from build 3 is refused, the record as it was',
          isReload(p3) && same(await stored('fct_project_j1'), job), JSON.stringify(p3));
        const p4 = await pinFrom(B('4'));
        assert('level 2: so is one from build 4 (regression: before build 5, taken)',
          isReload(p4) && same(await stored('fct_project_j1'), job), JSON.stringify(p4));
        const p5 = await pinFrom(B('5'));
        assert('level 2: (control) build 5 pins it', p5.code === 200 && (await stored('fct_project_j1')).pinned === true, JSON.stringify(p5));

        await fresh();
        const i3 = await put('fct_projects_index', { ids: ['j1', 'ghost'], _ts: 2000 }, B('3'));
        const idx3 = await stored('fct_projects_index');
        assert('level 2: build 3\'s save of the index moves the stamp alone', i3.code === 200 && idx3._ts === 2000 && same(idx3.ids, ['j1']), JSON.stringify(idx3));
        const i4 = await put('fct_projects_index', { ids: ['j1', 'ghost'], _ts: 2500 }, B('4'));
        const idx4 = await stored('fct_projects_index');
        assert('level 2: build 4\'s too, answered listKept (regression: before build 5, its list was stored)',
          i4.code === 200 && i4.body.listKept === true && idx4._ts === 2500 && same(idx4.ids, ['j1']), JSON.stringify(i4) + ' ' + JSON.stringify(idx4));
        const i5 = await put('fct_projects_index', { ids: ['j1', 'j9'], _ts: 3000 }, B('5'));
        const idx5 = await stored('fct_projects_index');
        // Below level 3 a current page's save of the index keeps the lists
        // too (no page below level 3 makes, deletes or archives a job:
        // scripts/test-job-archive-levels-sql.js); taken, never refused.
        assert('level 2: (control) build 5\'s is taken, the stamp moved, its lists as stored as below level 3 on any build',
          i5.code === 200 && same(idx5.ids, ['j1']) && idx5._ts === 3000, JSON.stringify(idx5));

        await fresh();
        const pv3 = await putFrom('fct_paving_project_p1', noted(pjob, 'from build 3'), BP('3'));
        assert('level 2 in Paving: build 3 refused too', isReload(pv3) && same(await stored('fct_paving_project_p1'), pjob), JSON.stringify(pv3));
        const pv4 = await putFrom('fct_paving_project_p1', noted(pjob, 'from build 4'), BP('4'));
        assert('level 2 in Paving: and build 4', isReload(pv4) && same(await stored('fct_paving_project_p1'), pjob), JSON.stringify(pv4));
        const pv5 = await putFrom('fct_paving_project_p1', noted(pjob, 'from build 5'), BP('5'));
        assert('level 2 in Paving: (control) build 5 saves', pv5.code === 200 && (await stored('fct_paving_project_p1')).notes === 'from build 5', JSON.stringify(pv5));

        // A daily entry is never refused for its build: only one to a job
        // that has no record, as for any out-of-date page (404, not 409).
        await fresh();
        const ROW = { id: CO + '-b4r1', date: '2026-12-01', employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', labor_hours: '8', quantity: '10', costFree: true };
        const d3 = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'j1', row: ROW }, B('3'));
        assert('level 2: build 3 still adds a daily entry to a job on the list', d3.code === 200, JSON.stringify(d3));
        const d4 = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'j1', row: Object.assign({}, ROW, { id: CO + '-b4r0' }) }, B('4'));
        assert('level 2: so does build 4', d4.code === 200, JSON.stringify(d4));
        const n3 = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'nojob', row: Object.assign({}, ROW, { id: CO + '-b4r2' }) }, B('3'));
        assert('level 2: but none from build 3 to a job that has no record (404, never 409)', told(n3, 404), JSON.stringify(n3));
        const n4 = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'nojob', row: Object.assign({}, ROW, { id: CO + '-b4r3' }) }, B('4'));
        assert('level 2: nor from build 4 now (404, never 409; regression: before build 5, added)', told(n4, 404), JSON.stringify(n4));
        const n5 = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'nojob', row: Object.assign({}, ROW, { id: CO + '-b4r4' }) }, B('5'));
        assert('level 2: (control) build 5 adds it', n5.code === 200, JSON.stringify(n5));
      });

      await as(L3, async () => {
        await fresh();
        const t3 = await putFrom('fct_project_j1', noted(job, 'level 3, build 3'), B('3'));
        assert('Turf level 3: a job save from build 3 is refused now, 409 Reload (regression: before build 5, taken)',
          isReload(t3) && same(await stored('fct_project_j1'), job), JSON.stringify(t3));
        const LINE = { id: 'b2-j1', cost_code: 'Turf', sub_code: 'Infill', quantity: '640', unit: 'SF', unit_cost: '2.5', change_orders: [] };
        const l3 = await run(bidHandler, 'PUT', { id: LINE.id, projectId: 'j1', projectKey: 'fct_project_j1' }, { bidItem: LINE, ts: 777 }, B('3'));
        assert('Turf level 3: and a bid line with its price from build 3 (regression: before build 5, taken)',
          isReload(l3) && same(await stored('fct_project_j1'), job), JSON.stringify(l3));
        const t4 = await putFrom('fct_project_j1', noted(job, 'level 3, build 4'), B('4'));
        assert('Turf level 3: and from build 4', isReload(t4) && same(await stored('fct_project_j1'), job), JSON.stringify(t4));
        const t5 = await run(dataHandler, 'PUT', { key: 'fct_project_j1' }, { value: noted(job, 'level 3, build 5'), baseVersion: await versionOf('fct_project_j1') }, B('5'));
        assert('Turf level 3: (control) a job save from build 5 is taken', t5.code === 200 && (await stored('fct_project_j1')).notes === 'level 3, build 5', JSON.stringify(t5));
        const l5 = await run(bidHandler, 'PUT', { id: LINE.id, projectId: 'j1', projectKey: 'fct_project_j1' },
          { bidItem: LINE, ts: 777, baseVersion: await versionOf('fct_project_j1') }, B('5'));
        const line = ((await stored('fct_project_j1')).bidItems || []).find(b => b.id === 'b2-j1');
        assert('Turf level 3: (control) and a bid line with its price', l5.code === 200 && line && Number(line.unit_cost) === 2.5, JSON.stringify(l5) + ' ' + JSON.stringify(line));
        const t2 = await putFrom('fct_project_j1', noted(job, 'level 3, build 2'), B('2'));
        assert('Turf level 3: a page of build 2 is still refused', isReload(t2), JSON.stringify(t2));
        const ti4 = await put('fct_projects_index', { ids: ['j1', 'j9'], _ts: 3500 }, B('4'));
        assert('Turf level 3: its save of the index from build 4 moves the stamp alone',
          ti4.code === 200 && ti4.body.listKept === true && same((await stored('fct_projects_index')).ids, ['j1']), JSON.stringify(await stored('fct_projects_index')));
        const ti5 = await put('fct_projects_index', { ids: ['j1', 'j9'], _ts: 4000 }, B('5'));
        const tidx5 = await stored('fct_projects_index');
        assert('Turf level 3: (control) its save of the index from build 5 is stored', ti5.code === 200 && same(tidx5.ids, ['j1', 'j9']) && tidx5._ts === 4000, JSON.stringify(tidx5));
        const pv3 = await putFrom('fct_paving_project_p1', noted(pjob, 'from build 3'), BP('3'));
        assert('the same person at level 2 in Paving: build 3 refused there', isReload(pv3) && same(await stored('fct_paving_project_p1'), pjob), JSON.stringify(pv3));
      });

      // What the job index's read says to each.
      const getH = (key, from) => new Promise((resolve, reject) => {
        const headers = {};
        const req = { method: 'GET', query: { key }, headers: Object.assign({ authorization: 'Bearer t' }, from || {}), body: {} };
        const res = {
          setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); }, status(c) { this._c = c; return this; },
          json(o) { resolve({ code: this._c || 200, body: o, headers }); return this; },
          end() { resolve({ code: this._c || 200, body: null, headers }); return this; },
        };
        Promise.resolve(dataHandler(req, res)).catch(reject);
      });
      await fresh();
      const h = async (who, key, from) => (await as(who, () => getH(key, from))).headers['x-fct-min-page-rev'];
      // G5 changed these: the index asks build 8 (MIN_LIST_REV) of a caller
      // who may change some list in its division (Turf level 2, level 3 and
      // admin), and the job floor, 5, of one who may not (Paving level 2).
      assert('the job index names build 8 to a Turf level 2 (who adds suppliers in Procurement), build 5 to a Paving level 2 (who changes no list)',
        (await h(L2, 'fct_projects_index', B('3'))) === '8' && (await h(L2, 'fct_paving_projects_index', BP('4'))) === '5');
      assert('  build 8 to admin, and to a Turf level 3 in Turf; build 5 to that person in Paving, where they are level 2 (regression: before build 5, build 3)',
        (await h(PAYLOAD, 'fct_paving_projects_index', BP('3'))) === '8' && (await h(L3, 'fct_projects_index', B('3'))) === '8'
        && (await h(L3, 'fct_paving_projects_index', BP('3'))) === '5');
    }

    // T12: one daily entry at a time is taken from any build, as it always
    // was (no 409 is added: a page drops the row on a 409); a whole job's
    // entries go only for a current page.
    console.log('\n[daily entries from builds 2 to 5: one at a time as before; a whole job\'s only from build 5]');
    {
      await cleanUp();
      // A deleted daily entry is tombstoned, and a tombstone names its company.
      await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Old page test') ON CONFLICT (code) DO NOTHING`, [CO]);
      await seed('fct_project_j1', JOB('j1', 'Job one'));
      await seed('fct_projects_index', { ids: ['j1'], _ts: 1000 });
      const B = rev => ({ referer: SITE + '/tracker.html', 'x-fct-page-rev': rev });
      const rowsNow = async () => (await db.query(
        `SELECT row_id FROM daily_tracking WHERE company_code = $1 ORDER BY row_id`, [CO])).rows.map(r => r.row_id.replace(CO + '-', '')).join(' ');
      const qtyOf = async id => { const r = await db.query(`SELECT quantity FROM daily_tracking WHERE row_id = $1`, [id]); return r.rows.length ? Number(r.rows[0].quantity) : null; };
      for (const rev of ['2', '3', '4', '5']) {
        const id = CO + '-t12b' + rev;
        const ROW = { id, date: '2026-12-01', employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', labor_hours: '8', rate: '30', quantity: '10' };
        const add = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'j1', row: ROW }, B(rev));
        const added = await qtyOf(id);
        const chg = await run(rowsHandler, 'PUT', { division: 'turf', id }, { projectId: 'j1', row: Object.assign({}, ROW, { quantity: '25' }) }, B(rev));
        const changed = await qtyOf(id);
        const del = await run(rowsHandler, 'DELETE', { division: 'turf', id }, null, B(rev));
        assert(`build ${rev}: one daily entry added, changed and deleted: 200 each, never a 409, stored as sent (guard)`,
          add.code === 200 && added === 10 && chg.code === 200 && changed === 25 && del.code === 200 && (await qtyOf(id)) === null,
          `${JSON.stringify(add)} ${JSON.stringify(chg)} ${JSON.stringify(del)} ${added} ${changed}`);
      }
      const addRow = (rowId, sub) => db.query(
        `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
         VALUES ($1, 'j1', $2, 'turf', '2026-11-20', 'Dale', 'Turf', $3, 8, 30, 100) ON CONFLICT DO NOTHING`, [rowId, CO, sub]);
      await addRow(CO + '-w1', 'Install'); await addRow(CO + '-w2', 'Infill');
      for (const rev of ['3', '4']) {
        const r = await run(rowsHandler, 'DELETE', { division: 'turf', projectId: 'j1' }, null, B(rev));
        assert(`build ${rev}: a whole job's daily entries are not deleted (409 Reload; regression: before build 5, build ${rev} was current for admin and they went)`,
          isReload(r) && (await rowsNow()) === 'w1 w2', JSON.stringify(r) + ' ' + await rowsNow());
      }
      const r5 = await run(rowsHandler, 'DELETE', { division: 'turf', projectId: 'j1' }, null, B('5'));
      assert('(control) build 5 deletes them', r5.code === 200 && (await rowsNow()) === '', JSON.stringify(r5) + ' ' + await rowsNow());
    }

    // T48: an old page's save of a job's construction schedule is answered
    // 401, not 409. Every build before 5 shows a refused schedule save as
    // "kept in this tab" though nothing is saved, and signs out on a 401: so
    // the tab signs out at its first schedule save, and the sign-in page,
    // reading the cookie, says why (index.html). A job or bonus save from
    // the same page is told to reload (409), with no cookie.
    console.log('\n[an old page\'s schedule save: 401 with the Reload line and the sign-in note\'s cookie]');
    {
      const COOKIE = 'fct_signout_note=old-page; Max-Age=900; Path=/; SameSite=Lax; Secure';
      assert('the cookie: fct_signout_note=old-page, for 15 minutes, on every path, SameSite Lax, Secure', pageRev.SIGNOUT_NOTE_COOKIE === COOKIE,
        String(pageRev.SIGNOUT_NOTE_COOKIE));
      const SCHED = { rows: [{ id: 'r1', description: 'Mobilize', start: '2027-03-01', end: '2027-03-03' }, { id: 'r2', description: 'Grade', start: '2027-03-04', end: '2027-03-09' }] };
      const BONUS = { overhead: 10, target: 20, share: 30 };
      for (const [div, schedKey, bonusKey, jobKey, page] of [
        ['Turf', 'fct_conschedule_j1', 'fct_fin_settings', 'fct_project_j1', 'tracker.html'],
        ['Paving', null, 'fct_paving_fin_settings', 'fct_paving_project_j1', 'paving.html'],
        ['Kiewit', 'fct_kiewit_conschedule_j1', 'fct_kiewit_fin_settings', 'fct_kiewit_project_j1', 'kiewit-pinetree.html'],
        ['Mansio', 'fct_mansio_conschedule_j1', 'fct_mansio_fin_settings', 'fct_mansio_project_j1', 'kiewit-mansio.html'],
      ]) {
        await cleanUp();
        const job = JOB('j1', div + ' job');
        await seed(jobKey, job);
        if (schedKey) await seed(schedKey, SCHED);
        await seed(bonusKey, BONUS);
        const asStored = async () => same(await stored(jobKey), job) && (!schedKey || same(await stored(schedKey), SCHED)) && same(await stored(bonusKey), BONUS);
        for (const [build, rev] of [['build 2', '2'], ['build 3', '3'], ['build 4', '4'], ['a page naming no build', null]]) {
          const from = rev === null ? { referer: SITE + '/' + page } : { referer: SITE + '/' + page, 'x-fct-page-rev': rev };
          if (schedKey) {
            let r;
            const lines = await logged(async () => { r = await put(schedKey, { rows: [SCHED.rows[0]] }, from); });
            assert(`${div}, ${build}: its schedule save: 401 with the Reload line (regression: before, taken)`, told(r, 401), JSON.stringify(r));
            assert(`${div}, ${build}:   Set-Cookie: ${COOKIE}`, r.headers['set-cookie'] === COOKIE, String(r.headers['set-cookie']));
            assert(`${div}, ${build}:   one [old-page] line, naming the schedule`, lines.length === 1
              && lines[0].startsWith(`[old-page] refused a save of ${schedKey} — user tester (TESTOLDPAGE), page build ${rev || 0}`), JSON.stringify(lines));
            const forced = await run(dataHandler, 'PUT', { key: schedKey, force: '1' }, { value: { rows: [] } }, from);
            assert(`${div}, ${build}:   the same with force (a template applied): 401`, told(forced, 401) && forced.headers['set-cookie'] === COOKIE, JSON.stringify(forced));
            const read = await get(schedKey, from);
            assert(`${div}, ${build}:   it still reads the schedule (guard)`, read.code === 200 && same(read.body.value, SCHED), JSON.stringify(read).slice(0, 200));
          }
          const j = await put(jobKey, STALE('j1'), from);
          const b = await put(bonusKey, { overhead: 0, target: 0, share: 0 }, from);
          assert(`${div}, ${build}: its job save and its bonus settings: 409 Reload, no cookie${rev === null ? '' : ' (the bonus: regression, before taken)'}`,
            isReload(j) && isReload(b) && j.headers['set-cookie'] === undefined && b.headers['set-cookie'] === undefined, JSON.stringify(j) + ' ' + JSON.stringify(b));
          assert(`${div}, ${build}:   nothing stored: the job, its schedule and the bonus settings as they were`, await asStored());
        }
        // (control) Build 5, naming the version it read.
        const cur = { referer: SITE + '/' + page, 'x-fct-page-rev': '5' };
        if (schedKey) {
          const s5 = await putV(schedKey, { rows: SCHED.rows.concat([{ id: 'r3', description: 'Sod' }]) }, cur);
          assert(`${div}: (control) build 5's schedule save lands, no cookie`, s5.code === 200 && s5.headers['set-cookie'] === undefined
            && (await stored(schedKey)).rows.length === 3, JSON.stringify(s5));
        }
        const j5 = await putV(jobKey, Object.assign({}, job, { notes: 'build 5' }), cur);
        const b5 = await putV(bonusKey, Object.assign({}, BONUS, { target: 25 }), cur);
        assert(`${div}: (control) build 5's job save and bonus settings land, no cookie`, j5.code === 200 && b5.code === 200
          && j5.headers['set-cookie'] === undefined && b5.headers['set-cookie'] === undefined
          && (await stored(jobKey)).notes === 'build 5' && (await stored(bonusKey)).target === 25, JSON.stringify(j5) + ' ' + JSON.stringify(b5));
      }
    }

    console.log('\n[an out-of-date page\'s save of the job index moves the stamp alone]');
    for (const [div, prefix, indexKey, page] of DIVS) {
      await cleanUp();
      for (const id of ['a', 'b', 'c']) await seed(prefix + id, JOB(id, 'Job ' + id));
      const index = div === 'Turf' ? { ids: ['a', 'b', 'c'], archived: ['z'], _ts: 1000 } : { ids: ['a', 'b', 'c'], _ts: 1000 };
      await seed(indexKey, index);
      // Its own list: read before a colleague made job c, and no archive.
      const r = await put(indexKey, { ids: ['b', 'a'], _ts: 2000 }, { referer: page });
      const now = await stored(indexKey);
      assert(`${div}: answered ok (every daily entry saves the index: the entry was saved)`, r.code === 200 && r.body && r.body.ok === true, JSON.stringify(r));
      assert(`${div}:   the stamp moved, so the other pages read again`, now._ts === 2000, JSON.stringify(now));
      assert(`${div}:   the list of jobs as stored — the job it had not read still listed`, same(now.ids, index.ids), JSON.stringify(now));
      if (div === 'Turf') assert('Turf:   and the archived jobs as stored', same(now.archived, ['z']), JSON.stringify(now));
      const junk = await put(indexKey, { ids: [], _ts: 'soon' }, { referer: page });
      assert(`${div}: one with no stamp to move changes nothing`, junk.code === 200 && same(await stored(indexKey), now), JSON.stringify(await stored(indexKey)));
      const empty = await put(indexKey, [], { referer: page });
      assert(`${div}: nor does an empty list in the index's place`, empty.code === 200 && same(await stored(indexKey), now), JSON.stringify(await stored(indexKey)));
      const huge = await put(indexKey, { ids: [], _ts: 1e30 }, { referer: page }).catch(e => ({ code: 500, body: String(e && e.message) }));
      assert(`${div}: nor one whose stamp is no time at all: answered, not an error`, huge.code === 200 && same(await stored(indexKey), now), JSON.stringify(huge));
      // (control) A current page's list is stored.
      const cur = await put(indexKey, { ids: ['c', 'a', 'b'], _ts: 3000 }, { referer: page, 'x-fct-page-rev': REV });
      const then = await stored(indexKey);
      assert(`${div}: (control) a current page's index is stored: its list and its stamp`, cur.code === 200 && same(then.ids, ['c', 'a', 'b']) && then._ts === 3000, JSON.stringify(then));
      // No index: none is made from an out-of-date page's list.
      await db.query(`DELETE FROM app_data WHERE key = $1`, [CO + ':' + indexKey]);
      const none = await put(indexKey, { ids: ['a'], _ts: 4000 }, { referer: page });
      assert(`${div}: where there is no index, an out-of-date page's makes none`, none.code === 200 && (await stored(indexKey)) === undefined, JSON.stringify(await stored(indexKey)));
    }

    console.log('\n[an out-of-date page\'s saves that change nothing are answered ok, and nothing is written]');
    {
      const B4 = page => ({ referer: SITE + '/' + page, 'x-fct-page-rev': '4' });
      const stamp = async key => {
        const r = await db.query(`SELECT updated_at::text AS t FROM app_data WHERE key = $1`, [CO + ':' + key]);
        return r.rows.length ? r.rows[0].t : null;
      };
      const L2 = { companyCode: CO, isPlatformAdmin: false, userId: 2, username: 'leveltwo', role: 'level2',
        divisionRoles: { turf: 'level2', paving: 'level2', kiewit: 'level2' }, allowedDivisions: ['turf', 'paving', 'kiewit'] };
      for (const [div, key, page] of [['Turf', 'fct_project_j1', 'tracker.html'], ['Paving', 'fct_paving_project_j1', 'paving.html']]) {
        await cleanUp();
        const job = JOB('j1', div + ' job', { status: 'In Progress', client: 'Union SD' });
        await seed(key, job);
        const t0 = await stamp(key);
        // As such a page holds it: a figure as a number, its daily rows beside it.
        const held = Object.assign({}, job, { 'contract-amount': 250000, dailyRows: [{ id: 'dr1', labor_hours: 8 }], _drFullLoaded: true });
        const same1 = await put(key, held, B4(page));
        assert(`${div}: build 4 saves the job as it was sent it (what follows an Inventory entry's edit, which landed): ok (regression: before, 409 Reload and "not saved")`,
          same1.code === 200 && same1.body && same1.body.ok === true, JSON.stringify(same1));
        assert(`${div}:   nothing written: the record and its stamp as they were`, same(await stored(key), job) && (await stamp(key)) === t0, JSON.stringify(await stored(key)));
        const own = await put(key, Object.assign({}, held, { notes: 'typed on the old page' }), B4(page));
        assert(`${div}:   with a change of its own: 409 Reload, nothing written (guard)`, isReload(own) && same(await stored(key), job) && (await stamp(key)) === t0, JSON.stringify(own));
        const blank = await put(key, Object.assign({}, held, { 'contract-amount': '' }), B4(page));
        assert(`${div}:   a copy read before the contract was keyed in: 409 Reload, the contract kept (guard)`,
          isReload(blank) && (await stored(key))['contract-amount'] === '250000', JSON.stringify(blank));
        const none = await put(key.replace('j1', 'j9'), held, B4(page));
        assert(`${div}:   a job with no record: 409 Reload, none made (guard)`, isReload(none) && (await stored(key.replace('j1', 'j9'))) === undefined, JSON.stringify(none));
        await as(L2, async () => {
          const shown = (await get(key, B4(page))).body.value;
          const r = await put(key, Object.assign({}, shown, { dailyRows: [] }), B4(page));
          assert(`${div}:   level 2's copy as it was sent it (no prices): ok, the prices as stored`, r.code === 200 && same(await stored(key), job) && (await stamp(key)) === t0,
            JSON.stringify(r) + ' ' + JSON.stringify(shown).slice(0, 200));
          const r2 = await put(key, Object.assign({}, shown, { status: 'Complete' }), B4(page));
          assert(`${div}:   level 2 with a change: 409 Reload (guard)`, isReload(r2) && same(await stored(key), job), JSON.stringify(r2));
        });
      }

      // A construction schedule, opened: the page clears a code of "Task"
      // and a duration on a row with both dates, and fills the header's
      // blanks from the job, then saves it. A current page makes the same
      // cleanup as it reads it.
      const now = new Date();
      const today = `${now.getMonth() + 1}/${now.getDate()}/${String(now.getFullYear()).slice(2)}`;
      for (const [div, schedKey, jobKey, page] of [
        ['Turf', 'fct_conschedule_j1', 'fct_project_j1', 'tracker.html'],
        ['Kiewit', 'fct_kiewit_conschedule_j1', 'fct_kiewit_project_j1', 'kiewit-pinetree.html'],
      ]) {
        await cleanUp();
        const job = JOB('j1', div + ' job', { client: 'Union SD', pm: 'Ann' });
        await seed(jobKey, job);
        const SCHED = { header: { heading: '', projectTitle: '', pm: '', company: '', date: '', notes: 'Gate code 4411' },
          rows: [{ id: 'r1', kind: 'task', code: 'Task', description: 'Mobilize', start: '2027-03-01', end: '2027-03-03', duration: '3' },
                 { id: 'r2', kind: 'task', code: 'GR', description: 'Grade', start: '2027-03-04', end: '', duration: '5' },
                 { id: 'h1', kind: 'heading', description: 'Phase 2' }] };
        await seed(schedKey, SCHED);
        const t0 = await stamp(schedKey);
        const opened = { header: { heading: 'Union SD', projectTitle: div + ' job', pm: 'Ann', company: CO, date: today, notes: 'Gate code 4411' },
          rows: [Object.assign({}, SCHED.rows[0], { code: '', duration: '' }), SCHED.rows[1], SCHED.rows[2]],
          projectId: 'j1', updatedAt: new Date().toISOString() };
        const r = await put(schedKey, opened, B4(page));
        assert(`${div}: build 4 opens a schedule that needs its one-time cleanup, and saves it: ok, no cookie (regression: before, 401 and the tab signed out)`,
          r.code === 200 && r.body && r.body.ok === true && r.headers['set-cookie'] === undefined, JSON.stringify(r) + ' ' + String(r.headers['set-cookie']));
        assert(`${div}:   nothing written: the schedule and its stamp as they were`, same(await stored(schedKey), SCHED) && (await stamp(schedKey)) === t0, JSON.stringify(await stored(schedKey)));
        const plain = await put(schedKey, Object.assign({}, SCHED, { updatedAt: 'x' }), B4(page));
        assert(`${div}:   the schedule as stored, saved again: ok too`, plain.code === 200 && same(await stored(schedKey), SCHED), JSON.stringify(plain));
        const edited = JSON.parse(JSON.stringify(opened));
        edited.rows[1].description = 'Fine grade';
        const e = await put(schedKey, edited, B4(page));
        assert(`${div}:   a row changed: 401 with the Reload line and the cookie, nothing written (guard)`, told(e, 401) && e.headers['set-cookie'] === pageRev.SIGNOUT_NOTE_COOKIE
          && same(await stored(schedKey), SCHED), JSON.stringify(e));
        const typed = JSON.parse(JSON.stringify(opened));
        typed.header.heading = 'Union School District';
        const h = await put(schedKey, typed, B4(page));
        assert(`${div}:   a heading typed where the stored one is blank (not what the page fills): 401 (guard)`, told(h, 401) && same(await stored(schedKey), SCHED), JSON.stringify(h));
        const gone = JSON.parse(JSON.stringify(opened));
        gone.header.notes = '';
        const g = await put(schedKey, gone, B4(page));
        assert(`${div}:   a header field stored, blank in the save: 401 (guard)`, told(g, 401) && same(await stored(schedKey), SCHED), JSON.stringify(g));
        const fewer = Object.assign({}, opened, { rows: opened.rows.slice(0, 2) });
        const f = await put(schedKey, fewer, B4(page));
        assert(`${div}:   a row left out: 401 (guard)`, told(f, 401) && same(await stored(schedKey), SCHED), JSON.stringify(f));
      }
    }

    console.log('\n[an out-of-date page\'s save of the job index lists again a job the stored list lost]');
    for (const [div, prefix, indexKey, page] of DIVS) {
      await cleanUp();
      await seed(prefix + 'a', JOB('a', 'Job a'));
      await seed(prefix + 'o', JOB('o', 'Job o'));                       // its record, dropped off the list
      await seed(prefix + 'n', null);                                    // deleted
      await seed(prefix + 'z', JOB('z', 'Job z', { archived: true }));   // archived
      const index = div === 'Turf' ? { ids: ['a'], archived: ['y'], _ts: 1000 } : { ids: ['a'], _ts: 1000 };
      await seed(indexKey, index);
      const r = await put(indexKey, { ids: ['a', 'o', 'n', 'z', 'x', 'y', '../a'], _ts: 2000 }, { referer: page, 'x-fct-page-rev': '4' });
      const now = await stored(indexKey);
      assert(`${div}: answered ok, the stamp moved`, r.code === 200 && now._ts === 2000, JSON.stringify(r) + ' ' + JSON.stringify(now));
      assert(`${div}:   the job with a record the list lost is listed again, at the end (regression: before, kept off, and the page saved its list again at every read)`,
        same(now.ids, ['a', 'o']), JSON.stringify(now.ids));
      assert(`${div}:   not one deleted, archived, with no record, already archived on the list, or not an id`, !now.ids.some(id => ['n', 'z', 'x', 'y', '../a'].includes(id)), JSON.stringify(now));
      if (div === 'Turf') assert('Turf:   the archived jobs as stored', same(now.archived, ['y']), JSON.stringify(now.archived));
      const again = await put(indexKey, { ids: ['a', 'o'], _ts: 3000 }, { referer: page, 'x-fct-page-rev': '4' });
      assert(`${div}:   its next save lists nothing twice`, again.code === 200 && same((await stored(indexKey)).ids, ['a', 'o']), JSON.stringify(await stored(indexKey)));
      const fewer = await put(indexKey, { ids: [], _ts: 4000 }, { referer: page, 'x-fct-page-rev': '4' });
      assert(`${div}:   and one that leaves jobs out still takes none off (guard)`, fewer.code === 200 && same((await stored(indexKey)).ids, ['a', 'o']), JSON.stringify(await stored(indexKey)));
    }

    console.log('\n[an out-of-date page cuts an entry\'s link to a row it then fails to delete: the link is kept]');
    {
      const B4 = { referer: SITE + '/tracker.html', 'x-fct-page-rev': '4' };
      const B5 = { referer: SITE + '/tracker.html', 'x-fct-page-rev': '5' };
      const TRUCK = { id: 't1', tr_number: 'TR-t1', driver: 'Dale', truck_type: 'Dump Truck 7', project_id: 'j1', tr_row_id: 'dr1', cost_code: 'Turf', sub_code: 'Infill',
        date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '88', hours: '8', status: 'pending', notes: '' };
      const BAG = { id: 'n1', inv_number: 'INV-0001', project_id: 'j1', inv_row_id: 'dr2', date: '2026-12-10', rubber_type: 'SBR', bags_produced: '20', unit_cost: '12.5' };
      const fresh = async () => {
        await cleanUp();
        await seed('fct_project_j1', JOB('j1', 'Job one'));
        await seed('fct_lists', { equipment: [{ name: 'Dump Truck 7', unit_cost: 88 }], employees: [], suppliers: [] });
        await seed('fct_trucking:turf', [TRUCK]);
        await seed('fct_inventory', [BAG]);
        await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Old page test') ON CONFLICT (code) DO NOTHING`, [CO]);
        await db.query(`INSERT INTO trucking_entries (id, company_code, division, project_id, tr_row_id, driver, truck_type, date, status)
                        VALUES ('t1', $1, 'turf', 'j1', 'dr1', 'Dale', 'Dump Truck 7', '2026-12-10', 'pending')`, [CO]);
        for (const [id, sub] of [['dr1', 'Infill'], ['dr2', 'Infill'], ['dr3', 'Carpet']]) {
          await db.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
                          VALUES ($1, 'j1', $2, 'turf', '2026-12-10', 'Dale', 'Turf', $3, 8, 30, 10)`, [id, CO, sub]);
        }
      };
      const links = async () => ({
        truck: ((await stored('fct_trucking:turf')) || []).map(t => t.tr_row_id || null),
        mirror: (await db.query(`SELECT tr_row_id FROM trucking_entries WHERE company_code = $1 ORDER BY id`, [CO])).rows.map(r => r.tr_row_id || null),
        bag: ((await stored('fct_inventory')) || []).map(e => e.inv_row_id || null),
      });
      const truckPut = (list, from) => run(truckHandler, 'PUT', { division: 'turf' }, { truckingEntries: list }, from);
      const cut = (e, k) => Object.assign({}, e, { [k]: null });

      // Cost Tracking's "Delete sub code data", as build 4 does it: the
      // entries saved with their links cut, then the sub code's rows.
      await fresh();
      const t = await truckPut([cut(TRUCK, 'tr_row_id')], B4);
      const i = await put('fct_inventory', [cut(BAG, 'inv_row_id')], B4);
      const d = await run(rowsHandler, 'DELETE', { division: 'turf', subCode: 'Infill' }, null, B4);
      let l = await links();
      assert('build 4: the trucking and inventory saves land (200), the sub code\'s delete is refused (409 Reload)', t.code === 200 && i.code === 200 && isReload(d),
        JSON.stringify([t, i, d]));
      assert('  each entry still names its row, which is still there (regression: before, the links were cut and the truck counted twice)',
        same(l, { truck: ['dr1'], mirror: ['dr1'], bag: ['dr2'] }), JSON.stringify(l));
      // One row at a time it still deletes: the link goes with it, whichever lands first.
      const one = await run(rowsHandler, 'DELETE', { division: 'turf', id: 'dr1' }, null, B4);
      const two = await run(rowsHandler, 'DELETE', { division: 'turf', id: 'dr2' }, null, B4);
      l = await links();
      assert('build 4 deletes one row at a time: each entry linked to it lets go of it, the list and its mirror', one.code === 200 && two.code === 200
        && same(l, { truck: [null], mirror: [null], bag: [null] }), JSON.stringify(l));
      const late = await truckPut([cut(TRUCK, 'tr_row_id')], B4);
      const lateBag = await put('fct_inventory', [cut(BAG, 'inv_row_id')], B4);
      l = await links();
      assert('  its save of the entries after that keeps no link to a row that is gone', late.code === 200 && lateBag.code === 200
        && same(l, { truck: [null], mirror: [null], bag: [null] }), JSON.stringify(l));
      // A link to a row still there, cut by a page of the current build: cut.
      await fresh();
      const c5 = await truckPut([cut(TRUCK, 'tr_row_id')], B5);
      const b5 = await run(dataHandler, 'PUT', { key: 'fct_inventory' }, { value: [cut(BAG, 'inv_row_id')] }, B5);
      l = await links();
      assert('(control) build 5 cuts a link as it sends it', c5.code === 200 && b5.code === 200 && same(l, { truck: [null], mirror: [null], bag: [null] }), JSON.stringify(l));
      // Build 4 changes the entry otherwise: that lands, the link kept.
      await fresh();
      const moved = await truckPut([Object.assign(cut(TRUCK, 'tr_row_id'), { loads: '4' })], B4);
      const st = (await stored('fct_trucking:turf'))[0];
      assert('build 4: the rest of the entry\'s change lands with the link kept', moved.code === 200 && st.loads === '4' && st.tr_row_id === 'dr1', JSON.stringify(st));
      // A row deleted while an entry still names it (any page): the entry
      // lets go of it, as an Inventory entry did already.
      await fresh();
      const cur = await run(rowsHandler, 'DELETE', { division: 'turf', id: 'dr1' }, null, B5);
      l = await links();
      assert('a row deleted while a Trucking entry names it: the entry lets go of it, the list and its mirror (regression: before, left naming a row that is gone)',
        cur.code === 200 && same(l, { truck: [null], mirror: [null], bag: ['dr2'] }), JSON.stringify(l));
    }

    console.log('\n[the other ways to the list of jobs, which no page uses, are shut to it too]');
    for (const [div, prefix, indexKey, page] of DIVS) {
      await cleanUp();
      const oldKey = indexKey.replace('_index', '');   // fct_projects, fct_paving_projects, fct_kiewit_projects
      const index = { ids: ['a', 'b', 'c'], archived: [], _ts: 1000 };
      const LIST = [{ id: 'a', 'project-name': 'Long ago' }];
      const GHOST = [{ id: 'ghost', 'project-name': 'Never stored', dailyRows: [{ id: 'r9', quantity: '5' }] }];
      await seed(indexKey, index);
      await seed(oldKey, LIST);
      const part = await patch(indexKey, { ids: ['b'], archived: [] }, { referer: page });
      assert(`${div}: a partial update of the index is refused (409 Reload), its list as stored`, isReload(part) && same(await stored(indexKey), index), JSON.stringify(part) + ' ' + JSON.stringify(await stored(indexKey)));
      const old = await put(oldKey, GHOST, { referer: page });
      assert(`${div}: a save of the old single list is refused, the list as stored`, isReload(old) && same(await stored(oldKey), LIST), JSON.stringify(old) + ' ' + JSON.stringify(await stored(oldKey)));
      const oldPart = await patch(oldKey, { ids: ['b'] }, { referer: page });
      assert(`${div}:   so is a partial update of it`, isReload(oldPart) && same(await stored(oldKey), LIST), JSON.stringify(oldPart));
      const noPage = await put(oldKey, GHOST, NO_PAGE);
      assert(`${div}:   and a save of it that names no page`, isReload(noPage) && same(await stored(oldKey), LIST), JSON.stringify(noPage));
      // (control) A current page's go as before.
      const curPart = await patch(indexKey, { _ts: 1500 }, { referer: page, 'x-fct-page-rev': REV });
      assert(`${div}: (control) a current page's partial update of the index goes as before`, curPart.code === 200
        && same(await stored(indexKey), Object.assign({}, index, { _ts: 1500 })), JSON.stringify(curPart) + ' ' + JSON.stringify(await stored(indexKey)));
      const curOld = await put(oldKey, GHOST, { referer: page, 'x-fct-page-rev': REV });
      assert(`${div}: (control)   and its save of the old single list`, curOld.code === 200 && same(await stored(oldKey), GHOST), JSON.stringify(curOld));
    }
    {
      // The jobs table (/api/projects). Its whole-list form deleted every job
      // the list left out. No page of any build that names one saves it
      // (scripts/test-server-tier-gaps-sql.js: a current page's PUT is 403),
      // and an out-of-date page is still told to reload.
      await cleanUp();
      await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Old page test') ON CONFLICT (code) DO NOTHING`, [CO]);
      for (const n of ['m1', 'm2']) {
        await db.query(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, $3)`, [CO + '-' + n, CO, 'Job ' + n]);
      }
      const P = n => ({ id: CO + '-' + n, 'project-name': 'Job ' + n, status: 'In Progress', bidItems: [] });
      const table = async () => (await db.query(`SELECT id FROM projects WHERE company_code = $1 ORDER BY id`, [CO])).rows.map(r => r.id.replace(CO + '-', '')).join(' ');
      const shorter = await run(jobsHandler, 'PUT', {}, { projects: [P('m1')] }, OLD_TURF);
      assert('an out-of-date page\'s save of the jobs table is refused (409 Reload): the job its list leaves out is still in the table', isReload(shorter) && (await table()) === 'm1 m2', JSON.stringify(shorter) + ' ' + await table());
      const oneJob = await run(jobsHandler, 'PUT', { id: CO + '-m3' }, P('m3'), OLD_TURF);
      assert('  nor is one job saved to it', isReload(oneJob) && (await table()) === 'm1 m2', JSON.stringify(oneJob) + ' ' + await table());
      const noPage = await run(jobsHandler, 'PUT', {}, { projects: [] }, NO_PAGE);
      assert('  nor emptied by a request that names no page', isReload(noPage) && (await table()) === 'm1 m2', JSON.stringify(noPage) + ' ' + await table());
      const read = await run(jobsHandler, 'GET', {}, null, OLD_TURF);
      assert('  it still reads the table', read.code === 200 && Array.isArray(read.body.projects) && read.body.projects.length === 2, JSON.stringify(read).slice(0, 200));
      const curOne = await run(jobsHandler, 'PUT', { id: CO + '-m3' }, P('m3'), CURRENT);
      const curShort = await run(jobsHandler, 'PUT', {}, { projects: [P('m1')] }, CURRENT);
      assert('(control)   a current page is not told to reload: it is refused outright (403), the table as it was', curOne.code === 403 && curShort.code === 403
        && !isReload(curOne) && (await table()) === 'm1 m2', JSON.stringify(curShort) + ' ' + await table());
    }

    console.log('\n[what an out-of-date job page reads]');
    await cleanUp();
    // A deleted daily entry is tombstoned, and a tombstone names its company.
    await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Old page test') ON CONFLICT (code) DO NOTHING`, [CO]);
    const live = JOB('live', 'On the list');
    const arch = JOB('arch', 'Archived', { archived: true, archivedAt: '2026-12-03T23:40:00.000Z', archivedBy: 'office' });
    const back = JOB('back', 'Restored', { archived: false, archivedAt: '2026-12-03T23:41:00.000Z', restoredAt: '2026-12-04T01:00:00.000Z' });
    await seed('fct_project_live', live);
    await seed('fct_project_arch', arch);
    await seed('fct_project_back', back);
    await seed('fct_project_gone', null);
    await seed('fct_projects_index', { ids: ['live', 'back'], archived: ['arch'], _ts: 1000 });
    const OLD_LIST = [{ id: 'live', 'project-name': 'On the list, long ago', dailyRows: [{ id: 'r1', quantity: '5' }] }];
    await seed('fct_projects', OLD_LIST);
    const KEYS = 'fct_project_live,fct_project_arch,fct_project_back,fct_project_gone,fct_project_never';
    const batch = from => get('_batch', from, { keys: KEYS }).then(r => r.body.values);
    const keys = from => get('_keys', from, { prefix: 'fct_project_' }).then(r => (r.body.ids || []).slice().sort());

    const oldBatch = await batch(OLD_TURF);
    assert('the batch read hands an out-of-date Turf page an archived job as a deleted one (null, present)',
      Object.prototype.hasOwnProperty.call(oldBatch, 'fct_project_arch') && oldBatch.fct_project_arch === null, JSON.stringify(oldBatch.fct_project_arch));
    assert('  the jobs on the list as stored, a restored one among them', same(oldBatch.fct_project_live, live) && same(oldBatch.fct_project_back, back));
    assert('  a deleted job null and a job never stored left out, as before',
      oldBatch.fct_project_gone === null && !Object.prototype.hasOwnProperty.call(oldBatch, 'fct_project_never'), JSON.stringify(Object.keys(oldBatch)));
    assert('the key listing leaves the archived job out for it', same(await keys(OLD_TURF), ['back', 'live']), JSON.stringify(await keys(OLD_TURF)));
    const oldOne = await get('fct_project_arch', OLD_TURF);
    assert('read alone, the archived job is a deleted one to it', oldOne.code === 200 && oldOne.body.value === null, JSON.stringify(oldOne));
    const oldList = await get('fct_projects', OLD_TURF);
    assert('and the old single list reads as empty', oldList.code === 200 && oldList.body.value === null, JSON.stringify(oldList).slice(0, 200));
    assert('  the list itself is still stored', same(await stored('fct_projects'), OLD_LIST));
    const oldIndex = await get('fct_projects_index', OLD_TURF);
    assert('the index it reads as stored', same(oldIndex.body.value, { ids: ['live', 'back'], archived: ['arch'], _ts: 1000 }), JSON.stringify(oldIndex.body));
    assert('a page that names an older build reads the same as one that names none',
      (await batch({ referer: SITE + '/tracker.html', 'x-fct-page-rev': '0' })).fct_project_arch === null);
    assert('wherever the page is served from (a path, a query)',
      (await batch({ referer: SITE + '/app/tracker.html?job=live#bid' })).fct_project_arch === null
      && (await batch({ referer: SITE + '/TRACKER.HTML' })).fct_project_arch === null);
    for (const [div, page] of [['Paving', 'paving.html'], ['Kiewit', 'kiewit-pinetree.html'], ['Mansio', 'kiewit-mansio.html']]) {
      assert(`an out-of-date ${div} page is one too`, (await batch({ referer: SITE + '/' + page })).fct_project_arch === null);
    }

    // (control) Everyone else reads what is stored.
    for (const [who, from] of [
      ['a Turf page of the current build', CURRENT],
      ['another page — Intercompany, which reads job records for their names', { referer: SITE + '/intercompany.html' }],
      ['Payroll', { referer: SITE + '/payroll.html' }],
      ['a request that names no page', NO_PAGE],
      ['a page whose name only ends like a job page\'s', { referer: SITE + '/not-tracker.html' }],
      ['a Referer that is no address', { referer: '::::' }],
    ]) {
      const b = await batch(from);
      assert(`(control) ${who} reads the archived job as stored`, same(b.fct_project_arch, arch), JSON.stringify(b.fct_project_arch));
      assert('(control)   and finds it in the key listing', same(await keys(from), ['arch', 'back', 'live']), JSON.stringify(await keys(from)));
      const one = await get('fct_project_arch', from);
      assert('(control)   and read alone', same(one.body.value, arch) && typeof one.body.updated_at === 'string', JSON.stringify(one.body).slice(0, 200));
      const list = await get('fct_projects', from);
      assert('(control)   and the old single list', same(list.body.value, OLD_LIST), JSON.stringify(list.body).slice(0, 200));
    }

    console.log('\n[what goes with a job is not deleted for an out-of-date page; one daily entry at a time still is]');
    {
      const addRow = (rowId, jobId, sub) => db.query(
        `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
         VALUES ($1, $2, $3, 'turf', '2026-11-20', 'Dale', 'Turf', $4, 8, 30, 100)`, [rowId, jobId, CO, sub]);
      const rowsNow = async () => (await db.query(
        `SELECT row_id FROM daily_tracking WHERE company_code = $1 ORDER BY row_id`, [CO])).rows.map(r => r.row_id.replace(CO + '-', '')).join(' ');
      const seedRows = async () => {
        await db.query(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
        await addRow(CO + '-r1', 'j1', 'Install'); await addRow(CO + '-r2', 'j1', 'Infill'); await addRow(CO + '-r3', 'j2', 'Install');
      };
      const delRows = (query, from) => run(rowsHandler, 'DELETE', Object.assign({ division: 'turf' }, query), null, from);
      await seed('fct_project_j1', JOB('j1', 'Job one'));
      await seed('fct_project_j2', JOB('j2', 'Job two'));

      // The rows: a job's, a sub code's.
      await seedRows();
      for (const [what, query] of [
        ['a whole job\'s daily entries', { projectId: 'j1' }],
        ['a cost code and sub code\'s, across the jobs', { costCode: 'Turf', subCode: 'Install' }],
        ['a sub code\'s, across the jobs', { subCode: 'Install' }],
      ]) {
        const r = await delRows(query, OLD_TURF);
        assert(`${what} are not deleted for a page that names no build (409 Reload)`, isReload(r) && (await rowsNow()) === 'r1 r2 r3', JSON.stringify(r) + ' ' + await rowsNow());
      }
      const noPageDel = await delRows({ projectId: 'j1' }, NO_PAGE);
      assert('nor for a request that names no page, or an older build', isReload(noPageDel)
        && isReload(await delRows({ projectId: 'j1' }, { referer: SITE + '/tracker.html', 'x-fct-page-rev': '0' })) && (await rowsNow()) === 'r1 r2 r3', JSON.stringify(noPageDel));
      const oldJobDel = await run(jobsHandler, 'DELETE', { id: 'j1' }, null, OLD_TURF);
      assert('the job\'s own delete (/api/projects, which takes its entries) is refused the same way', isReload(oldJobDel) && (await rowsNow()) === 'r1 r2 r3', JSON.stringify(oldJobDel) + ' ' + await rowsNow());

      // One row at a time: the crews' day, from a tab nobody has reloaded.
      const ROW = { id: CO + '-r4', date: '2026-12-01', employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', labor_hours: '8', rate: '30', quantity: '10' };
      const added = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'j1', row: ROW }, OLD_TURF);
      assert('one daily entry it still adds', added.code === 200 && (await rowsNow()) === 'r1 r2 r3 r4', JSON.stringify(added) + ' ' + await rowsNow());
      const changed = await run(rowsHandler, 'PUT', { division: 'turf', id: ROW.id }, { projectId: 'j1', row: Object.assign({}, ROW, { quantity: '25' }) }, OLD_TURF);
      const qty = async () => Number((await db.query(`SELECT quantity FROM daily_tracking WHERE row_id = $1`, [ROW.id])).rows[0].quantity);
      assert('  and changes', changed.code === 200 && (await qty()) === 25, JSON.stringify(changed));
      const many = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'j2', rows: [Object.assign({}, ROW, { id: CO + '-r5' }), Object.assign({}, ROW, { id: CO + '-r6' })] }, OLD_TURF);
      assert('  several at once it still adds (a day\'s rows, an import)', many.code === 200 && (await rowsNow()) === 'r1 r2 r3 r4 r5 r6', JSON.stringify(many) + ' ' + await rowsNow());
      const one = await delRows({ id: ROW.id }, OLD_TURF);
      assert('  and one it still deletes', one.code === 200 && (await rowsNow()) === 'r1 r2 r3 r5 r6', JSON.stringify(one) + ' ' + await rowsNow());

      // But none to a job that has no record: a job it made was refused, and
      // the page goes on showing it. Answered 404 — a 409 on a daily entry a
      // page takes for "payroll took this row back", and shows as saved.
      const R = (n, more) => Object.assign({}, ROW, { id: CO + '-' + n }, more || {});
      const addTo = (jobId, row, from, division) => run(rowsHandler, 'POST', { division: division || 'turf' }, { projectId: jobId, row }, from);
      const AS_IT_WAS = 'r1 r2 r3 r5 r6';
      const orphan = await addTo('never', R('o1'), OLD_TURF);
      assert('an entry for a job that has no record is not added for it (404, the same line)', told(orphan, 404) && (await rowsNow()) === AS_IT_WAS, JSON.stringify(orphan) + ' ' + await rowsNow());
      const orphans = await run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'never', rows: [R('o2'), R('o3')] }, OLD_TURF);
      assert('  nor several at once', told(orphans, 404) && (await rowsNow()) === AS_IT_WAS, JSON.stringify(orphans) + ' ' + await rowsNow());
      const upsert = await run(rowsHandler, 'PUT', { division: 'turf', id: CO + '-o4' }, { projectId: 'never', row: R('o4') }, OLD_TURF);
      assert('  nor by a change to a row that is not there', told(upsert, 404) && (await rowsNow()) === AS_IT_WAS, JSON.stringify(upsert) + ' ' + await rowsNow());
      await seed('fct_project_gone', null);
      const toDeleted = await addTo('gone', R('o5'), OLD_TURF);
      assert('  nor to a deleted job, whose record is null', told(toDeleted, 404) && (await rowsNow()) === AS_IT_WAS, JSON.stringify(toDeleted) + ' ' + await rowsNow());
      const noPageAdd = await addTo('never', R('o5'), NO_PAGE);
      assert('  nor for a request that names no page', told(noPageAdd, 404) && (await rowsNow()) === AS_IT_WAS, JSON.stringify(noPageAdd) + ' ' + await rowsNow());
      await seed('fct_paving_project_never', JOB('never', 'A Paving job of the same id'));
      const otherDiv = await addTo('never', R('o5'), OLD_TURF);
      assert('  another division\'s job of that id is no record of this one', told(otherDiv, 404) && (await rowsNow()) === AS_IT_WAS, JSON.stringify(otherDiv) + ' ' + await rowsNow());
      await addRow(CO + '-o6', 'never', 'Install');
      const fix = await run(rowsHandler, 'PUT', { division: 'turf', id: CO + '-o6' }, { projectId: 'never', row: R('o6', { quantity: '77' }) }, OLD_TURF);
      const o6 = async () => Number((await db.query(`SELECT quantity FROM daily_tracking WHERE row_id = $1`, [CO + '-o6'])).rows[0].quantity);
      assert('  a row that is there, of such a job, it still changes', fix.code === 200 && (await o6()) === 77, JSON.stringify(fix));
      const curOrphan = await addTo('never', R('o7'), CURRENT);
      assert('(control) a current page adds one to a job with no record, as before', curOrphan.code === 200 && (await rowsNow()) === 'o6 o7 ' + AS_IT_WAS, JSON.stringify(curOrphan) + ' ' + await rowsNow());
      for (const [div, prefix, , page] of DIVS.slice(1)) {
        const division = div.toLowerCase();
        await seed(prefix + 'pj', JOB('pj', div + ' job'));
        const has = await addTo('pj', R('p-' + division), { referer: page }, division);
        const hasNot = await addTo('j1', R('q-' + division), { referer: page }, division);   // j1 is a Turf job
        const there = (await db.query(`SELECT row_id FROM daily_tracking WHERE company_code = $1 AND division = $2`, [CO, division])).rows.map(r => r.row_id.replace(CO + '-', '')).join(' ');
        assert(`${div}: an out-of-date page adds an entry to a job with a record, and none to one without`,
          has.code === 200 && told(hasNot, 404) && there === 'p-' + division, JSON.stringify(has) + ' ' + JSON.stringify(hasNot) + ' ' + there);
      }
      const noJobs = await addTo('anything', R('o8'), { referer: SITE + '/dust-control.html' }, 'dust');
      assert('(control) a division that keeps no job records adds as before', noJobs.code === 200, JSON.stringify(noJobs));
      await db.query(`DELETE FROM daily_tracking WHERE company_code = $1 AND (division <> 'turf' OR project_id = 'never')`, [CO]);
      await db.query(`DELETE FROM app_data WHERE key = ANY($1)`, [[CO + ':fct_project_gone', CO + ':fct_paving_project_never', CO + ':fct_paving_project_pj', CO + ':fct_kiewit_project_pj']]);

      // Its documents and its Procurement rows (both hang off the company).
      const DOC = CO + '-doc1', PROC = CO + '-proc1';
      await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Old page test') ON CONFLICT (code) DO NOTHING`, [CO]);
      await db.query(`INSERT INTO project_documents (id, company_code, division, project_id, filename, storage_key) VALUES ($1, $2, 'turf', 'j1', 'plans.pdf', $3)`, [DOC, CO, CO + '/plans.pdf']);
      await db.query(`INSERT INTO procurement_items (id, company_code, division, project_id, description) VALUES ($1, $2, 'turf', 'j1', 'Infill')`, [PROC, CO]);
      const docLive = async () => (await db.query(`SELECT deleted_at FROM project_documents WHERE id = $1`, [DOC])).rows[0].deleted_at === null;
      const procLive = async () => (await db.query(`SELECT deleted_at FROM procurement_items WHERE id = $1`, [PROC])).rows[0].deleted_at === null;
      const delDocs = from => run(docsHandler, 'DELETE', { division: 'turf', projectId: 'j1', project: '1' }, null, from);
      const delProc = from => run(procHandler, 'DELETE', { division: 'turf', project_id: 'j1' }, null, from);
      const oldDocs = await delDocs(OLD_TURF);
      assert('a job\'s documents are not taken for it', isReload(oldDocs) && await docLive(), JSON.stringify(oldDocs));
      const oldProc = await delProc(OLD_TURF);
      assert('nor its Procurement rows', isReload(oldProc) && await procLive(), JSON.stringify(oldProc));
      assert('the two jobs\' records are as they were', same(await stored('fct_project_j1'), JOB('j1', 'Job one')) && same(await stored('fct_project_j2'), JOB('j2', 'Job two')));

      // (control) A page of the current build deletes all of it, as before.
      const curDocs = await delDocs(CURRENT);
      assert('(control) a page of the current build takes the job\'s documents (to the bin)', curDocs.code === 200 && !(await docLive()), JSON.stringify(curDocs));
      const curProc = await delProc(CURRENT);
      assert('(control)   and its Procurement rows', curProc.code === 200 && !(await procLive()), JSON.stringify(curProc));
      const bySub = await delRows({ subCode: 'Infill' }, CURRENT);
      assert('(control)   deletes a sub code\'s entries', bySub.code === 200 && (await rowsNow()) === 'r1 r3 r5 r6', JSON.stringify(bySub) + ' ' + await rowsNow());
      const byJob = await delRows({ projectId: 'j2' }, CURRENT);
      assert('(control)   a whole job\'s', byJob.code === 200 && (await rowsNow()) === 'r1', JSON.stringify(byJob) + ' ' + await rowsNow());
      await addRow(CO + '-r7', 'j1', 'Infill');
      const byCode = await delRows({ costCode: 'Turf', subCode: 'Install' }, CURRENT);
      assert('(control)   a cost code and sub code\'s', byCode.code === 200 && (await rowsNow()) === 'r7', JSON.stringify(byCode) + ' ' + await rowsNow());
      const curJobDel = await run(jobsHandler, 'DELETE', { id: 'j1' }, null, CURRENT);
      assert('(control)   and the job with its entries (/api/projects)', curJobDel.code === 200 && (await rowsNow()) === '', JSON.stringify(curJobDel) + ' ' + await rowsNow());
    }

    console.log('\n[Cost Tracking\'s rows and the Scale of Economy units: saved only from a page of the current build]');
    {
      await cleanUp();
      const PAGES = [
        ['Turf', 'fct_', SITE + '/tracker.html'],
        ['Paving', 'fct_paving_', SITE + '/paving.html'],
        ['Kiewit', 'fct_kiewit_', SITE + '/kiewit-pinetree.html'],
        ['Mansio', 'fct_mansio_', SITE + '/kiewit-mansio.html'],
      ];
      const ROWS = () => [
        { id: 1, cost_code: 'Turf', sub_code: 'Install', quantity: '1000', bid_item_cost: '5', status: 'Active' },
        { id: 2, cost_code: 'Turf', sub_code: 'Infill', quantity: '500', bid_item_cost: '2', status: 'Active' },
        { id: 3, cost_code: 'Other', sub_code: 'X', quantity: '7', bid_item_cost: '9', status: 'At Risk' },
      ];
      const DONE = () => ROWS().map((r, i) => (i < 2 ? Object.assign(r, { status: 'Complete' }) : r));
      const UNITS = () => ({ 'Turf||Install': 'SF', 'Turf||Infill': 'TON' });
      const UNITS_SET = () => ({ 'Turf||Install': 'SY', 'Turf||Infill': 'TON', 'Base||Stone': 'TON' });
      // G5: a page of build 5 to 7 sets one unit at a time, and its whole
      // map is taken only where it differs from the stored map in one unit
      // at most (list-entries.js saveOldUnitMap); this is such a map.
      const UNITS_ONE = () => ({ 'Turf||Install': 'SY', 'Turf||Infill': 'TON' });
      for (const [div, p, page] of PAGES) {
        for (const [what, key, was, sent, fields] of [
          ['Cost Tracking\'s rows', p + 'cost_rows', ROWS(), DONE(), { 0: { status: 'Complete' } }],
          ['the Scale of Economy units', p + 'soe_units', UNITS(), UNITS_ONE(), { 'Turf||Install': 'SY' }],
        ]) {
          const kept = async () => same(await stored(key), was);
          for (const [from, hdr] of [
            ['a page that names no build', { referer: page }],
            ['the build before the current one', { referer: page, 'x-fct-page-rev': String(pageRev.MIN_PAGE_REV - 1) }],
            ['build 2', { referer: page, 'x-fct-page-rev': '2' }],
            ['no page at all (the build is what counts)', NO_PAGE],
          ]) {
            await seed(key, was);
            let r = null;
            const lines = await logged(async () => { r = await put(key, sent, hdr); });
            assert(`${div}: ${what} saved from ${from}: refused (409 Reload), stored as they were`, isReload(r) && await kept(), JSON.stringify(r) + ' ' + JSON.stringify(await stored(key)));
            assert(`${div}:   logged once, by what was refused`, lines.length === 1 && lines[0].includes(`refused a save of ${key} — user tester (TESTOLDPAGE)`), JSON.stringify(lines));
          }
          await seed(key, was);
          const part = await patch(key, fields, { referer: page });
          assert(`${div}: ${what} merged into from a page that names no build: refused too`, isReload(part) && await kept(), JSON.stringify(part));
          await seed(key, was);
          const ok = await put(key, sent, { referer: page, 'x-fct-page-rev': REV });
          assert(`${div}: (control) ${what} saved from a page of the current build, as sent`, ok.code === 200 && !ok.body.error && same(await stored(key), sent), JSON.stringify(ok));
          // G5 changed this: the units are a list, which a page of build 8
          // saves whole only on the version it read.
          const units = /soe_units$/.test(key);
          await seed(key, was);
          const hdrNewer = { referer: page, 'x-fct-page-rev': String(pageRev.MIN_PAGE_REV + 3) };
          const newer = units ? await putV(key, sent, hdrNewer) : await put(key, sent, hdrNewer);
          assert(`${div}: (control) and from a newer build than the server asks for${units ? ', on the version it read' : ''}`, newer.code === 200 && same(await stored(key), sent), JSON.stringify(newer));
          if (units) {
            // G5: a map from a page of the current job build (5) that differs
            // from the stored one in two units is older than what is stored.
            await seed(key, was);
            let two = null;
            const lines = await logged(async () => { two = await put(key, UNITS_SET(), { referer: page, 'x-fct-page-rev': REV }); });
            assert(`${div}:   (G5) but a map of build 5 that differs from the stored one in two units: refused (409 Reload), logged, stored as they were`,
              isReload(two) && await kept() && lines.length === 1 && lines[0].includes(`refused a save of ${key} that differs from the stored map in 2 units`), JSON.stringify(two) + ' ' + JSON.stringify(lines));
          }
        }
      }

      // Below level 3, a current page's save of the rows takes their status
      // and keeps the bid figures as stored, as before.
      const L2 = { companyCode: CO, isPlatformAdmin: false, userId: 2, username: 'leveltwo', role: 'level2',
        divisionRoles: { turf: 'level2', paving: 'level2' }, allowedDivisions: ['turf', 'paving'] };
      await as(L2, async () => {
        for (const [div, key, page] of [['Turf', 'fct_cost_rows', SITE + '/tracker.html'], ['Paving', 'fct_paving_cost_rows', SITE + '/paving.html']]) {
          await seed(key, ROWS());
          const shown = DONE().map(r => ({ id: r.id, cost_code: r.cost_code, sub_code: r.sub_code, status: r.status }));
          const old = await run(dataHandler, 'PUT', { key }, { value: shown, costFree: true }, { referer: page, 'x-fct-page-rev': '4' });
          assert(`${div}, level 2: the rows' status from a page of build 4 is refused (409 Reload), the rows as stored`, isReload(old) && same(await stored(key), ROWS()), JSON.stringify(old));
          const cur = await run(dataHandler, 'PUT', { key }, { value: shown, costFree: true }, { referer: page, 'x-fct-page-rev': REV });
          assert(`${div}, level 2: (control) from a page of the current build: the status taken, the bid figures kept as stored`,
            cur.code === 200 && same(await stored(key), DONE()), JSON.stringify(cur) + ' ' + JSON.stringify(await stored(key)));
        }
      });

      // A job set Complete on a page: its record, then its rows (the pages'
      // updateProjectField). From an old page both are refused; from a
      // current one both land.
      for (const [label, hdr, lands] of [['a page of build 4 (admin)', { referer: SITE + '/tracker.html', 'x-fct-page-rev': '4' }, false],
        ['a page that names no build', OLD_TURF, false], ['a page of the current build', CURRENT, true]]) {
        await cleanUp();
        const job = JOB('j1', 'Job one', { status: 'In Progress' });
        await seed('fct_project_j1', job);
        await seed('fct_projects_index', { ids: ['j1'], _ts: 1000 });
        await seed('fct_cost_rows', ROWS());
        const jobSave = lands ? await putV('fct_project_j1', Object.assign({}, job, { status: 'Complete' }), hdr)
          : await put('fct_project_j1', Object.assign({}, job, { status: 'Complete' }), hdr);
        const rowsSave = await put('fct_cost_rows', DONE(), hdr);
        const jobNow = await stored('fct_project_j1'), rowsNow = await stored('fct_cost_rows');
        if (lands) {
          assert(`(control) a job set Complete from ${label}: the job and its two rows Complete, the other row as it was`,
            jobSave.code === 200 && rowsSave.code === 200 && jobNow.status === 'Complete' && same(rowsNow, DONE()), JSON.stringify({ jobSave, rowsSave, rowsNow }));
        } else {
          assert(`a job set Complete from ${label}: both saves refused (409 Reload)`, isReload(jobSave) && isReload(rowsSave), JSON.stringify({ jobSave, rowsSave }));
          assert(`  the job In Progress and every row as stored: no row Complete while its job is not`,
            jobNow.status === 'In Progress' && same(rowsNow, ROWS()), JSON.stringify({ status: jobNow.status, rowsNow }));
        }
      }

      // A write made on the server's own side: Mathis calls the same handler
      // and names the current build (api/lib/mathis-actions/invoke.js).
      const { invoke } = require(path.resolve(__dirname, '../api/lib/mathis-actions/invoke.js'));
      // (The units' map differs from the stored one in one unit: G5 takes no
      // more from a caller of build 5 to 7, list-entries.js saveOldUnitMap.)
      // From G6 the call names build 8 (MIN_LIST_REV), so a whole save of
      // a list key is a build-8 page's: taken with the version it read, and a
      // Conflict without one.
      for (const [key, was, sent] of [['fct_kiewit_cost_rows', ROWS(), DONE()], ['fct_paving_soe_units', UNITS(), UNITS_ONE()]]) {
        await seed(key, was);
        const r = await invoke('data/[key]', { method: 'PUT', query: { key }, body: { value: sent, baseVersion: await versionOf(key) }, authorization: 'Bearer t' });
        assert(`(control) a save of ${key} made on the server's side (Mathis's handler call): taken`, r.status === 200 && same(await stored(key), sent), JSON.stringify(r));
      }
      await seed('fct_paving_soe_units', UNITS());
      const noBase = await invoke('data/[key]', { method: 'PUT', query: { key: 'fct_paving_soe_units' }, body: { value: UNITS_ONE() }, authorization: 'Bearer t' });
      assert('  …the units\' map saved whole from the server\'s side without the version it read: Conflict, the stored map kept',
        noBase.status === 409 && same(await stored('fct_paving_soe_units'), UNITS()), JSON.stringify(noBase));

      // A Procore estimate's import saves the job's record alone (its bid):
      // refused from an old page, as every job save is. The Procurement send
      // the Turf page then offers carries each line's quantity and unit from
      // the page's copy of the bid (and keeps them as the bid's at send), so
      // from an old page it is refused whole: a line the estimate added, and
      // lines it only re-quantified, which the stored bid has under the same
      // ids and codes. So is a send after a bid line's own refused edit.
      const procRows = async () => (await db.query(
        `SELECT id, bid_item_id, quantity::float8 AS qty, unit, bid_qty_at_send::float8 AS at_send FROM procurement_items WHERE company_code = $1 AND deleted_at IS NULL ORDER BY id`, [CO])).rows;
      // Each send below starts from an empty sheet, whatever the one before did.
      const clearProc = () => db.query(`DELETE FROM procurement_items WHERE company_code = $1`, [CO]);
      const sendFrom = (items, from, restore) => run(procHandler, 'POST', { division: 'turf', action: 'send' },
        Object.assign({ project_id: 'j1', items }, restore ? { restore_ids: restore } : {}), from);
      const B4 = { referer: SITE + '/tracker.html', 'x-fct-page-rev': '4' };
      const sheetReload = r => isReload(r) && r.body.ok === false && r.body.message === pageRev.RELOAD.detail;
      await cleanUp();
      await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Old page test') ON CONFLICT (code) DO NOTHING`, [CO]);
      const job = JOB('j1', 'Job one', { status: 'In Progress' });
      await seed('fct_project_j1', job);
      await seed('fct_projects_index', { ids: ['j1'], _ts: 1000 });
      const imported = Object.assign({}, job, { bidItems: job.bidItems.concat([{ id: 'pc-new', cost_code: 'Turf', sub_code: 'Edging', quantity: '300', unit: 'LF', unit_cost: '4', change_orders: [] }]) });
      const imp = await put('fct_project_j1', imported, B4);
      assert('a Procore estimate imported on a page of build 4: the job\'s save refused (409 Reload), the bid as stored',
        isReload(imp) && same(await stored('fct_project_j1'), job), JSON.stringify(imp));
      const added = await sendFrom([{ id: 'pr1', bid_item_id: 'pc-new', cost_code: 'Turf', sub_code: 'Edging', quantity: '300', unit: 'LF' }], B4);
      assert('  the Procurement send it offers after, of the line it added: refused (409 Reload, the line as the sheet\'s message), no row added',
        sheetReload(added) && (await procRows()).length === 0, JSON.stringify(added) + ' ' + JSON.stringify(await procRows()));
      // Merge mode, every line already on the bid: Install 1000 → 1250 SF and
      // Infill 500 → 650 SF, the ids and codes as stored.
      const requantified = Object.assign({}, job, { bidItems: job.bidItems.map(b => Object.assign({}, b, { quantity: b.sub_code === 'Install' ? '1250' : '650' })) });
      const imp2 = await put('fct_project_j1', requantified, B4);
      assert('an estimate that only re-quantifies the bid\'s own lines, imported on a page of build 4: refused (409 Reload), the bid as stored',
        isReload(imp2) && same(await stored('fct_project_j1'), job), JSON.stringify(imp2));
      const LINES = [{ id: 'pr1', bid_item_id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '1250', unit: 'SF' },
        { id: 'pr2', bid_item_id: 'b2-j1', cost_code: 'Turf', sub_code: 'Infill', quantity: '650', unit: 'SF' }];
      for (const [from, hdr] of [['a page of build 4', B4], ['build 3', { referer: SITE + '/tracker.html', 'x-fct-page-rev': '3' }],
        ['a page that names no build', OLD_TURF], ['no page at all (the build is what counts)', NO_PAGE]]) {
        await clearProc();
        let r = null;
        const lines = await logged(async () => { r = await sendFrom(LINES, hdr); });
        assert(`  its Procurement send from ${from}, every line on the stored bid at the estimate's quantity: refused (409 Reload), no row added`,
          sheetReload(r) && (await procRows()).length === 0, JSON.stringify(r) + ' ' + JSON.stringify(await procRows()));
        assert('    logged once, by what was refused', lines.length === 1 && lines[0].includes('refused a send to Procurement of job j1 — user tester (TESTOLDPAGE)'), JSON.stringify(lines));
      }
      // A bid line's quantity typed on an old page (its own save, refused),
      // then the same line sent.
      await clearProc();
      const typed = await bid('fct_project_j1', 'j1', Object.assign({}, job.bidItems[0], { quantity: '3000' }), B4);
      const sentTyped = await sendFrom([{ id: 'pr1', bid_item_id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '3000', unit: 'SF' }], B4);
      assert('a bid line\'s quantity typed on a page of build 4 (refused), then sent to Procurement: the send refused too, no row added',
        isReload(typed) && sheetReload(sentTyped) && (await procRows()).length === 0 && same(await stored('fct_project_j1'), job),
        JSON.stringify({ typed, sentTyped }) + ' ' + JSON.stringify(await procRows()));
      // A row deleted earlier, brought back by an old page's send (restore_ids).
      await clearProc();
      await db.query(`INSERT INTO procurement_items (id, company_code, division, project_id, source, bid_item_id, cost_code, sub_code, quantity, unit,
                        bid_qty_at_send, bid_unit_at_send, deleted_at) VALUES ('prgone', $1, 'turf', 'j1', 'bid', 'b1-j1', 'Turf', 'Install', 1000, 'SF', 1000, 'SF', NOW())`, [CO]);
      const back = await sendFrom([], B4, [{ id: 'prgone', bid_item_id: 'b2-j1', cost_code: 'Turf', sub_code: 'Infill' }]);
      assert('  a row deleted earlier, brought back by its send and tied to another line: refused, the row still deleted',
        sheetReload(back) && (await procRows()).length === 0, JSON.stringify(back) + ' ' + JSON.stringify(await procRows()));
      await clearProc();
      // (control) The same send from a page of the current build: the rows
      // as the stored bid has the lines.
      const cur = await sendFrom([{ id: 'pr1', bid_item_id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '1000', unit: 'SF' },
        { id: 'pr2', bid_item_id: 'b2-j1', cost_code: 'Turf', sub_code: 'Infill', quantity: '500', unit: 'SF' }], CURRENT);
      const rowsNow = await procRows();
      assert('(control) a send from a page of the current build: both rows, each at the stored bid\'s quantity',
        cur.code === 200 && (cur.body.created || []).length === 2 && rowsNow.length === 2 && rowsNow[0].qty === 1000 && rowsNow[0].at_send === 1000 && rowsNow[1].qty === 500,
        JSON.stringify(cur) + ' ' + JSON.stringify(rowsNow));

      // "Use bid qty" on a row whose line an old page holds at the quantity it
      // was refused: the row's bid figures at send (and its quantity) as the
      // page has the line. Refused (409 stale_bid, the line as the sheet's
      // message: the sheet puts the row's cells back for a stale_bid).
      const procPatch = (id, fields, from) => run(procHandler, 'PATCH', { division: 'turf', id }, { fields }, from);
      const procBulk = (ids, fields, from) => run(procHandler, 'PATCH', { division: 'turf', action: 'bulk' }, { ids, fields }, from);
      const procAdd = (item, from) => run(procHandler, 'POST', { division: 'turf' }, { item }, from);
      const sheetStale = r => r.code === 409 && r.body && r.body.ok === false && r.body.error === 'stale_bid'
        && r.body.message === pageRev.RELOAD.detail && r.body.detail === pageRev.RELOAD.detail;
      const rowPr1 = async () => (await procRows()).find(r => r.id === 'pr1');
      for (const [what, fields] of [['"Use bid qty"', { quantity: 3000, unit: 'SF', bid_qty_at_send: 3000, bid_unit_at_send: 'SF' }],
        ['its dismissal (the figures at send alone)', { bid_qty_at_send: 3000, bid_unit_at_send: 'SF' }], ['the unit at send alone', { bid_unit_at_send: 'LF' }]]) {
        let r = null;
        const lines = await logged(async () => { r = await procPatch('pr1', fields, B4); });
        const row = await rowPr1();
        assert(`${what} on a Procurement row, from a page of build 4: refused (409 stale_bid, the reload line), the row as it was`,
          sheetStale(r) && row.qty === 1000 && row.at_send === 1000 && row.unit === 'SF', JSON.stringify(r) + ' ' + JSON.stringify(row));
        assert('  logged once, by what was refused', lines.length === 1 && lines[0].includes('refused the bid\'s figures at send on Procurement row pr1 — user tester (TESTOLDPAGE)'), JSON.stringify(lines));
      }
      const many = await procBulk(['pr1', 'pr2'], { bid_qty_at_send: 7 }, OLD_TURF);
      assert('  on several rows at once (a bulk change), from a page that names no build: refused, the rows as they were',
        sheetStale(many) && (await procRows()).every(r => r.at_send === (r.id === 'pr1' ? 1000 : 500)), JSON.stringify(many) + ' ' + JSON.stringify(await procRows()));
      const newRow = await procAdd({ id: 'pr9', project_id: 'j1', description: 'Edging', quantity: 3000, bid_qty_at_send: 3000 }, B4);
      assert('  on a row added by hand: refused, no row added', sheetStale(newRow) && !(await procRows()).some(r => r.id === 'pr9'), JSON.stringify(newRow));
      // Its other changes to the sheet are taken: a quantity typed, a vendor,
      // a row added by hand, several rows' vendor at once.
      const typedQty = await procPatch('pr1', { quantity: 1100 }, B4);
      const vendor = await procBulk(['pr1', 'pr2'], { vendor: 'LB Water' }, B4);
      const plain = await procAdd({ id: 'pr8', project_id: 'j1', description: 'Edging', quantity: 40, unit: 'LF' }, B4);
      assert('(control) its other changes are taken from a page of build 4: a quantity typed, a bulk vendor, a row added by hand',
        typedQty.code === 200 && (await rowPr1()).qty === 1100 && (await rowPr1()).at_send === 1000 && vendor.code === 200
          && plain.code === 201 && (await procRows()).some(r => r.id === 'pr8'),
        JSON.stringify({ typedQty, vendor: vendor.code, plain: plain.code }));
      const useBid = await procPatch('pr1', { quantity: 1000, unit: 'SF', bid_qty_at_send: 1000, bid_unit_at_send: 'SF' }, CURRENT);
      assert('(control) "Use bid qty" from a page of the current build: taken', useBid.code === 200 && (await rowPr1()).qty === 1000 && (await rowPr1()).at_send === 1000, JSON.stringify(useBid));
      const { invoke: invokeAs } = require(path.resolve(__dirname, '../api/lib/mathis-actions/invoke.js'));
      const viaMathis = await invokeAs('procurement', { method: 'PATCH', query: { division: 'turf', id: 'pr2' }, body: { fields: { bid_qty_at_send: 520 } }, authorization: 'Bearer t' });
      assert('(control) and from Mathis (the server\'s own handler call)', viaMathis.status === 200 && (await procRows()).find(r => r.id === 'pr2').at_send === 520, JSON.stringify(viaMathis));
    }

    // G5 changed these two checks, which said a page that names no build
    // saves the pick lists, and a list of another kind, as before: from G5
    // a whole save of a list is taken only from a page of build 8 on
    // (MIN_LIST_REV), which changes a list one entry at a time; an older
    // page's copy took back a colleague's changes (test-g5-gate-sql.js).
    console.log('\n[a list, saved whole from a page before build 8 (G5)]');
    await seed('fct_lists', { employees: [{ name: 'Dale' }, { name: 'Ana' }], equipment: [] });
    const lists = await put('fct_lists', { employees: [{ name: 'Dale' }, { name: 'Ana' }, { name: 'Lee' }], equipment: [] }, OLD_TURF);
    assert('the pick lists saved from a page that names no build: refused (409 Reload), stored as they were', isReload(lists) && (await stored('fct_lists')).employees.length === 2, JSON.stringify(lists));
    const scaleWas = await stored('fct_scale_manual');
    const rows = await put('fct_scale_manual', [{ id: 1 }], NO_PAGE);
    assert('so is a list of another kind (Scale of Economy\'s own entries)', isReload(rows) && same(await stored('fct_scale_manual'), scaleWas), JSON.stringify(rows) + JSON.stringify(await stored('fct_scale_manual')));

    console.log('\n[every refusal is logged: what was refused, and whose tab it was]');
    {
      await cleanUp();
      // A deleted daily entry is tombstoned, and a tombstone names its company.
      await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Old page test') ON CONFLICT (code) DO NOTHING`, [CO]);
      const job = JOB('j1', 'Job one');
      await seed('fct_project_j1', job);
      await seed('fct_projects_index', { ids: ['j1'], _ts: 1000 });
      const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0';
      const OLD = Object.assign({ 'user-agent': UA }, OLD_TURF);
      const LINE = /^\[old-page\] refused (.+) — user tester \(TESTOLDPAGE\), page build 0, browser Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) Chrome\/131\.0\.0\.0$/;
      const what = lines => (lines.length === 1 && LINE.test(lines[0]) ? lines[0].match(LINE)[1] : null);
      const BID = { id: 'b1-j1', cost_code: 'Turf', sub_code: 'Install', quantity: '0', unit_cost: '0' };
      for (const [label, act, expected] of [
        ['a save of a job', () => put('fct_project_j1', STALE('j1'), OLD), 'a save of fct_project_j1'],
        ['its delete', () => put('fct_project_j1', null, OLD), 'a delete of fct_project_j1'],
        ['a partial update', () => patch('fct_project_j1', { invoices: [] }, OLD), 'a partial save of fct_project_j1'],
        ['a bid line', () => bid('fct_project_j1', 'j1', BID, OLD), 'a bid line of fct_project_j1'],
        ['a Paving job', () => put('fct_paving_project_p1', STALE('p1'), OLD), 'a save of fct_paving_project_p1'],
        ['a delete of a job\'s daily entries', () => run(rowsHandler, 'DELETE', { division: 'turf', projectId: 'j1' }, null, OLD), 'a delete of every daily entry of job j1'],
        ['of a sub code\'s', () => run(rowsHandler, 'DELETE', { division: 'turf', subCode: 'Install' }, null, OLD), 'a delete of the daily entries under a sub code (Install)'],
        ['of the job (/api/projects)', () => run(jobsHandler, 'DELETE', { id: 'j1' }, null, OLD), 'a delete of job j1'],
        ['of its documents', () => run(docsHandler, 'DELETE', { division: 'turf', projectId: 'j1', project: '1' }, null, OLD), 'a delete of the documents of job j1'],
        ['of its Procurement rows', () => run(procHandler, 'DELETE', { division: 'turf', project_id: 'j1' }, null, OLD), 'a delete of the Procurement rows of job j1'],
        ['a partial update of the index', () => patch('fct_projects_index', { ids: [] }, OLD), 'a partial save of fct_projects_index'],
        ['a save of its construction schedule', () => put('fct_conschedule_j1', { rows: [] }, OLD), 'a save of fct_conschedule_j1'],
        ['of the bonus settings', () => put('fct_fin_settings', { overhead: 0 }, OLD), 'a save of fct_fin_settings'],
        ['a save of the old single list', () => put('fct_projects', [{ id: 'x' }], OLD), 'a save of the old job list fct_projects'],
        ['of the jobs table (/api/projects)', () => run(jobsHandler, 'PUT', {}, { projects: [] }, OLD), 'a save of the jobs table'],
        ['of one job to it', () => run(jobsHandler, 'PUT', { id: 'j1' }, { id: 'j1' }, OLD), 'a save of job j1 to the jobs table'],
        ['a daily entry for a job with no record', () => run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'never', row: { id: CO + '-log0', date: '2026-12-01' } }, OLD),
          'a daily entry for job never, which has no record'],
      ]) {
        const lines = await logged(act);
        assert(`${label}: one line — "${expected}", the account, its company, the build and the browser`, what(lines) === expected, JSON.stringify(lines));
      }
      assert('  and the job as it was through all of it', same(await stored('fct_project_j1'), job), JSON.stringify(await stored('fct_project_j1')));
      assert('  the index, and no row for the job that has no record', same(await stored('fct_projects_index'), { ids: ['j1'], _ts: 1000 })
        && (await db.query(`SELECT 1 FROM daily_tracking WHERE company_code = $1`, [CO])).rows.length === 0, JSON.stringify(await stored('fct_projects_index')));
      const older = await logged(() => put('fct_project_j1', STALE('j1'), { referer: SITE + '/tracker.html', 'x-fct-page-rev': '0' }));
      assert('a page that names a build, and no browser: both said so',
        older.length === 1 && / — user tester \(TESTOLDPAGE\), page build 0, browser not named$/.test(older[0]), JSON.stringify(older));
      // What a sub code holds is typed by a person: it cannot start a line of its own.
      const forged = await logged(() => run(rowsHandler, 'DELETE',
        { division: 'turf', subCode: 'Install\n[old-page] refused a save of every job — user boss\r\n\u2028' + 'x'.repeat(400) }, null, OLD));
      assert('whatever the request carries, a refusal is one line and a short one',
        forged.length === 1 && !/[\r\n\u2028]/.test(forged[0]) && forged[0].length < 500
        && forged[0].startsWith('[old-page] refused a delete of the daily entries under a sub code (Install [old-page] refused'), JSON.stringify(forged));

      // (control) What is let through logs nothing.
      const cur = Object.assign({ 'user-agent': UA }, CURRENT);
      const ROW = { id: CO + '-log1', date: '2026-12-01', employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', labor_hours: '8', rate: '30', quantity: '10' };
      for (const [label, act] of [
        ['a current page\'s save of the job', () => putV('fct_project_j1', job, cur)],
        ['its bid line', () => bidV('fct_project_j1', 'j1', Object.assign({}, BID, { quantity: '1000', unit_cost: '5' }), cur)],
        ['its construction schedule', () => putV('fct_conschedule_j1', { rows: [{ id: 'r1', description: 'Mobilize' }] }, cur)],
        ['an out-of-date page\'s save of the index (its stamp alone)', () => put('fct_projects_index', { ids: [], _ts: 2000 }, OLD)],
        ['its read of the jobs', () => get('_batch', OLD, { keys: 'fct_project_j1' })],
        ['a daily entry it adds', () => run(rowsHandler, 'POST', { division: 'turf' }, { projectId: 'j1', row: ROW }, OLD)],
        ['and one it deletes', () => run(rowsHandler, 'DELETE', { division: 'turf', id: ROW.id }, null, OLD)],
        // G5 changed this one from an out-of-date page's save of the pick
        // lists, which G5 refuses (and logs): a page of build 8's, on the
        // version it read.
        ['a page of build 8\'s save of the pick lists', () => putV('fct_lists', { employees: [{ name: 'Dale' }], equipment: [] }, Object.assign({}, cur, { 'x-fct-page-rev': '8' }))],
      ]) {
        let r;
        const lines = await logged(async () => { r = await act(); });
        assert(`(control) ${label} logs nothing, and is answered 200`, lines.length === 0 && r && r.code === 200, JSON.stringify(lines) + ' ' + JSON.stringify(r));
      }

      // The line itself, whatever it is handed.
      const answer = () => ({ status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } });
      const say = async (...args) => { let r; const lines = await logged(async () => { r = pageRev.refuseOldPage(answer(), ...args); }); return { r, line: lines.join('|') }; };
      const noName = await say({ headers: {} }, { userId: 42, companyCode: 'ACME' }, 'a save of fct_project_x');
      assert('an account with no name is named by its id', noName.line === '[old-page] refused a save of fct_project_x — user 42 (ACME), page build 0, browser not named', noName.line);
      const nobody = await say(undefined, undefined, undefined);
      assert('with nothing to go on it still says a save was refused, and answers', nobody.line === '[old-page] refused a save — user unknown, page build 0, browser not named'
        && isReload(nobody.r), nobody.line + ' ' + JSON.stringify(nobody.r));
      const warn = console.warn;
      console.warn = () => { throw new Error('the log is down'); };
      let down;
      try { down = pageRev.refuseOldPage(answer(), { headers: {} }, PAYLOAD, 'a save of fct_project_x'); } finally { console.warn = warn; }
      assert('a log that fails does not keep the answer from the page', isReload(down), JSON.stringify(down));
    }

    console.log('\n[reading the build and the page off a request]');
    {
      const rq = h => ({ headers: h });
      assert('a whole number is the build; none, junk or a negative is 0',
        pageRev.pageRev(rq({ 'x-fct-page-rev': '7' })) === 7 && pageRev.pageRev(rq({})) === 0 && pageRev.pageRev(rq({ 'x-fct-page-rev': '1.5' })) === 0
        && pageRev.pageRev(rq({ 'x-fct-page-rev': '-2' })) === 0 && pageRev.pageRev(rq({ 'x-fct-page-rev': ' 3 ' })) === 3 && pageRev.pageRev({}) === 0);
      // Node hands a handler a header sent twice as one value, "1, 1".
      assert('a header sent twice is read as the build it names twice',
        pageRev.pageRev(rq({ 'x-fct-page-rev': REV + ', ' + REV })) === Number(REV) && pageRev.pageRev(rq({ 'x-fct-page-rev': [REV, REV] })) === Number(REV));
      assert('  as the oldest where it names two, and as none where a part of it is no build',
        pageRev.pageRev(rq({ 'x-fct-page-rev': '3, 2' })) === 2 && pageRev.pageRev(rq({ 'x-fct-page-rev': [REV, '0'] })) === 0
        && pageRev.pageRev(rq({ 'x-fct-page-rev': REV + ', x' })) === 0 && pageRev.pageRev(rq({ 'x-fct-page-rev': REV + ',' })) === 0);
      await seed('fct_project_tw', JOB('tw', 'Sent twice'));
      const twice = await putV('fct_project_tw', JOB('tw', 'Sent twice', { status: 'In Progress' }), { referer: SITE + '/tracker.html', 'x-fct-page-rev': REV + ', ' + REV });
      assert('  so a current page whose header went out twice still saves its job', twice.code === 200 && (await stored('fct_project_tw')).status === 'In Progress', JSON.stringify(twice));
      assert('the job pages are tracker.html (turf), paving.html, kiewit-pinetree.html and kiewit-mansio.html',
        pageRev.oldJobPage(rq({ referer: SITE + '/tracker.html' })) === 'turf' && pageRev.oldJobPage(rq({ referer: SITE + '/paving.html' })) === 'paving'
        && pageRev.oldJobPage(rq({ referer: SITE + '/kiewit-pinetree.html' })) === 'kiewit'
        && pageRev.oldJobPage(rq({ referer: SITE + '/kiewit-mansio.html' })) === 'mansio');
      assert('a current page is no out-of-date one, whatever its Referer', pageRev.oldJobPage(rq(CURRENT)) === null);
      assert('nor is a request with no Referer, or another page\'s',
        pageRev.oldJobPage(rq({})) === null && pageRev.oldJobPage(rq({ referer: SITE + '/' })) === null && pageRev.oldJobPage(rq({ referer: SITE + '/divisions.html' })) === null);
    }

    console.log('\n[a tab of a build from before a rate was added cannot drop it from the intercompany rates]');
    {
      const RATES = { truck: 95, labor: 65, dust: 0.12, ub: 0, quarryLabor: 72, kiewitLabor: 121, mansioLabor: 134 };
      await seed('fct_intercompany_rates', RATES);
      // What intercompany.html saved before Kiewit Mansio: every rate but its own.
      const older = { truck: 99, labor: 65, dust: 0.12, ub: 0, quarryLabor: 72, kiewitLabor: 121 };
      const r = await put('fct_intercompany_rates', older, { referer: SITE + '/intercompany.html' });
      const now = await stored('fct_intercompany_rates');
      assert('its save goes through, with the rate it changed', r.code === 200 && now.truck === 99, JSON.stringify(r) + ' ' + JSON.stringify(now));
      assert('  and Kiewit Mansio\'s rate, which it does not know, kept as stored', now.mansioLabor === 134, JSON.stringify(now));
      const current = Object.assign({}, RATES, { mansioLabor: 140 });
      await put('fct_intercompany_rates', current, { referer: SITE + '/intercompany.html' });
      assert('(control) a current tab changes Mansio\'s rate', (await stored('fct_intercompany_rates')).mansioLabor === 140);
      await db.query(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_intercompany_rates']);
      await put('fct_intercompany_rates', older, { referer: SITE + '/intercompany.html' });
      assert('(control) with nothing stored, the save is stored as sent', same(await stored('fct_intercompany_rates'), older));
    }

    console.log('\n[the job pages name their build on every request to this site\'s API]');
    for (const file of ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']) {
      const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
      const at = src.indexOf('\nconst FCT_PAGE_REV = ');
      const end = at < 0 ? -1 : src.indexOf('\n})();\n', at);
      const block = end < 0 ? '' : src.slice(at + 1, end + '\n})();\n'.length);
      assert(`${file}: names its build (FCT_PAGE_REV) and wraps fetch once, before any request`,
        Boolean(block) && src.split('const FCT_PAGE_REV = ').length === 2 && src.split('window.fetch = function').length === 2
        && at < src.indexOf("const API_BASE = '/api';"), block ? '' : 'no block');
      if (!block) continue;
      const sent = [];
      // The page's own block, run with a window whose fetch records what it is
      // handed; Headers and URL are Node's, as a browser has them.
      const boxHeaders = Headers, boxURL = URL;
      const win = { fetch(input, init) { sent.push({ input, init, self: this }); return 'answer'; } };
      const rev = vm.runInContext(`(function (window, location, Headers, URL) {\n${block}\nreturn FCT_PAGE_REV;\n})`, vm.createContext({}))(
        win, { origin: SITE }, boxHeaders, boxURL);
      assert(`${file}: its build is one the server takes job saves from`, /^\d+$/.test(rev) && Number(rev) >= pageRev.MIN_PAGE_REV, rev);
      const head = i => { const h = sent[i].init && sent[i].init.headers; return h && typeof h.get === 'function' ? h.get('X-FCT-Page-Rev') : (h ? h['X-FCT-Page-Rev'] : undefined); };

      const got = win.fetch('/api/data/fct_project_j1', { method: 'PUT', keepalive: true, body: '{}',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' } });
      assert(`${file}: a save to /api/ carries the build`, head(0) === rev, String(head(0)));
      assert(`${file}:   with the headers it had, its method, body and keepalive`, sent[0].init.headers.get('Authorization') === 'Bearer t'
        && sent[0].init.headers.get('Content-Type') === 'application/json' && sent[0].init.method === 'PUT' && sent[0].init.keepalive === true && sent[0].init.body === '{}');
      assert(`${file}:   and hands back what fetch answers`, got === 'answer' && sent[0].self === win);
      win.fetch('/api/data/_batch?keys=fct_project_j1');
      assert(`${file}: a read with no options carries it`, head(1) === rev, String(head(1)));
      win.fetch(SITE + '/api/daily-rows?division=turf', { headers: new boxHeaders({ Authorization: 'Bearer t' }) });
      assert(`${file}: so does one to this site's API by its whole address, its headers a Headers object`,
        head(2) === rev && sent[2].init.headers.get('Authorization') === 'Bearer t', String(head(2)));
      win.fetch(new boxURL(SITE + '/api/projects'));
      assert(`${file}: and one given as a URL object`, head(3) === rev, String(head(3)));
      const init = { method: 'PUT', headers: { 'Content-Type': 'image/png' } };
      win.fetch('https://uploads.example.test/api/put-here', init);
      assert(`${file}: a request to another site goes as it was — no header of the page's`, sent[4].init === init && head(4) === undefined, JSON.stringify(sent[4].init));
      win.fetch('daily-pm-ai');
      win.fetch('/apiary/x');
      assert(`${file}: as does one that is not the API's`, sent[5].init === undefined && sent[6].init === undefined);
      // Headers a browser will not take: fetch answers those with a rejected
      // promise, which the caller's catch shows. The page's own code must not
      // throw in its place.
      const bad = { method: 'PUT', headers: { Authorization: 'Bearer a\nb' } };
      let threw = null, handed;
      try { handed = win.fetch('/api/data/fct_project_j1', bad); } catch (e) { threw = e; }
      assert(`${file}: headers a browser will not take go to fetch as they came, for it to refuse — nothing thrown here`,
        threw === null && handed === 'answer' && sent[7] && sent[7].init === bad, threw ? String(threw.message) : JSON.stringify(sent[7] && sent[7].init));
    }
  } finally {
    await cleanUp().catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
