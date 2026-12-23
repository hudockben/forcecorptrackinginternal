#!/usr/bin/env node
'use strict';
/**
 * Turf's job archive on the server, over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-job-archive-sql.js
 *
 * Archive Job (tracker.html) takes a job off the job list but keeps its
 * record, its bid and its daily entries, so its production rates still count
 * in Cost Tracking. The record says so: archived, with archivedAt naming the
 * archive; a restore sets archived false and keeps that name. Checked here:
 *
 *   - PUT /api/data/fct_project_<id>: a save carrying another archive than
 *     the one the record holds is refused (409 Archived), in the same
 *     statement as the write, so a page that read the job before it was
 *     archived (or restored) cannot undo that with its next save: whole or
 *     with its bid, as the old pages save a job. The archive, the restore,
 *     an edit on the job as it stands, a delete and a new job go as before.
 *     An archive is made on the job as it stands: the restore it carries
 *     (restoredAt) the record's last, so a copy kept from before a restore
 *     cannot archive the job again, under any name;
 *   - PATCH: the archive is not changed by a partial update (400), and
 *     nothing is merged into an archived job (409), unless the update names
 *     the archive it was read under (archivedAs: a combined invoice shared
 *     again among the jobs left); restored or archived again since, refused;
 *   - Delete for Good: a delete with the version it read is refused once
 *     the job was saved since (a restore on another computer);
 *   - G1b: every save over a record names the version the page read it at
 *     (baseVersion), as a page does; one naming the stamp instead
 *     (baseUpdatedAt) is answered 400; an archive whose answer was lost is
 *     settled by a read, and sent again is told the job is archived;
 *   - PUT /api/data/fct_projects_index: each job it lists filed by its
 *     record (an archived job under `archived`, a restored one back among
 *     the jobs), as a page that had not read the change may have listed it;
 *   - PUT /api/bid-items: a bid line is not saved into an archived job (409
 *     Archived) nor into a deleted one (409 Deleted);
 *   - DELETE /api/daily-rows by sub code, and by cost code and sub code, the
 *     Cost Tracking bulk delete: an archived job's rows are kept, the rest go
 *     as before;
 *   - the key listing and the batch read still hand an archived job back
 *     (the pages' recovery routes it to the archive);
 *   - the readers that list jobs: the executive report and the readers that
 *     share it (Mathis, the nightly job history), the timesheet job picker
 *     and the Scheduler board leave an archived job out, even where an index
 *     written by a page from before the archive still names it; and the
 *     purchase orders' job list (/api/po-catalog) with them.
 *
 * The real handlers run here, their SQL sent to Postgres through a stand-in
 * for the Neon driver; auth and the normalized mirror are stubbed. Only this
 * test's own rows (company TESTARCJOB) are written, and they are taken off.
 */

const path   = require('path');
const Module = require('module');
// The build a current job page names on every request: the server takes a
// job's save from no older one (api/lib/page-rev.js).
const PAGE_REV = String(require('../api/lib/page-rev').MIN_PAGE_REV);
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script writes to app_data and daily_tracking. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}
const CO = 'TESTARCJOB';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}

const db = new Client({ connectionString: url });
const neonShim = () => (strings, ...vals) => {
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return db.query(text, vals).then(r => r.rows);
};

// Signed in as an admin of every division; the rest of auth as it is.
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
const dataHandler  = require(path.resolve(__dirname, '../api/data/[key].js'));
const bidHandler   = require(path.resolve(__dirname, '../api/bid-items.js'));
const rowsHandler  = require(path.resolve(__dirname, '../api/daily-rows.js'));
const pickHandler  = require(path.resolve(__dirname, '../api/timesheet-jobs.js'));
const report       = require(path.resolve(__dirname, '../api/executive/report.js'));
const board        = require(path.resolve(__dirname, '../api/scheduler/board.js'));
const poCatalog    = require(path.resolve(__dirname, '../api/po-catalog.js'));

const run = (handler, method, query, body) => new Promise((resolve, reject) => {
  const req = { method, query: query || {}, headers: { authorization: 'Bearer t', 'x-fct-page-rev': PAGE_REV }, body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const put   = (key, body)   => run(dataHandler, 'PUT', { key }, body);
const patch = async (key, fields) => run(dataHandler, 'PATCH', { key }, { fields, baseVersion: await versionOf(key) });
const get   = (key, query)  => run(dataHandler, 'GET', Object.assign({ key }, query || {}));
// A save over a job's record names the version the page read it at
// (baseVersion), as a read with versions=1 hands it out; one that names none
// only makes a record (G1b). versionOf is that read, made now; a page that
// read the job earlier sends the version it read then.
const versionOf = async key => (await get(key, { versions: '1' })).body.version;
const onRead = async (key, body) => Object.assign({}, body, { baseVersion: await versionOf(key) });
const stored = async key => {
  const r = await db.query(`SELECT value, updated_at FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.rows.length ? r.rows[0] : undefined;
};
const JOB = (id, name, extra) => Object.assign({ id, 'project-name': name, 'job-number': '2481', status: 'In Progress',
  bidItems: [{ id: 'b-' + id, cost_code: 'Turf', sub_code: 'Install', quantity: '100', unit: 'SF', unit_cost: '5' }] }, extra || {});
const is409 = (r, error, re) => r.code === 409 && r.body && r.body.error === error && (!re || re.test(r.body.detail || ''));

async function cleanUp() {
  await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await db.query(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  // The company's row goes too, and its tombstones with it (ON DELETE CASCADE).
  await db.query(`DELETE FROM companies WHERE code = $1`, [CO]);
}

(async () => {
  await db.connect();
  try {
    await cleanUp();
    // Every deleted daily entry is tombstoned, and a tombstone names its
    // company (record_tombstones.company_code references companies).
    await db.query(`INSERT INTO companies (code, name) VALUES ($1, 'Job archive test') ON CONFLICT (code) DO NOTHING`, [CO]);

    console.log('\n[a job archived: a page that read it before cannot put it back]');
    const key = 'fct_project_arc';
    {
      const made = await put(key, { value: JOB('arc', 'Union HS') });
      assert('the job saves', made.code === 200, JSON.stringify(made));
      const vMade = await versionOf(key);
      const edit = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete' }), baseVersion: vMade });
      assert('an edit saves, as before', edit.code === 200 && (await stored(key)).value.status === 'Complete', JSON.stringify(edit));

      // The archive, as the page makes it: the record read afresh, changed,
      // saved only if no one has saved it since (the version it read).
      const before = await stored(key);
      const vBefore = await versionOf(key);
      const stale = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z', archivedBy: 'office' }),
        baseVersion: vMade });
      assert('an archive over a record saved since its read is refused as a conflict (the page reads again)', is409(stale, 'Conflict'), JSON.stringify(stale));
      const byStamp = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z', archivedBy: 'office' }),
        baseUpdatedAt: before.updated_at.toISOString() });
      assert('an archive that names the stamp it read (baseUpdatedAt), not the version: 400, nothing written',
        byStamp.code === 400 && /Send baseVersion/.test((byStamp.body || {}).error || '') && (await stored(key)).value.archived === undefined, JSON.stringify(byStamp));
      const arc = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z', archivedBy: 'office' }),
        baseVersion: vBefore });
      const vArc = await versionOf(key);
      let s = await stored(key);
      assert('the archive saves', arc.code === 200 && s.value.archived === true && s.value.archivedAt === '2026-12-03T15:00:00.000Z', JSON.stringify({ arc, s: s && s.value }));
      assert('  its bid kept', Array.isArray(s.value.bidItems) && s.value.bidItems.length === 1, JSON.stringify(s.value.bidItems));

      // A page open since before: its copy of the job, still listed, saved.
      const old = await put(key, { value: { id: 'arc', 'project-name': 'Union HS', status: 'Complete', notes: 'typed on an old page' }, baseVersion: vBefore });
      s = await stored(key);
      assert('a save of the job as read before the archive is refused (409 Archived)', is409(old, 'Archived', /archived/i), JSON.stringify(old));
      assert('  and says to reload', /Reload the page/.test((old.body || {}).detail || ''), JSON.stringify(old.body));
      assert('  the record still archived, unchanged', s.value.archived === true && !('notes' in s.value), JSON.stringify(s.value));
      const oldBid = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', bidItems: [] }), baseVersion: vBefore });
      s = await stored(key);
      assert('nor with its bid (the whole-bid save of a section rename)', is409(oldBid, 'Archived') && s.value.archived === true && s.value.bidItems.length === 1,
        JSON.stringify({ oldBid, s: s.value }));
      const notArc = await put(key, { value: JOB('arc', 'Union HS', { archived: false, archivedAt: '2026-11-20T15:00:00.000Z' }), baseVersion: vMade });
      s = await stored(key);
      assert('nor one restored from an earlier archive (another name)', is409(notArc, 'Archived') && s.value.archived === true,
        JSON.stringify(notArc));
      // An archive whose answer was lost is settled by a read, not sent
      // again (G1b): the read shows it landed. Sent again on the version it
      // was sent on, it is told the job is archived, and the archive stands.
      const settled = await get(key, { versions: '1' });
      assert('the archive whose answer was lost: a read shows it landed, as sent', settled.code === 200 && settled.body.version === vArc
        && settled.body.value.archived === true && settled.body.value.archivedAt === '2026-12-03T15:00:00.000Z', JSON.stringify(settled));
      const again = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z', archivedBy: 'office' }), baseVersion: vBefore });
      s = await stored(key);
      assert('  sent again all the same: refused (409 Archived), the archive standing as sent', is409(again, 'Archived', /archived/i)
        && s.value.archived === true && s.value.archivedAt === '2026-12-03T15:00:00.000Z' && (await versionOf(key)) === vArc, JSON.stringify(again));

      console.log('\n[restored: a copy from before the restore cannot archive it again]');
      const back = await put(key, await onRead(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: false, archivedAt: '2026-12-03T15:00:00.000Z',
        archivedBy: 'office', restoredAt: '2026-12-03T16:00:00.000Z', restoredBy: 'office' }) }));
      s = await stored(key);
      assert('the restore saves', back.code === 200 && s.value.archived === false && s.value.restoredAt === '2026-12-03T16:00:00.000Z', JSON.stringify(back));
      assert('  keeping the name of the archive it undid', s.value.archivedAt === '2026-12-03T15:00:00.000Z', JSON.stringify(s.value));
      const arcCopy = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z' }), baseVersion: vArc });
      s = await stored(key);
      assert('a save of the archived copy is refused (409), and says it was restored since', is409(arcCopy, 'Archived', /restored/i) && s.value.archived === false,
        JSON.stringify(arcCopy));
      const preArc = await put(key, { value: { id: 'arc', 'project-name': 'Union HS', status: 'Complete' }, baseVersion: vBefore });
      assert('so is a copy from before the archive', is409(preArc, 'Archived', /restored/i), JSON.stringify(preArc));
      const onRestored = await put(key, await onRead(key, { value: JOB('arc', 'Union HS', { status: 'In Progress', archived: false, archivedAt: '2026-12-03T15:00:00.000Z' }) }));
      const vRestored = await versionOf(key);
      s = await stored(key);
      assert('an edit of the job as restored saves', onRestored.code === 200 && s.value.status === 'In Progress', JSON.stringify(onRestored));

      console.log('\n[archived again: each archive by its own name]');
      const arc2 = await put(key, await onRead(key, { value: JOB('arc', 'Union HS', { archived: true, archivedAt: '2026-12-04T09:00:00.000Z' }) }));
      assert('a second archive saves', arc2.code === 200, JSON.stringify(arc2));
      const restoredCopy = await put(key, { value: JOB('arc', 'Union HS', { archived: false, archivedAt: '2026-12-03T15:00:00.000Z' }), baseVersion: vRestored });
      s = await stored(key);
      assert('a copy as first restored is refused', is409(restoredCopy, 'Archived', /archived/i) && s.value.archivedAt === '2026-12-04T09:00:00.000Z',
        JSON.stringify(restoredCopy));

      console.log('\n[a partial update]');
      const pArc = await patch(key, { archived: false });
      assert('cannot restore a job (400)', pArc.code === 400, JSON.stringify(pArc));
      const pName = await patch(key, { archivedAt: '' });
      assert('nor change the archive\'s name (400)', pName.code === 400, JSON.stringify(pName));
      const pInv = await patch(key, { invoiced: '5000' });
      s = await stored(key);
      assert('nor merge into an archived job (409 Archived)', is409(pInv, 'Archived', /archived/i) && !('invoiced' in s.value), JSON.stringify(pInv));
      await put('fct_project_live', { value: JOB('live', 'Penn Cambria') });
      const pLive = await patch('fct_project_live', { invoiced: '5000' });
      assert('a live job\'s merge goes as before', pLive.code === 200 && (await stored('fct_project_live')).value.invoiced === '5000', JSON.stringify(pLive));
      const pLiveArc = await patch('fct_project_live', { archived: true });
      assert('  but not of the archive (400)', pLiveArc.code === 400 && (await stored('fct_project_live')).value.archived === undefined, JSON.stringify(pLiveArc));

      console.log('\n[a bid line saved on its own (the bid page)]');
      const line = { id: 'b-arc', cost_code: 'Turf', sub_code: 'Install', quantity: '120', unit: 'SF', unit_cost: '5' };
      const bArc = await run(bidHandler, 'PUT', { id: 'b-arc', projectId: 'arc', projectKey: key }, { bidItem: line, ts: 1, baseVersion: await versionOf(key) });
      s = await stored(key);
      assert('into an archived job: refused (409 Archived)', is409(bArc, 'Archived', /archived/i), JSON.stringify(bArc));
      assert('  its bid unchanged', s.value.bidItems[0].quantity === '100', JSON.stringify(s.value.bidItems));
      const lineLive = { id: 'b-live', cost_code: 'Turf', sub_code: 'Install', quantity: '80', unit: 'SF', unit_cost: '5' };
      const bLive = await run(bidHandler, 'PUT', { id: 'b-live', projectId: 'live', projectKey: 'fct_project_live' }, { bidItem: lineLive, ts: 2, baseVersion: await versionOf('fct_project_live') });
      assert('into a live job: saved, as before', bLive.code === 200 && Number((await stored('fct_project_live')).value.bidItems[0].quantity) === 80,
        JSON.stringify(bLive));
      await put('fct_project_gone', { value: JOB('gone', 'Windber Fields') });
      const vGone = await versionOf('fct_project_gone');
      await put('fct_project_gone', { value: null });
      const bGone = await run(bidHandler, 'PUT', { id: 'b-gone', projectId: 'gone', projectKey: 'fct_project_gone' }, { bidItem: { ...line, id: 'b-gone' }, ts: 3, baseVersion: vGone });
      assert('into a deleted job: refused (409 Deleted), the record still null', is409(bGone, 'Deleted', /deleted/i) && (await stored('fct_project_gone')).value === null,
        JSON.stringify(bGone));
      const bNone = await run(bidHandler, 'PUT', { id: 'b-none', projectId: 'none', projectKey: 'fct_project_none' }, { bidItem: { ...line, id: 'b-none' }, ts: 4, baseVersion: vGone });
      assert('into a job with no record yet: 404, as before (the page saves the job whole)', bNone.code === 404, JSON.stringify(bNone));

      console.log('\n[deleted for good, and the rest as before]');
      const gone = await put(key, { value: null });
      s = await stored(key);
      assert('an archived job deleted for good: saved as null', gone.code === 200 && s.value === null, JSON.stringify(gone));
      const overNull = await put(key, { value: JOB('arc', 'Union HS', { archived: true, archivedAt: '2026-12-04T09:00:00.000Z' }) });
      assert('  and not put back by a save of its archived copy (409 Deleted)', is409(overNull, 'Deleted') && (await stored(key)).value === null,
        JSON.stringify(overNull));
      const fresh = await put('fct_project_new', { value: JOB('new', 'Richland', { archived: true, archivedAt: '2026-12-04T10:00:00.000Z' }) });
      assert('a job with no record yet saves, archived or not', fresh.code === 200, JSON.stringify(fresh));
      const pv = await put('fct_paving_project_p1', { value: JOB('p1', 'Route 22') });
      const pv2 = await put('fct_paving_project_p1', await onRead('fct_paving_project_p1', { value: JOB('p1', 'Route 22', { status: 'Complete' }) }));
      assert('Paving\'s jobs, never archived, save as before', pv.code === 200 && pv2.code === 200, JSON.stringify({ pv, pv2 }));
      const idx = await put('fct_projects_index', { value: { ids: ['live'], archived: ['arc2'], _ts: 9 } });
      assert('the job index (not a job) saves, its archived list with it', idx.code === 200 && (await stored('fct_projects_index')).value.archived[0] === 'arc2',
        JSON.stringify(idx));
    }

    console.log('\n[an archive is made on the job as it stands: the last restore it carries, the record\'s]');
    {
      // A page still on the old code that took the job in while it was
      // archived keeps that copy, archived, through any number of restores;
      // saved, it archived the job again as it was. An archive is written
      // only over the record as it stands: the restore it carries
      // (restoredAt) the record's last one.
      const k = 'fct_project_rs';
      const A1 = '2026-12-03T15:00:00.000Z', R1 = '2026-12-03T16:00:00.000Z';
      const A2 = '2026-12-04T09:00:00.000Z', R2 = '2026-12-04T10:00:00.000Z', A3 = '2026-12-05T09:00:00.000Z';
      await put(k, { value: JOB('rs', 'Westmont') });
      const vNew = await versionOf(k);
      const a1 = await put(k, await onRead(k, { value: JOB('rs', 'Westmont', { archived: true, archivedAt: A1 }) }));
      const vA1 = await versionOf(k);
      assert('a first archive (no restore on either side) saves', a1.code === 200, JSON.stringify(a1));
      const r1 = await put(k, await onRead(k, { value: JOB('rs', 'Westmont', { archived: false, archivedAt: A1, restoredAt: R1 }) }));
      assert('its restore saves', r1.code === 200, JSON.stringify(r1));
      const fromOld = await put(k, { value: JOB('rs', 'Westmont', { archived: true, archivedAt: A2, notes: 'old page' }), baseVersion: vNew });
      let s = await stored(k);
      assert('an archive made on a copy from before the restore (none carried): refused (409 Archived, restored since)',
        is409(fromOld, 'Archived', /restored/i) && s.value.archived === false && s.value.restoredAt === R1 && !('notes' in s.value),
        JSON.stringify({ fromOld, s: s.value }));
      const fromOldNoBid = await put(k, { value: { id: 'rs', 'project-name': 'Westmont', archived: true, archivedAt: A2 }, baseVersion: vNew });
      s = await stored(k);
      assert('  without its bid too (a save of the job alone)', is409(fromOldNoBid, 'Archived', /restored/i) && s.value.archived === false && s.value.bidItems.length === 1,
        JSON.stringify({ fromOldNoBid, s: s.value }));
      const otherRestore = await put(k, { value: JOB('rs', 'Westmont', { archived: true, archivedAt: A2, restoredAt: '2026-12-01T08:00:00.000Z' }), baseVersion: vNew });
      assert('  nor one carrying another restore', is409(otherRestore, 'Archived') && (await stored(k)).value.archived === false, JSON.stringify(otherRestore));
      const a2 = await put(k, await onRead(k, { value: JOB('rs', 'Westmont', { archived: true, archivedAt: A2, restoredAt: R1 }) }));
      const vA2 = await versionOf(k);
      s = await stored(k);
      assert('an archive made on the job as restored (its restoredAt) saves', a2.code === 200 && s.value.archived === true && s.value.archivedAt === A2,
        JSON.stringify({ a2, s: s.value }));
      const firstCopy = await put(k, { value: JOB('rs', 'Westmont', { archived: true, archivedAt: A1, notes: 'old page' }), baseVersion: vA1 });
      s = await stored(k);
      assert('the copy from the first archive, over the second: refused, the second kept',
        is409(firstCopy, 'Archived', /archived/i) && s.value.archivedAt === A2 && !('notes' in s.value), JSON.stringify({ firstCopy, s: s.value }));
      const r2 = await put(k, await onRead(k, { value: JOB('rs', 'Westmont', { archived: false, archivedAt: A2, restoredAt: R2 }) }));
      assert('the second restore saves', r2.code === 200, JSON.stringify(r2));
      const firstAgain = await put(k, { value: JOB('rs', 'Westmont', { archived: true, archivedAt: A1, notes: 'old page' }), baseVersion: vA1 });
      s = await stored(k);
      assert('the copy from the first archive, after the second restore: refused (restored since)',
        is409(firstAgain, 'Archived', /restored/i) && s.value.archived === false && s.value.archivedAt === A2 && !('notes' in s.value),
        JSON.stringify({ firstAgain, s: s.value }));
      const firstAgainNoBid = await put(k, { value: { id: 'rs', 'project-name': 'Westmont', archived: true, archivedAt: A1 }, baseVersion: vA1 });
      assert('  without its bid too', is409(firstAgainNoBid, 'Archived', /restored/i) && (await stored(k)).value.archived === false,
        JSON.stringify(firstAgainNoBid));
      const secondCopy = await put(k, { value: JOB('rs', 'Westmont', { archived: true, archivedAt: A2, restoredAt: R1 }), baseVersion: vA2 });
      assert('  so is the copy from the second archive', is409(secondCopy, 'Archived', /restored/i) && (await stored(k)).value.archived === false,
        JSON.stringify(secondCopy));
      const vR2 = await versionOf(k);
      const a3 = await put(k, { value: { id: 'rs', 'project-name': 'Westmont', archived: true, archivedAt: A3, restoredAt: R2 }, baseVersion: vR2 });
      s = await stored(k);
      assert('a third archive, on the job as it stands, saves (without its bid too)', a3.code === 200 && s.value.archived === true && s.value.archivedAt === A3,
        JSON.stringify({ a3, s: s.value }));
      // Its answer lost: a read settles it (G1b), and shows it landed; sent
      // again all the same, it is told so and the archive stands.
      const vA3 = await versionOf(k);
      const resent = await put(k, { value: { id: 'rs', 'project-name': 'Westmont', archived: true, archivedAt: A3, restoredAt: R2 }, baseVersion: vR2 });
      s = await stored(k);
      assert('  its answer lost: a read shows it as sent; sent again, refused (409 Archived), the archive standing',
        is409(resent, 'Archived', /archived/i) && s.value.archived === true && s.value.archivedAt === A3 && (await versionOf(k)) === vA3, JSON.stringify(resent));
    }

    console.log('\n[a partial update that names the archive (a combined invoice shared again): merged into that archive alone]');
    {
      const k = 'fct_project_inv';
      const A = '2026-12-02T10:00:00.000Z';
      const named = async (fields, archivedAs, base) => {
        const baseVersion = base || await versionOf(k);
        return run(dataHandler, 'PATCH', { key: k }, archivedAs === undefined ? { fields, baseVersion } : { fields, archivedAs, baseVersion });
      };
      await put(k, { value: JOB('inv', 'Hempfield Soccer', { invoiced: '300', archived: true, archivedAt: A }) });
      const same = await named({ invoiced: '150' }, A);
      let s = await stored(k);
      assert('named by the archive it is under: merged', same.code === 200 && s.value.invoiced === '150', JSON.stringify(same));
      assert('  the job still archived, under the same name, its bid kept', s.value.archived === true && s.value.archivedAt === A && s.value.bidItems.length === 1,
        JSON.stringify(s.value));
      const other = await named({ invoiced: '75' }, '2026-11-01T10:00:00.000Z');
      assert('named by another archive: refused (409 Archived), nothing merged', is409(other, 'Archived', /archived/i) && (await stored(k)).value.invoiced === '150',
        JSON.stringify(other));
      const unnamed = await named({ invoiced: '75' });
      assert('not named: refused, as before', is409(unnamed, 'Archived', /archived/i) && (await stored(k)).value.invoiced === '150', JSON.stringify(unnamed));
      const restoring = await named({ archived: false }, A);
      assert('naming it lets no partial update restore it (400)', restoring.code === 400 && (await stored(k)).value.archived === true, JSON.stringify(restoring));
      await put(k, await onRead(k, { value: JOB('inv', 'Hempfield Soccer', { invoiced: '150', archived: false, archivedAt: A, restoredAt: '2026-12-02T11:00:00.000Z' }) }));
      const restored = await named({ invoiced: '75' }, A);
      s = await stored(k);
      assert('restored since: refused (409 Archived), and says it was restored', is409(restored, 'Archived', /restored/i) && s.value.invoiced === '150',
        JSON.stringify(restored));
      const live = await named({ invoiced: '75' });
      assert('  not named, into the restored job: merged, as into any job on the list', live.code === 200 && (await stored(k)).value.invoiced === '75',
        JSON.stringify(live));
      await put(k, await onRead(k, { value: JOB('inv', 'Hempfield Soccer', { invoiced: '75', archived: true, archivedAt: '2026-12-02T12:00:00.000Z', restoredAt: '2026-12-02T11:00:00.000Z' }) }));
      const again = await named({ invoiced: '0' }, A);
      assert('archived again since: refused (the page holds the earlier archive)', is409(again, 'Archived', /archived/i) && (await stored(k)).value.invoiced === '75',
        JSON.stringify(again));
      const vInv = await versionOf(k);
      await put(k, { value: null });
      const gone = await named({ invoiced: '0' }, '2026-12-02T12:00:00.000Z', vInv);
      assert('deleted: nothing to merge into (404), the record still null', gone.code === 404 && (await stored(k)).value === null, JSON.stringify(gone));
    }

    console.log('\n[deleted for good: only the job as it was read]');
    {
      // The archive's Delete for Good reads the record and deletes it with
      // the updated_at it read: a restore on another computer in between is
      // not deleted with it.
      const k = 'fct_project_dfg';
      await put(k, { value: JOB('dfg', 'Forest Hills', { archived: true, archivedAt: '2026-12-02T12:00:00.000Z' }) });
      const read = await get(k, { versions: '1' });
      await new Promise(r => setTimeout(r, 20));
      await put(k, await onRead(k, { value: JOB('dfg', 'Forest Hills', { archived: false, archivedAt: '2026-12-02T12:00:00.000Z', restoredAt: '2026-12-02T13:00:00.000Z' }) }));
      const late = await put(k, { value: null, baseVersion: read.body.version });
      let s = await stored(k);
      assert('read before a restore: refused as a conflict (409), the restored job kept', is409(late, 'Conflict') && s.value && s.value.archived === false,
        JSON.stringify({ late, s: s && s.value }));
      const fresh = await get(k, { versions: '1' });
      const gone = await put(k, { value: null, baseVersion: fresh.body.version });
      assert('read again: deleted', gone.code === 200 && (await stored(k)).value === null, JSON.stringify(gone));
    }

    console.log('\n[Turf\'s job index, saved by a page: each job filed by its record]');
    {
      // A page writes the index from its own lists, and one that had not read
      // an archive or a restore made on another computer filed the job where
      // it no longer is. The server's readers read the index's jobs alone.
      await put('fct_project_ixlive', { value: JOB('ixlive', 'Somerset') });
      await put('fct_project_ixarc', { value: JOB('ixarc', 'Ebensburg', { archived: true, archivedAt: '2026-12-01T09:00:00.000Z' }) });
      await put('fct_project_ixback', { value: JOB('ixback', 'Johnstown', { archived: false, archivedAt: '2026-12-01T09:00:00.000Z', restoredAt: '2026-12-02T09:00:00.000Z' }) });
      await put('fct_project_ixgone', { value: JOB('ixgone', 'Portage') });
      await put('fct_project_ixgone', { value: null });
      const IX = 'fct_projects_index';
      const saved = async v => { const r = await put(IX, { value: v }); return { r, v: (await stored(IX)).value }; };

      let { r, v } = await saved({ ids: ['ixlive', 'ixback', 'ixgone', 'ixnone'], archived: ['ixarc'], _ts: 11 });
      assert('every job where its record says: stored as sent', r.code === 200 && JSON.stringify(v.ids) === '["ixlive","ixback","ixgone","ixnone"]'
        && JSON.stringify(v.archived) === '["ixarc"]' && v._ts === 11, JSON.stringify({ r, v }));

      ({ r, v } = await saved({ ids: ['ixlive', 'ixgone'], archived: ['ixarc', 'ixback', 'ixnone'], _ts: 12 }));
      assert('a page that had not read a restore: the job back among the jobs, at the end', r.code === 200
        && JSON.stringify(v.ids) === '["ixlive","ixgone","ixback"]' && JSON.stringify(v.archived) === '["ixarc","ixnone"]' && v._ts === 12,
        JSON.stringify({ r, v }));
      assert('  a deleted job, and one with no record, left where listed', v.ids.includes('ixgone') && v.archived.includes('ixnone'), JSON.stringify(v));
      const pick = await run(pickHandler, 'GET', { division: 'turf' });
      const names = ((pick.body && pick.body.jobs) || []).map(j => j.label).join(' | ');
      assert('  so the timesheet job picker lists it', pick.code === 200 && /Johnstown/.test(names) && !/Ebensburg/.test(names), names);
      const exec = await report.readTurfProjects(neonShim(), CO);
      assert('  and the executive report counts it', exec.some(p => p.id === 'ixback') && !exec.some(p => p.id === 'ixarc'), JSON.stringify(exec.map(p => p.id)));

      ({ r, v } = await saved({ ids: ['ixlive', 'ixarc', 'ixback'], archived: [], _ts: 13 }));
      assert('a page that had not read an archive: the job filed under the archive', r.code === 200
        && JSON.stringify(v.ids) === '["ixlive","ixback"]' && JSON.stringify(v.archived) === '["ixarc"]', JSON.stringify({ r, v }));

      ({ r, v } = await saved({ ids: ['ixlive', 'ixarc'], _ts: 14 }));
      assert('a page from before the archive (no archived list): one made for it', r.code === 200
        && JSON.stringify(v.ids) === '["ixlive"]' && JSON.stringify(v.archived) === '["ixarc"]' && v._ts === 14, JSON.stringify({ r, v }));
      ({ r, v } = await saved({ ids: ['ixlive', 'ixback'], _ts: 15 }));
      assert('  with nothing to move: stored as sent, no list added', r.code === 200 && JSON.stringify(v.ids) === '["ixlive","ixback"]' && !('archived' in v),
        JSON.stringify({ r, v }));

      ({ r, v } = await saved({ ids: ['ixarc', 'ixlive', 'ixback'], archived: ['ixback', 'ixarc'], _ts: 16 }));
      assert('a job listed in both: filed once, by its record', r.code === 200
        && JSON.stringify(v.ids) === '["ixlive","ixback"]' && JSON.stringify(v.archived) === '["ixarc"]', JSON.stringify({ r, v }));

      ({ r, v } = await saved(['ixlive', 'ixarc']));
      assert('the index stored as a plain list (the oldest form): as sent', r.code === 200 && Array.isArray(v) && v.join() === 'ixlive,ixarc', JSON.stringify({ r, v }));
      const pv = await put('fct_paving_projects_index', { value: { ids: ['ixarc'], _ts: 17 } });
      assert('Paving\'s index: as sent', pv.code === 200 && JSON.stringify((await stored('fct_paving_projects_index')).value.ids) === '["ixarc"]', JSON.stringify(pv));
    }

    console.log('\n[the key listing and the batch read still hand an archived job back]');
    {
      await put('fct_project_arc2', { value: JOB('arc2', 'Conemaugh', { archived: true, archivedAt: '2026-12-01T12:00:00.000Z' }) });
      const keys = await get('_keys', { prefix: 'fct_project_' });
      const ids = (keys.body && keys.body.ids) || [];
      assert('listed, so a page\'s recovery finds it and files it under the archive', ids.includes('arc2') && ids.includes('live'), JSON.stringify(ids));
      const batch = await get('_batch', { keys: 'fct_project_arc2,fct_project_live' });
      const v = (batch.body && batch.body.values) || {};
      assert('read whole, archived', v.fct_project_arc2 && v.fct_project_arc2.archived === true && v.fct_project_live && v.fct_project_live.id === 'live',
        JSON.stringify(v));
    }

    console.log('\n[Cost Tracking\'s delete of a sub code keeps the archived jobs\' rows]');
    {
      await put('fct_project_rst', { value: JOB('rst', 'Hempfield', { archived: false, archivedAt: '2026-11-01T12:00:00.000Z' }) });
      const row = (rowId, pid, division, cost, sub) => db.query(
        `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, cost_code, sub_code, labor_hours, rate)
         VALUES ($1, $2, $3, $4, '2026-06-01', $5, $6, 8, 30)`, [rowId, pid, CO, division, cost, sub]);
      await row('l1', 'live', 'turf', 'Turf', 'Install');
      await row('l2', 'live', 'turf', 'Base', 'Install');
      await row('a1', 'arc2', 'turf', 'Turf', 'Install');
      await row('a2', 'arc2', 'turf', 'Base', 'Install');
      await row('r1', 'rst', 'turf', 'Turf', 'Install');      // archived once, restored
      await row('p1', 'arc2', 'paving', 'Turf', 'Install');   // another division's job by the same id
      await row('l3', 'live', 'turf', 'Turf', 'Seed');
      await row('a3', 'arc2', 'turf', 'Turf', 'Seed');
      const left = async () => (await db.query(`SELECT row_id FROM daily_tracking WHERE company_code = $1 ORDER BY row_id`, [CO])).rows.map(r => r.row_id).join(',');

      const bySub = await run(rowsHandler, 'DELETE', { division: 'turf', subCode: 'Install' });
      let now = await left();
      assert('by sub code: answered', bySub.code === 200 && bySub.body && bySub.body.ok, JSON.stringify(bySub));
      assert('  the live and the restored jobs\' rows go, under every cost code', !/\bl1\b|\bl2\b|\br1\b/.test(now), now);
      assert('  the archived job\'s rows stay, under every cost code', /\ba1\b/.test(now) && /\ba2\b/.test(now), now);
      assert('  another division\'s rows stay, as before', /\bp1\b/.test(now), now);
      const byPair = await run(rowsHandler, 'DELETE', { division: 'turf', costCode: 'Turf', subCode: 'Seed' });
      now = await left();
      assert('by cost code and sub code: the live job\'s row goes, the archived job\'s stays',
        byPair.code === 200 && !/\bl3\b/.test(now) && /\ba3\b/.test(now), JSON.stringify({ byPair, now }));
      await put('fct_project_arc2', await onRead('fct_project_arc2', { value: JOB('arc2', 'Conemaugh', { archived: false, archivedAt: '2026-12-01T12:00:00.000Z' }) }));
      await run(rowsHandler, 'DELETE', { division: 'turf', subCode: 'Install' });
      now = await left();
      assert('once the job is restored, its rows go with the rest', !/\ba1\b|\ba2\b/.test(now) && /\ba3\b/.test(now), now);
      await put('fct_project_arc2', await onRead('fct_project_arc2', { value: JOB('arc2', 'Conemaugh', { archived: true, archivedAt: '2026-12-05T12:00:00.000Z' }) }));
    }

    console.log('\n[the readers that list jobs leave an archived job out]');
    {
      // An index written by a page from before the archive: it names the
      // archived jobs among the jobs. Written to the table itself: a page's
      // save of it is filed by the records now (above), but an index saved
      // before that still lists them so.
      await db.query(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [CO + ':fct_projects_index', JSON.stringify({ ids: ['live', 'arc2', 'new'], _ts: 10 })]);
      await put('fct_project_live', await onRead('fct_project_live', { value: JOB('live', 'Penn Cambria', { status: 'In Progress' }) }));
      const exec = await report.readTurfProjects(neonShim(), CO);
      assert('the executive report (and Mathis, and the nightly job history): the live job alone',
        exec.map(p => p.id).join() === 'live', JSON.stringify(exec.map(p => p.id)));
      const recent = await report.readTurfProjects(neonShim(), CO, { limit: 5 });
      assert('  its last-few window too', recent.map(p => p.id).join() === 'live', JSON.stringify(recent.map(p => p.id)));
      const pick = await run(pickHandler, 'GET', { division: 'turf' });
      const names = ((pick.body && pick.body.jobs) || []).map(j => j.label || j.name || j.value).join(' | ');
      assert('the timesheet job picker: the live job, not the archived ones', pick.code === 200 && /Penn Cambria/.test(names) && !/Conemaugh|Richland/.test(names),
        JSON.stringify(pick.body).slice(0, 300));
      let built = null, err = null;
      try { built = await board.buildBoard(neonShim(), CO, '2026-12-03'); } catch (e) { err = e; }
      const boardNames = built ? (built.jobs || []).filter(j => j.division === 'turf').map(j => j.name) : [];
      assert('the Scheduler board: the live job, not the archived ones', built && boardNames.includes('Penn Cambria') && !boardNames.includes('Conemaugh') && !boardNames.includes('Richland'),
        err ? err.message : JSON.stringify(boardNames));
      const po = await run(poCatalog, 'GET', {});
      const turf = ((po.body && po.body.divisions) || []).find(d => d.division === 'turf');
      const poNames = turf ? turf.projects.map(p => p.name) : [];
      assert('the purchase orders\' job list: the live job, not the archived ones',
        po.code === 200 && poNames.includes('Penn Cambria') && !poNames.includes('Conemaugh') && !poNames.includes('Richland'),
        JSON.stringify(po.body).slice(0, 300));
    }
  } finally {
    await cleanUp().catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
