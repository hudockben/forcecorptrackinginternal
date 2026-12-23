#!/usr/bin/env node
'use strict';
/**
 * Tests for folders in the Mathis Library: mathis_library_folders and the
 * documents' folder_id (neon-schema.sql), the folder-aware read rule and the
 * folder actions in api/lib/mathis-library.js, the endpoint
 * api/ai/mathis-library.js, and Mathis's reads through api/lib/mathis-tools.js.
 *
 * Run: node scripts/test-mathis-library-folders.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_library_folders_test)
 *      names the database. Create it first, as the postgres OS user, owned
 *      by fct_test_user, with auth-schema.sql then neon-schema.sql loaded (the
 *      run applies both twice more itself). It makes and removes companies of
 *      its own (LFA, LFB, LFC) and refuses a database whose name lacks "test".
 *      FOLDERS_SEED=n replays a run's random trees (the seed is printed).
 *
 * The owner's decision ("Follows the folder", 2026-12-16), which these hold
 * the library to, worst first:
 *
 *   1. A folder is readable when its own filing is AND its parent is, all the
 *      way up; a document when its own filing is AND (no folder OR its folder
 *      is readable). The JavaScript rule (readableBy), the SQL filter
 *      (readableFilter) and an oracle written here from that sentence must
 *      agree on random trees up to 8 deep, every filing, every kind of login.
 *   2. A folder a login cannot read is exactly a folder that does not exist,
 *      for every action, and its name, owner and contents never show.
 *   3. Nothing in a folder is filed more openly than it (on making and on
 *      re-filing); moving into a narrower folder narrows; moving out, or
 *      across, needs a login who could file the item at its own filing; no
 *      loops, no deeper than 8; only an empty folder is deleted.
 *   4. Writes are optimistic, and a folder's chain is pinned in the statement
 *      that writes under it (and the chain the item is in now), so two moves
 *      at once can never make a loop; two that cross into a deadlock answer
 *      409, never 503. A folder narrowed (and something put in it) between a
 *      request's tree read and its row read is seen: never served, never
 *      moved out or deleted by a login who could not read it.
 *   5. Fail closed: a scope without folders loaded reads nothing in a folder.
 *   6. Mathis (search, read, attachments) never reaches a document a folder hides.
 *   7. A company admin who can read a folder may clear it out — the folder and
 *      everything under it, hidden items too — after a check that says how
 *      many files and folders will go and how many of those they cannot see
 *      (counts only, never a name, owner or id); the clear-out deletes exactly
 *      that subtree in one statement, or nothing (409) if it changed since the
 *      check or changes while it runs — the very rows counted, so one item
 *      swapped for another (equal counts) is refused too, through the check's
 *      sealed token, which tells the admin nothing (never the same twice).
 *
 * Every statement runs through the real @neondatabase/serverless driver with
 * only its HTTP hop bridged to the local Postgres, on a pool of connections
 * so that races are real races.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-library-folders';
// Never reaches a network: the bridge below answers it.
process.env.DATABASE_URL = 'postgres://lib:test@ep-library-folders-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const section = name => console.log(`\n${name}`);
/** Each part runs to its end or fails as one check, so one that throws does not hide the rest. */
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

const jwt    = require('jsonwebtoken');
const lib    = require(root('api/lib/mathis-library.js'));
const handler = require(root('api/ai/mathis-library.js'));
const engine = require(root('api/lib/mathis-data/engine.js'));
const mctx   = require(root('api/lib/mathis-context.js'));
const auth   = require(root('api/lib/auth.js'));

const { TIER_RANK } = engine;
const LEVELS = ['sales', 'basic', 'full'];
const CO = 'LFA', CO2 = 'LFB', CO3 = 'LFC';
const DEPTH = 8;
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const st = e => (e ? `${e.status || ''} ${e.message}` : 'no error');

// Counted, so calls that overlap (the races below) never leave console.error
// silenced — which would hide every ✗ line after them.
const REAL_ERROR = console.error;
let quietDepth = 0;
async function quiet(fn) {
  if (quietDepth++ === 0) console.error = () => {};
  try { return await fn(); } finally { if (--quietDepth === 0) console.error = REAL_ERROR; }
}
async function refusal(p) {
  try { await quiet(() => p); return null; } catch (e) { return e; }
}

// ── A seeded random source, so a failing tree can be replayed ─────────────
const SEED = Number(process.env.FOLDERS_SEED) || (Date.now() % 2147483647);
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const pick = arr => arr[Math.floor(rng() * arr.length)];

// Every filing a document or folder can have (quarry: a division nobody here holds).
const FILINGS = [{ visibility: 'private', division: null, min_level: 'basic' }];
for (const division of ['turf', 'paving', 'kiewit', 'quarry']) for (const min_level of LEVELS) FILINGS.push({ visibility: 'division', division, min_level });
for (const min_level of LEVELS) FILINGS.push({ visibility: 'company', division: null, min_level });

// ── The oracle: the decision's sentences, written without the library ─────
function oracleFiling(a, row) {
  const scope = mctx.divisionScope(a);
  if (!scope.length || scope.every(d => mctx.FIELD_ONLY.has(d))) return false;
  if (String(row.company_code) !== String(a.companyCode).toUpperCase()) return false;
  const tier = d => (mctx.FIELD_ONLY.has(d) ? null : engine.tierIn(a, d));
  if (row.visibility === 'private') return Number(row.owner_id) === Number(a.userId);
  if (row.visibility === 'division') {
    const t = tier(row.division);
    return Boolean(t) && TIER_RANK[t] >= TIER_RANK[row.min_level];
  }
  if (row.visibility === 'company') {
    const best = Math.max(0, ...scope.map(d => TIER_RANK[tier(d)] || 0));
    return best >= TIER_RANK[row.min_level];
  }
  return false;
}
/** A folder: its own filing, and its parent's — recursively. */
function oracleFolder(a, id, folders) {
  const f = folders.get(Number(id));
  if (!f) return false;
  return oracleFiling(a, f) && (f.parent_id == null || oracleFolder(a, f.parent_id, folders));
}
/** A document: an unfinished one is its owner's; then its own filing AND its folder. */
function oracleDoc(a, d, folders) {
  if (d.status === 'uploading' && Number(d.owner_id) !== Number(a.userId)) return false;
  return oracleFiling(a, d) && (d.folder_id == null || oracleFolder(a, d.folder_id, folders));
}
/** "Within", from what it means: every login that could read the item could read the folder. */
function withinBySets(item, folder, logins) {
  return logins.every(a => !oracleFiling(a, { ...item, company_code: CO }) || oracleFiling(a, { ...folder, company_code: CO }));
}

// ── Who is asking ─────────────────────────────────────────────────────────
// Built exactly as the server builds a login from its users row.
function authzOf(id, company, row) {
  return mctx.authzFrom({ userId: id, username: row.username || 'u' + id, companyCode: company, ...auth.accessFromRow(row) });
}
const USERS = {
  sales:  { division_roles: { turf: 'sales' }, role: 'level1' },
  l1:     { division_roles: { turf: 'level1' }, role: 'level1' },
  l2:     { division_roles: { turf: 'level2' }, role: 'level2' },
  l3:     { division_roles: { turf: 'level3' }, role: 'level3' },
  pavAdm: { division_roles: { paving: 'admin' }, role: 'level1' },
  coAdm:  { division_roles: { paving: 'level1' }, role: 'admin' },
  plat:   { division_roles: null, role: 'admin', is_platform_admin: true },
  dual:   { division_roles: { turf: 'level3', paving: 'level1', kiewit: 'sales' }, role: 'level3' },
  dual2:  { division_roles: { paving: 'level2', kiewit: 'sales' }, role: 'level2' },
  exAdm:  { division_roles: { turf: 'level3' }, role: 'level1' },     // once a company admin, now not
  field:  { division_roles: { timesheet: 'level1' }, role: 'level1' },
};

// ── The endpoint, called like Vercel calls it ─────────────────────────────
function mkRes() {
  const res = { statusCode: null, body: null, headers: {}, ended: false };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => { res.ended = true; return res; };
  return res;
}
let onCall = null;
async function call({ method = 'GET', query = {}, body, token } = {}) {
  if (onCall) onCall(token);
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = mkRes();
  await quiet(() => handler({ method, headers, query, body }, res));
  return res;
}
const post = (token, body) => call({ method: 'POST', token, body });
const same = (a, b) => a.statusCode === b.statusCode && JSON.stringify(a.body) === JSON.stringify(b.body);
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 220)}`;

// ═════════════════════════════════════════════════════════════════════════
(async () => {
  console.log(`(random trees from seed ${SEED}; FOLDERS_SEED=${SEED} replays them)`);

  section('Within, in words and in sets (no database)');
  await part('within', async () => {
    const T = lib._test;
    assert('the library has the folder helpers this suite tests', typeof T.within === 'function' && typeof T.readableFolderSet === 'function'
      && typeof lib.withFolders === 'function' && lib.FOLDER_MAX_DEPTH === DEPTH && lib.FOLDER_NAME_MAX === 120);
    // Every filing against every filing, against the definition and against what it means.
    const logins = Object.entries(USERS).map(([k, row], i) => authzOf(300 + i, CO, row));
    let wrongDef = [], unsound = [];
    for (const item of FILINGS) {
      for (const folder of FILINGS) {
        const want = item.visibility === 'private'
          || (item.visibility === 'division' && folder.visibility === 'division' && item.division === folder.division && TIER_RANK[item.min_level] >= TIER_RANK[folder.min_level])
          || (item.visibility === 'division' && folder.visibility === 'company' && TIER_RANK[item.min_level] >= TIER_RANK[folder.min_level])
          || (item.visibility === 'company' && folder.visibility === 'company' && TIER_RANK[item.min_level] >= TIER_RANK[folder.min_level]);
        const got = T.within(item, folder);
        if (got !== want) wrongDef.push(`${JSON.stringify(item)} in ${JSON.stringify(folder)}`);
        if (got && item.visibility !== 'private' && !withinBySets(item, folder, logins)) unsound.push(`${JSON.stringify(item)} in ${JSON.stringify(folder)}`);
      }
    }
    assert(`within() is the decision's table on all ${FILINGS.length ** 2} filing pairs`, wrongDef.length === 0, wrongDef.slice(0, 3).join('; '));
    assert('…and never lets in a login the folder would keep out (checked against every kind of login)', unsound.length === 0, unsound.slice(0, 3).join('; '));
    assert('within() takes minLevel as the endpoint sends it, too', T.within({ visibility: 'division', division: 'turf', minLevel: 'full' }, { visibility: 'division', division: 'turf', min_level: 'basic' })
      && !T.within({ visibility: 'division', division: 'turf', minLevel: 'sales' }, { visibility: 'division', division: 'turf', min_level: 'basic' }));
    const me = { userId: 7 };
    assert('access words are the page\'s own', T.accessWords({ visibility: 'division', division: 'turf', min_level: 'basic' }, me) === 'Turf Management — level 1 and up'
      && T.accessWords({ visibility: 'company', min_level: 'sales' }, me) === 'Everyone in the company — everyone there, sales included'
      && T.accessWords({ visibility: 'division', division: 'paving', min_level: 'full' }, me) === 'Paving — level 3 and admins only'
      && T.accessWords({ visibility: 'private', owner_id: 7 }, me) === 'Only you' && T.accessWords({ visibility: 'private', owner_id: 8 }, me) === 'Private');
    assert('a folder name loses control characters and text-reversing marks, keeps everything else',
      T.cleanFolderName('  Plans\u0007\u0000 2026\n‮exe.pdf ') === 'Plans 2026 exe.pdf' && T.cleanFolderName('<b>Bids</b> & "Quotes"') === '<b>Bids</b> & "Quotes"');
  });

  section('The readable folders, against the oracle (no database)');
  await part('readable folder set', async () => {
    let checks = 0; const wrong = [];
    for (let round = 0; round < 40; round++) {
      const byId = new Map();
      const ids = [];
      for (let i = 1; i <= 40; i++) {
        const parent = ids.length && rng() < 0.75 ? pick(ids) : null;
        const depth = parent == null ? 1 : byId.get(parent)._depth + 1;
        const id = round * 1000 + i;
        const f = { id, parent_id: depth > DEPTH ? null : parent, owner_id: 300 + Math.floor(rng() * 11), company_code: CO, ...pick(FILINGS) };
        f._depth = f.parent_id == null ? 1 : depth;
        byId.set(id, f); ids.push(id);
      }
      for (const [k, row] of Object.entries(USERS)) {
        const a = authzOf(300 + Object.keys(USERS).indexOf(k), CO, row);
        const s = lib.libraryScope(a);
        const got = s ? lib._test.readableFolderSet(s, byId) : new Set();
        for (const id of ids) {
          checks++;
          if (got.has(id) !== oracleFolder(a, id, byId)) wrongs(wrong, `${k} × folder ${id}`);
        }
      }
    }
    assert(`readableFolderSet agrees with the oracle on ${checks} login × folder pairs (40 random trees)`, wrong.length === 0 && checks >= 17000, wrong.slice(0, 4).join('; '));
    // A loop (never made by the library, but say one were): nothing on it, or under it, is readable.
    const loop = new Map([[1, { id: 1, parent_id: 2, owner_id: 1, visibility: 'company', division: null, min_level: 'sales' }],
      [2, { id: 2, parent_id: 1, owner_id: 1, visibility: 'company', division: null, min_level: 'sales' }],
      [3, { id: 3, parent_id: 1, owner_id: 1, visibility: 'company', division: null, min_level: 'sales' }],
      [4, { id: 4, parent_id: 99, owner_id: 1, visibility: 'company', division: null, min_level: 'sales' }]]);
    const r = lib._test.readableFolderSet(lib.libraryScope(authzOf(9, CO, USERS.plat)), loop);
    assert('a loop, and a folder whose parent is missing, read as nothing (never readable by accident)', r.size === 0, [...r].join());
  });

  section('Fail closed: a scope without folders loaded (no database)');
  await part('fail closed', async () => {
    const a = authzOf(301, CO, USERS.plat);
    const s0 = lib.libraryScope(a);
    const doc = o => ({ company_code: CO, owner_id: 301, status: 'ready', visibility: 'company', division: null, min_level: 'sales', ...o });
    assert('readableBy without folders: a document in a folder is unreadable, even to a platform admin, even its owner\'s',
      !lib.readableBy(s0, doc({ folder_id: '5' })) && !lib.readableBy(s0, doc({ folder_id: 5, visibility: 'private' })) && lib.readableBy(s0, doc({ folder_id: null })));
    assert('…and so for a scope whose folders are missing or broken', !lib.readableBy({ ...s0, folders: null }, doc({ folder_id: 5 }))
      && !lib.readableBy({ ...s0, folders: {} }, doc({ folder_id: 5 })) && !lib.readableBy({ ...s0, folders: { readable: null } }, doc({ folder_id: 5 })));
    assert('canRead and canManage (no database at hand) refuse a document in a folder', !lib.canRead(a, doc({ folder_id: 5 })) && !lib.canManage(a, doc({ folder_id: 5 })) && lib.canRead(a, doc({})));
    const f = lib.readableFilter(s0);
    const text = f.strings.join('?');
    assert('the SQL filter for such a scope admits no folder at all (folder_id IS NULL or one of none)',
      /d\.folder_id IS NULL OR d\.folder_id = ANY\(\?::bigint\[\]\)/.test(text) && f.values[f.values.length - 1].length === 0, text.slice(-120));
  });

  // ═════════════════════════════════════════════════════════════════════
  section('The real Postgres, through the real driver');
  await dbSection().catch(err => {
    failed++;
    console.error(`  ✗ the database section stopped: ${err && err.stack}`);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

function wrongs(list, s) { if (list.length < 50) list.push(s); else list.length++; }

// ═════════════════════════════════════════════════════════════════════════
async function dbSection() {
  const { Pool, Client } = require('pg');
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_library_folders_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 6 });
  try { await pool.query('SELECT 1'); }
  catch (err) { throw new Error(`could not connect to ${dbName} (${err.message}). Start Postgres and create the database (see the top of this file).`); }
  const q = (text, values) => pool.query(text, values).then(r => r.rows);

  // Every statement the library sends, checked for its company.
  const EXPECT = { company: null, violations: [], count: 0 };
  function scopeCheck(text, params) {
    if (!/mathis_library_|mathis_plan_merge_chunks/.test(text) || !EXPECT.company) return;
    EXPECT.count++;
    const t = text.replace(/\s+/g, ' ').trim();
    const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
    let ok = hits.every(x => x === EXPECT.company);
    // An INSERT of a document or a folder names its company as its first
    // value (the column list says where); chunks carry it as their second.
    const ins = /^INSERT INTO (mathis_library_docs|mathis_library_folders)(?: AS \w+)? \(([^)]*)\) SELECT \$1,/.exec(t);
    if (ins) {
      const cols = ins[2].split(',').map(s => s.trim());
      ok = ok && cols[0] === 'company_code' && params[0] === EXPECT.company;
    } else if (/^INSERT INTO mathis_library_chunks/.test(t)) {
      const m = /SELECT \$\d+, \$(\d+), t\.n/.exec(t);
      ok = ok && Boolean(m) && params[Number(m[1]) - 1] === EXPECT.company;
    } else if (/^INSERT INTO mathis_plan_merge_chunks/.test(t)) {
      // A merge's staged chunks: the company second, after the set's id.
      const m = /SELECT \$\d+, \$(\d+), \$\d+, t\.n/.exec(t);
      ok = ok && Boolean(m) && params[Number(m[1]) - 1] === EXPECT.company;
    } else {
      ok = ok && hits.length > 0;
    }
    if (!ok) EXPECT.violations.push(t.slice(0, 110));
  }

  // The bridge. HOOK.before may hold or race a statement before it runs.
  const HOOK = { before: null };
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    // sql.transaction: the driver sends { queries }, run in one transaction
    // on a connection of its own (READ COMMITTED, as Neon runs it).
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) {
        scopeCheck(x.query, x.params || []);
        if (HOOK.before) await HOOK.before(x.query, x.params || []);
      }
      const tx = await pool.connect();
      let out, st = 200;
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) {
          const r = await tx.query({ text: x.query, values: x.params, rowMode: 'array', types: { getTypeParser: () => v => v } });
          results.push({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
        }
        await tx.query('COMMIT');
        out = JSON.stringify({ results });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        st = 400; out = JSON.stringify({ message: e.message, code: e.code });
      } finally { tx.release(); }
      return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
    }
    const { query, params } = batch;
    scopeCheck(query, params || []);
    if (HOOK.before) await HOOK.before(query, params || []);
    let body, status = 200;
    try {
      const r = await pool.query({ text: query, values: params, rowMode: 'array', types: { getTypeParser: () => v => v } });
      body = JSON.stringify({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);
  const as = (a) => { EXPECT.company = String(a.companyCode).toUpperCase(); return sql; };

  try {
    // ── The schema, the way every deploy applies it ──────────────────────
    await part('the schema', async () => {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      // The folder upload's create_ref and its index follow these (2 more
      // statements: scripts/test-mathis-library-have-sql.js), and the
      // library's trash after them (scripts/test-mathis-library-trash.js).
      const mine = all.filter(s => /mathis_library_folders|mathis_library_docs[^;]*folder_id/.test(s) && !/\bcreate_ref\b/.test(s));
      const refAt = all.findIndex(s => /^ALTER TABLE mathis_library_folders ADD COLUMN IF NOT EXISTS create_ref TEXT$/.test(s));
      assert('the folders section: 4 statements at the end of neon-schema.sql (the table, its index, the documents\' folder_id, its index), then the folder upload\'s 2',
        mine.length === 4 && refAt > 0 && all.indexOf(mine[0]) === refAt - 4
          && /^CREATE TABLE IF NOT EXISTS mathis_library_folders/.test(mine[0]) && /^CREATE INDEX IF NOT EXISTS \w+\s+ON mathis_library_folders \(company_code, parent_id\)/.test(mine[1])
          && /^ALTER TABLE mathis_library_docs\s+ADD COLUMN IF NOT EXISTS folder_id BIGINT REFERENCES mathis_library_folders\(id\)$/.test(mine[2])
          && /^CREATE INDEX IF NOT EXISTS \w+\s+ON mathis_library_docs \(company_code, folder_id\)/.test(mine[3]), mine.map(s => s.slice(0, 60)).join(' | '));
      assert('…additive only: IF NOT EXISTS throughout; no DO block, $$, DROP, constraint change, ON DELETE SET NULL or list of divisions',
        mine.length === 4 && mine.every(s => /IF NOT EXISTS/.test(s) && !/\$\$/.test(s) && !/^\s*DO\b/i.test(s) && !/\bDROP\b/i.test(s)
          && !/ALTER\s+CONSTRAINT|ADD\s+CONSTRAINT|DROP\s+CONSTRAINT/i.test(s) && !/SET NULL/i.test(s) && !/'turf'|'paving'/.test(s)));
      assert('…its CHECKs named and mirroring the documents\'', mine.length === 4 && ['visibility_chk', 'division_chk', 'min_level_chk'].every(n => mine[0].includes('mathis_library_folders_' + n))
        && /CHECK \(visibility IN \('private', 'division', 'company'\)\)/.test(mine[0]) && /CHECK \(\(visibility = 'division'\) = \(division IS NOT NULL\)\)/.test(mine[0])
        && /CHECK \(min_level IN \('sales', 'basic', 'full'\)\)/.test(mine[0]) && /company_code\s+TEXT\s+NOT NULL REFERENCES companies\(code\) ON DELETE CASCADE/.test(mine[0])
        && /parent_id\s+BIGINT\s+REFERENCES mathis_library_folders\(id\),/.test(mine[0]));
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pool.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      const [{ t: foldersTable }] = error ? [{ t: null }] : await q("SELECT to_regclass('mathis_library_folders')::text AS t");
      assert('auth-schema.sql then the whole of neon-schema.sql apply twice more, cleanly, and the folders are there', !error && foldersTable === 'mathis_library_folders', error || foldersTable);
      const cons = await q(`SELECT conname, contype, confdeltype, conrelid::regclass::text AS rel FROM pg_constraint
        WHERE conrelid IN ('mathis_library_docs'::regclass, 'mathis_library_folders'::regclass) AND contype = 'f' ORDER BY 1`);
      const fk = n => cons.filter(c => c.conname === n);
      assert('…leaving one foreign key per link, not one per run, each NO ACTION (a), the company links CASCADE (c)',
        cons.length === 4 && fk('mathis_library_docs_folder_id_fkey').length === 1 && fk('mathis_library_docs_folder_id_fkey')[0].confdeltype === 'a'
          && fk('mathis_library_folders_parent_id_fkey').length === 1 && fk('mathis_library_folders_parent_id_fkey')[0].confdeltype === 'a'
          && fk('mathis_library_folders_company_code_fkey')[0].confdeltype === 'c' && fk('mathis_library_docs_company_code_fkey')[0].confdeltype === 'c',
        JSON.stringify(cons));
      const [col] = await q(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'mathis_library_docs' AND column_name = 'folder_id'`);
      assert('…and folder_id is a nullable BIGINT (NULL: the top of the library)', col && col.data_type === 'bigint' && col.is_nullable === 'YES', JSON.stringify(col));
    });

    // ── Companies and people of our own ──────────────────────────────────
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2, CO3]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Folders A', '{turf}'), ($2, 'Folders B', '{turf}'), ($3, 'Folders C', '{turf}')", [CO, CO2, CO3]);
    const U = {};
    const mkUser = async (key, company, row) => {
      const username = `lf-${key}-${company.toLowerCase()}`;
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [username, company, row.role, row.division_roles ? JSON.stringify(row.division_roles) : null, Boolean(row.is_platform_admin)]);
      const id = Number(r[0].id);
      return { id, key, authz: authzOf(id, company, { ...row, username }), token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    for (const [k, row] of Object.entries(USERS)) U[k] = await mkUser(k, CO, row);
    U.other = await mkUser('other', CO2, { division_roles: { turf: 'admin', paving: 'level3' }, role: 'admin' });
    U.c3 = await mkUser('c3', CO3, { division_roles: { turf: 'level3' }, role: 'admin' });
    const people = Object.values(U).filter(u => u.authz.companyCode === CO);
    onCall = token => { EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null; };

    const putFolder = async o => Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [o.company || CO, o.parent == null ? null : o.parent, o.owner, o.ownerName || 'folder owner', o.name || 'Folder', o.visibility, o.division || null, o.min_level || 'basic']))[0].id);
    const putDoc = async o => {
      const company = o.company || CO;
      const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename, content_type, kind, size_bytes, sha256, part_count, status, folder_id)
        VALUES ($1, $2, 'doc owner', $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12, $13) RETURNING id`,
        [company, o.owner, o.visibility, o.division || null, o.min_level || 'basic', o.title || 'Doc', o.filename || 'f.txt', o.contentType || 'text/plain', o.kind || 'txt',
         o.bytes ? o.bytes.length : 4, o.bytes ? sha256(o.bytes) : 'x', o.status || 'ready', o.folder == null ? null : o.folder]);
      const id = Number(r[0].id);
      const bytes = o.bytes || Buffer.from('grid');
      await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, company, bytes]);
      if (o.body) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, company, o.body]);
      return id;
    };
    const token = () => 'zq' + crypto.randomBytes(6).toString('hex').replace(/[0-9]/g, c => 'ghijklmnop'[c]);

    // ── The read rule: SQL, JavaScript and the oracle over random trees ──
    section('The read rule over random folder trees (real Postgres)');
    await part('random trees', async () => {
      const TREES = 4, FOLDERS = 70, DOCS = 160;
      let pairs = 0, folderPairs = 0, deepPairs = 0, hiddenByAncestor = 0;
      const wrong = { oracle: [], filter: [], js: [], list: [], folders: [], get: [], read: [], search: [], part: [] };
      for (let tree = 0; tree < TREES; tree++) {
        await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
        await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
        // A tree: the first eight folders one chain 8 deep, the rest hung anywhere up to 8 deep.
        const folders = new Map();
        const ids = [];
        for (let i = 0; i < FOLDERS; i++) {
          let parent = null;
          if (i > 0 && i < DEPTH) parent = ids[i - 1];
          else if (i >= DEPTH && rng() < 0.8) {
            const open = ids.filter(id => folders.get(id)._depth < DEPTH);
            parent = open.length ? pick(open) : null;
          }
          const filing = pick(FILINGS);
          const owner = pick(people).id;
          const id = await putFolder({ parent, owner, name: `tree folder ${tree}.${i}`, ...filing });
          folders.set(id, { id, parent_id: parent, owner_id: owner, company_code: CO, ...filing, _depth: parent == null ? 1 : folders.get(parent)._depth + 1 });
          ids.push(id);
        }
        // Another company's folder, for a document here to point at (never readable).
        const foreign = await putFolder({ company: CO2, owner: U.other.id, visibility: 'company', min_level: 'sales' });
        const docs = [];
        for (let i = 0; i < DOCS; i++) {
          const filing = pick(FILINGS);
          const folder = rng() < 0.2 ? null : pick(ids);
          const d = { company_code: CO, owner_id: pick(people).id, status: rng() < 0.15 ? 'uploading' : 'ready', folder_id: folder, ...filing, token: token() };
          d.id = await putDoc({ owner: d.owner_id, visibility: d.visibility, division: d.division, min_level: d.min_level, status: d.status, folder, title: `doc ${d.token}`, body: `Tree document ${d.token} about curb and gutter.` });
          docs.push(d);
        }
        // Two odd ones: a document in another company's folder, and one at the deepest folder.
        docs.push({ company_code: CO, owner_id: U.plat.id, status: 'ready', folder_id: null, visibility: 'company', division: null, min_level: 'sales', token: token(), _foreign: foreign });
        const odd = docs[docs.length - 1];
        odd.id = await putDoc({ owner: odd.owner_id, visibility: 'company', min_level: 'sales', title: 'odd', body: `Odd ${odd.token}` });
        await q('UPDATE mathis_library_docs SET folder_id = $1 WHERE id = $2', [foreign, odd.id]);
        odd.folder_id = foreign;
        const deep = { company_code: CO, owner_id: U.plat.id, status: 'ready', folder_id: ids[DEPTH - 1], visibility: 'company', division: null, min_level: 'sales', token: token() };
        deep.id = await putDoc({ owner: deep.owner_id, visibility: 'company', min_level: 'sales', folder: deep.folder_id, title: 'deep', body: `Deep ${deep.token}` });
        docs.push(deep);
        const allFolders = new Map(folders);
        allFolders.set(foreign, { id: foreign, parent_id: null, owner_id: U.other.id, company_code: CO2, visibility: 'company', division: null, min_level: 'sales' });

        const rowsById = new Map((await q('SELECT * FROM mathis_library_docs WHERE company_code = $1', [CO])).map(r => [Number(r.id), r]));
        const docIds = new Set(docs.map(d => d.id));
        const realError = console.error;
        for (const u of people.concat([U.other])) {
          const a = u.authz;
          const s0 = lib.libraryScope(a);
          const s = s0 ? await lib.withFolders(as(a), s0) : null;
          // Folders.
          const listed = s ? new Set((await lib.listing(as(a), a)).folders.map(f => f.id)) : new Set();
          for (const id of ids) {
            folderPairs++;
            const want = oracleFolder(a, id, allFolders);
            if ((s ? lib.folderReadable(s, id) : false) !== want) wrongs(wrong.folders, `${u.key} × folder ${id} (depth ${folders.get(id)._depth})`);
            if (listed.has(id) !== want) wrongs(wrong.folders, `${u.key} × folder ${id} listed=${listed.has(id)}`);
          }
          // The SQL filter on its own (the list re-checks in JavaScript, which would hide a filter too open).
          const sqlSaw = new Set(!s ? [] : (await lib._test.run(as(a), lib._test.F`SELECT d.id FROM mathis_library_docs d WHERE ${lib.readableFilter(s)}`)).map(r => Number(r.id)).filter(i => docIds.has(i)));
          const list = new Set((await lib.documentsFor(as(a), a)).map(x => x.id));
          for (const d of docs) {
            pairs++;
            const want = oracleDoc(a, d, allFolders);
            if (d.folder_id != null && oracleFiling(a, d) && d.status === 'ready' && !want) hiddenByAncestor++;
            if (d.folder_id != null && (folders.get(d.folder_id) || {})._depth >= 6) deepPairs++;
            const js = s ? lib.readableBy(s, rowsById.get(d.id)) : false;
            if (js !== want) wrongs(wrong.js, `${u.key} × doc ${d.id} js=${js}`);
            if (sqlSaw.has(d.id) !== want) wrongs(wrong.filter, `${u.key} × doc ${d.id} sql=${sqlSaw.has(d.id)}`);
            if (list.has(d.id) !== want) wrongs(wrong.list, `${u.key} × doc ${d.id} list=${list.has(d.id)}`);
          }
          // Every path that reads one document, on part of the tree.
          if (tree < 2) {
            console.error = () => {};
            try {
              for (const d of docs.filter((_, i) => i % 3 === tree)) {
                const want = oracleDoc(a, d, allFolders);
                const got = await lib.getDocument(as(a), a, d.id);
                if (Boolean(got) !== want || (got && got.folderId !== (d.folder_id == null ? null : d.folder_id))) wrongs(wrong.get, `${u.key} × doc ${d.id} ${JSON.stringify(got && got.folderId)}`);
                const rd = await lib.readDocument(as(a), a, d.id);
                if (Boolean(rd) !== want) wrongs(wrong.read, `${u.key} × doc ${d.id}`);
                const partErr = await refusal(lib.readPart(as(a), a, d.id, 0));
                const gotPart = partErr === null;
                if (d.status === 'ready' && gotPart !== (want && Boolean(s))) wrongs(wrong.part, `${u.key} × doc ${d.id} ${st(partErr)}`);
                if (d.status === 'ready') {
                  const found = (await lib.searchLibrary(as(a), a, d.token, { limit: 25 })).results.some(x => x.documentId === d.id);
                  if (found !== want) wrongs(wrong.search, `${u.key} × doc ${d.id} found=${found}`);
                }
              }
            } finally { console.error = realError; }
          }
        }
        const sPlat = await lib.withFolders(as(U.plat.authz), lib.libraryScope(U.plat.authz));
        for (const d of docs) if (oracleDoc(U.plat.authz, d, allFolders) !== lib.readableBy(sPlat, rowsById.get(d.id))) wrongs(wrong.oracle, `plat × ${d.id}`);
      }
      assert(`the folders a login may read agree with the oracle, in the rule and in the listing: ${folderPairs} login × folder pairs over ${TREES} trees 8 deep`, wrong.folders.length === 0, wrong.folders.slice(0, 4).join('; '));
      assert(`the SQL filter on its own agrees with the oracle on all ${pairs} login × document pairs`, wrong.filter.length === 0 && pairs > 6000, `${wrong.filter.length}: ` + wrong.filter.slice(0, 4).join('; '));
      assert('…so does readableBy, on the rows as stored', wrong.js.length === 0 && wrong.oracle.length === 0, wrong.js.concat(wrong.oracle).slice(0, 4).join('; '));
      assert('…so does the list', wrong.list.length === 0, wrong.list.slice(0, 4).join('; '));
      assert('…so does one document by id, with its folderId', wrong.get.length === 0, wrong.get.slice(0, 4).join('; '));
      assert('…so does reading its text', wrong.read.length === 0, wrong.read.slice(0, 4).join('; '));
      assert('…so does searching for a word only it holds', wrong.search.length === 0, wrong.search.slice(0, 4).join('; '));
      assert('…so does downloading its original', wrong.part.length === 0, wrong.part.slice(0, 4).join('; '));
      assert(`the trees really tested the hard cases: ${hiddenByAncestor} pairs hidden only by a folder, ${deepPairs} in folders 6 to 8 deep`, hiddenByAncestor > 200 && deepPairs > 100);
      await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = ANY($1)', [[CO, CO2]]);
    });

    // A small fixed library for the rest.
    const T = {};
    const fid = r => r.body && r.body.folder && r.body.folder.id;

    section('The listing and its shape');
    await part('listing', async () => {
      let r = await post(U.l3.token, { action: 'folder_create', name: '  Turf\u0007 specs  ', visibility: 'division', division: 'turf', minLevel: 'basic' });
      assert('folder_create: 201 { folder }, its name cleaned, filed as asked', r.statusCode === 201 && r.body.folder && r.body.folder.name === 'Turf specs'
        && r.body.folder.visibility === 'division' && r.body.folder.division === 'turf' && r.body.folder.minLevel === 'basic' && r.body.folder.parentId === null, show(r));
      T.turf = fid(r);
      const want = ['id', 'parentId', 'name', 'visibility', 'division', 'divisionName', 'minLevel', 'ownerName', 'mine', 'canManage', 'canAdd', 'access', 'createdAt', 'updatedAt'];
      const f = r.body.folder;
      assert('…a Folder has exactly the contract\'s fields, in words where people read them',
        JSON.stringify(Object.keys(f)) === JSON.stringify(want) && f.divisionName === 'Turf Management' && f.access === 'Turf Management — level 1 and up'
          && f.ownerName === 'lf-l3-lfa' && f.mine === true && f.canManage === true && f.canAdd === true && typeof f.id === 'number'
          && !isNaN(Date.parse(f.createdAt)) && !isNaN(Date.parse(f.updatedAt)), JSON.stringify(f));
      const bytes = Buffer.from('Curb detail: 6 in. reveal, class A concrete. zqlistedtok');
      r = await post(U.l3.token, { action: 'start', filename: 'curb.txt', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'division', division: 'turf', minLevel: 'basic', folderId: T.turf });
      assert('start with a folderId: 201, the row filed in that folder', r.statusCode === 201 && (await q('SELECT folder_id FROM mathis_library_docs WHERE id = $1', [r.body.id]))[0].folder_id === String(T.turf), show(r));
      T.curb = r.body.id;
      await call({ method: 'PUT', token: U.l3.token, query: { id: String(T.curb), part: '0' }, body: { data: bytes.toString('base64') } });
      r = await post(U.l3.token, { action: 'finish', id: T.curb });
      assert('…finished, the document says which folder it is in', r.statusCode === 200 && r.body.document.status === 'ready' && r.body.document.folderId === T.turf, show(r));
      r = await call({ token: U.l1.token });
      const doc = r.body.documents.find(d => d.id === T.curb);
      assert('GET: documents, targets, limits as before, plus folders; each document has folderId',
        r.statusCode === 200 && JSON.stringify(Object.keys(r.body)) === JSON.stringify(['documents', 'targets', 'limits', 'folders'])
          && doc && doc.folderId === T.turf && r.body.documents.every(d => d.folderId === null || typeof d.folderId === 'number')
          && r.body.folders.some(x => x.id === T.turf && x.canManage === false && x.canAdd === true && x.mine === false), show(r));
      assert('…limits carry folders: { maxDepth: 8, nameMax: 120 }', JSON.stringify(r.body.limits.folders) === JSON.stringify({ maxDepth: 8, nameMax: 120 }));
      r = await call({ token: U.l1.token, query: { probe: '1' } });
      assert('…and so does the probe', r.statusCode === 200 && r.body.library === true && JSON.stringify(r.body.limits.folders) === JSON.stringify({ maxDepth: 8, nameMax: 120 }));
      r = await call({ token: U.l1.token, query: { id: String(T.curb) } });
      assert('GET ?id: the document with its folderId', r.statusCode === 200 && r.body.document.folderId === T.turf, show(r));
    });

    section('Names');
    await part('names', async () => {
      const mk = name => post(U.l3.token, { action: 'folder_create', name, visibility: 'private' });
      let r = await mk('   ');
      assert('a blank name: 400', r.statusCode === 400 && r.body.error === 'A folder name is required.', show(r));
      r = await mk('n'.repeat(121));
      assert('121 characters: 400', r.statusCode === 400 && /too long \(120 characters at most\)/.test(r.body.error), show(r));
      r = await mk('n'.repeat(120));
      assert('120 characters: made', r.statusCode === 201 && r.body.folder.name.length === 120, show(r));
      r = await mk(42);
      assert('a number is a name like any other ("42")', r.statusCode === 201 && r.body.folder.name === '42', show(r));
      const html = '<img src=x onerror="alert(1)"> Bids & "Quotes"';
      r = await mk(html);
      const again = await mk(html);
      assert('a name is kept as written (the page shows it as text), and the same name twice is two folders',
        r.statusCode === 201 && again.statusCode === 201 && r.body.folder.name === html && again.body.folder.name === html && r.body.folder.id !== again.body.folder.id, show(again));
      r = await mk('Spec‮fdp.exe\u0000');
      assert('control characters and text-reversing marks never reach the stored name', r.statusCode === 201 && r.body.folder.name === 'Spec fdp.exe', show(r));
      const [{ n, made }] = await q("SELECT count(*) FILTER (WHERE name ~ '[\\x00-\\x1f\\u202e]')::int AS n, count(*) FILTER (WHERE name LIKE 'Spec%')::int AS made FROM mathis_library_folders WHERE company_code = $1", [CO]);
      assert('…none stored anywhere (and the folder was made, under its cleaned name)', n === 0 && made === 1, `${n} ${made}`);
      for (const id of (await q('SELECT id FROM mathis_library_folders WHERE company_code = $1 AND visibility = $2', [CO, 'private'])).map(x => x.id)) {
        await q('DELETE FROM mathis_library_folders WHERE id = $1', [id]);
      }
    });

    section('Who may make, change and delete a folder');
    await part('manage', async () => {
      let r = await post(U.l1.token, { action: 'folder_update', id: T.turf, name: 'Mine now' });
      assert('turf level 1 reads the turf folder but may not rename it (403)', r.statusCode === 403 && r.body.error === 'You can see this folder but not change it.', show(r));
      r = await post(U.l1.token, { action: 'folder_delete', id: T.turf });
      assert('…nor delete it (403)', r.statusCode === 403 && r.body.error === 'You can see this folder but not delete it.', show(r));
      r = await post(U.dual.token, { action: 'folder_update', id: T.turf, name: 'Turf specs (dual)' });
      assert('full level in turf renames somebody else\'s turf folder', r.statusCode === 200 && r.body.folder.name === 'Turf specs (dual)' && r.body.folder.mine === false && r.body.folder.canManage, show(r));
      r = await post(U.plat.token, { action: 'folder_update', id: T.turf, name: 'Turf specs' });
      assert('…so does a platform admin', r.statusCode === 200 && r.body.folder.name === 'Turf specs', show(r));
      r = await post(U.coAdm.token, { action: 'folder_update', id: T.turf, name: 'x' });
      assert('a company admin who holds no turf cannot even see it (404, as for no folder)', r.statusCode === 404 && r.body.error === 'No such folder.', show(r));
      r = await post(U.dual.token, { action: 'folder_update', id: T.turf, visibility: 'private' });
      assert('only the person who made a folder can make it private (403)', r.statusCode === 403 && r.body.error === 'Only the person who made a folder can make it private.', show(r));
      r = await post(U.l1.token, { action: 'folder_create', name: 'All hands', visibility: 'company', minLevel: 'basic' });
      assert('filing refusals name a folder: only a company admin files one for the whole company', r.statusCode === 403 && r.body.error === 'Only a company admin can file a folder for the whole company.', show(r));
      r = await post(U.l1.token, { action: 'folder_create', name: 'x', visibility: 'division', division: 'paving' });
      assert('…a folder only to a division you hold', r.statusCode === 403 && r.body.error === 'A folder can only be filed to a division you hold.', show(r));
      r = await post(U.l1.token, { action: 'folder_create', name: 'x', visibility: 'division', division: 'turf', minLevel: 'full' });
      assert('…for levels you hold there yourself', r.statusCode === 403 && r.body.error === 'You can only file a folder in Turf Management for levels you hold there yourself.', show(r));
      r = await post(U.coAdm.token, { action: 'folder_create', name: 'Company handbook', visibility: 'company', minLevel: 'basic' });
      T.company = fid(r);
      assert('a company admin makes a company folder', r.statusCode === 201 && r.body.folder.access === 'Everyone in the company — level 1 and up', show(r));
      r = await post(U.l3.token, { action: 'folder_update', id: T.company, name: 'x' });
      assert('turf level 3 reads it but may not change it (a company folder is a company admin\'s)', r.statusCode === 403, show(r));
      r = await post(U.plat.token, { action: 'folder_update', id: T.company, name: 'Company handbook' });
      assert('…a platform admin may', r.statusCode === 200, show(r));
      r = await post(U.l2.token, { action: 'folder_create', name: 'My drafts', visibility: 'private' });
      T.l2private = fid(r);
      r = await post(U.plat.token, { action: 'folder_update', id: T.l2private, name: 'x' });
      assert('a private folder is nothing to a platform admin (404)', r.statusCode === 404 && r.body.error === 'No such folder.', show(r));
      const l = await call({ token: U.l2.token });
      const mineF = l.body.folders.find(x => x.id === T.l2private);
      assert('…and its owner sees it as theirs: "Only you"', mineF && mineF.access === 'Only you' && mineF.mine && mineF.canManage, JSON.stringify(mineF));
      r = await call({ token: U.field.token });
      assert('a field login has no library, folders included (403)', r.statusCode === 403);
    });

    section('A folder this login cannot read is a folder that does not exist');
    await part('hidden equals missing', async () => {
      // HID: l3's private folder. INNER: open to all, but inside HID. GHOST: an id nobody has.
      T.hid = await putFolder({ owner: U.l3.id, ownerName: 'zqhiddenowner', name: 'zqhiddenname salaries', visibility: 'private' });
      T.inner = await putFolder({ parent: T.hid, owner: U.l3.id, ownerName: 'zqhiddenowner', name: 'zqinnername', visibility: 'company', min_level: 'sales' });
      const docInHid = await putDoc({ owner: U.l1.id, visibility: 'division', division: 'turf', min_level: 'sales', folder: T.inner, title: 'zqhiddentitle', body: 'zqhiddenbody' });
      const GHOST = 987654321;
      const [{ max }] = await q('SELECT max(id) AS max FROM mathis_library_docs');
      const GHOST_DOC = Number(max) + 100000;
      let r = await post(U.l1.token, { action: 'folder_create', name: 'Mine', visibility: 'private' });
      T.l1private = fid(r);
      r = await post(U.l1.token, { action: 'start', filename: 'mine.txt', sizeBytes: 4, sha256: sha256(Buffer.from('mine')), visibility: 'private' });
      T.l1doc = r.body.id;
      await call({ method: 'PUT', token: U.l1.token, query: { id: String(T.l1doc), part: '0' }, body: { data: Buffer.from('mine').toString('base64') } });
      await post(U.l1.token, { action: 'finish', id: T.l1doc });
      const pairs = [];
      for (const hidden of [T.hid, T.inner]) {
        const who = hidden === T.hid ? 'a private folder of somebody else\'s' : 'a folder open to all, inside one this login cannot read';
        const both = async (label, mk) => {
          const a = await mk(hidden), b = await mk(GHOST);
          pairs.push([`${who}: ${label}`, a, b]);
        };
        await both('rename', id => post(U.l1.token, { action: 'folder_update', id, name: 'x' }));
        await both('re-file', id => post(U.l1.token, { action: 'folder_update', id, visibility: 'private' }));
        await both('move it', id => post(U.l1.token, { action: 'folder_update', id, parentId: null }));
        await both('move a folder into it', id => post(U.l1.token, { action: 'folder_update', id: T.l1private, parentId: id }));
        await both('delete', id => post(U.l1.token, { action: 'folder_delete', id }));
        await both('make a folder in it', id => post(U.l1.token, { action: 'folder_create', name: 'x', parentId: id, visibility: 'private' }));
        await both('upload into it', id => post(U.l1.token, { action: 'start', filename: 'a.txt', sizeBytes: 1, sha256: '0'.repeat(64), visibility: 'private', folderId: id }));
        await both('move a document into it', id => call({ method: 'PATCH', token: U.l1.token, query: { id: String(T.l1doc) }, body: { folderId: id } }));
      }
      const docA = await call({ token: U.l1.token, query: { id: String(docInHid) } });
      const docB = await call({ token: U.l1.token, query: { id: String(GHOST_DOC) } });
      pairs.push(['a document (its own filing open to this login) inside such a folder', docA, docB]);
      pairs.push(['…moving it', await call({ method: 'PATCH', token: U.l1.token, query: { id: String(docInHid) }, body: { folderId: null } }),
        await call({ method: 'PATCH', token: U.l1.token, query: { id: String(GHOST_DOC) }, body: { folderId: null } })]);
      pairs.push(['…downloading it', await call({ token: U.l1.token, query: { id: String(docInHid), part: '0' } }), await call({ token: U.l1.token, query: { id: String(GHOST_DOC), part: '0' } })]);
      for (const [label, a, b] of pairs) {
        assert(`${label}: answered exactly as for one that does not exist (${a.statusCode})`, same(a, b) && a.statusCode === 404
          && (a.body.error === 'No such folder.' || a.body.error === 'No such document.'), `${show(a)} vs ${show(b)}`);
      }
      // The same actions on a folder it may read do work, so the 404s above are not just broken actions.
      r = await post(U.l1.token, { action: 'folder_create', name: 'Inside mine', parentId: T.l1private, visibility: 'private' });
      const okMove = await call({ method: 'PATCH', token: U.l1.token, query: { id: String(T.l1doc) }, body: { folderId: T.l1private } });
      assert('…while the same actions on a folder this login may read work', r.statusCode === 201 && r.body.folder.parentId === T.l1private && okMove.statusCode === 200 && okMove.body.document.folderId === T.l1private, `${show(r)} ${show(okMove)}`);
      await q('DELETE FROM mathis_library_folders WHERE id = $1', [r.body.folder.id]);
      const l1List = (await call({ token: U.l1.token })).body;
      const listingText = JSON.stringify(l1List);
      const all = JSON.stringify(pairs.map(p => [p[1].body, p[2].body]));
      assert('nothing of either folder — name, owner, id, its document — appears in the listing or in any answer above',
        !/zqhidden|zqinner/.test(listingText) && !/zqhidden|zqinner/.test(all)
          && !l1List.folders.some(f => f.id === T.hid || f.id === T.inner || f.parentId === T.hid || f.parentId === T.inner)
          && !l1List.documents.some(d => d.folderId === T.hid || d.folderId === T.inner));
      r = await call({ token: U.l3.token });
      assert('…while its owner lists both folders (and the one inside is theirs to see)', r.body.folders.some(x => x.id === T.hid && x.name === 'zqhiddenname salaries') && r.body.folders.some(x => x.id === T.inner && x.parentId === T.hid));
      T.docInHid = docInHid;
    });

    section('Nothing in a folder is more open than the folder');
    await part('within', async () => {
      // dual: turf full, paving basic, kiewit sales.
      let r = await post(U.dual.token, { action: 'folder_create', name: 'Turf L1+', visibility: 'division', division: 'turf', minLevel: 'basic' });
      T.w = fid(r);
      const words = '(Turf Management — level 1 and up)';
      const startIn = (folderId, filing) => post(U.dual.token, { action: 'start', filename: 'w.txt', sizeBytes: 1, sha256: '0'.repeat(64), folderId, ...filing });
      r = await startIn(T.w, { visibility: 'division', division: 'turf', minLevel: 'sales' });
      assert('an upload filed more openly than its folder (turf sales into turf level 1+): 400, naming the folder\'s access',
        r.statusCode === 400 && r.body.error === `A file in this folder can be no more open than the folder ${words}.`, show(r));
      r = await startIn(T.w, { visibility: 'division', division: 'paving', minLevel: 'basic' });
      assert('…another division, whatever the level: 400', r.statusCode === 400 && /no more open than the folder/.test(r.body.error), show(r));
      r = await startIn(T.w, { visibility: 'division', division: 'turf', minLevel: 'full' });
      const r2 = await startIn(T.w, { visibility: 'private' });
      const r3 = await startIn(T.w, { visibility: 'division', division: 'turf', minLevel: 'basic' });
      const takenIn = r.statusCode === 201 && r2.statusCode === 201 && r3.statusCode === 201
        ? (await q('SELECT folder_id FROM mathis_library_docs WHERE id = ANY($1)', [[r.body.id, r2.body.id, r3.body.id]])).map(x => Number(x.folder_id)) : [];
      assert('…the same filing, a narrower one, and private are taken, each into the folder', takenIn.length === 3 && Number.isInteger(T.w) && takenIn.every(x => x === T.w), [show(r), show(r2), show(r3), takenIn].join(' '));
      await q("DELETE FROM mathis_library_docs WHERE id = ANY($1)", [[r.body.id, r2.body.id, r3.body.id]]);
      r = await post(U.dual.token, { action: 'folder_create', name: 'wide', parentId: T.w, visibility: 'division', division: 'turf', minLevel: 'sales' });
      assert('a subfolder more open than its folder: 400, the same sentence for a folder',
        r.statusCode === 400 && r.body.error === `A folder in this folder can be no more open than the folder ${words}.`, show(r));
      r = await post(U.dual.token, { action: 'folder_create', name: 'narrow', parentId: T.w, visibility: 'division', division: 'turf', minLevel: 'full' });
      T.wNarrow = fid(r);
      assert('…a narrower one is made', r.statusCode === 201 && r.body.folder.parentId === T.w, show(r));
      r = await post(U.dual.token, { action: 'folder_update', id: T.wNarrow, minLevel: 'sales' });
      assert('re-filing a subfolder wider than its folder: 400', r.statusCode === 400 && r.body.error === `A folder in this folder can be no more open than the folder ${words}.`, show(r));
      r = await post(U.dual.token, { action: 'folder_update', id: T.wNarrow, minLevel: 'basic' });
      assert('…re-filing it within: 200', r.statusCode === 200 && r.body.folder.minLevel === 'basic', show(r));
      const d = await putDoc({ owner: U.dual.id, visibility: 'division', division: 'turf', min_level: 'full', folder: T.w, title: 'in W' });
      r = await call({ method: 'PATCH', token: U.dual.token, query: { id: String(d) }, body: { minLevel: 'sales' } });
      const rCo = await call({ method: 'PATCH', token: U.dual.token, query: { id: String(d) }, body: { visibility: 'company', minLevel: 'full' } });
      assert('re-filing a document in a folder wider than the folder: 400 (and for the whole company, which dual may not file at all, 403 as ever)',
        r.statusCode === 400 && r.body.error === `A file in this folder can be no more open than the folder ${words}.` && rCo.statusCode === 403, `${show(r)} ${show(rCo)}`);
      r = await call({ method: 'PATCH', token: U.dual.token, query: { id: String(d) }, body: { minLevel: 'basic' } });
      assert('…within it: 200', r.statusCode === 200 && r.body.document.minLevel === 'basic' && Number.isInteger(T.w) && r.body.document.folderId === T.w, show(r));
      r = await post(U.coAdm.token, { action: 'start', filename: 'c.txt', sizeBytes: 1, sha256: '0'.repeat(64), folderId: T.company, visibility: 'division', division: 'paving', minLevel: 'basic' });
      const rc = await post(U.coAdm.token, { action: 'start', filename: 'c.txt', sizeBytes: 1, sha256: '0'.repeat(64), folderId: T.company, visibility: 'division', division: 'paving', minLevel: 'sales' });
      assert('in a company folder (level 1+): a paving level 1+ file is within, a paving sales file is not',
        r.statusCode === 201 && rc.statusCode === 400 && rc.body.error === 'A file in this folder can be no more open than the folder (Everyone in the company — level 1 and up).', `${show(r)} ${show(rc)}`);
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [r.body.id]);
      r = await post(U.dual.token, { action: 'folder_create', name: 'Private shelf', visibility: 'private' });
      T.dualPrivate = fid(r);
      r = await post(U.dual.token, { action: 'folder_create', name: 'x', parentId: T.dualPrivate, visibility: 'division', division: 'turf', minLevel: 'full' });
      assert('in a private folder only private things go: "(Only you)"', r.statusCode === 400 && r.body.error === 'A folder in this folder can be no more open than the folder (Only you).', show(r));
      r = await post(U.dual.token, { action: 'folder_update', id: T.w, minLevel: 'full' });
      assert('a folder may be narrowed freely, though what is in it is filed more openly (its contents are not rewritten)',
        r.statusCode === 200 && r.body.folder.minLevel === 'full' && (await q('SELECT min_level FROM mathis_library_docs WHERE id = $1', [d]))[0].min_level === 'basic', show(r));
      const l1sees = await call({ token: U.l1.token, query: { id: String(d) } });
      assert('…and narrowing it narrows them at once: turf level 1 no longer reads the document in it', l1sees.statusCode === 404, show(l1sees));
      await post(U.dual.token, { action: 'folder_update', id: T.w, minLevel: 'basic' });
      const back = await call({ token: U.l1.token, query: { id: String(d) } });
      const salesBack = await call({ token: U.sales.token, query: { id: String(d) } });
      assert('…widening it back gives each thing in it its own filing again, never more',
        back.statusCode === 200 && Number.isInteger(T.w) && back.body.document.folderId === T.w && salesBack.statusCode === 404, `${show(back)} ${show(salesBack)}`);
      T.dInW = d;
    });

    section('Moving');
    await part('moving', async () => {
      // exAdm: turf level 3, no longer a company admin, owns a company-wide document and folder.
      T.tf = await putFolder({ owner: U.l3.id, name: 'Turf managers', visibility: 'division', division: 'turf', min_level: 'full' });
      T.tf2 = await putFolder({ parent: T.tf, owner: U.l3.id, name: 'Turf managers / estimates', visibility: 'division', division: 'turf', min_level: 'full' });
      T.tg = await putFolder({ owner: U.l3.id, name: 'Turf managers (other)', visibility: 'division', division: 'turf', min_level: 'full' });
      const X = await putDoc({ owner: U.exAdm.id, visibility: 'company', min_level: 'basic', title: 'Company-wide memo', body: 'zqmovetok memo' });
      const patch = (u, id, folderId) => call({ method: 'PATCH', token: u.token, query: { id: String(id) }, body: { folderId } });
      let r = await call({ token: U.l1.token, query: { id: String(X) } });
      assert('a company-wide document at the top: turf level 1 reads it', r.statusCode === 200 && r.body.document.folderId === null);
      r = await patch(U.exAdm, X, T.tf);
      assert('its owner moves it INTO a narrower folder (turf full): allowed, it narrows', r.statusCode === 200 && r.body.document.folderId === T.tf, show(r));
      r = await call({ token: U.l1.token, query: { id: String(X) } });
      assert('…and turf level 1 no longer reads it', r.statusCode === 404, show(r));
      r = await patch(U.exAdm, X, null);
      assert('moving it back OUT (to the top) would widen it to the company, which the owner can no longer file for: 403',
        r.statusCode === 403 && r.body.error === 'You can\'t move this out of its folder: it would become visible to more people than you can share with.', show(r));
      r = await patch(U.exAdm, X, T.tg);
      assert('…so would moving it across to a folder not under its own: 403', r.statusCode === 403 && /can't move this out of its folder/.test(r.body.error), show(r));
      r = await patch(U.exAdm, X, T.tf2);
      assert('…moving it deeper, under its own folder, only narrows: 200', r.statusCode === 200 && r.body.document.folderId === T.tf2, show(r));
      r = await patch(U.exAdm, X, T.tf);
      assert('…and back up to the folder above is "out of its folder" again: 403', r.statusCode === 403, show(r));
      r = await call({ method: 'PATCH', token: U.exAdm.token, query: { id: String(X) }, body: { folderId: null, visibility: 'division', division: 'turf', minLevel: 'full' } });
      assert('out of it while re-filing it to something its owner can file (turf full): 200', r.statusCode === 200 && r.body.document.folderId === null && r.body.document.visibility === 'division', show(r));
      await q("UPDATE mathis_library_docs SET visibility = 'company', division = NULL, min_level = 'basic', folder_id = $1 WHERE id = $2", [T.tf, X]);
      r = await patch(U.plat, X, null);
      assert('a platform admin, who can file it for the company, moves it out: 200', r.statusCode === 200 && r.body.document.folderId === null, show(r));
      r = await patch(U.l1, X, T.tf);
      const stays = await call({ token: U.l1.token, query: { id: String(X) } });
      assert('somebody who reads it but may not manage it cannot move it (403), and it stays where it is',
        r.statusCode === 403 && r.body.error === 'You can read this document but not change it.' && stays.statusCode === 200 && stays.body.document.folderId === null, `${show(r)} ${show(stays)}`);
      // The same for a folder.
      const Y = await putFolder({ owner: U.exAdm.id, name: 'Company-wide shelf', visibility: 'company', min_level: 'basic', parent: T.tf });
      r = await post(U.exAdm.token, { action: 'folder_update', id: Y, parentId: null });
      assert('a company-wide folder its owner moved into a turf-full one cannot be moved back out by them: 403', r.statusCode === 403 && /can't move this out of its folder/.test(r.body.error), show(r));
      r = await post(U.exAdm.token, { action: 'folder_update', id: Y, parentId: T.tf2 });
      assert('…into a folder under its own: 200', r.statusCode === 200 && r.body.folder.parentId === T.tf2, show(r));
      r = await post(U.plat.token, { action: 'folder_update', id: Y, parentId: null });
      assert('…a platform admin moves it to the top: 200', r.statusCode === 200 && r.body.folder.parentId === null, show(r));
      // Loops.
      const A = await putFolder({ owner: U.l3.id, name: 'A', visibility: 'division', division: 'turf', min_level: 'basic' });
      const B = await putFolder({ parent: A, owner: U.l3.id, name: 'B', visibility: 'division', division: 'turf', min_level: 'basic' });
      const C = await putFolder({ parent: B, owner: U.l3.id, name: 'C', visibility: 'division', division: 'turf', min_level: 'basic' });
      for (const [label, dest] of [['itself', A], ['its child', B], ['its grandchild', C]]) {
        r = await post(U.l3.token, { action: 'folder_update', id: A, parentId: dest });
        assert(`a folder cannot be moved into ${label}: 409, in a sentence`, r.statusCode === 409 && r.body.error === 'A folder can\'t be moved into itself or into a folder inside it.', show(r));
      }
      r = await post(U.l3.token, { action: 'folder_update', id: C, parentId: A });
      assert('…moving a grandchild up to its grandparent is fine (it stays within reach of its own filing)', r.statusCode === 200 && r.body.folder.parentId === A, show(r));
      const [{ n: loops }] = await q(`WITH RECURSIVE up(id, anc, n) AS (SELECT id, parent_id, 1 FROM mathis_library_folders WHERE company_code = $1
          UNION ALL SELECT up.id, f.parent_id, up.n + 1 FROM up JOIN mathis_library_folders f ON f.id = up.anc WHERE up.n < 50)
        SELECT count(*)::int AS n FROM up WHERE anc = id`, [CO]);
      const [{ parent_id: cParent }] = await q('SELECT parent_id FROM mathis_library_folders WHERE id = $1', [C]);
      assert('…and no folder anywhere is its own ancestor; the tree is as the moves allowed left it', loops === 0 && Number(cParent) === A, `${loops} ${cParent}`);
      // Depth.
      const chain = [];
      for (let i = 0; i < DEPTH; i++) chain.push(await putFolder({ parent: chain[i - 1], owner: U.l3.id, name: `D${i + 1}`, visibility: 'division', division: 'turf', min_level: 'basic' }));
      r = await post(U.l3.token, { action: 'folder_create', name: 'D9', parentId: chain[DEPTH - 1], visibility: 'division', division: 'turf', minLevel: 'basic' });
      assert('a folder 9 levels deep cannot be made: 400', r.statusCode === 400 && r.body.error === 'Folders go at most 8 levels deep.', show(r));
      r = await post(U.l3.token, { action: 'folder_create', name: 'D8b', parentId: chain[DEPTH - 2], visibility: 'division', division: 'turf', minLevel: 'basic' });
      assert('…8 deep can', r.statusCode === 201, show(r));
      const S = await putFolder({ owner: U.l3.id, name: 'S', visibility: 'division', division: 'turf', min_level: 'basic' });
      await putFolder({ parent: S, owner: U.l3.id, name: 'S1', visibility: 'division', division: 'turf', min_level: 'basic' });
      r = await post(U.l3.token, { action: 'folder_update', id: S, parentId: chain[6] });
      assert('moving a folder two levels tall under the 7th level: 400', r.statusCode === 400 && /^Folders go at most 8 levels deep\. Moving this folder there would go deeper\.$/.test(r.body.error), show(r));
      r = await post(U.l3.token, { action: 'folder_update', id: S, parentId: chain[5] });
      assert('…under the 6th: 200', r.statusCode === 200 && r.body.folder.parentId === chain[5], show(r));
      // The depth limit counts only what the mover can read: otherwise where its
      // refusals start would measure other people's private folders inside.
      const S2 = await putFolder({ owner: U.l3.id, name: 'S2', visibility: 'division', division: 'turf', min_level: 'basic' });
      const S2p = await putFolder({ parent: S2, owner: U.l1.id, name: 'l1 private inside S2', visibility: 'private' });
      const S3 = await putFolder({ owner: U.l3.id, name: 'S3', visibility: 'division', division: 'turf', min_level: 'basic' });
      r = await post(U.l3.token, { action: 'folder_update', id: S2, parentId: chain[6] });
      const r3 = await post(U.l3.token, { action: 'folder_update', id: S3, parentId: chain[6] });
      assert('the depth limit counts only subfolders the mover can read: a folder holding somebody\'s private subfolder moves exactly as one holding none (both 200), so no refusal measures what is hidden',
        r.statusCode === 200 && r3.statusCode === 200 && r.body.folder.parentId === chain[6] && r3.body.folder.parentId === chain[6], `${show(r)} ${show(r3)}`);
      const l1sees = await call({ token: U.l1.token });
      assert('…and that private subfolder, now 9 levels down, is still its owner\'s to open (nothing reads by depth)',
        l1sees.statusCode === 200 && l1sees.body.folders.some(f => f.id === S2p), show(l1sees));
      r = await post(U.l3.token, { action: 'folder_update', id: S2, parentId: null });
      const rb = await post(U.l3.token, { action: 'folder_update', id: S3, parentId: null });
      assert('…and both move back to the top', r.statusCode === 200 && rb.statusCode === 200, `${show(r)} ${show(rb)}`);
      r = await post(U.l3.token, { action: 'folder_update', id: chain[0], parentId: null });
      assert('a move to where it already is changes nothing and is fine', r.statusCode === 200 && r.body.folder.parentId === null, show(r));
      r = await post(U.l3.token, { action: 'folder_update', id: chain[0], parentId: 'x' });
      const r0 = await post(U.l3.token, { action: 'folder_update', id: chain[0], parentId: 0 });
      assert('a parentId that is not an id is a 400 in a sentence', r.statusCode === 400 && r0.statusCode === 400 && /parentId must be a folder id, or null/.test(r.body.error), show(r));
      T.chain = chain;
    });

    section('Deleting a folder');
    await part('deleting', async () => {
      const del = (u, id) => post(u.token, { action: 'folder_delete', id });
      const E = await putFolder({ owner: U.l3.id, name: 'Empty', visibility: 'division', division: 'turf', min_level: 'basic' });
      let r = await del(U.l3, E);
      const [{ n }] = await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE id = $1', [E]);
      assert('an empty folder is deleted: { ok: true, id }', r.statusCode === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, id: E }) && n === 0, show(r));
      r = await del(U.l3, E);
      assert('…and is then no folder at all (404)', r.statusCode === 404 && r.body.error === 'No such folder.', show(r));
      const NOT_EMPTY = 'This folder isn\'t empty. Move or delete what\'s in it first.';
      const cases = [
        ['a document its manager can read', async f => putDoc({ owner: U.l3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: f, title: 'zqvisibletitle' })],
        ['only somebody else\'s private document', async f => putDoc({ owner: U.l1.id, visibility: 'private', folder: f, title: 'zqsecrettitle' })],
        ['only somebody else\'s unfinished upload', async f => putDoc({ owner: U.l2.id, visibility: 'division', division: 'turf', min_level: 'basic', status: 'uploading', folder: f, title: 'zquploadtitle' })],
        ['only a subfolder its manager cannot read', async f => putFolder({ parent: f, owner: U.l1.id, name: 'zqsecretsub', visibility: 'private' })],
      ];
      for (const [what, fill] of cases) {
        const f = await putFolder({ owner: U.l3.id, name: 'Not empty', visibility: 'division', division: 'turf', min_level: 'basic' });
        await fill(f);
        r = await del(U.l3, f);
        const [{ n: still }] = await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE id = $1', [f]);
        assert(`a folder holding ${what}: 409 "isn't empty", saying nothing of what or how much`,
          r.statusCode === 409 && JSON.stringify(r.body) === JSON.stringify({ error: NOT_EMPTY }) && still === 1, show(r));
      }
    });

    section('Two people at once');
    await part('concurrency', async () => {
      // A folder re-filed between this request's read and its write: nothing is overwritten.
      const F1 = await putFolder({ owner: U.l3.id, name: 'Race 1', visibility: 'division', division: 'turf', min_level: 'basic' });
      let fired = false;
      HOOK.before = async text => {
        if (!fired && /^\s*UPDATE mathis_library_folders f SET/.test(text)) {
          fired = true;
          await q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [F1]);
        }
      };
      let r = await post(U.l3.token, { action: 'folder_update', id: F1, name: 'Renamed' });
      HOOK.before = null;
      let [row] = await q('SELECT name, min_level FROM mathis_library_folders WHERE id = $1', [F1]);
      assert('a folder re-filed by somebody else between the read and the write: 409, and the other change stands',
        fired && r.statusCode === 409 && r.body.error === 'Somebody changed this just now. Reload and try again.' && row.name === 'Race 1' && row.min_level === 'full', show(r));

      // A folder's parent re-filed just before a subfolder is made in it: not made.
      const P = await putFolder({ owner: U.l3.id, name: 'Race parent', visibility: 'division', division: 'turf', min_level: 'basic' });
      fired = false;
      HOOK.before = async text => {
        if (!fired && /^\s*INSERT INTO mathis_library_folders/.test(text)) {
          fired = true;
          await q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [P]);
        }
      };
      r = await post(U.l3.token, { action: 'folder_create', name: 'Child', parentId: P, visibility: 'division', division: 'turf', minLevel: 'basic' });
      HOOK.before = null;
      let [{ n }] = await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE parent_id = $1', [P]);
      assert('a folder re-filed just as a subfolder is made in it: 409, nothing made under the changed folder', fired && r.statusCode === 409 && n === 0, show(r));
      fired = false;
      HOOK.before = async text => {
        if (!fired && /^\s*INSERT INTO mathis_library_docs/.test(text)) {
          fired = true;
          await q("UPDATE mathis_library_folders SET parent_id = $1 WHERE id = $2", [T.tf, P]);
        }
      };
      r = await post(U.l3.token, { action: 'start', filename: 'x.txt', sizeBytes: 1, sha256: '0'.repeat(64), visibility: 'division', division: 'turf', minLevel: 'full', folderId: P });
      HOOK.before = null;
      [{ n }] = await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE folder_id = $1', [P]);
      assert('…and a folder moved just as a file is uploaded into it: 409, nothing written', fired && r.statusCode === 409 && r.body.error === 'Somebody changed this just now. Reload and try again.' && n === 0, show(r));

      // Two moves that cross (A into B, B into A), the second landing between the first's read and write.
      const A = await putFolder({ owner: U.l3.id, name: 'Cross A', visibility: 'division', division: 'turf', min_level: 'basic' });
      const B = await putFolder({ owner: U.l3.id, name: 'Cross B', visibility: 'division', division: 'turf', min_level: 'basic' });
      let release;
      const held = new Promise(res => { release = res; });
      let holding = false;
      HOOK.before = async (text, params) => {
        if (!holding && /^\s*UPDATE mathis_library_folders f SET/.test(text)) { holding = true; await held; }
      };
      const first = post(U.l3.token, { action: 'folder_update', id: A, parentId: B });
      for (let i = 0; i < 200 && !holding; i++) await new Promise(res => setTimeout(res, 5));
      const second = await post(U.dual.token, { action: 'folder_update', id: B, parentId: A });
      release();
      const firstR = await first;
      HOOK.before = null;
      const [a, b] = await q('SELECT id, parent_id FROM mathis_library_folders WHERE id = ANY($1) ORDER BY id', [[A, B]]);
      assert('two moves that cross: the one that lands second is refused (409) and no loop is made',
        holding && second.statusCode === 200 && firstR.statusCode === 409 && a.parent_id === null && b.parent_id === String(A), `${show(second)} ${show(firstR)} ${JSON.stringify([a, b])}`);

      // The same, truly at once: one move holds its row lock while the other's statement runs.
      const A2 = await putFolder({ owner: U.l3.id, name: 'Cross A2', visibility: 'division', division: 'turf', min_level: 'basic' });
      const B2 = await putFolder({ owner: U.l3.id, name: 'Cross B2', visibility: 'division', division: 'turf', min_level: 'basic' });
      const raw = new Client({ connectionString: URL });
      await raw.connect();
      let lockedR, settledEarly = false;
      try {
        await raw.query('BEGIN');
        await raw.query('UPDATE mathis_library_folders SET parent_id = $1 WHERE id = $2', [A2, B2]);
        const p = post(U.l3.token, { action: 'folder_update', id: A2, parentId: B2 });
        p.then(() => { settledEarly = true; });
        await new Promise(res => setTimeout(res, 400));
        const waited = !settledEarly;
        await raw.query('COMMIT');
        lockedR = await p;
        const rows = await q('SELECT id, parent_id FROM mathis_library_folders WHERE id = ANY($1) ORDER BY id', [[A2, B2]]);
        assert('two moves that cross at the same moment: the second waits on the first\'s lock, then finds its chain changed (409); no loop',
          waited && lockedR.statusCode === 409 && rows[0].parent_id === null && rows[1].parent_id === String(A2), `${show(lockedR)} ${JSON.stringify(rows)} waited=${waited}`);
      } finally { await raw.query('ROLLBACK').catch(() => {}); await raw.end().catch(() => {}); }

      // A delete racing an upload into the folder: the foreign key keeps the upload, the delete is refused.
      const E2 = await putFolder({ owner: U.l3.id, name: 'Race empty', visibility: 'division', division: 'turf', min_level: 'basic' });
      const raw2 = new Client({ connectionString: URL });
      await raw2.connect();
      try {
        await raw2.query('BEGIN');
        await raw2.query(`INSERT INTO mathis_library_docs (company_code, owner_id, visibility, title, filename, size_bytes, part_count, folder_id) VALUES ($1, $2, 'private', 'zqracetitle', 'f', 1, 1, $3)`, [CO, U.l1.id, E2]);
        const p = post(U.l3.token, { action: 'folder_delete', id: E2 });
        await new Promise(res => setTimeout(res, 400));
        await raw2.query('COMMIT');
        r = await p;
        const [{ n: still }] = await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE id = $1', [E2]);
        assert('a folder deleted while something is being put in it: 409 "isn\'t empty", the folder and the new document kept',
          r.statusCode === 409 && r.body.error === 'This folder isn\'t empty. Move or delete what\'s in it first.' && still === 1, show(r));
      } finally { await raw2.query('ROLLBACK').catch(() => {}); await raw2.end().catch(() => {}); }

      // A document moved by somebody else between the read and the write.
      const D = await putDoc({ owner: U.l3.id, visibility: 'division', division: 'turf', min_level: 'basic', title: 'Race doc' });
      fired = false;
      HOOK.before = async text => {
        if (!fired && /^\s*UPDATE mathis_library_docs d SET\s+title/.test(text)) { fired = true; await q('UPDATE mathis_library_docs SET folder_id = $1 WHERE id = $2', [T.tf, D]); }
      };
      r = await call({ method: 'PATCH', token: U.l3.token, query: { id: String(D) }, body: { title: 'Renamed' } });
      HOOK.before = null;
      [row] = await q('SELECT title, folder_id FROM mathis_library_docs WHERE id = $1', [D]);
      assert('a document moved by somebody else between the read and the write: 409, the move stands',
        fired && r.statusCode === 409 && row.title === 'Race doc' && row.folder_id === String(T.tf), show(r));
    });

    section('A tree read a moment before the rows it decides');
    await part('stale tree', async () => {
      // Every request reads the folder tree, then the rows, in a later
      // statement. Each case holds the reader between the two while a folder
      // is narrowed and something put in it: the reader could not read the
      // document before, nor after, and must not be served it from the race.
      const A = U.plat, R = U.l1, C = U.l3;
      const DOC_CHANGED = 'Somebody changed this document just now. Reload and try again.';
      const sleep = ms => new Promise(res => setTimeout(res, ms));
      async function holdWhile(match, start, during) {
        let armed = true, holding = false, release;
        const held = new Promise(res => { release = res; });
        HOOK.before = async (text, params) => {
          if (armed && match(text, params)) { armed = false; holding = true; await held; }
        };
        const p = start();
        for (let i = 0; i < 400 && !holding; i++) await sleep(5);
        try { await during(); } finally { release(); }
        const out = await p;
        HOOK.before = null;
        return { out, holding };
      }
      const docsReadBy = u => (text, params) => /^\s*SELECT/.test(text) && /mathis_library_docs d\b/.test(text) && params.map(String).includes(String(u.id));
      const ok = r => { if (r.statusCode !== 200) throw new Error(`a step of the race failed: ${show(r)}`); return r; };

      // Reads: narrow the shared folder, then move a secret into it.
      const readers = [
        ['the listing (GET)', () => call({ token: R.token }).then(r => r.body)],
        ['search_library (searchLibrary)', w => lib.searchLibrary(as(R.authz), R.authz, w).then(r => r.results)],
        ['read_library_document (readDocument)', (w, id) => lib.readDocument(as(R.authz), R.authz, id)],
        ['GET ?id (getDocument)', (w, id) => call({ token: R.token, query: { id: String(id) } }).then(r => r.body)],
        ['an attachment\'s text (textForAttachment)', (w, id) => lib.textForAttachment(as(R.authz), R.authz, id)],
      ];
      for (const [label, read] of readers) {
        const F = await putFolder({ owner: A.id, name: 'Shared shelf', visibility: 'company', min_level: 'basic' });
        const P = await putFolder({ owner: A.id, name: 'Admin only', visibility: 'private' });
        const word = token();
        const S = await putDoc({ owner: A.id, visibility: 'company', min_level: 'basic', folder: P, title: 'Secret ' + word, body: 'the figure ' + word });
        const before = await lib.getDocument(as(R.authz), R.authz, S);
        const { out, holding } = await holdWhile(docsReadBy(R), () => read(word, S), async () => {
          ok(await post(A.token, { action: 'folder_update', id: F, minLevel: 'full' }));
          ok(await call({ method: 'PATCH', token: A.token, query: { id: String(S) }, body: { folderId: F } }));
        });
        const after = await lib.getDocument(as(R.authz), R.authz, S);
        const leaked = JSON.stringify(out == null ? null : out).includes(word);
        assert(`${label}: a folder narrowed and a secret moved into it between the tree read and the row read — the secret is not served (it was readable neither before nor after)`,
          holding && before === null && after === null && !leaked, `held ${holding}; served ${JSON.stringify(out).slice(0, 240)}`);
      }

      // An upload into the folder, started while it was open, finishing after it was narrowed.
      {
        const F = await putFolder({ owner: A.id, name: 'Shared shelf (uploads)', visibility: 'company', min_level: 'basic' });
        const word = token();
        const bytes = Buffer.from(`upload text ${word}\n`);
        const st0 = await post(A.token, { action: 'start', filename: `Bid ${word}.txt`, sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'company', minLevel: 'basic', folderId: F });
        await call({ method: 'PUT', token: A.token, query: { id: String(st0.body.id), part: '0' }, body: { data: bytes.toString('base64') } });
        let fin;
        const { out, holding } = await holdWhile(docsReadBy(R), () => call({ token: R.token }), async () => {
          ok(await post(A.token, { action: 'folder_update', id: F, minLevel: 'full' }));
          fin = ok(await post(A.token, { action: 'finish', id: st0.body.id }));
        });
        const after = await lib.getDocument(as(R.authz), R.authz, st0.body.id);
        assert('an upload into an open folder finishing after the folder was narrowed, between the tree read and the row read: the racing listing does not show it',
          holding && out.statusCode === 200 && fin.body.document.status === 'ready' && after === null && !JSON.stringify(out.body).includes(word),
          `held ${holding}; listed: ${JSON.stringify(((out.body && out.body.documents) || []).filter(d => JSON.stringify(d).includes(word))).slice(0, 240)}`);
      }

      // Folder names: a folder renamed after the folder above it was narrowed.
      {
        const P = await putFolder({ owner: A.id, name: 'Open shelf', visibility: 'company', min_level: 'basic' });
        const G = await putFolder({ parent: P, owner: A.id, name: 'Open sub-shelf', visibility: 'company', min_level: 'basic' });
        const word = token();
        const { out, holding } = await holdWhile(text => /^\s*SELECT f\.id, f\.company_code/.test(text) && /f\.id = ANY/.test(text), () => call({ token: R.token }), async () => {
          ok(await post(A.token, { action: 'folder_update', id: P, minLevel: 'full' }));
          ok(await post(A.token, { action: 'folder_update', id: G, name: 'Layoffs ' + word }));
        });
        const after = await call({ token: R.token });
        assert('a folder renamed after the folder above it was narrowed, between the tree read and the names read: the new name is not listed',
          holding && out.statusCode === 200 && !JSON.stringify(out.body).includes(word) && !out.body.folders.some(f => f.id === G || f.id === P)
            && !after.body.folders.some(f => f.id === G), `held ${holding}; ${JSON.stringify(out.body.folders).slice(0, 240)}`);
      }

      // Writes: between the manager's tree read and their row read, the
      // folder is made private and a document they could never read moved in.
      for (const method of ['PATCH', 'DELETE']) {
        const F = await putFolder({ owner: A.id, name: 'Turf shelf', visibility: 'division', division: 'turf', min_level: 'basic' });
        const P = await putFolder({ owner: A.id, name: 'Admin only', visibility: 'private' });
        const S = await putDoc({ owner: A.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: P, title: 'Never for the manager' });
        const before = await lib.getDocument(as(C.authz), C.authz, S);
        const { out: res, holding } = await holdWhile(docsReadBy(C),
          () => call({ method, token: C.token, query: { id: String(S) }, body: method === 'PATCH' ? { folderId: null } : {} }),
          async () => {
            ok(await post(A.token, { action: 'folder_update', id: F, visibility: 'private' }));
            ok(await call({ method: 'PATCH', token: A.token, query: { id: String(S) }, body: { folderId: F } }));
          });
        const [row] = await q('SELECT folder_id FROM mathis_library_docs WHERE id = $1', [S]);
        const l1 = await lib.getDocument(as(R.authz), R.authz, S);
        assert(`${method} by a turf manager of a document they never could read, moved into their folder after it was made private: "No such document.", and it stays put`,
          holding && before === null && res.statusCode === 404 && res.body.error === 'No such document.' && row && Number(row.folder_id) === F && l1 === null,
          `held ${holding}; ${show(res)}; now ${row ? 'in ' + row.folder_id : 'DELETED'}`);
      }

      // Writes: the folder a document sits in re-filed between the read and the write.
      for (const method of ['PATCH', 'DELETE']) {
        const F = await putFolder({ owner: A.id, name: 'Turf shelf 2', visibility: 'division', division: 'turf', min_level: 'basic' });
        const S = await putDoc({ owner: A.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, title: 'On the shelf' });
        const { out: res, holding } = await holdWhile(
          // DELETE: a finished file's write is the move to the trash (lane D0).
          text => (method === 'PATCH' ? /^\s*UPDATE mathis_library_docs d SET\s+title/
            : /^\s*(DELETE FROM mathis_library_docs|UPDATE mathis_library_docs d SET\s+deleted_at = NOW\(\))/).test(text),
          () => call({ method, token: C.token, query: { id: String(S) }, body: method === 'PATCH' ? { folderId: null } : {} }),
          async () => { ok(await post(A.token, { action: 'folder_update', id: F, minLevel: 'full' })); });
        const [row] = await q('SELECT folder_id, deleted_at FROM mathis_library_docs WHERE id = $1', [S]);
        assert(`${method} of a document whose folder was re-filed between the read and the write: 409, nothing written`,
          holding && res.statusCode === 409 && res.body.error === DOC_CHANGED && row && Number(row.folder_id) === F && row.deleted_at === null,
          `held ${holding}; ${show(res)}; now ${row ? 'in ' + row.folder_id : 'DELETED'}`);
      }

      // A folder moved out of its parent just after the parent was narrowed
      // and something hidden put inside it: nothing written.
      {
        const F = await putFolder({ owner: A.id, name: 'Turf shelf 3', visibility: 'division', division: 'turf', min_level: 'basic' });
        const G = await putFolder({ parent: F, owner: A.id, name: 'Turf sub-shelf', visibility: 'division', division: 'turf', min_level: 'basic' });
        const P = await putFolder({ owner: A.id, name: 'Admin only', visibility: 'private' });
        const S = await putDoc({ owner: A.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: P, title: 'Kept from level 1' });
        const { out: res, holding } = await holdWhile(text => /^\s*UPDATE mathis_library_folders f SET/.test(text),
          () => post(C.token, { action: 'folder_update', id: G, parentId: null }),
          async () => {
            ok(await post(A.token, { action: 'folder_update', id: F, visibility: 'private' }));
            ok(await call({ method: 'PATCH', token: A.token, query: { id: String(S) }, body: { folderId: G } }));
          });
        const [row] = await q('SELECT parent_id FROM mathis_library_folders WHERE id = $1', [G]);
        const l1 = await lib.getDocument(as(R.authz), R.authz, S);
        assert('a folder moved out of its parent just after the parent was made private and a document put inside it: 409, nothing written, the document still hidden',
          holding && res.statusCode === 409 && res.body.error === 'Somebody changed this just now. Reload and try again.' && Number(row.parent_id) === F && l1 === null,
          `held ${holding}; ${show(res)}; parent now ${row.parent_id}; level 1 ${l1 ? 'READS it' : 'cannot read it'}`);
      }

      // Two folder moves that cross at the same moment (G into H, H into G).
      // A share lock held on G makes the deadlock certain: the first move
      // pins H and waits on G; the second pins G beside the held lock and
      // waits on H; once the held lock goes, each waits on the other.
      {
        const Pp = await putFolder({ owner: C.id, name: 'Cross parent', visibility: 'division', division: 'turf', min_level: 'basic' });
        const G = await putFolder({ parent: Pp, owner: C.id, name: 'Cross G', visibility: 'division', division: 'turf', min_level: 'basic' });
        const Hh = await putFolder({ parent: Pp, owner: C.id, name: 'Cross H', visibility: 'division', division: 'turf', min_level: 'basic' });
        const raw = new Client({ connectionString: URL });
        await raw.connect();
        const waitingMoves = async () => (await q(`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND ltrim(query) LIKE 'UPDATE mathis_library_folders f SET%'`))[0].n;
        let results, bothWaited = false;
        try {
          await raw.query('BEGIN');
          await raw.query('SELECT id FROM mathis_library_folders WHERE id = $1 FOR SHARE', [G]);
          const one = post(C.token, { action: 'folder_update', id: G, parentId: Hh });
          for (let i = 0; i < 400 && (await waitingMoves()) < 1; i++) await sleep(10);
          const two = post(U.dual.token, { action: 'folder_update', id: Hh, parentId: G });
          for (let i = 0; i < 400 && (await waitingMoves()) < 2; i++) await sleep(10);
          bothWaited = (await waitingMoves()) === 2;
          await raw.query('ROLLBACK');                // Postgres gives one up after deadlock_timeout
          results = await Promise.all([one, two]);
        } finally { await raw.query('ROLLBACK').catch(() => {}); await raw.end().catch(() => {}); }
        const rows = await q('SELECT id, parent_id FROM mathis_library_folders WHERE id = ANY($1) ORDER BY id', [[G, Hh]]);
        const codes = results.map(r => r.statusCode).sort().join();
        const loser = results.find(r => r.statusCode !== 200);
        assert('two folder moves that cross at the same moment (a deadlock in Postgres): one 200, the other 409 "Somebody changed this just now", never 503; no loop',
          bothWaited && codes === '200,409' && loser.body.error === 'Somebody changed this just now. Reload and try again.'
            && !(rows[0].parent_id === String(Hh) && rows[1].parent_id === String(G)), `${results.map(show).join(' | ')} ${JSON.stringify(rows)}`);
      }
    });

    section('An uploader\'s own finished document, once a folder hides it');
    await part('own finished, hidden', async () => {
      const F = await putFolder({ owner: U.l3.id, name: 'Team shelf', visibility: 'division', division: 'turf', min_level: 'basic' });
      const bytes = Buffer.from('bob notes\n');
      let r = await post(U.l1.token, { action: 'start', title: 'Bob draft', filename: 'b.txt', note: 'my note', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'division', division: 'turf', minLevel: 'basic', folderId: F });
      const id = r.body.id;
      await call({ method: 'PUT', token: U.l1.token, query: { id: String(id), part: '0' }, body: { data: bytes.toString('base64') } });
      r = await post(U.l1.token, { action: 'finish', id });
      const again = await post(U.l1.token, { action: 'finish', id });
      const putAgain = await call({ method: 'PUT', token: U.l1.token, query: { id: String(id), part: '0' }, body: { data: bytes.toString('base64') } });
      assert('finished and still readable by its uploader: finish again gives the document, a part again 409 "already finished"',
        r.statusCode === 200 && again.statusCode === 200 && again.body.document.id === id && putAgain.statusCode === 409 && putAgain.body.error === 'This upload has already been finished.',
        `${show(again)} ${show(putAgain)}`);
      r = await post(U.l3.token, { action: 'folder_update', id: F, minLevel: 'full' });
      const missing = 987654321;
      const pairs = [
        ['GET ?id', call({ token: U.l1.token, query: { id: String(id) } }), call({ token: U.l1.token, query: { id: String(missing) } })],
        ['finish', post(U.l1.token, { action: 'finish', id }), post(U.l1.token, { action: 'finish', id: missing })],
        ['a part (PUT)', call({ method: 'PUT', token: U.l1.token, query: { id: String(id), part: '0' }, body: { data: bytes.toString('base64') } }),
          call({ method: 'PUT', token: U.l1.token, query: { id: String(missing), part: '0' }, body: { data: bytes.toString('base64') } })],
      ];
      for (const [what, hiddenP, missingP] of pairs) {
        const [h, m] = [await hiddenP, await missingP];
        assert(`its folder narrowed past its uploader: ${what} on it answers exactly as on an id that does not exist (${m.statusCode} "${m.body.error}")`,
          r.statusCode === 200 && h.statusCode === 404 && same(h, m) && !JSON.stringify(h.body).includes('Bob draft'), `${show(h)} vs ${show(m)}`);
      }
      // Unfinished, an upload stays its owner's whatever its folder.
      await q("UPDATE mathis_library_folders SET min_level = 'basic' WHERE id = $1", [F]);
      r = await post(U.l1.token, { action: 'start', title: 'Bob second', filename: 'c.txt', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'division', division: 'turf', minLevel: 'basic', folderId: F });
      const id2 = r.body.id;
      await q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [F]);
      const p2 = await call({ method: 'PUT', token: U.l1.token, query: { id: String(id2), part: '0' }, body: { data: bytes.toString('base64') } });
      const f2 = await post(U.l1.token, { action: 'finish', id: id2 });
      assert('…while an upload still unfinished when its folder narrows is still its uploader\'s to send and finish (shown at the top, its folder unnamed)',
        p2.statusCode === 200 && f2.statusCode === 200 && f2.body.document.id === id2 && f2.body.document.folderId === null, `${show(p2)} ${show(f2)}`);
    });

    section('Mathis: search, read and attachments obey the folders');
    await part('Mathis', async () => {
      const sdkPath = require.resolve('@anthropic-ai/sdk');
      const savedSdk = require.cache[sdkPath];
      const modelCalls = [];
      function FakeAnthropic() {
        this.messages = {
          create: b => {
            modelCalls.push(JSON.parse(JSON.stringify(b)));
            const ev = [{ type: 'message_start', message: {} }, { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }, { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }];
            let i = 0;
            return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(i < ev.length ? { value: ev[i++], done: false } : { done: true }) }) });
          },
        };
      }
      require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };
      process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
      let tools_, askApi;
      try {
        tools_ = require(root('api/lib/mathis-tools.js'));
        askApi = require(root('api/ai/mathis.js'));
      } finally {
        if (savedSdk) require.cache[sdkPath] = savedSdk; else delete require.cache[sdkPath];
      }
      const cOf = a => ({ sql: as(a), companyCode: a.companyCode, authz: a });
      // MT (turf full) holds a company-wide document and a company-wide folder holding another.
      const MT = await putFolder({ owner: U.l3.id, name: 'zqfoldername managers', visibility: 'division', division: 'turf', min_level: 'full' });
      const MT2 = await putFolder({ parent: MT, owner: U.l3.id, name: 'zqfoldername2 open', visibility: 'company', min_level: 'sales' });
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(2000)]);
      const hidden = [
        ['a document in a folder this login cannot read', await putDoc({ owner: U.l3.id, visibility: 'company', min_level: 'sales', folder: MT, title: 'zqtitleone', body: 'zqmtokone bonus schedule' }), 'zqmtokone', 'zqtitleone'],
        ['a document in a folder open to all, inside one this login cannot read', await putDoc({ owner: U.l3.id, visibility: 'company', min_level: 'sales', folder: MT2, title: 'zqtitletwo', body: 'zqmtoktwo wage sheet' }), 'zqmtoktwo', 'zqtitletwo'],
        ['a picture in such a folder', await putDoc({ owner: U.l3.id, visibility: 'company', min_level: 'sales', folder: MT2, title: 'zqtitlepic', filename: 'p.png', contentType: 'image/png', kind: 'image', bytes: png, body: 'zqmtokpic' }), 'zqmtokpic', 'zqtitlepic'],
      ];
      const t1 = U.l1.authz, t3 = U.l3.authz;
      // Each refusal to turf level 1 is checked with turf level 3, who reads
      // the folder, getting the same thing: so it is the folder that hides it.
      for (const [what, id, word, title] of hidden) {
        const s = await tools_.runTool(cOf(t1), 'search_library', { query: word });
        const sm = JSON.stringify(s) + JSON.stringify(s.digest ? tools_.libraryForModel(s.digest, 'c0de') : null);
        const ok = await tools_.runTool(cOf(t3), 'search_library', { query: word });
        const okm = JSON.stringify(ok) + JSON.stringify(ok.digest ? tools_.libraryForModel(ok.digest, 'c0de') : null);
        assert(`search_library never finds ${what}, nor names it or its folder (while turf level 3, who reads the folder, finds it, and no folder name reaches Mathis even then)`,
          s.digest && s.digest.results.length === 0 && !sm.includes(title) && !/zqfoldername/.test(sm) && !sm.includes(`"documentId":${id}`)
            && ok.digest && ok.digest.results.some(x => x.documentId === id) && !/zqfoldername/.test(okm), sm.slice(0, 200));
        const rd = await tools_.runTool(cOf(t1), 'read_library_document', { id });
        const rd3 = await tools_.runTool(cOf(t3), 'read_library_document', { id });
        assert('  read_library_document will not open it: answered as for an id that does not exist (turf level 3 opens it)',
          !rd.digest && /no library document with that id/.test(rd.error || '') && !JSON.stringify(rd).includes(title)
            && rd3.digest && !/zqfoldername/.test(JSON.stringify(rd3)), JSON.stringify(rd).slice(0, 200));
        const att = await refusal(tools_.loadAttachments(cOf(t1), t1, [id]));
        const att3 = await tools_.loadAttachments(cOf(t3), t3, [id]);
        const isPic = word === 'zqmtokpic';
        assert('  and it cannot be attached: the plain sentence, nothing named (turf level 3 attaches it' + (isPic ? ', the picture as its bytes)' : ')'),
          att instanceof tools_.AttachmentError && att.status === 404 && att.message === tools_.ATTACH_NOT_READABLE
            && att3.length === 1 && (!isPic || (att3[0].image && Buffer.from(att3[0].image.data, 'base64').equals(png))), st(att));
      }
      // The question endpoint: refused before the model is called.
      modelCalls.length = 0;
      EXPECT.company = CO;
      const res = mkRes();
      await quiet(() => askApi({ method: 'POST', headers: { authorization: `Bearer ${U.l1.token}` }, query: {}, body: { message: 'What does it say?', division: 'all', renders: ['query', 'library'], attachments: [hidden[1][1]] } }, res));
      assert('the question endpoint refuses an attachment a folder hides, in the sentence that names nothing, before the model is called',
        res.statusCode === 404 && res.body && res.body.error === tools_.ATTACH_NOT_READABLE && modelCalls.length === 0, `${res.statusCode} ${JSON.stringify(res.body)}`);
      // Narrowing a folder hides what is in it on the very next read — nobody reloads anything.
      const OPEN = await putFolder({ owner: U.coAdm.id, name: 'zqfoldername open shelf', visibility: 'company', min_level: 'sales' });
      const OD = await putDoc({ owner: U.coAdm.id, visibility: 'company', min_level: 'sales', folder: OPEN, title: 'Open doc', body: 'zqmtokopen yard rules' });
      let s = await tools_.runTool(cOf(t1), 'search_library', { query: 'zqmtokopen' });
      const before = s.digest && s.digest.results.some(x => x.documentId === OD);
      let r = await post(U.plat.token, { action: 'folder_update', id: OPEN, minLevel: 'full' });
      s = await tools_.runTool(cOf(t1), 'search_library', { query: 'zqmtokopen' });
      const rd = await tools_.runTool(cOf(t1), 'read_library_document', { id: OD });
      assert('a folder narrowed: the very next search and read by a login it now keeps out find nothing',
        before && r.statusCode === 200 && s.digest.results.length === 0 && Boolean(rd.error), `${before} ${show(r)} ${JSON.stringify(s.digest && s.digest.results)}`);
      r = await post(U.plat.token, { action: 'folder_update', id: OPEN, minLevel: 'sales' });
      s = await tools_.runTool(cOf(t1), 'search_library', { query: 'zqmtokopen' });
      assert('…widened again: found again, by its own filing', r.statusCode === 200 && s.digest.results.some(x => x.documentId === OD));
    });

    // A plan set goes into a folder exactly as a document does, and the sets
    // split from one upload stay in it: the folder decides who reads every
    // one of them, through every plan path (the list, the sheet list,
    // search), and a set moved out of it cannot be merged back.
    section('Plan sets in folders');
    await part('plan sets', async () => {
      const { makePlanFixtures } = require('./make-plan-fixtures');
      const fx = await makePlanFixtures();
      let ocrCalls = 0;
      const savedOcr = lib._deps.docOcr;
      lib._deps.docOcr = () => ({ ocrDocument: async () => { ocrCalls++; throw new Error('the scan reader must never be reached for a plan set'); } });
      const realInfo = console.info;
      console.info = () => {};
      try {
        const PB = lib.limits().partBytes;
        const files = fx.threeProject.map(f => fs.readFileSync(f));
        const PF = await putFolder({ owner: U.l3.id, name: 'zqplans turf drawings', visibility: 'division', division: 'turf', min_level: 'basic' });
        const PF2 = await putFolder({ owner: U.l3.id, name: 'zqplans elsewhere', visibility: 'division', division: 'turf', min_level: 'basic' });
        let r = await post(U.l3.token, { action: 'plan_start', visibility: 'division', division: 'turf', minLevel: 'basic', folderId: PF,
          sheets: files.map((b, i) => ({ seq: i + 1, name: path.basename(fx.threeProject[i]), sizeBytes: b.length, sha256: sha256(b) })) });
        assert('plan_start into a folder: 200, the set in that folder', r.statusCode === 200
          && Number((await q('SELECT folder_id FROM mathis_library_docs WHERE id = $1', [r.body.id]))[0].folder_id) === PF, show(r));
        const upId = r.body.id;
        for (const [i, b] of files.entries()) {
          for (let k = 0; k * PB < b.length; k++) {
            r = await call({ method: 'PUT', token: U.l3.token, query: { id: String(upId), sheet: String(i + 1), part: String(k) }, body: { data: b.subarray(k * PB, (k + 1) * PB).toString('base64') } });
            if (r.statusCode !== 200) break;
          }
        }
        r = await post(U.l3.token, { action: 'plan_finish', id: upId });
        const sets = (r.body && r.body.sets) || [];
        const ids = sets.map(x => x.id);
        const rows = await q('SELECT id, folder_id, status FROM mathis_library_docs WHERE id = ANY($1::bigint[]) ORDER BY id', [ids]);
        assert('finished, it is split into three sets, every one ready in the folder the upload went to',
          r.statusCode === 200 && r.body.split === true && sets.length === 3 && rows.length === 3 && rows.every(x => Number(x.folder_id) === PF && x.status === 'ready'), show(r));
        const sheetsOf = (u, id) => call({ method: 'GET', token: u.token, query: { id: String(id), sheets: '1' } });
        const missing = await sheetsOf(U.l1, 2147483000);
        const found = async a => (await lib.searchLibrary(as(a), a, 'grading drainage', { limit: 25 })).results.filter(x => ids.includes(x.documentId));
        let listed = (await call({ method: 'GET', token: U.l1.token })).body.documents.filter(d => ids.includes(d.id));
        let sh = await Promise.all(ids.map(id => sheetsOf(U.l1, id)));
        assert('turf level 1, who reads the folder: all three listed with folderId and plan meta (siblings each other), every sheet list 200, and search finds them',
          listed.length === 3 && listed.every(d => d.folderId === PF && d.plan && d.plan.splitSiblings.length === 2 && d.downloadable === false)
            && sh.every(x => x.statusCode === 200 && x.body.sheets.length > 0) && (await found(U.l1.authz)).length > 0, JSON.stringify(listed.map(d => [d.id, d.folderId, d.plan])));

        // The folder narrowed past turf level 1: every set in it goes from every plan path at once.
        r = await post(U.plat.token, { action: 'folder_update', id: PF, minLevel: 'full' });
        listed = (await call({ method: 'GET', token: U.l1.token })).body.documents.filter(d => ids.includes(d.id));
        sh = await Promise.all(ids.map(id => sheetsOf(U.l1, id)));
        const hidden = await found(U.l1.authz);
        assert('the folder narrowed: turf level 1 lists none of the three, each sheet list answers exactly as a missing id, search finds nothing',
          r.statusCode === 200 && listed.length === 0 && sh.every(x => same(x, missing) && x.statusCode === 404) && hidden.length === 0, JSON.stringify([show(r), sh.map(show), hidden.length]));
        const l3sees = (await call({ method: 'GET', token: U.l3.token })).body.documents.filter(d => ids.includes(d.id));
        assert('…while turf level 3, whom it still admits, keeps all three', l3sees.length === 3 && (await found(U.l3.authz)).length > 0);
        r = await call({ method: 'PATCH', token: U.l3.token, query: { id: String(ids[1]) }, body: { minLevel: 'basic', folderId: PF } });
        assert('…and a set in it cannot be re-filed wider than the folder (400, as for any document)', r.statusCode === 400, show(r));
        r = await post(U.plat.token, { action: 'folder_update', id: PF, minLevel: 'basic' });
        assert('widened again: turf level 1 reads them again', r.statusCode === 200 && (await sheetsOf(U.l1, ids[2])).statusCode === 200);

        // A set moved out of the folder: the sets cannot be merged back until it returns.
        r = await call({ method: 'PATCH', token: U.l3.token, query: { id: String(ids[1]) }, body: { folderId: PF2 } });
        const mv = r.statusCode;
        r = await post(U.l3.token, { action: 'plan_merge', id: ids[0] });
        assert('one set moved to another folder: Merge back is refused (409) in a sentence', mv === 200 && r.statusCode === 409 && /moved after the upload was split/.test(r.body.error), show(r));
        r = await call({ method: 'PATCH', token: U.l3.token, query: { id: String(ids[1]) }, body: { folderId: PF } });
        const back = r.statusCode;
        r = await post(U.l3.token, { action: 'plan_merge', id: ids[2] });
        const merged = r.body && r.body.document;
        const left = await q('SELECT id, folder_id FROM mathis_library_docs WHERE id = ANY($1::bigint[])', [ids]);
        assert('moved back: merged into one set, still in the folder, holding every sheet',
          back === 200 && r.statusCode === 200 && merged && merged.folderId === PF && merged.plan && merged.plan.sheetCount === files.length
            && left.length === 1 && Number(left[0].folder_id) === PF, show(r));

        // One of the sets now in a private folder this login cannot read
        // (another login's): it is left out of Merge back, untouched, and
        // the answer is the same as if it were gone — never a 403 that
        // gives away a set the login cannot see.
        const APF = await putFolder({ owner: U.coAdm.id, name: 'zqplans someone else', visibility: 'private' });
        r = await post(U.l3.token, { action: 'plan_start', visibility: 'division', division: 'turf', minLevel: 'basic', folderId: PF,
          sheets: files.map((b, i) => ({ seq: i + 1, name: path.basename(fx.threeProject[i]), sizeBytes: b.length, sha256: sha256(b) })) });
        const up2 = r.body.id;
        for (const [i, b] of files.entries()) {
          for (let k = 0; k * PB < b.length; k++) {
            r = await call({ method: 'PUT', token: U.l3.token, query: { id: String(up2), sheet: String(i + 1), part: String(k) }, body: { data: b.subarray(k * PB, (k + 1) * PB).toString('base64') } });
            if (r.statusCode !== 200) break;
          }
        }
        r = await post(U.l3.token, { action: 'plan_finish', id: up2 });
        const ids2 = ((r.body && r.body.sets) || []).map(x => x.id);
        const sheets2 = async id => (await q('SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE doc_id = $1', [id]))[0].n;
        const hiddenSheets = ids2.length === 3 ? await sheets2(ids2[1]) : -1;
        await q('UPDATE mathis_library_docs SET folder_id = $1 WHERE id = $2', [APF, ids2[1]]);
        const unseen = await sheetsOf(U.l3, ids2[1]);
        r = await post(U.l3.token, { action: 'plan_merge', id: ids2[0] });
        const merged2 = r.body && r.body.document;
        const kept = (await q('SELECT d.folder_id, p.split_from FROM mathis_library_docs d JOIN mathis_plan_sets p ON p.doc_id = d.id WHERE d.id = $1', [ids2[1] || 0]))[0];
        assert('a set moved into a private folder this login cannot read: Merge back merges the two it can (200, in the folder, titled from those two), the hidden one left as it was',
          ids2.length === 3 && same(unseen, missing) && r.statusCode === 200 && merged2 && merged2.folderId === PF && merged2.plan
            && /NORTH FIELD/.test(String(merged2.title)) && !/EAST TENNIS/.test(String(merged2.title))
            && merged2.plan.sheetCount === files.length - hiddenSheets && kept && Number(kept.folder_id) === APF && kept.split_from != null
            && (await sheets2(ids2[1])) === hiddenSheets, JSON.stringify([ids2, show(unseen), show(r), kept]));
        await q('DELETE FROM mathis_library_docs WHERE id = ANY($1::bigint[])', [ids2]);
        await q('DELETE FROM mathis_library_folders WHERE id = $1', [APF]);

        // Into a private folder: its owner's alone, whatever else asks.
        const PP = await putFolder({ owner: U.l3.id, name: 'zqplans mine', visibility: 'private' });
        const one = files[0];
        r = await post(U.l3.token, { action: 'plan_start', visibility: 'private', folderId: PP, sheets: [{ seq: 1, name: 'one.pdf', sizeBytes: one.length, sha256: sha256(one) }] });
        const pid = r.body.id;
        await call({ method: 'PUT', token: U.l3.token, query: { id: String(pid), sheet: '1', part: '0' }, body: { data: one.toString('base64') } });
        r = await post(U.l3.token, { action: 'plan_finish', id: pid });
        const others = await Promise.all([U.l1, U.coAdm, U.plat, U.dual].map(u => sheetsOf(u, pid)));
        assert('a plan set in its owner\'s private folder: nobody else reads its sheet list (404 as missing), its owner does',
          r.statusCode === 200 && others.every(x => same(x, missing)) && (await sheetsOf(U.l3, pid)).statusCode === 200, others.map(show).join(' | '));
        assert('…and the scan reader was never reached for any of it', ocrCalls === 0);
        await q('DELETE FROM mathis_library_docs WHERE id = ANY($1::bigint[])', [[...ids, pid]]);
        await q('DELETE FROM mathis_library_folders WHERE id = ANY($1::bigint[])', [[PF, PF2, PP]]);
      } finally {
        console.info = realInfo;
        lib._deps.docOcr = savedOcr;
        fx.cleanup();
      }
    });

    section('Clearing out a folder: a company admin, after a confirm');
    const realInfo = console.info;
    const logged = [];                          // the clear-out's log lines, kept off the test's own output
    console.info = (...a) => logged.push(a.join(' '));
    await part('clear out', async () => {
      const sleep = ms => new Promise(res => setTimeout(res, ms));
      const CLEAR_ADMIN_ONLY = 'Only a company admin can clear out a folder.';
      const CHANGED = 'This folder changed since you checked. Check again before clearing it out.';
      const GHOST = 987654321;
      const GONE = U.l1.id + 500000;            // somebody who has left: no users row at all
      const answers = [];                       // every answer below, for the leak checks at the end
      const keep = r => { answers.push(r); return r; };
      const check = (u, id) => post(u.token, { action: 'folder_clear_check', id }).then(keep);
      const clear = (u, id, files, folders, more) => post(u.token, { action: 'folder_clear', id, files, folders, ...(more || {}) }).then(keep);
      // A check's answer without its token, and whether the token is an opaque one.
      const TOKEN = /^[A-Za-z0-9_-]{60,400}$/;
      const counted = r => { const b = { ...(r.body || {}) }; delete b.token; return JSON.stringify(b); };
      const tokenOf = async (u, id) => String((await check(u, id)).body.token || '');
      // The library's own sealing, for forged tokens (a missing helper fails its own line, not the rest).
      const helpers = typeof lib._test.sealClear === 'function' && typeof lib._test.openClear === 'function';
      const seal = o => (helpers ? lib._test.sealClear(o) : 'no-sealClear');
      const digestOf = t => (helpers && lib._test.openClear(t) ? lib._test.openClear(t).h : 'no-openClear');
      // trashed: how many of the files are in the trash (lane D0), 0 unless said.
      const checkOk = (r, want) => r.statusCode === 200 && TOKEN.test(r.body.token) && counted(r) === JSON.stringify({ ...want, trashed: want.trashed || 0 })
        && JSON.stringify(Object.keys(r.body)) === JSON.stringify(['folder', 'files', 'folders', 'hidden', 'trashed', 'token']);
      const COS = [CO, CO2, CO3];

      // Everything of the three companies, as rows, so a clear-out can be
      // shown to touch exactly its subtree and nothing else.
      const world = async () => ({
        f: await q('SELECT id, company_code, parent_id, owner_id, name, visibility, division, min_level FROM mathis_library_folders WHERE company_code = ANY($1) ORDER BY id', [COS]),
        d: await q('SELECT id, company_code, folder_id, owner_id, title, status, visibility, division, min_level FROM mathis_library_docs WHERE company_code = ANY($1) ORDER BY id', [COS]),
        p: await q('SELECT doc_id, part_no, company_code, length(bytes) AS n FROM mathis_library_parts WHERE company_code = ANY($1) ORDER BY doc_id, part_no', [COS]),
        c: await q('SELECT doc_id, chunk_no, company_code, body FROM mathis_library_chunks WHERE company_code = ANY($1) ORDER BY doc_id, chunk_no', [COS]),
      });
      const without = (w, folderIds, docIds) => {
        const fs = new Set(folderIds.map(String)), ds = new Set(docIds.map(String));
        return JSON.stringify({ f: w.f.filter(r => !fs.has(String(r.id))), d: w.d.filter(r => !ds.has(String(r.id))),
          p: w.p.filter(r => !ds.has(String(r.doc_id))), c: w.c.filter(r => !ds.has(String(r.doc_id))) });
      };
      const sameWorld = (a, b) => JSON.stringify(a) === JSON.stringify(b);

      // The tree every case starts from (coAdm: company admin, paving level 1, best level basic):
      //   R  company, level 1            seen
      //   ├ D1 company, level 1          seen        (a part and a text chunk)
      //   ├ D2 private of someone gone   HIDDEN
      //   ├ D3 an unfinished upload of l2's (turf)   HIDDEN
      //   ├ S1 company, level 1          seen
      //   │ ├ D4 turf, level 1           HIDDEN (coAdm holds no turf; the platform admin reads it)
      //   │ └ S2 private of someone gone HIDDEN
      //   │   ├ D5 company, sales        HIDDEN (its own filing is open; its folder is not)
      //   │   └ S3 company, sales        HIDDEN (under S2)
      //   │     └ D6 company, level 1    HIDDEN      (a text chunk)
      //   └ S4 paving, level 1           seen
      const tree = async (tag, company = CO, owner = U.l3.id) => {
        const t = { tag };
        t.R  = await putFolder({ company, owner, name: `${tag} root`, visibility: 'company', min_level: 'basic' });
        t.S1 = await putFolder({ company, owner, parent: t.R, name: `${tag} shared`, visibility: 'company', min_level: 'basic' });
        t.S2 = await putFolder({ company, owner: GONE, ownerName: 'zqclrsecretowner', parent: t.S1, name: 'zqclrsecret folder', visibility: 'private' });
        t.S3 = await putFolder({ company, owner, parent: t.S2, name: 'zqclrsecret inner', visibility: 'company', min_level: 'sales' });
        t.S4 = await putFolder({ company, owner: company === CO ? U.pavAdm.id : owner, parent: t.R, name: `${tag} paving`, visibility: 'division', division: 'paving', min_level: 'basic' });
        t.D1 = await putDoc({ company, owner, folder: t.R, visibility: 'company', min_level: 'basic', title: `${tag} visible`, body: `${tag} visible text` });
        t.D2 = await putDoc({ company, owner: GONE, folder: t.R, visibility: 'private', title: 'zqclrsecret private' });
        t.D3 = await putDoc({ company, owner: company === CO ? U.l2.id : owner, folder: t.R, visibility: 'division', division: 'turf', min_level: 'basic', status: 'uploading', title: 'zqclrsecret upload' });
        t.D4 = await putDoc({ company, owner, folder: t.S1, visibility: 'division', division: 'turf', min_level: 'basic', title: 'zqclrsecret turf' });
        t.D5 = await putDoc({ company, owner, folder: t.S2, visibility: 'company', min_level: 'sales', title: 'zqclrsecret in private' });
        t.D6 = await putDoc({ company, owner, folder: t.S3, visibility: 'company', min_level: 'basic', title: 'zqclrsecret deep', body: 'zqclrsecret deep text' });
        t.folders = [t.R, t.S1, t.S2, t.S3, t.S4];
        t.docs = [t.D1, t.D2, t.D3, t.D4, t.D5, t.D6];
        return t;
      };
      // How much of a tree is still there: folders, documents, parts, text chunks.
      const alive = async t => {
        const [r] = await q(`SELECT (SELECT count(*)::int FROM mathis_library_folders WHERE id = ANY($1)) AS f,
          (SELECT count(*)::int FROM mathis_library_docs WHERE id = ANY($2)) AS d,
          (SELECT count(*)::int FROM mathis_library_parts WHERE doc_id = ANY($2)) AS p,
          (SELECT count(*)::int FROM mathis_library_chunks WHERE doc_id = ANY($2)) AS c`, [t.folders, t.docs]);
        return `${r.f}/${r.d}/${r.p}/${r.c}`;
      };
      const WHOLE = '5/6/6/2', NONE = '0/0/0/0';

      // ── Who may ──────────────────────────────────────────────────────────
      const A = await tree('Clear A');
      let r = await check(U.coAdm, A.R);
      assert('folder_clear_check: 200 { folder: { id, name }, files, folders, hidden, token } — everything under it, of any owner and state, how much of it this admin cannot see, and an opaque token',
        checkOk(r, { folder: { id: A.R, name: 'Clear A root' }, files: 6, folders: 4, hidden: 7 }), show(r));
      r = await check(U.plat, A.R);
      assert('…a platform admin is a company admin too, and sees more of it (the turf file): hidden 6',
        checkOk(r, { folder: { id: A.R, name: 'Clear A root' }, files: 6, folders: 4, hidden: 6 }), show(r));
      r = await check(U.coAdm, A.S1);
      assert('…a subfolder counts only what is under it',
        checkOk(r, { folder: { id: A.S1, name: 'Clear A shared' }, files: 3, folders: 2, hidden: 5 }), show(r));
      r = await check(U.coAdm, A.S4);
      assert('…an empty one: nothing under it', checkOk(r, { folder: { id: A.S4, name: 'Clear A paving' }, files: 0, folders: 0, hidden: 0 }), show(r));
      r = await post(U.coAdm.token, { action: 'folder_clear_check', id: String(A.R) });
      assert('…the id may come as text, as the page may send it', r.statusCode === 200 && r.body.files === 6, show(r));

      for (const k of ['l1', 'l3', 'dual', 'pavAdm', 'exAdm']) {
        const a = await check(U[k], A.R), b = await clear(U[k], A.R, 6, 4);
        assert(`${k} reads the folder but is no company admin: 403 "${CLEAR_ADMIN_ONLY}" for the check and the clear-out`,
          a.statusCode === 403 && a.body.error === CLEAR_ADMIN_ONLY && b.statusCode === 403 && b.body.error === CLEAR_ADMIN_ONLY, `${show(a)} ${show(b)}`);
      }
      // Unreadable, or not there: exactly the same answer.
      const HID = await putFolder({ owner: U.l3.id, ownerName: 'zqclrsecretowner', name: 'zqclrsecret hid', visibility: 'private' });
      const UNDER = await putFolder({ owner: U.l3.id, parent: HID, name: 'zqclrsecret under', visibility: 'company', min_level: 'sales' });
      await putDoc({ owner: U.l3.id, folder: UNDER, visibility: 'company', min_level: 'sales', title: 'zqclrsecret under doc' });
      const B2 = await tree('Clear other company', CO2, U.other.id);
      const ghostCheck = u => check(u, GHOST), ghostClear = u => clear(u, GHOST, 0, 0);
      const missingPairs = [
        ['sales (cannot read it, not an admin)', U.sales, A.R],
        ['a company admin, somebody else\'s private folder', U.coAdm, HID],
        ['a company admin, a folder open to all inside somebody else\'s private one', U.coAdm, UNDER],
        ['a platform admin, somebody else\'s private folder', U.plat, HID],
        ['another company\'s admin, this company\'s folder', U.other, A.R],
        ['this company\'s admin, another company\'s folder', U.coAdm, B2.R],
      ];
      for (const [who, u, id] of missingPairs) {
        const a = await check(u, id), b = await ghostCheck(u);
        const c = await clear(u, id, 0, 0), d = await ghostClear(u);
        assert(`${who}: the check and the clear-out answer exactly as for a folder that does not exist (404)`,
          a.statusCode === 404 && same(a, b) && a.body.error === 'No such folder.' && c.statusCode === 404 && same(c, d), `${show(a)} vs ${show(b)}; ${show(c)} vs ${show(d)}`);
      }
      r = await post(U.field.token, { action: 'folder_clear_check', id: A.R });
      assert('a field login has no library: 403, as for every library action', r.statusCode === 403 && r.body.error === lib.NO_LIBRARY, show(r));
      assert('…and after all those refusals nothing of either tree, or of the hidden folder, is gone',
        await alive(A) === WHOLE && await alive(B2) === WHOLE && (await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE id = ANY($1)', [[HID, UNDER]]))[0].n === 2);

      // ── What is sent ─────────────────────────────────────────────────────
      const bad = [
        [{ action: 'folder_clear', files: 6, folders: 4 }, 'id is required.'],
        [{ action: 'folder_clear_check' }, 'id is required.'],
        [{ action: 'folder_clear', id: A.R, folders: 4 }, 'files must be the count the check answered (a whole number).'],
        [{ action: 'folder_clear', id: A.R, files: 6 }, 'folders must be the count the check answered (a whole number).'],
        [{ action: 'folder_clear', id: A.R, files: -1, folders: 4 }, 'files must be the count the check answered (a whole number).'],
        [{ action: 'folder_clear', id: A.R, files: 6.5, folders: 4 }, 'files must be the count the check answered (a whole number).'],
        [{ action: 'folder_clear', id: A.R, files: 6, folders: 'four' }, 'folders must be the count the check answered (a whole number).'],
        [{ action: 'folder_clear', id: A.R, files: 6, folders: 4, hidden: 'x' }, 'hidden must be the count the check answered (a whole number).'],
      ];
      // The token: required, and only one this server sealed (after the who-may answers above).
      const tA = await tokenOf(U.coAdm, A.R);
      assert('the library seals and opens the token itself (sealClear, openClear), and opens its own', helpers && /^[0-9a-f]{64}$/.test(digestOf(tA)));
      const flip = t => t.slice(0, 40) + (t[40] === 'A' ? 'B' : 'A') + t.slice(41);
      const secretWas = process.env.JWT_SECRET;
      let otherServer;
      process.env.JWT_SECRET = 'some other server';
      try { otherServer = seal({ c: CO, u: U.coAdm.id, f: A.R, h: 'a'.repeat(64) }); } finally { process.env.JWT_SECRET = secretWas; }
      const NO_TOKEN = 'token must be the one the check answered.';
      for (const [token, what] of [[undefined, 'no token'], [null, 'a null token'], ['', 'an empty token'], [12345, 'a number'], [{ h: 'x' }, 'an object'],
        ['not a token', 'not base64url'], ['QUJD', 'too short to be one'], [flip(tA), 'a real token with one character changed'],
        [tA + 'AA', 'a real token with more on the end'], [otherServer, 'a token sealed under another server\'s secret'], ['A'.repeat(2000), 'far too long']]) {
        bad.push([{ action: 'folder_clear', id: A.R, files: 6, folders: 4, ...(token === undefined ? {} : { token }) }, NO_TOKEN, what]);
      }
      for (const [body, msg, what] of bad) {
        r = keep(await post(U.coAdm.token, body));
        assert(`${what || JSON.stringify(body)}: 400 "${msg}"`, r.statusCode === 400 && r.body.error === msg, show(r));
      }
      assert('…and after all those, nothing of the tree is gone', await alive(A) === WHOLE);
      for (const [files, folders, more, what] of [[7, 4, null, 'one file too many'], [5, 4, null, 'one file too few'], [6, 5, null, 'one folder too many'],
        [6, 3, null, 'one folder too few'], [0, 0, null, 'nothing'], [6, 4, { hidden: 6 }, 'the right counts but the wrong hidden']]) {
        r = await clear(U.coAdm, A.R, files, folders, { ...(more || {}), token: tA });
        assert(`counts that are not what is there (${what}): 409 "${CHANGED}", nothing deleted`, r.statusCode === 409 && r.body.error === CHANGED && await alive(A) === WHOLE, show(r));
      }
      // A token is this login's, for this folder, in this company, of exactly these rows.
      const tA2 = await tokenOf(U.coAdm, A.R);
      assert('two checks of a folder that has not changed: the same counts, never the same token (it tells the admin nothing more)',
        TOKEN.test(tA) && TOKEN.test(tA2) && tA !== tA2 && tA.length === tA2.length);
      const sealedAs = o => seal({ c: CO, u: U.coAdm.id, f: A.R, h: digestOf(tA), ...o });
      for (const [who, u, token] of [
        ['another company admin sending this admin\'s token', U.plat, tA],
        ['this admin sending the token of a folder inside it', U.coAdm, await tokenOf(U.coAdm, A.S1)],
        ['a token sealed for another company (same login, folder and rows)', U.coAdm, sealedAs({ c: CO2 })],
        ['a token sealed for another login', U.coAdm, sealedAs({ u: U.plat.id })],
        ['a token of other rows (same login, folder, company)', U.coAdm, sealedAs({ h: '0'.repeat(64) })],
      ]) {
        r = await clear(u, A.R, 6, 4, { token });
        assert(`${who}: 409 "${CHANGED}", nothing deleted`, r.statusCode === 409 && r.body.error === CHANGED && await alive(A) === WHOLE, show(r));
      }

      // ── Clearing out ─────────────────────────────────────────────────────
      const before = await world();
      const loggedBefore = logged.length;
      r = await clear(U.coAdm, A.R, '6', 4, { hidden: 7, token: tA });
      const infos = logged.slice(loggedBefore);
      const after = await world();
      assert('folder_clear with the counts the check answered: 200 { ok: true, id, files, folders }', r.statusCode === 200
        && JSON.stringify(r.body) === JSON.stringify({ ok: true, id: A.R, files: 6, folders: 4 }), show(r));
      assert('…the folder, every folder under it, every document in any of them, their parts and their text are gone — the hidden ones too',
        await alive(A) === NONE);
      assert('…and nothing else of any company changed: not its parent level, not the other company\'s tree of the same shape',
        without(before, A.folders, A.docs) === JSON.stringify(after) && before.d.length - after.d.length === 6 && before.f.length - after.f.length === 5
          && await alive(B2) === WHOLE);
      const line = infos.find(l => l.includes('[mathis-library]'));
      assert('…one log line says who cleared out what: company, user id, folder id and the counts',
        infos.length === 1 && Boolean(line) && line.includes(`company ${CO}`) && line.includes(`user ${U.coAdm.id}`) && line.includes(`folder ${A.R}`)
          && /6 file\(s\)/.test(line) && /4 subfolder\(s\)/.test(line) && /7 of those were hidden/.test(line), infos.join(' | '));
      assert('…and no name of anything in it, hidden or not, nor any owner', !/zqclr|Clear A|lf-|doc owner|folder owner/.test(line || ''), line);
      r = await check(U.coAdm, A.R);
      const l = await call({ token: U.coAdm.token });
      assert('…then it is no folder at all (404), and the listing has none of it', r.statusCode === 404 && r.body.error === 'No such folder.'
        && !l.body.folders.some(f => A.folders.includes(f.id)) && !l.body.documents.some(d => A.docs.includes(d.id)), show(r));
      r = await clear(U.coAdm, A.R, 6, 4, { token: tA2 });
      assert('…and clearing it out again is 404, not a second delete', r.statusCode === 404, show(r));

      // A subfolder: its parent and the rest of the parent stay.
      const C = await tree('Clear sub');
      const w0 = await world();
      r = await clear(U.plat, C.S1, 3, 2, { token: await tokenOf(U.plat, C.S1) });
      const w1 = await world();
      assert('a platform admin clears out a subfolder: only it and what is under it go; its parent and the parent\'s other contents stay',
        r.statusCode === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, id: C.S1, files: 3, folders: 2 })
          && without(w0, [C.S1, C.S2, C.S3], [C.D4, C.D5, C.D6]) === JSON.stringify(w1), show(r));

      // ── Between the check and the clear-out ──────────────────────────────
      // Each case: a fresh tree, the check, a change by somebody else, then
      // the clear-out with the counts the check answered.
      const between = async (what, change, { more, admin = U.coAdm } = {}) => {
        const t = await tree(`Between ${what}`);
        const c0 = await check(admin, t.R);
        const info = await change(t);
        const w = await world();
        const res = await clear(admin, t.R, c0.body.files, c0.body.folders, { token: c0.body.token, ...(typeof more === 'function' ? more(c0) : more) });
        const w2 = await world();
        return { t, c0, res, unchanged: sameWorld(w, w2), info, w, w2 };
      };
      const outside = async () => ({
        doc: await putDoc({ owner: U.l3.id, visibility: 'company', min_level: 'basic', title: 'Clear outsider doc', body: 'outsider text' }),
        folder: await putFolder({ owner: U.l3.id, name: 'Clear outsider folder', visibility: 'company', min_level: 'basic' }),
      });
      let o = await outside();
      let x = await between('doc moved in', t => call({ method: 'PATCH', token: U.l3.token, query: { id: String(o.doc) }, body: { folderId: t.S1 } }));
      assert('a document moved into it (by somebody who may): 409, nothing deleted — the moved document least of all',
        x.info.statusCode === 200 && x.res.statusCode === 409 && x.res.body.error === CHANGED && x.unchanged && await alive(x.t) === WHOLE, `${show(x.info)} ${show(x.res)}`);
      x = await between('upload', async t => {
        const bytes = Buffer.from('fresh upload into the paving folder');
        const s = await post(U.coAdm.token, { action: 'start', filename: 'fresh.txt', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'division', division: 'paving', minLevel: 'basic', folderId: t.S4 });
        await call({ method: 'PUT', token: U.coAdm.token, query: { id: String(s.body.id), part: '0' }, body: { data: bytes.toString('base64') } });
        return post(U.coAdm.token, { action: 'finish', id: s.body.id });
      });
      assert('a file uploaded and finished into it: 409, nothing deleted', x.info.statusCode === 200 && x.info.body.document.status === 'ready'
        && x.res.statusCode === 409 && x.res.body.error === CHANGED && x.unchanged && await alive(x.t) === WHOLE, `${show(x.info)} ${show(x.res)}`);
      x = await between('subfolder made', t => post(U.l3.token, { action: 'folder_create', name: 'Made meanwhile', parentId: t.S1, visibility: 'private' }));
      assert('a subfolder made in it: 409, nothing deleted', x.info.statusCode === 201 && x.res.statusCode === 409 && x.unchanged && await alive(x.t) === WHOLE, `${show(x.info)} ${show(x.res)}`);
      o = await outside();
      await putDoc({ owner: U.l3.id, folder: o.folder, visibility: 'company', min_level: 'basic', title: 'in the outsider folder' });
      x = await between('folder moved in', t => post(U.l3.token, { action: 'folder_update', id: o.folder, parentId: t.S1 }));
      assert('a folder (with a file in it) moved into it: 409, nothing deleted', x.info.statusCode === 200 && x.res.statusCode === 409 && x.unchanged && await alive(x.t) === WHOLE, `${show(x.info)} ${show(x.res)}`);
      x = await between('doc moved out', t => call({ method: 'PATCH', token: U.plat.token, query: { id: String(t.D1) }, body: { folderId: null } }));
      assert('a document moved out of it: 409, nothing deleted (the counts are the confirm)', x.info.statusCode === 200 && x.res.statusCode === 409 && x.unchanged, `${show(x.info)} ${show(x.res)}`);
      x = await between('doc deleted', t => q('DELETE FROM mathis_library_docs WHERE id = $1 RETURNING id', [t.D1]));
      assert('a document deleted for good from it (the trash purged meanwhile): 409, nothing more deleted', x.info.length === 1 && x.res.statusCode === 409 && x.unchanged, show(x.res));
      // Lane D0: a document moved to the trash is still one of the rows the
      // check counted (and its digest names), so the clear-out takes it too.
      x = await between('doc trashed', t => call({ method: 'DELETE', token: U.l3.token, query: { id: String(t.D1) } }));
      assert('a document moved to the trash from it meanwhile: still one of the files counted, so the clear-out goes through and takes it too',
        x.info.statusCode === 200 && x.info.body.trashed === true && x.res.statusCode === 200 && x.res.body.files === x.c0.body.files && await alive(x.t) === NONE,
        `${show(x.info)} ${show(x.res)}`);
      x = await between('narrowed out of reach', t => q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [t.R]));
      assert('the folder narrowed past the admin: 404 "No such folder.", nothing deleted', x.res.statusCode === 404 && x.res.body.error === 'No such folder.' && x.unchanged && await alive(x.t) === WHOLE, show(x.res));
      x = await between('subfolder narrowed, hidden sent', t => q("UPDATE mathis_library_folders SET visibility = 'private' WHERE id = $1", [t.S1]), { more: c0 => ({ hidden: c0.body.hidden }) });
      assert('a subfolder narrowed so that more of it is hidden, the check\'s hidden sent back: 409, nothing deleted',
        x.c0.body.hidden === 7 && x.res.statusCode === 409 && x.res.body.error === CHANGED && x.unchanged && await alive(x.t) === WHOLE, show(x.res));
      x = await between('hidden upload finished, hidden sent', t => q("UPDATE mathis_library_docs SET status = 'ready' WHERE id = $1", [t.D3]),
        { admin: U.plat, more: c0 => ({ hidden: c0.body.hidden }) });
      assert('somebody else\'s unfinished upload in it finished (so no longer hidden from a platform admin), hidden sent back: 409, nothing deleted',
        x.c0.body.hidden === 6 && x.res.statusCode === 409 && x.unchanged && await alive(x.t) === WHOLE, show(x.res));
      x = await between('subfolder narrowed, counts only', t => q("UPDATE mathis_library_folders SET visibility = 'private' WHERE id = $1", [t.S1]));
      assert('…the same narrowing with only the counts sent (the contract: files and folders are the confirm): cleared, exactly the subtree',
        x.res.statusCode === 200 && await alive(x.t) === NONE && without(x.w, x.t.folders, x.t.docs) === JSON.stringify(x.w2), show(x.res));

      // One item swapped for another: the counts, hidden too, are what the
      // check said, yet what would go is not what was confirmed.
      const swapped = async (what, change, more) => {
        let fresh = null, added = null;
        const y = await between(what, async t => {
          added = await change(t);
          fresh = await check(U.coAdm, t.R);
          return added;
        }, { more });
        const kept = (await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE id = ANY($1)', [added.docs || []]))[0].n
          + (await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE id = ANY($1)', [added.folders || []]))[0].n;
        return { ...y, fresh, kept, added };
      };
      const sameCounts = y => y.fresh.statusCode === 200 && counted(y.fresh) === counted(y.c0) && y.fresh.body.token !== y.c0.body.token;
      x = await swapped('hidden for hidden', async t => {
        // l2 drops their unfinished upload; l3 files a new private file into the folder, through the endpoint.
        const del = await call({ method: 'DELETE', token: U.l2.token, query: { id: String(t.D3) } });
        const bytes = Buffer.from('l3 private, filed after the confirm');
        const s0 = await post(U.l3.token, { action: 'start', filename: 'after-confirm.txt', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'private', folderId: t.R });
        await call({ method: 'PUT', token: U.l3.token, query: { id: String(s0.body.id), part: '0' }, body: { data: bytes.toString('base64') } });
        const fin = await post(U.l3.token, { action: 'finish', id: s0.body.id });
        if (del.statusCode !== 200 || s0.statusCode !== 201 || fin.statusCode !== 200) throw new Error(`swap setup: ${show(del)} ${show(s0)} ${show(fin)}`);
        return { docs: [Number(s0.body.id)] };
      }, c0 => ({ hidden: c0.body.hidden }));
      assert('a hidden file swapped for another hidden one (an unfinished upload dropped, somebody\'s new private file filed in): a fresh check says exactly what the first did, yet the clear with the first check is 409, nothing deleted, the new file kept',
        sameCounts(x) && x.res.statusCode === 409 && x.res.body.error === CHANGED && x.unchanged && x.kept === 1, `${show(x.c0)} | ${show(x.fresh)} | ${show(x.res)}`);
      x = await swapped('seen for hidden', async t => {
        await q('DELETE FROM mathis_library_docs WHERE id = $1', [t.D1]);
        return { docs: [await putDoc({ owner: U.l3.id, folder: t.R, visibility: 'private', title: 'zqclrsecret swapped in' })] };
      });
      assert('a file the admin sees swapped for one they cannot (only the counts sent, as the contract allows): 409, nothing deleted, the new file kept',
        x.fresh.body.files === x.c0.body.files && x.fresh.body.folders === x.c0.body.folders && x.res.statusCode === 409 && x.unchanged && x.kept === 1,
        `${show(x.c0)} | ${show(x.fresh)} | ${show(x.res)}`);
      x = await swapped('folder for folder', async t => {
        await q('DELETE FROM mathis_library_folders WHERE id = $1', [t.S4]);
        return { folders: [await putFolder({ owner: U.l3.id, parent: t.R, name: 'zqclrsecret swapped folder', visibility: 'private' })] };
      });
      assert('an empty subfolder swapped for somebody\'s private one: 409, nothing deleted, the new folder kept',
        x.fresh.body.files === x.c0.body.files && x.fresh.body.folders === x.c0.body.folders && x.res.statusCode === 409 && x.unchanged && x.kept === 1,
        `${show(x.c0)} | ${show(x.fresh)} | ${show(x.res)}`);
      x = await swapped('moved within', async t => {
        await q('UPDATE mathis_library_docs SET folder_id = $1 WHERE id = $2', [t.S1, t.D1]);
        return {};
      }, c0 => ({ hidden: c0.body.hidden }));
      assert('…but a file moved from one folder to another inside it is the same rows: cleared (200), exactly the subtree',
        sameCounts(x) && x.res.statusCode === 200 && await alive(x.t) === NONE && without(x.w, x.t.folders, x.t.docs) === JSON.stringify(x.w2), show(x.res));

      // ── Within the clear-out's own request ───────────────────────────────
      // Held just before its delete statement, while somebody else changes the tree.
      const isDelete = text => /DELETE FROM mathis_library_docs d/.test(text) && /gone_folders/.test(text);
      const heldBefore = async (what, change) => {
        const t = await tree(`Held ${what}`);
        const c0 = await check(U.coAdm, t.R);
        let fired = false;
        HOOK.before = async text => { if (!fired && isDelete(text)) { fired = true; await change(t); } };
        let res;
        try { res = await clear(U.coAdm, t.R, c0.body.files, c0.body.folders, { token: c0.body.token, hidden: c0.body.hidden }); } finally { HOOK.before = null; }
        return { t, res, fired };
      };
      o = await outside();
      x = await heldBefore('doc in', t => q('UPDATE mathis_library_docs SET folder_id = $1 WHERE id = $2', [t.S3, o.doc]));
      assert('a document moved in between the clear-out\'s count and its delete: 409, nothing deleted, the document where it was put',
        x.fired && x.res.statusCode === 409 && await alive(x.t) === WHOLE && (await q('SELECT folder_id FROM mathis_library_docs WHERE id = $1', [o.doc]))[0].folder_id === String(x.t.S3), show(x.res));
      x = await heldBefore('narrowed', t => q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [t.R]));
      assert('the folder re-filed between the clear-out\'s count and its delete (its chain is pinned): 409, nothing deleted', x.fired && x.res.statusCode === 409 && await alive(x.t) === WHOLE, show(x.res));
      const P = await putFolder({ owner: U.l3.id, name: 'Clear parent', visibility: 'company', min_level: 'basic' });
      x = await heldBefore('parent', async t => {
        await q('UPDATE mathis_library_folders SET parent_id = $1 WHERE id = $2', [P, t.R]);
      });
      assert('the folder moved between the clear-out\'s count and its delete: 409, nothing deleted', x.fired && x.res.statusCode === 409 && await alive(x.t) === WHOLE, show(x.res));
      x = await heldBefore('sub out', t => q('UPDATE mathis_library_folders SET parent_id = NULL WHERE id = $1', [t.S1]));
      assert('a subfolder moved out between the clear-out\'s count and its delete: 409, nothing deleted', x.fired && x.res.statusCode === 409 && await alive(x.t) === WHOLE, show(x.res));
      let swapIn = null;
      x = await heldBefore('swap', async t => {
        await q('DELETE FROM mathis_library_docs WHERE id = $1', [t.D3]);
        swapIn = await putDoc({ owner: U.l3.id, folder: t.R, visibility: 'private', title: 'zqclrsecret swapped in meanwhile' });
      });
      assert('a hidden file swapped for another between the clear-out\'s count and its delete (the counts unchanged): its own statement sees the swap — 409, nothing deleted, the new file kept',
        x.fired && x.res.statusCode === 409 && x.res.body.error === CHANGED && await alive(x.t) === '5/5/5/2'
          && (await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE id = $1', [swapIn]))[0].n === 1, show(x.res));

      // Narrowed past the admin between the request's tree read and its count:
      // the count reads the folder's chain itself, so it never counts a folder
      // the admin can no longer read.
      for (const action of ['folder_clear_check', 'folder_clear']) {
        const t = await tree(`Narrowed before the count ${action}`);
        const token = action === 'folder_clear' ? await tokenOf(U.coAdm, t.R) : undefined;
        let fired = false;
        HOOK.before = async text => {
          if (!fired && /'root' AS kind/.test(text)) { fired = true; await q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [t.R]); }
        };
        try { r = keep(await post(U.coAdm.token, { action, id: t.R, files: 6, folders: 4, token })); } finally { HOOK.before = null; }
        assert(`${action}: the folder narrowed past the admin between the request's tree read and its count: 404 "No such folder.", no counts, nothing deleted`,
          fired && r.statusCode === 404 && JSON.stringify(r.body) === JSON.stringify({ error: 'No such folder.' }) && await alive(t) === WHOLE, show(r));
      }

      // Truly at once: somebody else's change holds its row locks while the
      // delete statement runs, and lands after that statement's snapshot.
      const atOnce = async (what, change) => {
        const t = await tree(`At once ${what}`);
        const c0 = await check(U.coAdm, t.R);
        const raw = new Client({ connectionString: URL });
        await raw.connect();
        try {
          await raw.query('BEGIN');
          await change(raw, t);
          let sent = false, settled = false;
          HOOK.before = async text => { if (isDelete(text)) sent = true; };
          const p = clear(U.coAdm, t.R, c0.body.files, c0.body.folders, { token: c0.body.token });
          p.then(() => { settled = true; }, () => { settled = true; });
          for (let i = 0; i < 400 && !sent; i++) await sleep(5);
          await sleep(350);
          const waited = sent && !settled;
          await raw.query('COMMIT');
          const res = await p;
          HOOK.before = null;
          return { t, res, waited };
        } finally { HOOK.before = null; await raw.query('ROLLBACK').catch(() => {}); await raw.end().catch(() => {}); }
      };
      o = await outside();
      x = await atOnce('doc in', (raw, t) => raw.query('UPDATE mathis_library_docs SET folder_id = $1 WHERE id = $2', [t.S1, o.doc]));
      assert('a document moved in at the same moment: the delete waits on it, then the foreign key refuses — 409, nothing deleted, the document kept in the folder',
        x.waited && x.res.statusCode === 409 && x.res.body.error === CHANGED && await alive(x.t) === WHOLE
          && (await q('SELECT folder_id FROM mathis_library_docs WHERE id = $1', [o.doc]))[0].folder_id === String(x.t.S1), show(x.res));
      x = await atOnce('upload in', (raw, t) => raw.query(`INSERT INTO mathis_library_docs (company_code, owner_id, visibility, division, min_level, title, filename, size_bytes, part_count, folder_id)
        VALUES ($1, $2, 'division', 'paving', 'basic', 'Clear racing upload', 'r.txt', 1, 1, $3)`, [CO, U.pavAdm.id, t.S4]));
      assert('an upload started into it at the same moment: 409, nothing deleted, the upload kept',
        x.waited && x.res.statusCode === 409 && await alive(x.t) === WHOLE
          && (await q("SELECT count(*)::int AS n FROM mathis_library_docs WHERE folder_id = $1 AND title = 'Clear racing upload'", [x.t.S4]))[0].n === 1, show(x.res));
      x = await atOnce('sub made', (raw, t) => raw.query(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, name, visibility) VALUES ($1, $2, $3, 'Clear racing sub', 'private')`, [CO, t.S3, U.l3.id]));
      assert('a subfolder made in it at the same moment: 409, nothing deleted, the subfolder kept', x.waited && x.res.statusCode === 409 && await alive(x.t) === WHOLE
        && (await q("SELECT count(*)::int AS n FROM mathis_library_folders WHERE parent_id = $1 AND name = 'Clear racing sub'", [x.t.S3]))[0].n === 1, show(x.res));
      o = await outside();
      x = await atOnce('folder in', (raw, t) => raw.query('UPDATE mathis_library_folders SET parent_id = $1 WHERE id = $2', [t.S2, o.folder]));
      assert('a folder moved in at the same moment: 409, nothing deleted, the folder kept where it was put', x.waited && x.res.statusCode === 409 && await alive(x.t) === WHOLE
        && (await q('SELECT parent_id FROM mathis_library_folders WHERE id = $1', [o.folder]))[0].parent_id === String(x.t.S2), show(x.res));
      x = await atOnce('sub out', (raw, t) => raw.query('UPDATE mathis_library_folders SET parent_id = NULL WHERE id = $1', [t.S1]));
      assert('a subfolder moved OUT at the same moment (the delete already counted it): 409, and neither it nor anything under it — now outside — is deleted, nor the rest',
        x.waited && x.res.statusCode === 409 && x.res.body.error === CHANGED && await alive(x.t) === WHOLE
          && (await q('SELECT parent_id FROM mathis_library_folders WHERE id = $1', [x.t.S1]))[0].parent_id === null, show(x.res));
      x = await atOnce('doc out', (raw, t) => raw.query('UPDATE mathis_library_docs SET folder_id = NULL WHERE id = $1', [t.D6]));
      assert('a document moved OUT at the same moment: 409, it is not deleted at its new place, nor anything else', x.waited && x.res.statusCode === 409 && await alive(x.t) === WHOLE
        && (await q('SELECT folder_id FROM mathis_library_docs WHERE id = $1', [x.t.D6]))[0].folder_id === null, show(x.res));
      o = await outside();
      x = await atOnce('doc across', (raw, t) => raw.query('UPDATE mathis_library_docs SET folder_id = $1 WHERE id = $2', [o.folder, t.D4]));
      assert('…or moved to a folder outside it: the same, 409 and nothing deleted', x.waited && x.res.statusCode === 409 && await alive(x.t) === WHOLE, show(x.res));
      x = await atOnce('upload done', (raw, t) => raw.query("UPDATE mathis_library_docs SET status = 'ready' WHERE id = $1", [t.D3]));
      assert('an upload already in it (and counted) finishing at the same moment: it was counted, so it goes with the rest (200)',
        x.waited && x.res.statusCode === 200 && await alive(x.t) === NONE, show(x.res));

      // Two admins at once, one clearing out the folder and the other a folder
      // inside it: both held just before their delete statements, then let go
      // together. Exactly one wins; the other deletes nothing.
      for (let round = 0; round < 3; round++) {
        const t = await tree(`Two at once ${round}`);
        const cR = await check(U.coAdm, t.R), cS = await check(U.plat, t.S1);
        const w = await world();
        let arrived = 0, release;
        const gate = new Promise(res => { release = res; });
        HOOK.before = async text => { if (isDelete(text)) { if (++arrived === 2) release(); await gate; } };
        const clearS = () => clear(U.plat, t.S1, cS.body.files, cS.body.folders, { token: cS.body.token });
        const clearR = () => clear(U.coAdm, t.R, cR.body.files, cR.body.folders, { token: cR.body.token });
        const order = round % 2 ? [clearS, clearR] : [clearR, clearS];
        const timer = setTimeout(() => release(), 3000);
        let both;
        try { both = await Promise.all(order.map(f => f())); } finally { clearTimeout(timer); HOOK.before = null; }
        const [rR, rS] = round % 2 ? [both[1], both[0]] : both;
        const w2 = await world();
        const okR = rR.statusCode === 200, okS = rS.statusCode === 200;
        const wantWorld = okR ? without(w, t.folders, t.docs) : without(w, [t.S1, t.S2, t.S3], [t.D4, t.D5, t.D6]);
        assert(`two clear-outs at once, a folder and a folder inside it (round ${round + 1}): exactly one goes through, the other is 409 and deletes nothing — never part of either`,
          arrived === 2 && okR !== okS && [rR, rS].every(x => x.statusCode === 200 || (x.statusCode === 409 && x.body.error === CHANGED)) && wantWorld === JSON.stringify(w2),
          `${show(rR)} | ${show(rS)} | arrived ${arrived}`);
      }

      // Another company's rows linked into the tree by hand (the library never
      // makes such a link): they are not this company's, so they are never
      // deleted — and the folder they hang from cannot be, so nothing is.
      const X = await tree('Cross-company link');
      const cx = await check(U.coAdm, X.R);
      const strayF = await putFolder({ company: CO2, owner: U.other.id, parent: X.S1, name: 'zqclrsecret stray folder', visibility: 'company', min_level: 'sales' });
      const strayD = await putDoc({ company: CO2, owner: U.other.id, folder: X.S3, visibility: 'company', min_level: 'sales', title: 'zqclrsecret stray doc' });
      const wx = await world();
      r = await clear(U.coAdm, X.R, cx.body.files, cx.body.folders, { token: cx.body.token });
      const wx2 = await world();
      assert('another company\'s folder and document linked into it by hand: not counted, never deleted — and so nothing is (409)',
        cx.body.files === 6 && cx.body.folders === 4 && r.statusCode === 409 && sameWorld(wx, wx2) && await alive(X) === WHOLE
          && wx2.f.some(f => String(f.id) === String(strayF)) && wx2.d.some(d => String(d.id) === String(strayD)), show(r));
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [strayD]);
      await q('DELETE FROM mathis_library_folders WHERE id = $1', [strayF]);

      // ── Random trees: the counts against the oracle, then exactly those rows go ──
      const ADMINS = ['coAdm', 'plat'];
      const owners = [U.l1.id, U.l2.id, U.l3.id, U.coAdm.id, U.plat.id, U.pavAdm.id, GONE];
      const statuses = ['ready', 'ready', 'ready', 'uploading', 'processing', 'no_text', 'failed'];
      let randomChecks = 0;
      for (let round = 0; round < 3; round++) {
        const root = await putFolder({ owner: U.l3.id, name: `Clear random ${round}`, visibility: 'company', min_level: pick(['sales', 'basic']) });
        const ids = [root], depthOf2 = new Map([[root, 0]]);
        for (let i = 0; i < 30; i++) {
          const parent = pick(ids.filter(id => depthOf2.get(id) < 6));
          const id = await putFolder({ owner: pick(owners), parent, name: 'zqclrsecret random', ...pick(FILINGS) });
          ids.push(id); depthOf2.set(id, depthOf2.get(parent) + 1);
        }
        const docIds = [];
        for (let i = 0; i < 60; i++) {
          docIds.push(await putDoc({ owner: pick(owners), folder: pick(ids), status: pick(statuses), title: 'zqclrsecret random doc', ...pick(FILINGS) }));
        }
        const all = new Map((await q('SELECT id, parent_id, owner_id, visibility, division, min_level, company_code FROM mathis_library_folders WHERE company_code = $1', [CO]))
          .map(f => [Number(f.id), { ...f, id: Number(f.id), parent_id: f.parent_id == null ? null : Number(f.parent_id) }]));
        const docs = (await q('SELECT id, folder_id, owner_id, status, visibility, division, min_level, company_code FROM mathis_library_docs WHERE id = ANY($1)', [docIds]))
          .map(d => ({ ...d, folder_id: Number(d.folder_id) }));
        for (const k of ADMINS) {
          const a = U[k].authz;
          const want = { files: docs.length, folders: ids.length - 1,
            hidden: ids.slice(1).filter(id => !oracleFolder(a, id, all)).length + docs.filter(d => !oracleDoc(a, d, all)).length };
          r = await check(U[k], root);
          randomChecks++;
          assert(`random tree ${round + 1} (31 folders up to 7 deep, 60 files of every filing and state), ${k}: the counts are the oracle's (${want.files} files, ${want.folders} folders, ${want.hidden} hidden)`,
            r.statusCode === 200 && r.body.files === want.files && r.body.folders === want.folders && r.body.hidden === want.hidden, `${show(r)} want ${JSON.stringify(want)}`);
        }
        const k = ADMINS[round % 2];
        const c0 = await check(U[k], root);
        const wb = await world();
        r = await clear(U[k], root, c0.body.files, c0.body.folders, { hidden: c0.body.hidden, token: c0.body.token });
        const wa = await world();
        assert(`…cleared out by ${k}: exactly those ${ids.length} folders and ${docIds.length} files go, with their parts, and nothing else`,
          r.statusCode === 200 && without(wb, ids, docIds) === JSON.stringify(wa), show(r));
      }

      // ── What the answers carry ───────────────────────────────────────────
      const KNOWN = new Set([CLEAR_ADMIN_ONLY, CHANGED, 'No such folder.', lib.NO_LIBRARY, 'id is required.', ...bad.map(b => b[1])]);
      const tokens = answers.filter(a => a.statusCode === 200 && 'hidden' in (a.body || {})).map(a => a.body.token);
      const shapes = answers.filter(a => {
        const b = a.body || {};
        if (a.statusCode === 200 && 'hidden' in b) {
          return JSON.stringify(Object.keys(b)) === JSON.stringify(['folder', 'files', 'folders', 'hidden', 'trashed', 'token']) && JSON.stringify(Object.keys(b.folder)) === JSON.stringify(['id', 'name'])
            && TOKEN.test(b.token);
        }
        if (a.statusCode === 200) return JSON.stringify(Object.keys(b)) === JSON.stringify(['ok', 'id', 'files', 'folders']);
        return JSON.stringify(Object.keys(b)) === JSON.stringify(['error']) && KNOWN.has(b.error);
      });
      assert(`every one of the ${answers.length} clear-out answers carries only the contract's fields — counts, the folder's own id and name, or a known refusal — and so no id, owner or name of anything hidden`,
        answers.length > 60 && shapes.length === answers.length && !answers.some(a => /zqclrsecret/.test(JSON.stringify(a.body))) && randomChecks === 6,
        answers.filter(a => !shapes.includes(a)).slice(0, 3).map(show).join(' | '));
      assert(`…and each of the ${tokens.length} checks' tokens is its own: none ever repeats`, tokens.length > 20 && new Set(tokens).size === tokens.length);
      assert(`each of the ${logged.length} clear-outs that went through logged one line, and none named anything hidden`,
        logged.length === 12 && logged.every(l => /^\[mathis-library\] company LFA: user \d+ cleared out folder \d+, deleting \d+ file\(s\) and \d+ subfolder\(s\) under it; \d+ of those were hidden from them\.$/.test(l)),
        logged.join(' | '));
    });
    console.info = realInfo;

    section('Fail closed, against the real tables');
    await part('fail closed (db)', async () => {
      const a = U.plat.authz;
      const s0 = lib.libraryScope(a);
      const top = await putDoc({ owner: U.plat.id, visibility: 'company', min_level: 'sales', title: 'top' });
      const inF = await putDoc({ owner: U.plat.id, visibility: 'company', min_level: 'sales', folder: T.company, title: 'in a folder' });
      const ids = new Set((await lib._test.run(as(a), lib._test.F`SELECT d.id FROM mathis_library_docs d WHERE ${lib.readableFilter(s0)}`)).map(r => Number(r.id)));
      const [{ n: foldered }] = await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1 AND folder_id IS NOT NULL', [CO]);
      const sF = await lib.withFolders(as(a), s0);
      const idsF = new Set((await lib._test.run(as(a), lib._test.F`SELECT d.id FROM mathis_library_docs d WHERE ${lib.readableFilter(sF)}`)).map(r => Number(r.id)));
      assert(`the SQL filter of a scope with no folders loaded passes none of the ${foldered} documents in folders, a platform admin's own included`,
        foldered > 5 && ids.has(top) && !ids.has(inF) && idsF.has(inF)
          && (await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE id = ANY($1) AND folder_id IS NOT NULL', [[...ids]]))[0].n === 0);
    });

    section('Limits on the number of folders');
    await part('folder limits', async () => {
      const a = U.c3.authz;
      await q(`INSERT INTO mathis_library_folders (company_code, owner_id, name, visibility, division, min_level)
        SELECT $1, $2, 'bulk ' || g, 'company', NULL, 'sales' FROM generate_series(1, $3) g`, [CO3, U.c3.id, lib.FOLDER_MAX - 1]);
      let r = await post(U.c3.token, { action: 'folder_create', name: 'the last one', visibility: 'private' });
      assert(`folder ${lib.FOLDER_MAX} is made`, r.statusCode === 201, show(r));
      r = await post(U.c3.token, { action: 'folder_create', name: 'one too many', visibility: 'private' });
      assert(`folder ${lib.FOLDER_MAX + 1} is refused (409), without a count`, r.statusCode === 409 && r.body.error === 'The library can\'t hold any more folders. Delete folders nobody needs any more first.' && !/\d/.test(r.body.error), show(r));
      await q(`INSERT INTO mathis_library_folders (company_code, owner_id, name, visibility, division, min_level)
        SELECT $1, $2, 'overflow ' || g, 'private', NULL, 'basic' FROM generate_series(1, $3) g`, [CO3, U.c3.id, lib.FOLDER_LOAD_MAX - lib.FOLDER_MAX + 1]);
      r = await call({ token: U.c3.token });
      const e = await refusal(lib.searchLibrary(as(a), a, 'anything'));
      assert(`past ${lib.FOLDER_LOAD_MAX} folders the library refuses (503) rather than read part of the tree`, r.statusCode === 503 && e && e.status === 503
        && r.body.error === 'The library has more folders than it can read at once, so it cannot be shown just now.', show(r));
      // Makes landing at the same moment can each pass the count together, so
      // the limit can be overshot; deleting must still work past it.
      const [{ id: spare }] = await q("SELECT id FROM mathis_library_folders WHERE company_code = $1 AND name LIKE 'overflow %' ORDER BY id DESC LIMIT 1", [CO3]);
      r = await post(U.c3.token, { action: 'folder_delete', id: Number(spare) });
      const [{ n: gone }] = await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE id = $1', [spare]);
      assert(`…but deleting an empty folder still works there, so a library pushed past ${lib.FOLDER_LOAD_MAX} can always get back under it`,
        r.statusCode === 200 && r.body.ok === true && gone === 0, show(r));
      // (c3's turf role stands in for its users.role, as everywhere: c3 is no company admin.)
      const c3adm = await mkUser('c3adm', CO3, { division_roles: { paving: 'level1' }, role: 'admin' });
      const [{ id: spare2 }] = await q("INSERT INTO mathis_library_folders (company_code, owner_id, name, visibility, min_level) VALUES ($1, $2, 'overflow to clear', 'company', 'sales') RETURNING id", [CO3, U.c3.id]);
      await putDoc({ company: CO3, owner: U.c3.id + 100000, folder: Number(spare2), visibility: 'private', title: 'zqclrsecret overflow' });
      const ck = await post(c3adm.token, { action: 'folder_clear_check', id: Number(spare2) });
      const infoWas = console.info;
      console.info = () => {};
      const cl = await post(c3adm.token, { action: 'folder_clear', id: Number(spare2), files: ck.body.files, folders: ck.body.folders, token: ck.body.token }).finally(() => { console.info = infoWas; });
      const [{ n: gone2 }] = await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE id = $1', [spare2]);
      assert(`…and so does clearing one out (it reads the whole tree too): a company admin's check and clear-out work past ${lib.FOLDER_LOAD_MAX} folders`,
        ck.statusCode === 200 && JSON.stringify({ ...ck.body, token: undefined }) === JSON.stringify({ folder: { id: Number(spare2), name: 'overflow to clear' }, files: 1, folders: 0, hidden: 1, trashed: 0 })
          && typeof ck.body.token === 'string'
          && cl.statusCode === 200 && cl.body.ok === true && gone2 === 0, `${show(ck)} ${show(cl)}`);
      await q('DELETE FROM mathis_library_docs WHERE folder_id = $1', [spare2]);   // left only if that failed
      assert('…and the margin between the cap on making folders and the limit on reading them is wide (makes landing together overshoot the cap only by how many are in flight)',
        lib.FOLDER_LOAD_MAX - lib.FOLDER_MAX >= 10000, `${lib.FOLDER_MAX} / ${lib.FOLDER_LOAD_MAX}`);
      await q("DELETE FROM mathis_library_folders WHERE company_code = $1 AND name LIKE 'overflow %'", [CO3]);
      r = await call({ token: U.c3.token });
      assert('…and reads again once it is back within it', r.statusCode === 200 && r.body.folders.length === lib.FOLDER_MAX, `${r.statusCode} ${r.body && r.body.folders && r.body.folders.length}`);
    });

    section('The listing stops at its newest documents, and says so');
    await part('listing cap', async () => {
      // Company B is empty from the random trees on. Its admin reads
      // everything filed for the company; others' private things it cannot.
      const MAXL = 1000;
      assert('the listing names its cap: 1,000 documents', lib.LIST_LIMIT === MAXL, String(lib.LIST_LIMIT));
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO2]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO2]);
      const archive = await putFolder({ company: CO2, owner: U.other.id, name: 'Archive', visibility: 'company', min_level: 'sales' });
      const hiddenF = await putFolder({ company: CO2, owner: U.other.id + 100000, name: 'Someone else\'s', visibility: 'private' });
      await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, min_level, title, filename, kind, size_bytes, sha256, part_count, status, created_at)
        SELECT $1, $2, 'doc owner', 'company', 'sales', 'bulk ' || g, 'bulk.txt', 'txt', 4, 'x', 1, 'ready', now() - g * interval '1 second'
        FROM generate_series(1, $3) g`, [CO2, U.other.id, MAXL]);
      // Older than all of them, and none of them readable by this login: a
      // private one of someone else's, and one in someone else's private folder.
      const priv = await putDoc({ company: CO2, owner: U.other.id + 100000, visibility: 'private', title: 'not theirs' });
      const inHidden = await putDoc({ company: CO2, owner: U.other.id, visibility: 'company', min_level: 'sales', title: 'in a hidden folder', folder: hiddenF });
      await q("UPDATE mathis_library_docs SET created_at = now() - interval '300 days' WHERE id = ANY($1)", [[priv, inHidden]]);
      let r = await call({ token: U.other.token });
      assert(`exactly ${MAXL} readable (and older ones it cannot read): all listed, and no truncated field, the usual shape`,
        r.statusCode === 200 && r.body.documents.length === MAXL && !('truncated' in r.body)
          && JSON.stringify(Object.keys(r.body)) === JSON.stringify(['documents', 'targets', 'limits', 'folders']), show(r));
      const old = await putDoc({ company: CO2, owner: U.other.id, visibility: 'company', min_level: 'sales', title: 'Old in the archive', folder: archive });
      await q("UPDATE mathis_library_docs SET created_at = now() - interval '400 days' WHERE id = $1", [old]);
      r = await call({ token: U.other.token });
      assert(`one more it can read, older, in a folder: the newest ${MAXL} listed, truncated: true, the older one left out, its folder still listed`,
        r.statusCode === 200 && r.body.documents.length === MAXL && r.body.truncated === true && !r.body.documents.some(d => d.id === old)
          && r.body.folders.some(f => f.id === archive) && !r.body.folders.some(f => f.id === hiddenF), show(r));
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO2]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO2]);
    });

    // ── Every statement carried the caller's company ─────────────────────
    onCall = null;
    assert(`every one of the ${EXPECT.count} library statements sent carried the caller's company and no other`, EXPECT.count > 3000 && EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
    EXPECT.company = null;

    // ── Last: a company deleted takes its folders with it, in one statement
    await part('company delete', async () => {
      const count = () => q(`SELECT (SELECT count(*)::int FROM mathis_library_folders WHERE company_code = $1) AS f,
        (SELECT count(*)::int FROM mathis_library_docs WHERE company_code = $1 AND folder_id IS NOT NULL) AS d,
        (SELECT max(depth)::int FROM (WITH RECURSIVE t(id, depth) AS (SELECT id, 1 FROM mathis_library_folders WHERE company_code = $1 AND parent_id IS NULL
           UNION ALL SELECT f.id, t.depth + 1 FROM mathis_library_folders f JOIN t ON f.parent_id = t.id) SELECT depth FROM t) x) AS deepest`, [CO]).then(r => r[0]);
      const was = await count();
      const err = await q('DELETE FROM companies WHERE code = $1', [CO]).then(() => null, e => e.message);
      const now = await count();
      assert('deleting a company deletes its folders, 8 deep, and the documents in them, in one statement', !err && was.f > 20 && was.d > 5 && was.deepest === DEPTH && now.f === 0 && now.d === 0, err || JSON.stringify({ was, now }));
    });
  } finally {
    HOOK.before = null;
    EXPECT.company = null;
    await pool.query('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2, CO3]]).catch(() => {});
    await pool.end().catch(() => {});
  }
}
