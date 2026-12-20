#!/usr/bin/env node
/**
 * The Mathis Library's search box and Rename, the server half, against a real
 * Postgres: GET /api/ai/mathis-library?q= (findInLibrary in
 * api/lib/mathis-library.js) and PATCH ?id=N { title }, driven through the
 * real handler (api/ai/mathis-library.js) with the real Neon driver, only its
 * HTTP hop bridged to the local database.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a db named *test*> \
 *      node scripts/test-mathis-library-search-sql.js
 *      (auth-schema.sql then neon-schema.sql applied). It makes and removes
 *      its own companies (LSA, LSB) and refuses a database whose name lacks
 *      "test". No network, no AI.
 *
 * The owner's words (2026-12-18): "in the library, lets add a search bar as
 * well. i can see it being difficult to find something once there a ton of
 * files and folders in here", then "also add a rename option too".
 *
 * What it holds the server to, worst first:
 *   1. A search finds only what the login may read, by the listing's own rule
 *      (the folder's who-can-read follows into everything in it): a private
 *      file or folder of somebody else's, a division the login lacks, a level
 *      below the filing's minimum, a folder narrowed past the login (and so
 *      everything in it, however its own filing reads), a sales login, an
 *      unfinished upload of somebody else's, another company. What it may
 *      not read is never listed, never named on a path, never counted in a
 *      truncation, and no title, name or passage of it is anywhere in the
 *      answer. Checked against an oracle written here from the rule's words,
 *      for every login, by name and by text.
 *   2. It searches EVERY folder, not only the newest 1,000 the listing holds.
 *   3. Names: every word of the query, any case, in the title or the file
 *      name; % _ and \ match themselves.
 *   4. Inside files: Mathis's own search rules (ranked, else its longest
 *      words), ONE hit a document with its best passage as plain text and
 *      its page or sheet; a plan set is one result however many sheets match.
 *      When nothing ranks (a word still being typed) the fallback stops
 *      early, reading only the passages of the newest files it needs, and it
 *      is not run at all when the text matched only files found by name.
 *   5. Each hit is exactly as the listing gives it, plus its place (path). A
 *      folder on a path narrowed while the search runs is never named (the
 *      path is then null), whatever it was renamed to meanwhile.
 *   6. Caps (50 folders, 50 files, 30 inside), and truncated only when more
 *      READABLE ones were left out. A bounded number of statements.
 *   7. Under 2 characters: an empty answer, and no statement on the library.
 *   8. Rename: by its owner, a level 3 in its division, a company admin for
 *      a company file (plan sets too); refused, in the endpoint's own words,
 *      to a login who can only read it (403) or cannot read it (404, as if
 *      it did not exist); a name too long or empty is refused (400); the
 *      filing, folder and file name do not move; search finds it by its new
 *      name.
 */
'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-library-search';
// Never reaches a network: the bridge below answers it.
process.env.DATABASE_URL = 'postgres://lib:test@ep-library-search-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const section = name => console.log(`\n${name}`);
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); }
}

// ── The driver, through a stand-in module so the endpoint uses it too ─────
const realNeon = require('@neondatabase/serverless');
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { ...realNeon, neon: (...a) => realNeon.neon(...a) },
};

const jwt     = require('jsonwebtoken');
const lib     = require(root('api/lib/mathis-library.js'));
const handler = require(root('api/ai/mathis-library.js'));
const engine  = require(root('api/lib/mathis-data/engine.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const auth    = require(root('api/lib/auth.js'));
const { TIER_RANK } = engine;

const CO = 'LSA', CO2 = 'LSB';
const REAL_ERROR = console.error;
let quietDepth = 0;
async function quiet(fn) {
  if (quietDepth++ === 0) console.error = () => {};
  try { return await fn(); } finally { if (--quietDepth === 0) console.error = REAL_ERROR; }
}

// ── The oracle: the read rule's words, written without the library ────────
function oracleFiling(a, row) {
  const scope = mctx.divisionScope(a);
  if (!scope.length || scope.every(d => mctx.FIELD_ONLY.has(d))) return false;
  if (String(row.company_code) !== String(a.companyCode).toUpperCase()) return false;
  const tier = d => (mctx.FIELD_ONLY.has(d) ? null : engine.tierIn(a, d));
  if (row.visibility === 'private') return Number(row.owner_id) === Number(a.userId);
  if (row.visibility === 'division') { const t = tier(row.division); return Boolean(t) && TIER_RANK[t] >= TIER_RANK[row.min_level]; }
  if (row.visibility === 'company') return Math.max(0, ...scope.map(d => TIER_RANK[tier(d)] || 0)) >= TIER_RANK[row.min_level];
  return false;
}
function oracleFolder(a, id, folders) {
  const f = folders.get(Number(id));
  return Boolean(f) && oracleFiling(a, f) && (f.parent_id == null || oracleFolder(a, f.parent_id, folders));
}
function oracleDoc(a, d, folders) {
  if (d.status === 'uploading' && Number(d.owner_id) !== Number(a.userId)) return false;
  return oracleFiling(a, d) && (d.folder_id == null || oracleFolder(a, d.folder_id, folders));
}

function authzOf(id, company, row) {
  return mctx.authzFrom({ userId: id, username: row.username || 'u' + id, companyCode: company, ...auth.accessFromRow(row) });
}
const USERS = {
  l3:     { division_roles: { turf: 'level3' }, role: 'level3' },
  l1:     { division_roles: { turf: 'level1' }, role: 'level1' },
  sales:  { division_roles: { turf: 'sales' }, role: 'level1' },
  pav:    { division_roles: { paving: 'level3' }, role: 'level3' },
  coAdm:  { division_roles: { paving: 'level1' }, role: 'admin' },
  field:  { division_roles: { timesheet: 'level1' }, role: 'level1' },
};

// ── The endpoint, called as the platform calls it ──────────────────────────
function mkRes() {
  const res = { statusCode: null, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => res;
  return res;
}
let onCall = null;
async function call({ method = 'GET', query = {}, body, token } = {}) {
  if (onCall) onCall(token);
  const res = mkRes();
  await quiet(() => handler({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, query, body }, res));
  return res;
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 400)}`;
const find = (u, q) => call({ token: u.token, query: { q } });

// ═════════════════════════════════════════════════════════════════════════
(async () => {
  section('Before any database (no statement at all)');
  await part('no database', async () => {
    assert('the library has the search (findInLibrary) and its limits', typeof lib.findInLibrary === 'function'
      && lib.FIND_MIN_CHARS === 2 && lib.FIND_FOLDERS === 50 && lib.FIND_DOCS === 50 && lib.FIND_INSIDE === 30 && lib.TITLE_MAX === 200);
    const W = lib._test.findWords;
    assert('a query\'s words: split on spaces, outer quotes off, each once in any case, at most 8',
      typeof W === 'function' && JSON.stringify(W('Spec "curb" spec CURB “gutter”')) === JSON.stringify(['Spec', 'curb', 'gutter'])
        && W('a b c d e f g h i j').length === 8 && JSON.stringify(W('"" \'\'')) === '[]', typeof W === 'function' ? JSON.stringify(W('Spec "curb" spec CURB “gutter”')) : 'no findWords');
    let calls = 0;
    const counting = (...a) => { calls++; return Promise.resolve([]); };
    const a = authzOf(901, CO, USERS.l1);
    const outs = [];
    for (const q of ['', 'a', '  a  ', ' ', '\u00e9', '中', 'x\u0007', null, undefined, 42]) outs.push(await lib.findInLibrary(counting, a, q));
    assert('empty, blank, one-character (and not-a-string) queries: not one statement', calls === 0, `${calls} statements`);
    assert('…and an empty answer in the search\'s own shape', outs.every(o => Array.isArray(o.folders) && !o.folders.length && Array.isArray(o.documents)
      && !o.documents.length && Array.isArray(o.inside) && !o.inside.length && JSON.stringify(o.truncated) === JSON.stringify({ folders: false, documents: false, inside: false })),
      JSON.stringify(outs[1]));
    let refused = null;
    try { await lib.findInLibrary(counting, authzOf(902, CO, USERS.field), 'concrete'); } catch (e) { refused = e; }
    assert('a field-only login has no library: 403, before any statement', refused && refused.status === 403 && calls === 0, refused && refused.message);
  });

  const { Pool } = require('pg');
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_library_search_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 6 });
  try { await pool.query('SELECT 1'); }
  catch (err) { throw new Error(`could not connect to ${dbName} (${err.message}). Start Postgres and create the database (see the top of this file).`); }
  const q = (text, values) => pool.query(text, values).then(r => r.rows);

  // Every statement the library sends: counted, and checked for its company.
  const EXPECT = { company: null, violations: [], lib: 0, all: 0, fail: null };
  function scopeCheck(text, params) {
    EXPECT.all++;
    if (!/mathis_library_|mathis_plan_/.test(text)) return;
    EXPECT.lib++;
    if (!EXPECT.company) return;
    const t = text.replace(/\s+/g, ' ').trim();
    const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
    if (!hits.length || !hits.every(x => x === EXPECT.company)) EXPECT.violations.push(t.slice(0, 140));
  }
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) scopeCheck(x.query, x.params || []);
      const tx = await pool.connect();
      let out, st = 200;
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) results.push(shape(await tx.query({ text: x.query, values: x.params, rowMode: 'array', types: { getTypeParser: () => v => v } })));
        await tx.query('COMMIT');
        out = JSON.stringify({ results });
      } catch (e) { await tx.query('ROLLBACK').catch(() => {}); st = 400; out = JSON.stringify({ message: e.message, code: e.code }); }
      finally { tx.release(); }
      return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
    }
    scopeCheck(batch.query, batch.params || []);
    if (EXPECT.fail && EXPECT.fail(batch.query)) { EXPECT.fail = null; throw new TypeError('fetch failed'); }
    let body, status = 200;
    try {
      const r = await pool.query({ text: batch.query, values: batch.params, rowMode: 'array', types: { getTypeParser: () => v => v } });
      body = JSON.stringify(shape(r));
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };

  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d, to_regclass('mathis_library_folders') AS f, to_regclass('mathis_plan_sets') AS p`);
  if (!have[0].d || !have[0].f || !have[0].p) throw new Error('the database has no library tables: apply auth-schema.sql and neon-schema.sql first');

  async function clearCompanies() {
    for (const co of [CO, CO2]) {
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [co]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [co]);
      await q('DELETE FROM users WHERE company_code = $1', [co]);
      await q('DELETE FROM companies WHERE code = $1', [co]);
    }
  }
  await clearCompanies();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Search A', '{turf,paving}'), ($2, 'Search B', '{turf}')", [CO, CO2]);
  const U = {};
  const mkUser = async (key, company, row) => {
    const username = `ls-${key}-${company.toLowerCase()}`;
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, company, row.role, JSON.stringify(row.division_roles)]);
    const id = Number(r[0].id);
    return { id, key, authz: authzOf(id, company, { ...row, username }), token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
  };
  for (const [k, row] of Object.entries(USERS)) U[k] = await mkUser(k, CO, row);
  U.other = await mkUser('other', CO2, { division_roles: { turf: 'level3' }, role: 'admin' });
  const people = ['l3', 'l1', 'sales', 'pav', 'coAdm'].map(k => U[k]);
  onCall = token => { EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null; };

  // ── The library: folders, files, plan sets (invented) ───────────────────
  const FOLDERS = new Map();
  const DOCS = [];
  const putFolder = async o => {
    const company = o.company || CO;
    const id = Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, 'folder owner', $4, $5, $6, $7) RETURNING id`,
      [company, o.parent == null ? null : o.parent, o.owner, o.name, o.visibility, o.division || null, o.min_level || 'basic']))[0].id);
    FOLDERS.set(id, { id, company_code: company, parent_id: o.parent == null ? null : o.parent, owner_id: o.owner, name: o.name,
      visibility: o.visibility, division: o.division || null, min_level: o.min_level || 'basic' });
    return id;
  };
  let seqTime = Date.parse('2026-11-01T12:00:00Z');
  const putDoc = async o => {
    const company = o.company || CO;
    const kind = o.kind || 'pdf';
    const ct = kind === 'plans' ? 'application/x-plan-set' : kind === 'text' ? 'text/plain' : 'application/pdf';
    seqTime += 60000;
    const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, sha256, part_count, status, folder_id, created_at, updated_at)
      VALUES ($1, $2, 'doc owner', $3, $4, $5, $6, $7, $8, $9, 4, $10, 1, $11, $12, $13, $13) RETURNING id`,
      [company, o.owner, o.visibility, o.division || null, o.min_level || 'basic', o.title, o.filename || (o.title + '.pdf'), ct, kind,
       crypto.randomBytes(8).toString('hex'), o.status || 'ready', o.folder == null ? null : o.folder, new Date(o.at || seqTime).toISOString()]);
    const id = Number(r[0].id);
    if (kind !== 'plans') await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, company, Buffer.from('grid')]);
    else await q('INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count) VALUES ($1, $2, $3, $4)', [id, company, 'ready', (o.pages || []).length]);
    const bodies = o.pages || (o.body ? [o.body] : []);
    for (let i = 0; i < bodies.length; i++) {
      await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, $3, $4, $5)',
        [id, company, o.chunkNos ? o.chunkNos[i] : i, o.pageNos ? o.pageNos[i] : i + 1, bodies[i]]);
    }
    const d = { id, company_code: company, owner_id: o.owner, visibility: o.visibility, division: o.division || null, min_level: o.min_level || 'basic',
      status: o.status || 'ready', folder_id: o.folder == null ? null : o.folder, title: o.title, filename: o.filename || (o.title + '.pdf'), bodies, kind };
    DOCS.push(d);
    return id;
  };
  const L3 = U.l3.id, L1 = U.l1.id, PAV = U.pav.id, ADM = U.coAdm.id, SAL = U.sales.id;

  // Folders. Jobs 2026 (everyone level 1 and up) › Receipts (Turf level 1+) › Invoices (Turf level 1+);
  // a Turf level-3-only folder holding a file filed for everyone, sales included;
  // a private one of l3's; Paving's own; a sales one; another company's.
  const fJobs   = await putFolder({ owner: ADM, name: 'Jobs 2026 kq7', visibility: 'company', min_level: 'basic' });
  const fRec    = await putFolder({ owner: L3, parent: fJobs, name: 'Receipts kq7', visibility: 'division', division: 'turf', min_level: 'basic' });
  const fInv    = await putFolder({ owner: L3, parent: fRec, name: 'Invoices kq7', visibility: 'division', division: 'turf', min_level: 'basic' });
  const fNarrow = await putFolder({ owner: L3, name: 'Narrow box kq7 zz1narrow', visibility: 'division', division: 'turf', min_level: 'full' });
  const fPriv   = await putFolder({ owner: L3, name: 'Private plans kq7 zz1priv', visibility: 'private' });
  const fPav    = await putFolder({ owner: PAV, name: 'Paving bids kq7 zz1pav', visibility: 'division', division: 'paving', min_level: 'basic' });
  const fSales  = await putFolder({ owner: ADM, name: 'Sales sheets kq7', visibility: 'company', min_level: 'sales' });
  const fOther  = await putFolder({ company: CO2, owner: U.other.id, name: 'Other co kq7 zz1other', visibility: 'company', min_level: 'sales' });

  // Files. "concrete" in the text of most; a marker word in each hidden one's
  // title and text, to prove none of it ever leaks.
  const HOSTILE = 'Pour the <b>concrete</b> slab <img src=x onerror="window.__pwned=1"> at 4000 psi, then cure it seven days.';
  const dSpec   = await putDoc({ owner: L3, folder: fRec, visibility: 'division', division: 'turf', title: 'Concrete spec kq7', pages: ['Cover page only.', 'Scope of work.', HOSTILE] });
  const dInv    = await putDoc({ owner: L1, folder: fInv, visibility: 'division', division: 'turf', title: 'Invoice 14 kq7', body: 'Ready-mix concrete, 12 yards, delivered.' });
  const dGutter = await putDoc({ owner: ADM, visibility: 'company', title: 'Gutter notes kq7', body: 'The curb and gutter is concrete, formed in place.' });
  const dLog    = await putDoc({ owner: ADM, visibility: 'company', title: 'Daily log 12 kq7', filename: 'log-12.txt', kind: 'text', body: 'Crew poured concrete for the north walk; weather clear.' });
  const dSecret = await putDoc({ owner: L3, visibility: 'private', title: 'Secret memo kq7 zz1secret', body: 'zz1secret concrete pricing nobody else may see.' });
  const dNarrow = await putDoc({ owner: L3, folder: fNarrow, visibility: 'company', min_level: 'sales', title: 'Open file in a narrow folder kq7 zz1narrowdoc', body: 'zz1narrowdoc concrete for everyone, but its folder says level 3.' });
  const dPav    = await putDoc({ owner: PAV, folder: fPav, visibility: 'division', division: 'paving', title: 'Paving bid kq7 zz1pavdoc', body: 'zz1pavdoc asphalt over a concrete base.' });
  const dFull   = await putDoc({ owner: L3, visibility: 'division', division: 'turf', min_level: 'full', title: 'Level three only kq7 zz1full', body: 'zz1full concrete costs for level 3.' });
  const dSales  = await putDoc({ owner: ADM, folder: fSales, visibility: 'company', min_level: 'sales', title: 'Concrete price sheet kq7', body: 'Concrete by the yard, for sales.' });
  const dDraft  = await putDoc({ owner: L1, visibility: 'company', title: 'Concrete draft kq7 zz1draft', status: 'uploading' });
  const dPrivPl = await putDoc({ owner: L3, folder: fPriv, visibility: 'private', kind: 'plans', title: 'Private plan set kq7 zz1privplan', pages: ['zz1privplan concrete footing detail.'] });
  // A plan set of six sheets, "concrete" on every one: ONE result.
  const sheetsText = [1, 2, 3, 4, 5, 6].map(n => `Sheet S-${n}: concrete ${'concrete '.repeat(n)}footing and slab notes.`);
  const dPlan   = await putDoc({ owner: L3, visibility: 'company', kind: 'plans', title: 'Site plans kq7', filename: 'Site plans kq7',
    pages: ['Plan set Site plans kq7. Sheets: S-1 to S-6.'].concat(sheetsText), pageNos: [null, 1, 2, 3, 4, 5, 6], chunkNos: [1, 1000, 2000, 3000, 4000, 5000, 6000] });
  const dOther  = await putDoc({ company: CO2, owner: U.other.id, folder: fOther, visibility: 'company', min_level: 'sales', title: 'Other company concrete kq7 zz1otherdoc', body: 'zz1otherdoc concrete elsewhere.' });
  const HIDDEN_FOR = {};   // filled per login below from the oracle
  const MARKERS = ['zz1narrow', 'zz1priv', 'zz1pav', 'zz1other', 'zz1secret', 'zz1narrowdoc', 'zz1pavdoc', 'zz1full', 'zz1draft', 'zz1privplan', 'zz1otherdoc'];

  const company = new Map([...FOLDERS].filter(([, f]) => f.company_code === CO));
  const allFolders = FOLDERS;
  const mine = DOCS.filter(d => d.company_code === CO);
  const nameHas = (text, words) => words.every(w => text.toLowerCase().includes(w.toLowerCase()));

  // ── 1. The read rule, by name and by text, for every login ─────────────
  section('Only what each login may read: by name and by text, against the oracle');
  await part('read rule', async () => {
    for (const u of people) {
      const a = u.authz;
      const r = await find(u, 'kq7');
      assert(`${u.key}: 200 in the search's shape`, r.statusCode === 200 && JSON.stringify(Object.keys(r.body)) === JSON.stringify(['query', 'folders', 'documents', 'inside', 'truncated']), show(r));
      const wantFolders = [...company.values()].filter(f => oracleFolder(a, f.id, allFolders) && nameHas(f.name, ['kq7'])).map(f => f.id).sort((x, y) => x - y);
      const gotFolders = (r.body.folders || []).map(f => f.id).sort((x, y) => x - y);
      assert(`${u.key}: the folders whose name matches are exactly the ones it may read (${wantFolders.length})`, JSON.stringify(gotFolders) === JSON.stringify(wantFolders),
        `got ${gotFolders} want ${wantFolders}`);
      const wantDocs = mine.filter(d => oracleDoc(a, d, allFolders) && nameHas(d.title + ' ' + d.filename, ['kq7'])).map(d => d.id).sort((x, y) => x - y);
      const gotDocs = (r.body.documents || []).map(d => d.id).sort((x, y) => x - y);
      assert(`${u.key}: the files whose name matches are exactly the ones it may read (${wantDocs.length})`, JSON.stringify(gotDocs) === JSON.stringify(wantDocs),
        `got ${gotDocs} want ${wantDocs}`);
      // By text: "concrete", one result a document, never one already listed by name.
      const t = await find(u, 'concrete');
      const named = new Set((t.body.documents || []).map(d => d.id));
      const wantNamed = mine.filter(d => oracleDoc(a, d, allFolders) && nameHas(d.title + ' ' + d.filename, ['concrete'])).map(d => d.id).sort((x, y) => x - y);
      assert(`${u.key}: by name, "concrete": exactly what it may read`, JSON.stringify([...named].sort((x, y) => x - y)) === JSON.stringify(wantNamed), `got ${[...named]} want ${wantNamed}`);
      const wantInside = mine.filter(d => oracleDoc(a, d, allFolders) && d.status === 'ready' && !named.has(d.id)
        && d.bodies.some(b => /concrete/i.test(b))).map(d => d.id).sort((x, y) => x - y);
      const gotInside = (t.body.inside || []).map(d => d.id);
      assert(`${u.key}: inside files, "concrete": exactly the ready ones it may read, each once (${wantInside.length})`,
        JSON.stringify(gotInside.slice().sort((x, y) => x - y)) === JSON.stringify(wantInside) && new Set(gotInside).size === gotInside.length,
        `got ${gotInside} want ${wantInside}`);
      // Nothing of what it may not read, anywhere in either answer.
      const hiddenMarkers = MARKERS.filter(m => {
        const doc = DOCS.find(d => d.title.includes(m));
        const fol = [...FOLDERS.values()].find(f => f.name.includes(m));
        return (doc && !oracleDoc(a, doc, allFolders)) || (fol && !oracleFolder(a, fol.id, allFolders));
      });
      HIDDEN_FOR[u.key] = hiddenMarkers;
      const text = JSON.stringify(r.body) + JSON.stringify(t.body);
      const leaked = hiddenMarkers.filter(m => text.includes(m));
      assert(`${u.key}: no title, name or passage of the ${hiddenMarkers.length} things it may not read, anywhere`, leaked.length === 0, leaked.join(', '));
      // Searching for what it may not read by its own marker word: nothing at all.
      for (const m of hiddenMarkers) {
        const h = await find(u, m);
        if (h.body.folders.length || h.body.documents.length || h.body.inside.length || h.body.truncated.folders || h.body.truncated.documents || h.body.truncated.inside) {
          assert(`${u.key}: searching "${m}" finds nothing`, false, show(h));
        }
      }
    }
    // The cases, by name, so a regression says which rule broke.
    const ids = async (u, query) => { const r = await find(u, query); return new Set([...r.body.documents, ...r.body.inside].map(d => d.id).concat(r.body.folders.map(f => 'f' + f.id))); };
    const l1 = await ids(U.l1, 'kq7');
    assert('private to another login: l1 never finds l3\'s private memo or private folder', !l1.has(dSecret) && !l1.has('f' + fPriv) && !l1.has(dPrivPl));
    assert('a level below the filing\'s minimum: l1 never finds the Turf level-3 file', !l1.has(dFull));
    assert('a folder narrowed past the login: l1 finds neither it nor the file in it filed for everyone', !l1.has('f' + fNarrow) && !l1.has(dNarrow));
    assert('somebody else\'s unfinished upload: unseen; its owner finds their own', !(await ids(U.l3, 'kq7')).has(dDraft) && l1.has(dDraft));
    const pav = await ids(U.pav, 'kq7');
    assert('a division the login lacks: Paving never finds Turf\'s files or Turf\'s folders (Receipts, Invoices)', !pav.has(dSpec) && !pav.has(dInv) && !pav.has('f' + fRec) && !pav.has('f' + fInv) && pav.has('f' + fJobs) && pav.has(dPav));
    assert('…and a file in a folder it cannot read is not found by its text either', !(await ids(U.pav, 'ready-mix')).has(dInv));
    const sales = await ids(U.sales, 'kq7');
    assert('a sales login: only what is filed for sales (the sales folder and its sheet); no plan set ever', sales.has('f' + fSales) && sales.has(dSales)
      && !sales.has(dPlan) && !sales.has('f' + fJobs) && !sales.has(dGutter), [...sales].join(','));
    const other = await ids(U.other, 'kq7');
    assert('another company: sees only its own', other.has(dOther) && other.has('f' + fOther) && !other.has(dSpec) && !other.has(dGutter));
    assert('…and this company never sees the other\'s', !(await ids(U.coAdm, 'kq7')).has(dOther));
  });

  // ── 2. Every folder, not only the newest 1,000 ─────────────────────────
  section('Every folder, past the listing\'s newest 1,000');
  await part('past the listing', async () => {
    // An old file, created long before 1,000 newer ones.
    const old = await putDoc({ owner: ADM, visibility: 'company', title: 'Ancient survey kq9', at: Date.parse('2019-01-01T00:00:00Z'), body: 'An old benchmark survey.' });
    await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename, content_type, kind, size_bytes, part_count, status, created_at)
      SELECT $1, $2, 'filler', 'company', NULL, 'basic', 'Filler ' || g, 'filler-' || g || '.txt', 'text/plain', 'text', 1, 1, 'ready', NOW() - (g || ' seconds')::interval
      FROM generate_series(1, 1005) g`, [CO, ADM]);
    const listing = await call({ token: U.l1.token });
    assert('the listing stops at its newest 1,000 and leaves the old file out', listing.statusCode === 200 && listing.body.truncated === true
      && !listing.body.documents.some(d => d.id === old), show(listing));
    const r = await find(U.l1, 'ancient survey');
    assert('the search still finds it by name', r.body.documents.some(d => d.id === old), show(r));
    const t = await find(U.l1, 'benchmark');
    assert('…and by its text', t.body.inside.some(d => d.id === old), show(t));
    await q("DELETE FROM mathis_library_docs WHERE company_code = $1 AND owner_name = 'filler'", [CO]);
  });

  // ── 3. Names: every word, any case, wildcards as themselves ─────────────
  section('Names: every word, any case, % _ and \\ as themselves');
  await part('names', async () => {
    const pct = await putDoc({ owner: ADM, visibility: 'company', title: 'Job 100% complete_report kq8', filename: 'a.pdf' });
    const plain = await putDoc({ owner: ADM, visibility: 'company', title: 'Job 1000 completeXreport kq8', filename: 'b.pdf' });
    const slash = await putDoc({ owner: ADM, visibility: 'company', title: 'Path a\\b kq8', filename: 'c.pdf' });
    const byFile = await putDoc({ owner: ADM, visibility: 'company', title: 'Untitled kq8', filename: 'retaining-wall-calcs.pdf' });
    const ids = async query => (await find(U.l1, query)).body.documents.map(d => d.id);
    let got = await ids('100%');
    assert('"100%" finds the title with "100%", not "1000"', got.includes(pct) && !got.includes(plain), got);
    got = await ids('complete_report');
    assert('"complete_report": the underscore is an underscore, not any letter', got.includes(pct) && !got.includes(plain), got);
    got = await ids('%');
    assert('"%" alone is too short to search; "%%" matches only a title holding "%%" (none)', (await find(U.l1, '%')).body.documents.length === 0 && (await ids('%%')).length === 0);
    got = await ids('a\\b');
    assert('a backslash is a backslash', got.includes(slash) && !got.includes(pct), got);
    got = await ids('JOB KQ8');
    assert('every word, in any case and any order ("JOB KQ8")', got.includes(pct) && got.includes(plain) && !got.includes(slash), got);
    got = await ids('kq8 report job 100%');
    assert('…and each word must be there ("kq8 report job 100%" finds only the one with all four)', JSON.stringify(got) === JSON.stringify([pct]), got);
    got = await ids('retaining wall');
    assert('the file name counts as well as the title', got.includes(byFile), got);
    got = await ids('"retaining"');
    assert('outer quotes are taken off a word', got.includes(byFile), got);
  });

  // ── 4. Inside files: one hit each, its passage plain, its page or sheet ─
  section('Inside files: Mathis\'s rules, one hit a document, plain text, page or sheet');
  await part('inside', async () => {
    const r = await find(U.l3, 'concrete');
    const spec = r.body.inside.find(d => d.id === dSpec);
    // "Concrete spec" matches by name too, so it is in Files, not repeated here.
    assert('a file matching by name is listed under Files and not repeated under Inside files',
      r.body.documents.some(d => d.id === dSpec) && !spec, JSON.stringify(r.body.inside.map(d => d.id)));
    const t = await find(U.l3, 'slab cure');
    const hit = t.body.inside.find(d => d.id === dSpec);
    assert('a text-only match carries its passage, page and label (page 3 of the PDF)', hit && hit.match && hit.match.page === 3 && hit.match.pageLabel === 'page'
      && /cure/i.test(hit.match.snippet), JSON.stringify(hit && hit.match));
    assert('…as plain text: no tag, nothing to run', hit && !/[<>]/.test(hit.match.snippet) && !/onerror|img src/i.test(hit.match.snippet), hit && hit.match.snippet);
    const ps = await find(U.l3, 'footing slab');
    const plan = ps.body.inside.find(d => d.id === dPlan);
    assert('a plan set of six matching sheets is ONE result, at a sheet', plan && ps.body.inside.filter(d => d.id === dPlan).length === 1
      && plan.match.pageLabel === 'sheet' && plan.match.page >= 1 && plan.match.page <= 6 && plan.plan && plan.kind === 'plans', JSON.stringify(plan && plan.match));
    const c = await find(U.l3, 'footing');
    assert('…and one result for a search that matches its every sheet', c.body.inside.filter(d => d.id === dPlan).length === 1);
    // Nothing ranked (a piece of a word the stemmer keeps whole): the longest words, ILIKE.
    const f = await find(U.l1, 'crete');
    const log = f.body.inside.find(d => d.id === dLog);
    assert('nothing ranked: the fallback finds the passage holding the words ("crete" in "concrete")', log && /crete/i.test(log.match.snippet), JSON.stringify(f.body.inside.map(d => [d.id, d.match && d.match.snippet])));
    assert('…still one result a document, still only what it may read', new Set(f.body.inside.map(d => d.id)).size === f.body.inside.length
      && !f.body.inside.some(d => [dSecret, dNarrow, dFull, dPav, dPrivPl].includes(d.id)));
    const none = await find(U.l1, 'xylophone quasar');
    assert('a search that finds nothing: every group empty, nothing truncated', none.statusCode === 200 && !none.body.folders.length && !none.body.documents.length
      && !none.body.inside.length && !none.body.truncated.inside, show(none));
  });

  // ── 5. Each hit as the listing gives it, plus its place ─────────────────
  section('Each hit exactly as the listing gives it, with its place');
  await part('shape', async () => {
    const r = await find(U.l1, 'kq7');
    const listing = await call({ token: U.l1.token });
    const strip = o => { const x = { ...o }; delete x.path; delete x.match; return x; };
    const byId = new Map(listing.body.documents.map(d => [d.id, d]));
    const fById = new Map(listing.body.folders.map(f => [f.id, f]));
    const docsSame = r.body.documents.every(d => JSON.stringify(strip(d)) === JSON.stringify(byId.get(d.id)));
    const foldersSame = r.body.folders.every(f => JSON.stringify(strip(f)) === JSON.stringify(fById.get(f.id)));
    assert('every file is the listing\'s own document object (metaFor), plus path', docsSame && r.body.documents.length > 0,
      JSON.stringify(r.body.documents.find(d => JSON.stringify(strip(d)) !== JSON.stringify(byId.get(d.id)))));
    assert('every folder is the listing\'s own folder object (folderMetaFor), plus path', foldersSame && r.body.folders.length > 0);
    const spec = r.body.documents.find(d => d.id === dSpec);
    const inv = r.body.documents.find(d => d.id === dInv);
    const rec = r.body.folders.find(f => f.id === fRec);
    const jobs = r.body.folders.find(f => f.id === fJobs);
    const gutter = r.body.documents.find(d => d.id === dGutter);
    assert('places, from the top: a file in Receipts, one in Invoices, a folder in Jobs, one at the top, a file at the top',
      spec && JSON.stringify(spec.path) === JSON.stringify(['Jobs 2026 kq7', 'Receipts kq7'])
        && inv && JSON.stringify(inv.path) === JSON.stringify(['Jobs 2026 kq7', 'Receipts kq7', 'Invoices kq7'])
        && rec && JSON.stringify(rec.path) === JSON.stringify(['Jobs 2026 kq7'])
        && jobs && JSON.stringify(jobs.path) === '[]' && gutter && JSON.stringify(gutter.path) === '[]',
      JSON.stringify({ spec: spec && spec.path, inv: inv && inv.path, rec: rec && rec.path, jobs: jobs && jobs.path }));
    const t = await find(U.l1, 'ready-mix');
    const hit = t.body.inside.find(d => d.id === dInv);
    assert('an inside hit is the listing\'s document too, plus path and match', hit && JSON.stringify(strip(hit)) === JSON.stringify(byId.get(dInv))
      && JSON.stringify(hit.path) === JSON.stringify(['Jobs 2026 kq7', 'Receipts kq7', 'Invoices kq7']) && hit.match && typeof hit.match.snippet === 'string');
  });

  // ── 6. Caps and truncated ───────────────────────────────────────────────
  section('Caps (50, 50, 30) and truncated only for what the login may read');
  await part('caps', async () => {
    for (let i = 1; i <= 55; i++) await putFolder({ owner: ADM, name: `Bulkfolder ${String(i).padStart(2, '0')}`, visibility: 'company', min_level: 'basic' });
    for (let i = 1; i <= 55; i++) await putDoc({ owner: ADM, visibility: 'company', title: `Bulkdoc ${i}`, filename: `bulk-${i}.pdf` });
    for (let i = 1; i <= 35; i++) await putDoc({ owner: ADM, visibility: 'company', title: `Crossing note ${i}`, filename: `x-${i}.txt`, kind: 'text', body: `A zebracrossing was painted, note ${i}.` });
    const before = EXPECT.lib;
    const r = await find(U.l1, 'bulkfolder');
    assert('55 folders match: 50 shown, truncated', r.body.folders.length === 50 && r.body.truncated.folders === true && !r.body.truncated.documents, show(r));
    const d = await find(U.l1, 'bulkdoc');
    assert('55 files match by name: 50 shown, truncated', d.body.documents.length === 50 && d.body.truncated.documents === true && !d.body.truncated.folders);
    const z = await find(U.l1, 'zebracrossing');
    assert('35 match by text: 30 shown, one each, truncated', z.body.inside.length === 30 && z.body.truncated.inside === true && new Set(z.body.inside.map(x => x.id)).size === 30, show(z));
    assert('a bounded number of statements, however many it finds (at most 6 a search on the library)', (EXPECT.lib - before) <= 18, `${EXPECT.lib - before} for three searches`);
    // Exactly 50 readable among many hidden: not truncated. Twelve private
    // files of another login's, named alike, are never counted.
    for (let i = 1; i <= 50; i++) await putDoc({ owner: ADM, visibility: 'company', title: `Lonely ${i}`, filename: `l-${i}.pdf` });
    for (let i = 1; i <= 12; i++) await putDoc({ owner: L3, visibility: 'private', title: `Lonely secret ${i}`, filename: `ls-${i}.pdf` });
    for (let i = 1; i <= 12; i++) await putFolder({ owner: L3, name: `Lonelyfolder ${i}`, visibility: 'private' });
    for (let i = 1; i <= 3; i++) await putFolder({ owner: ADM, name: `Lonelyfolder open ${i}`, visibility: 'company', min_level: 'basic' });
    const l = await find(U.l1, 'lonely');
    assert('50 readable files and 12 hidden ones: all 50, NOT truncated (the hidden are not counted)', l.body.documents.length === 50 && l.body.truncated.documents === false
      && !l.body.documents.some(x => /secret/.test(x.title)), show(l));
    const lf = await find(U.l1, 'lonelyfolder');
    assert('3 readable folders among 15: the 3, not truncated', lf.body.folders.length === 3 && lf.body.truncated.folders === false, show(lf));
    const l3 = await find(U.l3, 'lonely');
    assert('…while their owner, who may read all 62, gets 50 and truncated', l3.body.documents.length === 50 && l3.body.truncated.documents === true);
  });

  // ── 6b. A folder on a path narrowed while the search runs ───────────────
  section('Paths: a folder narrowed while the search runs is never named');
  await part('paths race', async () => {
    // Straight to the library over the pool, so a change can be made between
    // its statements: here, just before the names on the paths are read.
    const raceSql = hook => (strings, ...values) => {
      let text = strings[0];
      for (let i = 0; i < values.length; i++) text += '$' + (i + 1) + strings[i + 1];
      return Promise.resolve(hook(text)).then(() => pool.query(text, values)).then(r => r.rows);
    };
    const rJobs = await putFolder({ owner: ADM, name: 'Racejobs kq5', visibility: 'company', min_level: 'basic' });
    const rRec  = await putFolder({ owner: ADM, parent: rJobs, name: 'Racereceipts kq5', visibility: 'company', min_level: 'basic' });
    const rSub  = await putFolder({ owner: ADM, parent: rRec, name: 'Racefolder kq5 sub', visibility: 'company', min_level: 'basic' });
    const rDoc  = await putDoc({ owner: ADM, folder: rRec, visibility: 'company', title: 'Racefile kq5 report' });
    const reset = () => q("UPDATE mathis_library_folders SET visibility = 'company', owner_id = $2, name = 'Racereceipts kq5' WHERE id = $1", [rRec, ADM]);
    // The names on the paths are read after the text search: the first
    // statement after it that reads folders and no document.
    const beforeNames = change => {
      let afterText = false;
      let done = false;
      return text => {
        if (/websearch_to_tsquery/.test(text)) { afterText = true; return null; }
        if (!afterText || done || /mathis_library_docs|mathis_library_chunks/.test(text) || !/mathis_library_folders/.test(text)) return null;
        done = true;
        return change();
      };
    };
    const narrowBeforeNames = () => beforeNames(() => q("UPDATE mathis_library_folders SET visibility = 'private', owner_id = $2, name = 'CONFIDENTIAL zz5conf' WHERE id = $1", [rRec, L3]));
    const a = U.l1.authz;
    await reset();
    const calm = await lib.findInLibrary(raceSql(() => null), a, 'racefile kq5');
    const calmDoc = calm.documents.find(d => d.id === rDoc);
    assert('(control) with nothing changed, the file is in "Racejobs kq5 › Racereceipts kq5"', calmDoc
      && JSON.stringify(calmDoc.path) === JSON.stringify(['Racejobs kq5', 'Racereceipts kq5']), JSON.stringify(calmDoc));
    const hookD = narrowBeforeNames();
    const byDoc = await lib.findInLibrary(raceSql(hookD), a, 'racefile kq5');
    const doc = byDoc.documents.find(d => d.id === rDoc);
    assert('its folder made private to another login and renamed just before the path is read: the new name is nowhere in the answer',
      !JSON.stringify(byDoc).includes('zz5conf'), JSON.stringify(byDoc.documents.map(d => [d.id, d.path])));
    assert('…and the file (read before the change) has no path (null: "in a folder"), not a guessed or partial one', doc && doc.path === null, JSON.stringify(doc && doc.path));
    await reset();
    const hookF = narrowBeforeNames();
    const byFolder = await lib.findInLibrary(raceSql(hookF), a, 'racefolder kq5');
    const sub = byFolder.folders.find(f => f.id === rSub);
    assert('a folder found under it: the same, no name of the folder narrowed, path null', !JSON.stringify(byFolder).includes('zz5conf') && sub && sub.path === null,
      JSON.stringify(byFolder.folders.map(f => [f.id, f.path])));
    await reset();
    // Renamed only (still readable): the path follows the new name.
    const renameOnly = beforeNames(() => q("UPDATE mathis_library_folders SET name = 'Racereceipts kq5 renamed' WHERE id = $1", [rRec]));
    const ren = await lib.findInLibrary(raceSql(renameOnly), a, 'racefile kq5');
    const rd = ren.documents.find(d => d.id === rDoc);
    assert('renamed only, still readable: the path names it as it now is', rd && JSON.stringify(rd.path) === JSON.stringify(['Racejobs kq5', 'Racereceipts kq5 renamed']), JSON.stringify(rd && rd.path));
    await q('DELETE FROM mathis_library_docs WHERE id = $1', [rDoc]);
    await q('DELETE FROM mathis_library_folders WHERE id = ANY($1::bigint[])', [[rSub, rRec, rJobs]]);
    [rSub, rRec, rJobs].forEach(id => FOLDERS.delete(id));
  });

  // ── 6c. The "inside files" fallback stops early ─────────────────────────
  section('Inside files, when nothing ranks (a word still being typed): bounded');
  await part('fallback bounded', async () => {
    // 400 files, four passages each, every passage holding "zqfragment".
    // "zqfrag" (as typed so far) ranks nothing: the fallback answers.
    const N = 400, PER = 4;
    const made = (await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename, content_type, kind,
        size_bytes, part_count, status, created_at)
      SELECT $1, $2, 'bulkfrag', 'company', NULL, 'basic', 'Batch note ' || g, 'batch-' || g || '.txt', 'text/plain', 'text', 1, 1, 'ready', NOW() - (g || ' minutes')::interval
      FROM generate_series(1, ${N}) g RETURNING id`, [CO, ADM])).map(r => Number(r.id));
    await q(`INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
      SELECT d, $1, k, k + 1, 'Batch passage ' || k || ': the zqfragment count was logged.' FROM unnest($2::bigint[]) d, generate_series(0, ${PER - 1}) k`, [CO, made]);
    // One older file (past the newest 30, within the scan) holds both words.
    const both = made[60];
    await q("UPDATE mathis_library_chunks SET body = 'Batch passage: the zqfragment and the zqwidget both.' WHERE doc_id = $1 AND chunk_no = 2", [both]);
    await q('ANALYZE mathis_library_docs');
    await q('ANALYZE mathis_library_chunks');
    const seen = [];
    const spy = (strings, ...values) => {
      let text = strings[0];
      for (let i = 0; i < values.length; i++) text += '$' + (i + 1) + strings[i + 1];
      seen.push({ text, values });
      return pool.query(text, values).then(r => r.rows);
    };
    const a = U.l1.authz;
    const r = await lib.findInLibrary(spy, a, 'zqfrag');
    assert('"zqfrag": 30 files by what is in them, one each, more left out', r.inside.length === 30 && r.truncated.inside === true
      && new Set(r.inside.map(d => d.id)).size === 30 && r.inside.every(d => /zqfrag/i.test(d.match.snippet)), JSON.stringify({ n: r.inside.length, t: r.truncated }));
    assert('…the newest of them (the fallback reads newest first)', r.inside.every(d => made.indexOf(d.id) >= 0 && made.indexOf(d.id) < 30), r.inside.map(d => made.indexOf(d.id)).join(','));
    const fb = seen.find(x => /mathis_library_chunks/.test(x.text) && /ILIKE ANY/.test(x.text));
    let examined = null;
    let plan = null;
    if (fb) {
      plan = (await q('EXPLAIN (ANALYZE, FORMAT JSON) ' + fb.text, fb.values))[0]['QUERY PLAN'];
      plan = typeof plan === 'string' ? JSON.parse(plan) : plan;
      examined = 0;
      const walk = n => {
        if (n['Relation Name'] === 'mathis_library_chunks') {
          examined += ((n['Actual Rows'] || 0) + (n['Rows Removed by Filter'] || 0) + (n['Rows Removed by Index Recheck'] || 0)) * (n['Actual Loops'] || 1);
        }
        (n.Plans || []).forEach(walk);
      };
      walk(plan[0].Plan);
    }
    assert(`the fallback stops early: it reads the passages of the newest files it needs, not all ${N * PER} that hold the word`,
      examined != null && examined <= (lib.FIND_INSIDE * 4 + 1) * PER, `${examined} passages read`);
    const two = await lib.findInLibrary(spy, a, 'zqfrag zqwidget');
    assert('two words: the file holding both comes first, though 60 newer ones hold one', two.inside.length === 30 && two.inside[0].id === both
      && /zqwidget/.test(two.inside[0].match.snippet), JSON.stringify(two.inside.slice(0, 2).map(d => [made.indexOf(d.id), d.match.snippet])));
    // A word that ranked, but only in a file already found by its name: the
    // fallback is not run for it (it would read every passage for nothing).
    const named = await putDoc({ owner: ADM, visibility: 'company', title: 'Gizmoplan kq4 notes', body: 'The gizmoplan is on page one.' });
    seen.length = 0;
    const g = await lib.findInLibrary(spy, a, 'gizmoplan');
    assert('a word only in a file found by name: that file under Files, nothing under Inside files', g.documents.some(d => d.id === named) && g.inside.length === 0
      && !g.truncated.inside, JSON.stringify({ d: g.documents.map(d => d.id), i: g.inside.map(d => d.id) }));
    assert('…and no fallback statement was sent', !seen.some(x => /mathis_library_chunks/.test(x.text) && /ILIKE ANY/.test(x.text)),
      seen.map(x => x.text.replace(/\s+/g, ' ').slice(0, 60)).join(' | '));
    await q("DELETE FROM mathis_library_docs WHERE company_code = $1 AND owner_name = 'bulkfrag'", [CO]);
    await q('DELETE FROM mathis_library_docs WHERE id = $1', [named]);
  });

  // ── 7. Short queries, the endpoint's shapes and refusals ────────────────
  section('Short queries, shapes and refusals at the endpoint');
  await part('endpoint', async () => {
    for (const qq of ['', 'a', ' b ', '\u00e9']) {
      const before = EXPECT.lib;
      const r = await find(U.l1, qq);
      assert(`?q=${JSON.stringify(qq)}: 200, empty, and no statement on the library`, r.statusCode === 200 && EXPECT.lib === before
        && !r.body.folders.length && !r.body.documents.length && !r.body.inside.length && !('targets' in r.body), `${show(r)} (${EXPECT.lib - before} statements)`);
    }
    const arr = await call({ token: U.l1.token, query: { q: ['kq7', 'zz'] } });
    assert('?q given twice: the first is searched', arr.statusCode === 200 && arr.body.query === 'kq7', show(arr));
    const f = await find(U.field, 'concrete');
    assert('a field-only login: 403, the library\'s own sentence', f.statusCode === 403 && f.body.error === lib.NO_LIBRARY, show(f));
    const none = await call({ query: { q: 'concrete' } });
    assert('no sign-in: 401', none.statusCode === 401);
    EXPECT.fail = text => /mathis_library_docs/.test(text) && /ILIKE ALL/.test(text);
    const down = await find(U.l1, 'concrete');
    assert('the database unreachable mid-search: 503 with the library\'s sentence', down.statusCode === 503 && /could not be reached/.test(down.body.error), show(down));
    EXPECT.fail = null;
    const listing = await call({ token: U.l1.token });
    assert('the listing (no ?q) keeps its shape', listing.statusCode === 200 && JSON.stringify(Object.keys(listing.body).filter(k => k !== 'truncated')) === JSON.stringify(['documents', 'targets', 'limits', 'folders']), show(listing));
    assert('every statement on the library named this login\'s company', EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
  });

  // ── 8. Rename ───────────────────────────────────────────────────────────
  section('Rename: by whoever may manage it, refused to the rest');
  await part('rename', async () => {
    const patch = (u, id, body) => call({ method: 'PATCH', token: u.token, query: { id: String(id) }, body });
    const row = async id => (await q('SELECT title, filename, visibility, division, min_level, folder_id FROM mathis_library_docs WHERE id = $1', [id]))[0];
    const mk = o => putDoc(Object.assign({ owner: L1, visibility: 'division', division: 'turf', filename: 'scan-0001.pdf', body: 'Seed mix rates.' }, o));
    const own = await mk({ title: 'Old title alpha', folder: fRec });
    const was = await row(own);
    let r = await patch(U.l1, own, { title: '  New   title\u0007 beta  ' });
    const now = await row(own);
    assert('its owner renames it: 200, the name saved as one clean line', r.statusCode === 200 && r.body.document && r.body.document.title === 'New title beta' && now.title === 'New title beta', show(r));
    assert('…and nothing else moved: filing, folder, file name', now.visibility === was.visibility && now.division === was.division && now.min_level === was.min_level
      && String(now.folder_id) === String(was.folder_id) && now.filename === 'scan-0001.pdf');
    const s1 = await find(U.l1, 'beta');
    const s2 = await find(U.l1, 'alpha');
    assert('search finds it by its new name, no longer by the old one', s1.body.documents.some(d => d.id === own) && !s2.body.documents.some(d => d.id === own) && !s2.body.inside.some(d => d.id === own));
    const theirs = await mk({ title: 'Somebody else\'s file' });
    r = await patch(U.l3, theirs, { title: 'Renamed by level 3' });
    assert('a level 3 in its division renames another\'s file', r.statusCode === 200 && r.body.document.title === 'Renamed by level 3', show(r));
    const coDoc = await putDoc({ owner: L1, visibility: 'company', title: 'Company-wide file', body: 'x' });
    r = await patch(U.coAdm, coDoc, { title: 'Renamed by a company admin' });
    assert('a company admin renames a company-wide file', r.statusCode === 200 && r.body.document.title === 'Renamed by a company admin', show(r));
    const before = (await row(theirs)).title;
    const l1b = await mkUser('l1b', CO, USERS.l1);
    r = await patch(l1b, theirs, { title: 'Hijacked' });
    assert('a level 1 who can only read it: 403, "You can read this document but not change it.", nothing changed',
      r.statusCode === 403 && r.body.error === 'You can read this document but not change it.' && (await row(theirs)).title === before, show(r));
    r = await patch(U.pav, theirs, { title: 'Hijacked' });
    const missing = await patch(U.pav, 99999999, { title: 'Hijacked' });
    assert('a login who cannot read it: 404, exactly as a file that does not exist', r.statusCode === 404 && missing.statusCode === 404
      && JSON.stringify(r.body) === JSON.stringify(missing.body) && (await row(theirs)).title === before, show(r));
    r = await patch(U.sales, coDoc, { title: 'Hijacked' });
    assert('a sales login, on a file filed above sales: 404', r.statusCode === 404, show(r));
    r = await patch(U.other, theirs, { title: 'Hijacked' });
    assert('another company: 404', r.statusCode === 404 && (await row(theirs)).title === before, show(r));
    r = await patch(U.l1, own, { title: '   ' });
    assert('an empty name: 400 "A title is required."', r.statusCode === 400 && r.body.error === 'A title is required.', show(r));
    r = await patch(U.l1, own, { title: 'x'.repeat(201) });
    assert('201 characters: 400, the limit in its words', r.statusCode === 400 && /too long \(200 characters at most\)/.test(r.body.error), show(r));
    r = await patch(U.l1, own, { title: 'y'.repeat(200) });
    assert('200 characters: saved', r.statusCode === 200 && r.body.document.title.length === 200, show(r));
    r = await patch(U.l3, dPlan, { title: 'Site plans, renamed' });
    assert('a plan set renamed by its owner: 200, still a plan set', r.statusCode === 200 && r.body.document.title === 'Site plans, renamed' && r.body.document.kind === 'plans', show(r));
    r = await patch(U.l1, dPlan, { title: 'Hijacked' });
    assert('…and refused (403) to a level 1 who can only read it', r.statusCode === 403, show(r));
    // A file in a folder narrowed past its owner since: not readable, so 404.
    const inNarrow = await putDoc({ owner: L1, folder: fNarrow, visibility: 'division', division: 'turf', title: 'Mine, in a level-3 folder' });
    r = await patch(U.l1, inNarrow, { title: 'Renamed anyway' });
    assert('its owner, once its folder is narrowed past them: 404, unchanged', r.statusCode === 404 && (await row(inNarrow)).title === 'Mine, in a level-3 folder', show(r));
    assert('every rename statement named this login\'s company', EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
  });

  await clearCompanies();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); console.log(`\n${passed} passed, ${failed + 1} failed`); process.exit(1); });
