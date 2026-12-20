#!/usr/bin/env node
'use strict';
/**
 * PATCH /api/data/:key over a real Postgres: fields merged into the stored
 * object, and into nothing else.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-app-data-patch-sql.js
 *
 * Turf's combined invoice writes a job's invoices alone with a PATCH, which
 * merges its fields into the job as stored (`value || fields`). A deleted job
 * is stored as JSON null (the project delete PUTs null), and `null || fields`
 * is the array [null, fields]: a PATCH landing on a job deleted a moment
 * before stored that array, answered ok, and every page then loaded it as a
 * job with no name. Now a PATCH merges only into an object, and answers 404
 * where there is none — no row, or a row holding null or anything else — so
 * the page knows nothing was written.
 *
 * The real handler (api/data/[key].js) runs here, its SQL sent to Postgres
 * through a stand-in for the Neon driver; auth and the normalized mirror are
 * stubbed. The test database's app_data is shared with the other SQL suites:
 * it is made only where it is missing, as the schema makes it, and of it only
 * this test's own rows (company TESTPATCH) are written and then taken off.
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
const CO = 'TESTPATCH';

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
      // written as sent, as before (api/lib/job-money-keep.js is not reached).
      mayPriceBid: () => true,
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
// A partial update of a job names the version it read (api/lib/job-version.js;
// 400 without one): read here with versions=1, as the pages read it.
const versionOf = async key => (await call('GET', key, undefined, { versions: '1' })).body.version || null;
const stored = async key => {
  const r = await db.query(`SELECT value, jsonb_typeof(value) AS type FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.rows.length ? r.rows[0] : undefined;
};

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

    console.log('\n[a job as stored: the fields merged in, the rest of it kept]');
    {
      const key = 'fct_project_bb';
      await call('PUT', key, { value: { id: 'bb', 'project-name': 'Hempfield Baseball', 'revised-amount': '1000000', invoices: [] } });
      syncCalls = 0;
      const r = await call('PATCH', key, { fields: { invoices: [{ id: 'l1', amount: '260000' }], invoiced: '260000' }, baseVersion: await versionOf(key) });
      const s = await stored(key);
      assert('answered ok', r.code === 200 && r.body && r.body.ok === true, JSON.stringify(r));
      assert('its invoices are the fields sent; its name and contract kept', s.type === 'object' && s.value.invoiced === '260000'
        && s.value.invoices.length === 1 && s.value['project-name'] === 'Hempfield Baseball' && s.value['revised-amount'] === '1000000', JSON.stringify(s));
      assert('the normalized mirror ran on what was stored', syncCalls === 1);
    }

    console.log('\n[a job deleted: nothing merged in, and the caller told so]');
    {
      const key = 'fct_project_sc';
      await call('PUT', key, { value: { id: 'sc', 'project-name': 'Hempfield Soccer', invoices: [] } });
      const read = await versionOf(key);          // the version the page read before the delete
      await call('PUT', key, { value: null });   // deleteProject's mark
      const was = await stored(key);
      assert('(the delete is stored as JSON null)', was && was.type === 'null', JSON.stringify(was));
      syncCalls = 0;
      const r = await call('PATCH', key, { fields: { invoices: [{ id: 'l2', amount: '65000' }], invoiced: '65000' }, baseVersion: read });
      const s = await stored(key);
      assert('404', r.code === 404, JSON.stringify(r));
      assert('still null — not the array [null, fields] every page then loaded as a job', s.type === 'null' && s.value === null, JSON.stringify(s));
      assert('nothing mirrored', syncCalls === 0);
    }

    console.log('\n[no row at all: nothing made, 404]');
    {
      // On the version a page read before the row went (any version: there is none now).
      const r = await call('PATCH', 'fct_project_none', { fields: { invoiced: '5' }, baseVersion: '2026-12-01T00:00:00.000000Z' });
      assert('404, and no row made', r.code === 404 && (await stored('fct_project_none')) === undefined, JSON.stringify(r));
    }

    console.log('\n[a row holding a list: not merged into]');
    {
      const key = 'fct_project_arr';
      await db.query(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)`, [CO + ':' + key, JSON.stringify([1, 2])]);
      const r = await call('PATCH', key, { fields: { invoiced: '5' }, baseVersion: await versionOf(key) });
      const s = await stored(key);
      // On its version, a merge that wrote nothing though nothing moved is
      // answered 409 Refused (api/lib/job-version.js missAnswer; 404 before
      // versions): told, either way, that nothing was written.
      assert('409 Refused, the list as it was', r.code === 409 && r.body && r.body.error === 'Refused' && JSON.stringify(s.value) === '[1,2]', JSON.stringify({ r, s }));
    }

    console.log('\n[the merge is shallow, as before: a field sent replaces the field stored]');
    {
      const key = 'fct_project_sb';
      await call('PUT', key, { value: { id: 'sb', invoiceCombosGone: { c1: { rev: 2 } }, notes: 'kept' } });
      const r = await call('PATCH', key, { fields: { invoiceCombosGone: { c2: { rev: 1 } } }, baseVersion: await versionOf(key) });
      const s = await stored(key);
      assert('the field replaced whole, the rest kept', r.code === 200 && JSON.stringify(s.value.invoiceCombosGone) === '{"c2":{"rev":1}}' && s.value.notes === 'kept',
        JSON.stringify(s));
    }
  } finally {
    await db.query(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']).catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
