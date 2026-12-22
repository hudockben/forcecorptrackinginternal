#!/usr/bin/env node
'use strict';
/**
 * PUT /api/data/:key over a real Postgres: a deleted job's record is never
 * written over, and the key listing does not name it.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-deleted-job-guard-sql.js
 *
 * Deleting a job stores JSON null as its record. A page still holding the job
 * — open since before the delete, or running the old recovery pass that put
 * deleted jobs back from the pre-migration list
 * (scripts/test-deleted-job-stays-deleted.js) — saved it over that null, and
 * the job was back on everyone's list. A page loaded before the fix keeps its
 * code until it is reloaded, so the server refuses the write too: a job's
 * record is not written over null (409), in the same statement as the write.
 * The delete itself, and every other save, goes as before.
 *
 * And /api/data/_keys listed deleted jobs: their JSON null is not SQL NULL, so
 * `value IS NOT NULL` let it through.
 *
 * The real handler (api/data/[key].js) runs here, its SQL sent to Postgres
 * through a stand-in for the Neon driver; auth and the normalized mirror are
 * stubbed. The test database's app_data is shared with the other SQL suites:
 * it is made only where it is missing, as the schema makes it, and of it only
 * this test's own rows (company TESTDELJOB) are written and then taken off.
 */

const path   = require('path');
const Module = require('module');
// The build a current job page names on every request: the server takes a
// job's save from no older one (api/lib/page-rev.js).
const PAGE_REV = String(require('../api/lib/page-rev').MIN_PAGE_REV);
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';

// It writes and deletes rows of app_data, the table that holds every job:
// hard to point at something real by accident.
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script writes to app_data. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}
// This test's rows: the company its requests are made as.
const CO = 'TESTDELJOB';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const db = new Client({ connectionString: url });
let syncCalls = 0;

// Neon's tagged template, sent to Postgres as a parameterised query.
const neonShim = () => (strings, ...vals) => {
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return db.query(text, vals).then(r => r.rows);
};

const orig = Module._load;
Module._load = function (req, parent) {
  const fromData = parent && parent.filename && parent.filename.includes(path.join('api', 'data'));
  if (req === '@neondatabase/serverless') return { neon: neonShim };
  if (fromData && req === '../lib/auth') {
    return {
      requireAuth: () => ({ companyCode: CO, isPlatformAdmin: true, userId: 1, username: 'tester' }),
      hasDivisionAccess: () => true, hasAnyDivisionAccess: () => true, divisionForKey: () => null,
      // A platform admin sets bid prices in every division: its job saves are
      // written as sent, as before (api/lib/job-money-keep.js is not reached),
      // and it reads a job as stored (api/data/[key].js jobForCaller).
      mayPriceBid: () => true,
      // …and is not the sales level anywhere.
      isSalesIn: () => false,
      isSharedKey: () => true, isCrossDivisionKey: () => false, CROSS_DIVISION_CONTRIBUTORS: [],
    };
  }
  if (fromData && req === '../lib/sync-normalized') return { syncForKey: async () => { syncCalls++; } };
  return orig.apply(this, arguments);
};
const handler = require(path.resolve(__dirname, '../api/data/[key].js'));

const call = (method, key, body, query) => new Promise((resolve, reject) => {
  const req = { method, query: Object.assign({ key }, query || {}), headers: { 'x-fct-page-rev': PAGE_REV }, body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); },
    end() { resolve({ code: this._c || 200, body: null }); },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const stored = async key => {
  const r = await db.query(`SELECT value, jsonb_typeof(value) AS type FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.rows.length ? r.rows[0] : undefined;
};

// A save over a stored job record names the version it was read at (G1b),
// the version a read with versions=1 hands out.
const versionOf = async key => {
  const r = await db.query(`SELECT ${require('../api/lib/job-version').VERSION_SQL} AS version FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.rows.length ? r.rows[0].version : null;
};

const JOB = (id, name, extra) => Object.assign({ id, 'project-name': name, 'job-number': '2481', status: 'Complete' }, extra || {});

(async () => {
  await db.connect();
  try {
    // As neon-schema.sql makes it, where it is not there yet; never dropped.
    await db.query(`
      CREATE TABLE IF NOT EXISTS app_data (
        key        TEXT PRIMARY KEY,
        value      JSONB        NOT NULL DEFAULT 'null',
        updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
    `);
    await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);

    for (const pre of ['fct_', 'fct_paving_', 'fct_kiewit_']) {
      const key = `${pre}project_uhs`;
      console.log(`\n[${pre}project_*: a job deleted, then a page still holding it saves it]`);
      const made = await call('PUT', key, { value: JOB('uhs', 'Union HS', { bidItems: [{ id: 'b1', cost_code: 'Turf', sub_code: 'Install' }] }) });
      assert('the job saves', made.code === 200, JSON.stringify(made));
      const del = await call('PUT', key, { value: null });   // deleteProject's mark
      const was = await stored(key);
      assert('the delete saves, as JSON null', del.code === 200 && was && was.type === 'null', JSON.stringify({ del, was }));

      // The old recovery pass's save: the old copy, an empty bid.
      syncCalls = 0;
      const back = await call('PUT', key, { value: JOB('uhs', 'Union HS', { bidItems: [] }) });
      let s = await stored(key);
      assert('a save of the job with its bid over the null is refused (409)', back.code === 409 && back.body && back.body.error === 'Deleted', JSON.stringify(back));
      assert('  and says the job was deleted', /deleted/i.test((back.body && back.body.detail) || ''), JSON.stringify(back.body));
      assert('  the record is still null', s.type === 'null', JSON.stringify(s));
      assert('  nothing mirrored', syncCalls === 0, String(syncCalls));

      // A save with no bid array (a page's whole-job save of another shape).
      const back2 = await call('PUT', key, { value: { id: 'uhs', 'project-name': 'Union HS', status: 'Complete' } });
      s = await stored(key);
      assert('a save with no bid over the null is refused too', back2.code === 409 && s.type === 'null', JSON.stringify({ back2, s }));

      // A value that is not a job at all is not written over it either: a
      // job's record that is not a record is refused before anything (400).
      const back3 = await call('PUT', key, { value: ['x'] });
      s = await stored(key);
      assert('nor a list (400: not a record)', back3.code === 400 && s.type === 'null', JSON.stringify({ back3, s }));

      const again = await call('PUT', key, { value: null });
      s = await stored(key);
      assert('deleting it again goes as before', again.code === 200 && s.type === 'null', JSON.stringify({ again, s }));
    }

    console.log('\n[every other save goes as before]');
    {
      const key = 'fct_project_live';
      const a = await call('PUT', key, { value: JOB('live', 'Penn Cambria', { bidItems: [{ id: 'b1', cost_code: 'Stormwater', sub_code: 'Geofabric' }] }) });
      assert('a new job (no record yet) saves', a.code === 200 && (await stored(key)).value['project-name'] === 'Penn Cambria', JSON.stringify(a));
      syncCalls = 0;
      const b = await call('PUT', key, { value: JOB('live', 'Penn Cambria', { status: 'In Progress', bidItems: [{ id: 'b1', cost_code: 'Stormwater', sub_code: 'Geotextile' }] }), baseVersion: await versionOf(key) });
      let s = await stored(key);
      assert('a job with its bid saves over its record', b.code === 200 && s.value.status === 'In Progress' && s.value.bidItems[0].sub_code === 'Geotextile', JSON.stringify({ b, s }));
      assert('  and is mirrored', syncCalls === 1, String(syncCalls));
      const c = await call('PUT', key, { value: { id: 'live', 'project-name': 'Penn Cambria', notes: 'no bid array' }, baseVersion: await versionOf(key) });
      s = await stored(key);
      assert('a job with no bid array saves over its record', c.code === 200 && s.value.notes === 'no bid array', JSON.stringify({ c, s }));

      // Not a job's record: the null rule is for jobs alone.
      await db.query(`INSERT INTO app_data (key, value) VALUES ($1, 'null'::jsonb) ON CONFLICT (key) DO UPDATE SET value = 'null'::jsonb`, [CO + ':fct_projects_index']);
      const idx = await call('PUT', 'fct_projects_index', { value: { ids: ['live'], _ts: 5 } });
      s = await stored('fct_projects_index');
      assert('the job index (not a job) saves over a null', idx.code === 200 && s.type === 'object' && s.value.ids[0] === 'live', JSON.stringify({ idx, s }));
    }

    console.log('\n[the key listing names live jobs only]');
    {
      await call('PUT', 'fct_project_gone', { value: JOB('gone', 'Windber Fields') });
      await call('PUT', 'fct_project_gone', { value: null });
      const r = await call('GET', '_keys', null, { prefix: 'fct_project_' });
      const ids = (r.body && r.body.ids) || [];
      assert('answered', r.code === 200, JSON.stringify(r));
      assert('a live job is listed', ids.includes('live'), JSON.stringify(ids));
      assert('a deleted job (JSON null) is not', !ids.includes('gone') && !ids.includes('uhs'), JSON.stringify(ids));
      assert('the index is not taken for a job', !ids.some(id => /^s_index$|^s$/.test(id)), JSON.stringify(ids));
      const pv = await call('GET', '_keys', null, { prefix: 'fct_paving_project_' });
      assert('nor a deleted paving job', pv.code === 200 && !(pv.body.ids || []).includes('uhs'), JSON.stringify(pv.body));
    }

    console.log('\n[a batch read still hands a deleted job back as null, as the pages need]');
    {
      const r = await call('GET', '_batch', null, { keys: 'fct_project_gone,fct_project_live,fct_project_never' });
      const v = (r.body && r.body.values) || {};
      assert('the deleted job: there, as null', Object.prototype.hasOwnProperty.call(v, 'fct_project_gone') && v.fct_project_gone === null, JSON.stringify(v));
      assert('a job never stored: left out', !Object.prototype.hasOwnProperty.call(v, 'fct_project_never'), JSON.stringify(v));
      assert('a live job: its record', v.fct_project_live && v.fct_project_live.id === 'live', JSON.stringify(v));
    }
  } finally {
    await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']).catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
