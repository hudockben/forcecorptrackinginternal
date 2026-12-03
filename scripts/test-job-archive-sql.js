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
 *     an edit on the job as it stands, a delete and a new job go as before;
 *   - PATCH: the archive is not changed by a partial update (400), and
 *     nothing is merged into an archived job (409);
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
 *     written by a page from before the archive still names it.
 *
 * The real handlers run here, their SQL sent to Postgres through a stand-in
 * for the Neon driver; auth and the normalized mirror are stubbed. Only this
 * test's own rows (company TESTARCJOB) are written, and they are taken off.
 */

const path   = require('path');
const Module = require('module');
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

const run = (handler, method, query, body) => new Promise((resolve, reject) => {
  const req = { method, query: query || {}, headers: { authorization: 'Bearer t' }, body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const put   = (key, body)   => run(dataHandler, 'PUT', { key }, body);
const patch = (key, fields) => run(dataHandler, 'PATCH', { key }, { fields });
const get   = (key, query)  => run(dataHandler, 'GET', Object.assign({ key }, query || {}));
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
}

(async () => {
  await db.connect();
  try {
    await cleanUp();

    console.log('\n[a job archived: a page that read it before cannot put it back]');
    const key = 'fct_project_arc';
    {
      const made = await put(key, { value: JOB('arc', 'Union HS') });
      assert('the job saves', made.code === 200, JSON.stringify(made));
      const edit = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete' }) });
      assert('an edit saves, as before', edit.code === 200 && (await stored(key)).value.status === 'Complete', JSON.stringify(edit));

      // The archive, as the page makes it: the record read afresh, changed,
      // saved only if no one has saved it since (baseUpdatedAt).
      const before = await stored(key);
      const stale = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z', archivedBy: 'office' }),
        baseUpdatedAt: new Date(before.updated_at.getTime() - 60000).toISOString() });
      assert('an archive over a record saved since its read is refused as a conflict (the page reads again)', is409(stale, 'Conflict'), JSON.stringify(stale));
      const arc = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z', archivedBy: 'office' }),
        baseUpdatedAt: before.updated_at.toISOString() });
      let s = await stored(key);
      assert('the archive saves', arc.code === 200 && s.value.archived === true && s.value.archivedAt === '2026-12-03T15:00:00.000Z', JSON.stringify({ arc, s: s && s.value }));
      assert('  its bid kept', Array.isArray(s.value.bidItems) && s.value.bidItems.length === 1, JSON.stringify(s.value.bidItems));

      // A page open since before: its copy of the job, still listed, saved.
      const old = await put(key, { value: { id: 'arc', 'project-name': 'Union HS', status: 'Complete', notes: 'typed on an old page' } });
      s = await stored(key);
      assert('a save of the job as read before the archive is refused (409 Archived)', is409(old, 'Archived', /archived/i), JSON.stringify(old));
      assert('  and says to reload', /Reload the page/.test((old.body || {}).detail || ''), JSON.stringify(old.body));
      assert('  the record still archived, unchanged', s.value.archived === true && !('notes' in s.value), JSON.stringify(s.value));
      const oldBid = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', bidItems: [] }) });
      s = await stored(key);
      assert('nor with its bid (the whole-bid save of a section rename)', is409(oldBid, 'Archived') && s.value.archived === true && s.value.bidItems.length === 1,
        JSON.stringify({ oldBid, s: s.value }));
      const notArc = await put(key, { value: JOB('arc', 'Union HS', { archived: false, archivedAt: '2026-11-20T15:00:00.000Z' }) });
      s = await stored(key);
      assert('nor one restored from an earlier archive (another name)', is409(notArc, 'Archived') && s.value.archived === true,
        JSON.stringify(notArc));
      const again = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z', archivedBy: 'office' }) });
      assert('the record as archived saves again (an archive whose answer was lost, sent again)', again.code === 200, JSON.stringify(again));

      console.log('\n[restored: a copy from before the restore cannot archive it again]');
      const back = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: false, archivedAt: '2026-12-03T15:00:00.000Z',
        archivedBy: 'office', restoredAt: '2026-12-03T16:00:00.000Z', restoredBy: 'office' }) });
      s = await stored(key);
      assert('the restore saves', back.code === 200 && s.value.archived === false && s.value.restoredAt === '2026-12-03T16:00:00.000Z', JSON.stringify(back));
      assert('  keeping the name of the archive it undid', s.value.archivedAt === '2026-12-03T15:00:00.000Z', JSON.stringify(s.value));
      const arcCopy = await put(key, { value: JOB('arc', 'Union HS', { status: 'Complete', archived: true, archivedAt: '2026-12-03T15:00:00.000Z' }) });
      s = await stored(key);
      assert('a save of the archived copy is refused (409), and says it was restored since', is409(arcCopy, 'Archived', /restored/i) && s.value.archived === false,
        JSON.stringify(arcCopy));
      const preArc = await put(key, { value: { id: 'arc', 'project-name': 'Union HS', status: 'Complete' } });
      assert('so is a copy from before the archive', is409(preArc, 'Archived', /restored/i), JSON.stringify(preArc));
      const onRestored = await put(key, { value: JOB('arc', 'Union HS', { status: 'In Progress', archived: false, archivedAt: '2026-12-03T15:00:00.000Z' }) });
      s = await stored(key);
      assert('an edit of the job as restored saves', onRestored.code === 200 && s.value.status === 'In Progress', JSON.stringify(onRestored));

      console.log('\n[archived again: each archive by its own name]');
      const arc2 = await put(key, { value: JOB('arc', 'Union HS', { archived: true, archivedAt: '2026-12-04T09:00:00.000Z' }) });
      assert('a second archive saves', arc2.code === 200, JSON.stringify(arc2));
      const restoredCopy = await put(key, { value: JOB('arc', 'Union HS', { archived: false, archivedAt: '2026-12-03T15:00:00.000Z' }) });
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
      const bArc = await run(bidHandler, 'PUT', { id: 'b-arc', projectId: 'arc', projectKey: key }, { bidItem: line, ts: 1 });
      s = await stored(key);
      assert('into an archived job: refused (409 Archived)', is409(bArc, 'Archived', /archived/i), JSON.stringify(bArc));
      assert('  its bid unchanged', s.value.bidItems[0].quantity === '100', JSON.stringify(s.value.bidItems));
      const lineLive = { id: 'b-live', cost_code: 'Turf', sub_code: 'Install', quantity: '80', unit: 'SF', unit_cost: '5' };
      const bLive = await run(bidHandler, 'PUT', { id: 'b-live', projectId: 'live', projectKey: 'fct_project_live' }, { bidItem: lineLive, ts: 2 });
      assert('into a live job: saved, as before', bLive.code === 200 && Number((await stored('fct_project_live')).value.bidItems[0].quantity) === 80,
        JSON.stringify(bLive));
      await put('fct_project_gone', { value: JOB('gone', 'Windber Fields') });
      await put('fct_project_gone', { value: null });
      const bGone = await run(bidHandler, 'PUT', { id: 'b-gone', projectId: 'gone', projectKey: 'fct_project_gone' }, { bidItem: { ...line, id: 'b-gone' }, ts: 3 });
      assert('into a deleted job: refused (409 Deleted), the record still null', is409(bGone, 'Deleted', /deleted/i) && (await stored('fct_project_gone')).value === null,
        JSON.stringify(bGone));
      const bNone = await run(bidHandler, 'PUT', { id: 'b-none', projectId: 'none', projectKey: 'fct_project_none' }, { bidItem: { ...line, id: 'b-none' }, ts: 4 });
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
      const pv2 = await put('fct_paving_project_p1', { value: JOB('p1', 'Route 22', { status: 'Complete' }) });
      assert('Paving\'s jobs, never archived, save as before', pv.code === 200 && pv2.code === 200, JSON.stringify({ pv, pv2 }));
      const idx = await put('fct_projects_index', { value: { ids: ['live'], archived: ['arc2'], _ts: 9 } });
      assert('the job index (not a job) saves, its archived list with it', idx.code === 200 && (await stored('fct_projects_index')).value.archived[0] === 'arc2',
        JSON.stringify(idx));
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
      await put('fct_project_arc2', { value: JOB('arc2', 'Conemaugh', { archived: false, archivedAt: '2026-12-01T12:00:00.000Z' }) });
      await run(rowsHandler, 'DELETE', { division: 'turf', subCode: 'Install' });
      now = await left();
      assert('once the job is restored, its rows go with the rest', !/\ba1\b|\ba2\b/.test(now) && /\ba3\b/.test(now), now);
      await put('fct_project_arc2', { value: JOB('arc2', 'Conemaugh', { archived: true, archivedAt: '2026-12-05T12:00:00.000Z' }) });
    }

    console.log('\n[the readers that list jobs leave an archived job out]');
    {
      // An index written by a page from before the archive: it names the
      // archived jobs among the jobs.
      await put('fct_projects_index', { value: { ids: ['live', 'arc2', 'new'], _ts: 10 } });
      await put('fct_project_live', { value: JOB('live', 'Penn Cambria', { status: 'In Progress' }) });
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
    }
  } finally {
    await cleanUp().catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
