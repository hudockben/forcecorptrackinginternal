#!/usr/bin/env node
/**
 * The library's batched live checks for owner withholding (sharing, PR 3),
 * against a real Postgres: readableRows (the documents among many ids a login
 * may read, in ONE statement) and goneIds (the documents and folders among
 * many ids that no longer exist), both in api/lib/mathis-library.js, used by
 * api/lib/mathis-share.js liveChecks.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a db named *test*> \
 *      node scripts/test-mathis-library-rows-sql.js
 *      (auth-schema.sql then neon-schema.sql applied). It makes and removes
 *      its own companies (LRA, LRB) and refuses a database whose name lacks
 *      "test". No network, no AI.
 *
 * What it holds them to:
 *   1. readableRows agrees with readableRow, id by id, for every login over
 *      a grid of filings (private, division at each level, company at each
 *      level, nested folders, a folder narrowed past the login, an
 *      unfinished upload, another company), and reads them in ONE statement
 *      (after the scope's folders).
 *   2. goneIds names a deleted document and a deleted folder, and never one
 *      that exists but the login may not read, nor another company's; one
 *      statement, carrying the caller's company; nothing at all for no ids.
 *   3. liveChecks (mathis-share.js) puts them together: readable, gone, and
 *      neither, in three statements however many ids.
 *   4. readableRows confirms each row against its folder chain as read in
 *      the same statement: a folder narrowed after the scope read its
 *      folders keeps its documents out.
 *
 * Every fixture is invented (Sample Folder A, Sample Doc 1, users lr-*).
 */
'use strict';

const path = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-library-rows';
// Never reaches a network: the bridge below answers it.
process.env.DATABASE_URL = 'postgres://lib:test@ep-library-rows-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}
const section = name => console.log(`\n${name}`);
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); }
}

const realNeon = require('@neondatabase/serverless');
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { ...realNeon, neon: (...a) => realNeon.neon(...a) } };

const lib = require(root('api/lib/mathis-library.js'));
const mctx = require(root('api/lib/mathis-context.js'));
const auth = require(root('api/lib/auth.js'));
// readableRow, the one-id read every library tool uses, is the reference.
const oneRow = (...a) => lib._test.readableRow(...a);
let share = null;
try { share = require(root('api/lib/mathis-share.js')); } catch { share = null; }

const CO = 'LRA', CO2 = 'LRB';
const REAL_ERROR = console.error;
async function quiet(fn) {
  console.error = () => {};
  try { return await fn(); } finally { console.error = REAL_ERROR; }
}
function authzOf(id, company, row) {
  return mctx.authzFrom({ userId: id, username: row.username || 'u' + id, companyCode: company, ...auth.accessFromRow(row) });
}
const USERS = {
  l3:    { division_roles: { turf: 'level3' }, role: 'level3' },
  l2:    { division_roles: { turf: 'level2' }, role: 'level2' },
  l1:    { division_roles: { turf: 'level1' }, role: 'level1' },
  sales: { division_roles: { turf: 'sales' }, role: 'level1' },
  pav:   { division_roles: { paving: 'level3' }, role: 'level3' },
  coAdm: { division_roles: { paving: 'level1' }, role: 'admin' },
  field: { division_roles: { timesheet: 'level1' }, role: 'level1' },
};

(async () => {
  section('Before any database');
  await part('shape', async () => {
    assert('mathis-library.js has readableRows and goneIds', typeof lib.readableRows === 'function' && typeof lib.goneIds === 'function');
    if (typeof lib.readableRows !== 'function' || typeof lib.goneIds !== 'function') return;
    let calls = 0;
    const counting = () => { calls++; return Promise.resolve([]); };
    const s = lib.libraryScope(authzOf(901, CO, USERS.l1));
    const a = await lib.readableRows(counting, s, []);
    const b = await lib.readableRows(counting, null, [1, 2]);
    const c = await lib.readableRows(counting, s, ['x', -1, 0, 1.5, null]);
    const d = await lib.goneIds(counting, s, {});
    const e = await lib.goneIds(counting, s, { docs: ['x'], folders: [0] });
    assert('no ids (or no library, or no id that is one): an empty answer and not one statement',
      calls === 0 && a.length === 0 && b.length === 0 && c.length === 0 && JSON.stringify(d) === '{"docs":[],"folders":[]}' && JSON.stringify(e) === '{"docs":[],"folders":[]}', calls);
  });
  if (typeof lib.readableRows !== 'function' || typeof lib.goneIds !== 'function') {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  }

  const { Pool } = require('pg');
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_library_rows_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 4 });
  try { await pool.query('SELECT 1'); }
  catch (err) { throw new Error(`could not connect to ${dbName} (${err.message}). Start Postgres and create the database (see the top of this file).`); }
  const q = (text, values) => pool.query(text, values).then(r => r.rows);

  // Every statement through the driver, counted, with its text and values.
  const SEEN = [];
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    if (Array.isArray(batch.queries)) throw new Error('no transactions here');
    SEEN.push({ text: batch.query, params: batch.params || [] });
    let body, status = 200;
    try {
      const r = await pool.query({ text: batch.query, values: batch.params, rowMode: 'array', types: { getTypeParser: () => v => v } });
      body = JSON.stringify(shape(r));
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);

  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d, to_regclass('mathis_library_folders') AS f`);
  if (!have[0].d || !have[0].f) throw new Error('the database has no library tables: apply auth-schema.sql and neon-schema.sql first');

  async function clearCompanies() {
    for (const co of [CO, CO2]) {
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [co]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [co]);
      await q('DELETE FROM users WHERE company_code = $1', [co]);
      await q('DELETE FROM companies WHERE code = $1', [co]);
    }
  }
  await clearCompanies();
  try {
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Rows A', '{turf,paving}'), ($2, 'Rows B', '{turf}')", [CO, CO2]);
    const U = {};
    const mkUser = async (key, company, row) => {
      const username = `lr-${key}-${company.toLowerCase()}`;
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, company, row.role, JSON.stringify(row.division_roles)]);
      const id = Number(r[0].id);
      return { id, key, authz: authzOf(id, company, { ...row, username }) };
    };
    for (const [k, row] of Object.entries(USERS)) U[k] = await mkUser(k, CO, row);
    U.other = await mkUser('other', CO2, { division_roles: { turf: 'level3' }, role: 'admin' });

    const putFolder = async o => Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, 'Sample Owner', $4, $5, $6, $7) RETURNING id`,
      [o.company || CO, o.parent == null ? null : o.parent, o.owner, o.name, o.visibility, o.division || null, o.min_level || 'basic']))[0].id);
    const putDoc = async o => Number((await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, sha256, part_count, status, folder_id)
      VALUES ($1, $2, 'Sample Owner', $3, $4, $5, $6, $7, 'application/pdf', 'pdf', 4, $8, 1, $9, $10) RETURNING id`,
      [o.company || CO, o.owner, o.visibility, o.division || null, o.min_level || 'basic', o.title, o.title + '.pdf',
        crypto.randomBytes(8).toString('hex'), o.status || 'ready', o.folder == null ? null : o.folder]))[0].id);

    const L3 = U.l3.id, L1 = U.l1.id, PAV = U.pav.id, ADM = U.coAdm.id;
    const fTop    = await putFolder({ owner: ADM, name: 'Sample Folder A', visibility: 'company', min_level: 'basic' });
    const fTurf   = await putFolder({ owner: L3, parent: fTop, name: 'Sample Folder B', visibility: 'division', division: 'turf', min_level: 'basic' });
    const fDeep   = await putFolder({ owner: L3, parent: fTurf, name: 'Sample Folder C', visibility: 'division', division: 'turf', min_level: 'full' });
    const fPriv   = await putFolder({ owner: L3, name: 'Sample Folder D', visibility: 'private' });
    const fPav    = await putFolder({ owner: PAV, name: 'Sample Folder E', visibility: 'division', division: 'paving' });
    const fSales  = await putFolder({ owner: ADM, name: 'Sample Folder F', visibility: 'company', min_level: 'sales' });
    const fOther  = await putFolder({ company: CO2, owner: U.other.id, name: 'Sample Folder G', visibility: 'company', min_level: 'sales' });
    const fGone   = await putFolder({ owner: ADM, name: 'Sample Folder H', visibility: 'company' });
    const ids = [];
    const doc = async o => { const id = await putDoc(o); ids.push(id); return id; };
    await doc({ owner: L3, visibility: 'private', title: 'Sample Doc 1' });
    await doc({ owner: L1, visibility: 'private', title: 'Sample Doc 2' });
    for (const min of ['sales', 'basic', 'full']) {
      await doc({ owner: L3, visibility: 'division', division: 'turf', min_level: min, title: `Sample Doc turf ${min}` });
      await doc({ owner: ADM, visibility: 'company', min_level: min, title: `Sample Doc company ${min}` });
    }
    await doc({ owner: PAV, visibility: 'division', division: 'paving', title: 'Sample Doc paving' });
    await doc({ owner: L3, folder: fTop, visibility: 'company', title: 'Sample Doc in A' });
    await doc({ owner: L3, folder: fTurf, visibility: 'company', min_level: 'sales', title: 'Sample Doc in B' });
    await doc({ owner: L3, folder: fDeep, visibility: 'company', min_level: 'sales', title: 'Sample Doc in C (narrowed)' });
    await doc({ owner: L3, folder: fPriv, visibility: 'company', title: 'Sample Doc in D (private folder)' });
    await doc({ owner: PAV, folder: fPav, visibility: 'company', title: 'Sample Doc in E' });
    await doc({ owner: ADM, folder: fSales, visibility: 'company', min_level: 'sales', title: 'Sample Doc in F' });
    await doc({ owner: L1, visibility: 'company', title: 'Sample Doc uploading', status: 'uploading' });
    const otherDoc = await doc({ company: CO2, owner: U.other.id, folder: fOther, visibility: 'company', min_level: 'sales', title: 'Sample Doc other company' });
    const goneDoc = await doc({ owner: ADM, visibility: 'company', title: 'Sample Doc deleted' });
    await q('DELETE FROM mathis_library_docs WHERE id = $1', [goneDoc]);
    await q('DELETE FROM mathis_library_folders WHERE id = $1', [fGone]);

    // ── 1. readableRows against readableRow, id by id ──────────────────────
    section('readableRows agrees with readableRow, id by id, in one statement');
    await part('agreement', async () => {
      for (const u of Object.values(U)) {
        const s0 = lib.libraryScope(u.authz);
        if (!s0) { assert(`${u.key}: no library, so nothing to check (field-only)`, u.key === 'field'); continue; }
        const s = await lib.withFolders(sql, s0);
        const one = [];
        for (const id of ids) if (await quiet(() => oneRow(sql, s, id))) one.push(id);
        SEEN.length = 0;
        const rows = await quiet(() => lib.readableRows(sql, s, ids.concat(ids.slice(0, 3))));
        const many = rows.map(r => Number(r.id));
        assert(`${u.key}: the same ${one.length} of ${ids.length} documents, in id order, each once`,
          JSON.stringify(many) === JSON.stringify(one.slice().sort((x, y) => x - y)), { one, many });
        assert(`  …in one statement`, SEEN.length === 1 && /ANY\(/.test(SEEN[0].text), SEEN.map(x => x.text.slice(0, 80)));
        assert(`  …carrying the caller's company`, SEEN.length === 1 && SEEN[0].params.includes(u.key === 'other' ? CO2 : CO));
        assert(`  …and every row as readableRow gives it (same columns, same folder chain)`,
          rows.length === 0 || JSON.stringify(Object.keys(rows[0]).sort()) === JSON.stringify(Object.keys((await quiet(() => oneRow(sql, s, Number(rows[0].id)))) || {}).sort()));
      }
      const l1 = await lib.withFolders(sql, lib.libraryScope(U.l1.authz));
      const mine = (await quiet(() => lib.readableRows(sql, l1, ids))).map(r => r.title);
      assert('the grid is not trivial: Turf level 1 reads its own, company and Turf basic filings, and folders A and B, nothing narrowed, private, Paving or another company\'s',
        mine.includes('Sample Doc 2') && mine.includes('Sample Doc company basic') && mine.includes('Sample Doc turf basic') && mine.includes('Sample Doc in A')
          && mine.includes('Sample Doc in B') && !mine.includes('Sample Doc in C (narrowed)') && !mine.includes('Sample Doc 1') && !mine.includes('Sample Doc turf full')
          && !mine.includes('Sample Doc paving') && !mine.includes('Sample Doc other company') && !mine.includes('Sample Doc in D (private folder)'), mine);
      const noFolders = lib.libraryScope(U.l1.authz);
      const bare = (await quiet(() => lib.readableRows(sql, noFolders, ids))).map(r => r.title);
      assert('a scope without its folders reads no document that sits in a folder', !bare.some(t => /^Sample Doc in /.test(t)) && bare.includes('Sample Doc 2'), bare);
    });

    // ── 2. goneIds ──────────────────────────────────────────────────────────
    section('goneIds: only what has no row at all');
    await part('gone', async () => {
      const s = lib.libraryScope(U.sales.authz);
      SEEN.length = 0;
      const g = await lib.goneIds(sql, s, { docs: ids.concat([goneDoc]), folders: [fTop, fTurf, fDeep, fPriv, fPav, fSales, fOther, fGone] });
      assert('a deleted document and a deleted folder are gone', g.docs.includes(goneDoc) && g.folders.includes(fGone), g);
      assert('…and nothing that exists in the company is, readable by this login or not (a sales login reads almost none of them)',
        JSON.stringify(g.docs.filter(id => id !== otherDoc)) === JSON.stringify([goneDoc]) && JSON.stringify(g.folders.filter(id => id !== fOther)) === JSON.stringify([fGone]), g);
      assert('another company\'s rows are not this company\'s: they read as having no row here', g.docs.includes(otherDoc) && g.folders.includes(fOther), g);
      assert('one statement, carrying the caller\'s company, reading ids only', SEEN.length === 1 && SEEN[0].params.includes(CO)
        && !/title|name|filename/.test(SEEN[0].text.replace(/company_code/g, '')), SEEN.map(x => x.text));
    });

    // ── 3. liveChecks ───────────────────────────────────────────────────────
    section('liveChecks: readable, gone, or neither');
    await part('liveChecks', async () => {
      if (!share || typeof share.liveChecks !== 'function') { assert('mathis-share.js has liveChecks', false); return; }
      const msg = keys => ({ id: 2, role: 'assistant', turnNo: 1, sourcesRecorded: true, keys: [{ ref: 'ver', key: 'ver:1' }].concat(keys.map(key => ({ ref: 'd1', key }))) });
      const byTitle = async t => Number((await q('SELECT id FROM mathis_library_docs WHERE title = $1', [t]))[0].id);
      const readable = await byTitle('Sample Doc company basic');
      const hidden = await byTitle('Sample Doc turf full');
      SEEN.length = 0;
      const out = await quiet(() => share.liveChecks(sql, U.l1.authz, [msg([`doc:${readable}`, `doc:${hidden}`, `doc:${goneDoc}`, `lfold:${fTop}`, `lfold:${fDeep}`, `lfold:${fGone}`])], { owner: true }));
      assert('a readable document and folder are readable; a deleted one is gone; one that exists beyond the login is neither',
        out.docs.readable.has(readable) && out.docs.gone.has(goneDoc) && !out.docs.readable.has(hidden) && !out.docs.gone.has(hidden)
          && out.folders.readable.has(fTop) && out.folders.gone.has(fGone) && !out.folders.readable.has(fDeep) && !out.folders.gone.has(fDeep),
        { docs: [...out.docs.readable, '|', ...out.docs.gone], folders: [...out.folders.readable, '|', ...out.folders.gone] });
      assert('…in three statements: the folders, the documents, which are gone', SEEN.length === 3, SEEN.map(x => x.text.slice(0, 60)));
      SEEN.length = 0;
      const none = await quiet(() => share.liveChecks(sql, U.field.authz, [msg([`doc:${readable}`, `doc:${goneDoc}`])], { owner: true }));
      assert('a login with no library now: nothing readable, the deleted one still gone, in one statement',
        none.docs.readable.size === 0 && none.docs.gone.has(goneDoc) && !none.docs.gone.has(readable) && SEEN.length === 1, SEEN.map(x => x.text.slice(0, 60)));
      SEEN.length = 0;
      await quiet(() => share.liveChecks(sql, U.l1.authz, [msg(['n:turf', 'q:jobs:turf:basic'])], { owner: true }));
      assert('no library keys: no statement at all', SEEN.length === 0, SEEN.length);
    });

    // ── 4. Narrowed after the scope was read ────────────────────────────────
    section('readableRows confirms each row against its folders as read with it');
    await part('narrowed since', async () => {
      const s = await lib.withFolders(sql, lib.libraryScope(U.l1.authz));
      const inB = Number((await q('SELECT id FROM mathis_library_docs WHERE title = $1', ['Sample Doc in B']))[0].id);
      const before = (await quiet(() => lib.readableRows(sql, s, [inB]))).map(r => Number(r.id));
      // Another request narrows folder B after this one read its folders.
      await q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [fTurf]);
      try {
        const after = (await quiet(() => lib.readableRows(sql, s, [inB]))).map(r => Number(r.id));
        assert('a folder narrowed beyond the login after its folders were read: the document in it is no longer read',
          JSON.stringify(before) === JSON.stringify([inB]) && after.length === 0, { before, after });
      } finally { await q("UPDATE mathis_library_folders SET min_level = 'basic' WHERE id = $1", [fTurf]); }
    });
  } finally {
    await clearCompanies();
    await pool.end();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
