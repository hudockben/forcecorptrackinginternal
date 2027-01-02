#!/usr/bin/env node
'use strict';
/**
 * Tests for the folder upload's server half in the Mathis Library
 * (api/lib/mathis-library.js and its endpoint api/ai/mathis-library.js):
 * POST have, start's uploadRef, GET ?folder=, GET ?unfinished=1, DELETE
 * ?ifUploading=1, the codes beside the refusals a page acts on, error_code
 * with errorCode and canReread, the limits flags, and the schema lines.
 *
 * Run: node scripts/test-mathis-library-have-sql.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_library_have_test)
 *      names the database. Create it first, as the postgres OS user, owned
 *      by fct_test_user, with auth-schema.sql then neon-schema.sql loaded (the
 *      run applies both twice more itself). It makes and removes companies of
 *      its own (LHA, LHB) and refuses a database whose name lacks "test".
 *      HAVE_SEED=n replays a run's random trees (the seed is printed).
 *      The scan reader and the text reader are stand-ins: no AI is ever called.
 *
 * What these hold the server to, worst first:
 *
 *   1. have never uses a copy the login may not read: in a verdict or as
 *      "elsewhere", over random folder trees, for every kind of login and
 *      every filing it may file at, against an oracle written from the read
 *      rule. A copy is "here" only in the item's own folder; "elsewhere"
 *      covers the run only when its own filing and every folder above it, as
 *      the same statement read them, are at least as open as the run. A race
 *      between the tree read and the row read never lets a copy through.
 *   2. have is read-only, and plan sets, unfinished uploads and other
 *      companies' documents never count.
 *   3. A start sent again with the same uploadRef never makes a second row,
 *      in a row, at the same moment or with the login at its limit (never a
 *      429 for a row that exists); anything else with that ref is 409
 *      ref_conflict; without a ref, everything is as before. The same for a
 *      folder_create sent again with its createRef: never a second folder.
 *   4. DELETE ?ifUploading=1 never deletes a document that has finished, even
 *      one finished between the read and the delete, nor when the flag is
 *      empty or in another letter case; it takes back one's own unfinished
 *      upload in a folder narrowed past one since.
 *   5. GET ?folder= lists exactly the readable documents of one folder, so
 *      one folder's older files are listed past the company's newest 1,000.
 *   6. Codes ride beside sentences that are byte for byte as before; error_code
 *      is written on every way a read ends, and canReread offers Read again
 *      only where it can help, to those who may manage the document.
 *   7. A picture refused as too large to read is offered Read again (read
 *      from temporary smaller copies) where the sides its sentence names are
 *      within what the copies cover, or it names none; the endpoint refuses
 *      (409, nothing read) wherever Read again is not offered.
 *
 * Every statement runs through the real @neondatabase/serverless driver with
 * only its HTTP hop bridged to the local Postgres, on a pool of connections,
 * so races are real races.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-library-have';
// Never reaches a network: the bridge below answers it.
process.env.DATABASE_URL = 'postgres://lib:test@ep-library-have-test.us-east-2.aws.neon.tech/neondb';
// The scan reader is a stand-in here; the real one must never be reachable.
delete process.env.ANTHROPIC_API_KEY;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const section = name => console.log(`\n${name}`);
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e)); }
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
const LEVELS = ['sales', 'basic', 'full'];
const CO = 'LHA', CO2 = 'LHB';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const hex = n => crypto.randomBytes(n).toString('hex');
const st = e => (e ? `${e.status || ''} ${e.code || ''} ${e.message}` : 'no error');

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
const SEED = Number(process.env.HAVE_SEED) || (Date.now() % 2147483647);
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

const FILINGS = [{ visibility: 'private', division: null, min_level: 'basic' }];
for (const division of ['turf', 'paving', 'quarry']) for (const min_level of LEVELS) FILINGS.push({ visibility: 'division', division, min_level });
for (const min_level of LEVELS) FILINGS.push({ visibility: 'company', division: null, min_level });

const CODES = [null, 'busy', 'timeout', 'too_big_to_read', 'no_text_found', 'unreadable', 'damaged', 'wrong_type'];
const FIXED = ['too_big_to_read', 'no_text_found', 'unreadable'];
const PASSING = ['busy', 'timeout'];

// ── The oracle: the rules' sentences, written without the library ─────────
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
function oracleFolder(a, id, folders) {
  const f = folders.get(Number(id));
  if (!f) return false;
  return oracleFiling(a, f) && (f.parent_id == null || oracleFolder(a, f.parent_id, folders));
}
function oracleDoc(a, d, folders) {
  if (d.status === 'uploading' && Number(d.owner_id) !== Number(a.userId)) return false;
  return oracleFiling(a, d) && (d.folder_id == null || oracleFolder(a, d.folder_id, folders));
}
/** "Within", from its table: an item filed this way is read by no one the folder keeps out. */
function withinDef(item, folder) {
  const geq = (x, y) => TIER_RANK[x] >= TIER_RANK[y];
  const il = item.min_level || item.minLevel, fl = folder.min_level || folder.minLevel;
  if (item.visibility === 'private') return true;
  if (item.visibility === 'division') {
    if (folder.visibility === 'division') return item.division === folder.division && geq(il, fl);
    return folder.visibility === 'company' && geq(il, fl);
  }
  return item.visibility === 'company' && folder.visibility === 'company' && geq(il, fl);
}
/** Who may manage a readable thing: its owner, full level in its division, a company admin for a company one. */
function oracleManages(a, d) {
  if (Number(d.owner_id) === Number(a.userId)) return true;
  if (d.visibility === 'division') return engine.tierIn(a, d.division) === 'full';
  if (d.visibility === 'company') return a.role === 'admin' || Boolean(a.isPlatformAdmin);
  return false;
}
function chainIds(folderId, folders) {
  const out = [];
  let cur = folderId == null ? null : Number(folderId);
  while (cur != null && folders.has(cur) && out.length < 50) { out.push(cur); cur = folders.get(cur).parent_id; }
  return out;
}
/**
 * What have must answer for one item, from the documents as seeded: the
 * verdict, the test each copy it names must pass, and whether some copy
 * elsewhere qualifies (and the test for it).
 */
function oracleHave(a, run, item, docs, folders) {
  const mine = d => Number(d.owner_id) === Number(a.userId);
  const C = docs.filter(d => d.sha === item.sha && d.kind !== 'plans' && d.status !== 'uploading' && oracleDoc(a, d, folders));
  const atFolder = d => (d.folder_id == null ? null : Number(d.folder_id)) === item.folderId;
  const here = item.fresh ? [] : C.filter(atFolder);
  const there = item.fresh ? C : C.filter(d => !atFolder(d));
  const open = d => withinDef(run, d);
  const live = d => d.status === 'ready' || (d.status === 'processing' && !d.stuck);
  const unread = d => (d.status === 'no_text' || d.status === 'failed') && d.original;
  const tests = {
    present: d => open(d) && live(d),
    stuck_mine: d => open(d) && d.status === 'processing' && d.stuck && mine(d),
    present_unread: d => open(d) && unread(d) && (FIXED.includes(d.code) || ((d.code == null || PASSING.includes(d.code)) && oracleManages(a, d))),
    refused_before: d => d.status === 'failed' && !d.original && d.filename === item.name && (d.code == null || d.code === 'wrong_type'),
  };
  let verdict = 'none';
  for (const v of ['present', 'stuck_mine', 'present_unread', 'refused_before']) if (here.some(tests[v])) { verdict = v; break; }
  const away = d => d.original && (live(d) || (unread(d) && FIXED.includes(d.code))) && open(d)
    && chainIds(d.folder_id, folders).every(id => withinDef(run, folders.get(id)));
  return { verdict, test: tests[verdict] || (() => false), here, there, away, anyAway: there.some(away) };
}

// ── Who is asking ─────────────────────────────────────────────────────────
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
  dual:   { division_roles: { turf: 'level3', paving: 'level1' }, role: 'level3' },
  dual2:  { division_roles: { paving: 'level2', turf: 'sales' }, role: 'level2' },
  field:  { division_roles: { timesheet: 'level1' }, role: 'level1' },
};

/** Every filing a login may file a document at: [{ visibility, division, minLevel }]. */
function filingsOf(a) {
  const out = [];
  for (const t of lib.uploadTargets(a)) {
    if (t.visibility === 'private') { out.push({ visibility: 'private', division: null, minLevel: 'basic' }); continue; }
    for (const l of LEVELS) if (TIER_RANK[l] <= TIER_RANK[t.maxLevel]) out.push({ visibility: t.visibility, division: t.division, minLevel: l });
  }
  return out;
}
const asRow = f => ({ visibility: f.visibility, division: f.division || null, min_level: f.minLevel || f.min_level });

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
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 260)}`;

// The sentences as they were before any code was added (6a10513), byte for byte.
const SENT = {
  open: 'You have 8 uploads still unfinished. Let them finish (or wait a day for them to clear) and try again.',
  noFolder: 'No such folder.',
  changed: 'Somebody changed this just now. Reload and try again.',
  tooDeep: 'Folders go at most 8 levels deep.',
  tooMany: 'The library can\'t hold any more folders. Delete folders nobody needs any more first.',
  divHold: what => `A ${what} can only be filed to a division you hold.`,
  divLevel: (what, name) => `You can only file a ${what} in ${name} for levels you hold there yourself.`,
  coAdmin: what => `Only a company admin can file a ${what} for the whole company.`,
  coLevel: what => `You can only file a company ${what} for levels you hold yourself.`,
  notWithin: (what, words) => `A ${what} in this folder can be no more open than the folder (${words}).`,
};

// ═════════════════════════════════════════════════════════════════════════
(async () => {
  console.log(`(random trees from seed ${SEED}; HAVE_SEED=${SEED} replays them)`);

  section('The words a page acts on (no database)');
  await part('words', async () => {
    const T = lib._test;
    assert('the library has what this suite tests', typeof lib.haveFiles === 'function' && typeof lib.folderListing === 'function'
      && typeof lib.unfinishedUploads === 'function' && lib.HAVE_MAX === 200 && lib.HAVE_PER_HASH === 25 && typeof T.chainCovers === 'function');
    assert('a reader stopped beside other big files is busy; for memory alone too_big_to_read; a refusal of the file itself, with its sentence, unreadable',
      T.readErrorCode(Object.assign(new Error('x'), { memory: true, shared: true })) === 'busy'
        && T.readErrorCode(Object.assign(new Error('x'), { memory: true })) === 'too_big_to_read'
        && T.readErrorCode(Object.assign(new Error('x'), { userFacing: true })) === 'unreadable');
    // REGRESSION (verify, server 3): "PDF reading is not available on this
    // server right now ... try again later" and reader crashes were kept as
    // 'unreadable', a reason a second try cannot change: no Read again, and
    // a folder upload skipped the file for everyone.
    assert('…a reader that could not run at all ("not available ... try again later", doc-text\'s .unavailable): busy, which may pass',
      T.readErrorCode(Object.assign(new Error('PDF reading is not available on this server right now. The file is kept; try again later.'), { userFacing: true, unavailable: true })) === 'busy');
    assert('…a failure nobody wrote a sentence for (a crash: doc-text\'s .unforeseen; an error not meant for people; none at all): null, not known, which may pass',
      T.readErrorCode(Object.assign(new Error('x'), { userFacing: true, unforeseen: true })) === null
        && T.readErrorCode(new Error('The PDF reader stopped (SIGTERM).')) === null && T.readErrorCode(null) === null);
    const want = {
      unavailable: 'busy', not_configured: 'busy', timeout: 'timeout', too_large: 'too_big_to_read', too_many_pages: 'too_big_to_read',
      unsupported: 'unreadable', refused: 'unreadable', truncated: 'unreadable', bad_request: 'unreadable', failed: 'unreadable', [undefined]: 'unreadable',
    };
    const wrong = Object.entries(want).filter(([reason, code]) => T.ocrErrorCode(Object.assign(new Error('x'), { reason: reason === 'undefined' ? undefined : reason })) !== code);
    assert('every scan reader reason has its word (busy, timeout, too_big_to_read, else unreadable)', wrong.length === 0, JSON.stringify(wrong));
    assert('an uploadRef is 32 lowercase hexadecimal characters; anything else is no ref at all',
      T.uploadRefFrom('0123456789abcdef0123456789abcdef') === '0123456789abcdef0123456789abcdef'
        && [null, undefined, 42, '0123456789ABCDEF0123456789ABCDEF', 'a'.repeat(31), 'a'.repeat(33), ' ' + 'a'.repeat(32), { a: 1 }, ['a'.repeat(32)]]
          .every(v => T.uploadRefFrom(v) === null));
    // Fail closed: a chain that does not parse, is cut short, starts elsewhere or repeats covers nothing.
    const s = { userId: 9, tiers: { turf: 'full' }, best: 'full', companyCode: CO, companyAdmin: false };
    const run = { visibility: 'division', division: 'turf', min_level: 'basic' };
    const L = (id, parent, vis = 'company', div = null, lvl = 'sales') => [id, parent, 1, vis, div, lvl];
    assert('a chain that reaches the top, every folder at least as open as the run: covers', T.chainCovers(s, JSON.stringify([L(5, 4), L(4, null)]), 5, run));
    assert('…not one with a folder narrower than the run anywhere on it (here the top one)', !T.chainCovers(s, JSON.stringify([L(5, 4), L(4, null, 'division', 'turf', 'full')]), 5, run));
    assert('…nor text that does not parse, a chain cut short, one that starts at another folder, one that repeats, none at all',
      !T.chainCovers(s, '[[5,4,1,"company",null,"sales"],', 5, run) && !T.chainCovers(s, JSON.stringify([L(5, 4)]), 5, run)
        && !T.chainCovers(s, JSON.stringify([L(6, null)]), 5, run) && !T.chainCovers(s, JSON.stringify([L(5, 5), L(5, null)]), 5, run)
        && !T.chainCovers(s, null, 5, run) && !T.chainCovers(s, '[]', 5, run) && !T.chainCovers(s, JSON.stringify([[5, null, 1]]), 5, run));
    assert('…nor one this login could not read (a private folder of someone else\'s), however open the run',
      !T.chainCovers(s, JSON.stringify([L(5, null, 'private', null, 'basic')]), 5, { visibility: 'private', min_level: 'basic' }));
  });

  section('The real Postgres, through the real driver');
  await dbSection().catch(err => {
    failed++;
    console.error(`  ✗ the database section stopped: ${err && err.stack}`);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

function wrongs(list, s) { if (list.length < 40) list.push(s); else list.length++; }

// ═════════════════════════════════════════════════════════════════════════
async function dbSection() {
  const { Pool } = require('pg');
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_library_have_test';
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
    const ins = /^(?:WITH d AS \( )?INSERT INTO (mathis_library_docs|mathis_library_folders)(?: AS \w+)? \(([^)]*)\) SELECT \$1,/.exec(t);
    if (ins) {
      ok = ok && ins[2].split(',')[0].trim() === 'company_code' && params[0] === EXPECT.company;
    } else if (/^INSERT INTO mathis_library_chunks/.test(t)) {
      const m = /SELECT \$\d+, \$(\d+), t\.n/.exec(t);
      ok = ok && Boolean(m) && params[Number(m[1]) - 1] === EXPECT.company;
    } else {
      ok = ok && hits.length > 0;
    }
    if (!ok) EXPECT.violations.push(t.slice(0, 120));
  }

  // The bridge. HOOK.before may hold or race a statement before it runs;
  // HOOK.seen, when set, is handed every statement as sent.
  const HOOK = { before: null, seen: null };
  const pgTypes = { getTypeParser: () => v => v };
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) {
        scopeCheck(x.query, x.params || []);
        if (HOOK.seen) HOOK.seen(x.query, x.params || []);
        if (HOOK.before) await HOOK.before(x.query, x.params || []);
      }
      const tx = await pool.connect();
      let out, status = 200;
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) {
          const r = await tx.query({ text: x.query, values: x.params, rowMode: 'array', types: pgTypes });
          results.push({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
        }
        await tx.query('COMMIT');
        out = JSON.stringify({ results });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        status = 400; out = JSON.stringify({ message: e.message, code: e.code });
      } finally { tx.release(); }
      return new Response(out, { status, headers: { 'Content-Type': 'application/json' } });
    }
    const { query, params } = batch;
    scopeCheck(query, params || []);
    if (HOOK.seen) HOOK.seen(query, params || []);
    if (HOOK.before) await HOOK.before(query, params || []);
    let body, status = 200;
    try {
      const r = await pool.query({ text: query, values: params, rowMode: 'array', types: pgTypes });
      body = JSON.stringify({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);
  const as = a => { EXPECT.company = String(a.companyCode).toUpperCase(); return sql; };
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  /** Hold the first statement `match` picks until `during` has run, then let it go. */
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

  // ── The text and scan readers, stand-ins a test can set ─────────────────
  const TXT = {};
  function resetText() {
    Object.assign(TXT, {
      detect: (buf, name) => {
        const t = lib._test.typeFromName(name);
        return t.error ? { error: t.error } : { kind: t.kind, contentType: t.contentType };
      },
      extract: async buf => ({ pages: [{ page: 1, text: buf.toString('latin1') }], thin: false, warnings: [], pageCount: 1 }),
      chunk: pages => pages.filter(p => p.text.trim()).map(p => ({ page: p.page, body: p.text })),
    });
  }
  const OCR = { calls: 0, run: null };
  const savedDeps = { docText: lib._deps.docText, docOcr: lib._deps.docOcr };
  resetText();
  lib._deps.docText = () => ({
    detectType: (b, n) => TXT.detect(b, n),
    extractText: async (b, o) => TXT.extract(b, o),
    chunkPages: (p, o) => TXT.chunk(p, o),
  });
  lib._deps.docOcr = () => ({ ocrDocument: async args => { OCR.calls++; if (!OCR.run) throw Object.assign(new Error('no scan reader in this test'), { reason: 'failed' }); return OCR.run(args); } });

  try {
    // ── The schema, the way every deploy applies it ──────────────────────
    section('The schema');
    await part('schema', async () => {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      const mine = all.filter(s => /\berror_code\b|\bupload_ref\b|idx_mathis_library_docs_sha\b/.test(s) && /mathis_library_docs/.test(s));
      const owner = all.findIndex(s => /^CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_owner\b/.test(s));
      assert('four statements, right after idx_mathis_library_docs_owner (away from the end, where other work appends)',
        mine.length === 4 && owner > 0 && mine.every((s, i) => all[owner + 1 + i] === s), mine.map(s => s.slice(0, 70)).join(' | '));
      assert('…exactly: error_code TEXT, upload_ref TEXT, its unique index where set, the fingerprint index',
        /^ALTER TABLE mathis_library_docs ADD COLUMN IF NOT EXISTS error_code TEXT$/.test(mine[0] || '')
          && /^ALTER TABLE mathis_library_docs ADD COLUMN IF NOT EXISTS upload_ref TEXT$/.test(mine[1] || '')
          && /^CREATE UNIQUE INDEX IF NOT EXISTS idx_mathis_library_docs_ref\s+ON mathis_library_docs \(company_code, owner_id, upload_ref\)\s+WHERE upload_ref IS NOT NULL$/.test(mine[2] || '')
          && /^CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_sha\s+ON mathis_library_docs \(company_code, sha256\)$/.test(mine[3] || ''), mine.join(' | '));
      assert('…additive and safe under the splitter: IF NOT EXISTS, no DO, $$, CHECK, DROP, DEFAULT, trigger or comment inside',
        mine.every(s => /IF NOT EXISTS/.test(s) && !/\$\$|^\s*DO\b|\bCHECK\b|\bDROP\b|\bDEFAULT\b|TRIGGER|--/i.test(s)));
      const raw = fs.readFileSync(root('neon-schema.sql'), 'utf8');
      const block = raw.slice(raw.indexOf('idx_mathis_library_docs_owner'), raw.indexOf('idx_mathis_library_docs_sha') + 80);
      assert('…and no semicolon in any comment line near them (run-schema.js strips full-line comments, then splits on ;)',
        block.split('\n').filter(l => l.trim().startsWith('--')).every(l => !l.includes(';')), block.slice(0, 200));
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pool.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      assert('auth-schema.sql then the whole of neon-schema.sql apply twice more, cleanly', !error, error);
      const cols = await q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'mathis_library_docs' AND column_name IN ('error_code', 'upload_ref') ORDER BY 1`);
      assert('both columns are nullable TEXT with no default', cols.length === 2 && cols.every(c => c.data_type === 'text' && c.is_nullable === 'YES' && c.column_default == null), JSON.stringify(cols));
      const idx = await q(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'mathis_library_docs' AND indexname IN ('idx_mathis_library_docs_ref', 'idx_mathis_library_docs_sha') ORDER BY 1`);
      assert('both indexes exist, the ref one unique and partial', idx.length === 2 && /UNIQUE INDEX/.test(idx[0].indexdef) && /WHERE \(upload_ref IS NOT NULL\)/.test(idx[0].indexdef)
        && /\(company_code, sha256\)/.test(idx[1].indexdef), JSON.stringify(idx));
    });

    // ── Companies and people of our own ──────────────────────────────────
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Have A', '{turf}'), ($2, 'Have B', '{turf}')", [CO, CO2]);
    const U = {};
    const mkUser = async (key, company, row) => {
      const username = `lh-${key}-${company.toLowerCase()}`;
      await q('DELETE FROM users WHERE username = $1', [username]);
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [username, company, row.role, row.division_roles ? JSON.stringify(row.division_roles) : null, Boolean(row.is_platform_admin)]);
      const id = Number(r[0].id);
      return { id, key, authz: authzOf(id, company, { ...row, username }), token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    for (const [k, row] of Object.entries(USERS)) U[k] = await mkUser(k, CO, row);
    U.other = await mkUser('other', CO2, { division_roles: { turf: 'admin', paving: 'level3' }, role: 'admin' });
    const people = Object.values(U).filter(u => u.authz.companyCode === CO && lib.hasLibrary(u.authz));
    onCall = token => { EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null; };

    const putFolder = async o => Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, 'folder owner', $4, $5, $6, $7) RETURNING id`,
      [o.company || CO, o.parent == null ? null : o.parent, o.owner, o.name || 'Folder', o.visibility, o.division || null, o.min_level || 'basic']))[0].id);
    /** A document as stored, with or without its original (part 0), any status, code and age. */
    const putDoc = async o => {
      const company = o.company || CO;
      const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
          content_type, kind, size_bytes, sha256, part_count, status, folder_id, error, error_code, upload_ref, updated_at, created_at)
        VALUES ($1, $2, 'doc owner', $3, $4, $5, $6, $7, $17, $8, 4, $9, 1, $10, $11, $12, $13, $14,
                NOW() - make_interval(mins => $15::int), NOW() - make_interval(mins => $16::int)) RETURNING id`,
        [company, o.owner, o.visibility, o.division || null, o.min_level || 'basic', o.title || 'Doc', o.filename || 'f.txt', o.kind || 'txt',
         o.sha === undefined ? 'x' : o.sha, o.status || 'ready', o.folder == null ? null : o.folder,
         o.status === 'no_text' || o.status === 'failed' ? (o.error || 'It did not read.') : null, o.code || null, o.ref || null,
         o.updatedAgo || 0, o.createdAgo || 0, o.contentType || 'text/plain']);
      const id = Number(r[0].id);
      if (o.original !== false) await q("INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, '\\x67726964'::bytea)", [id, company]);
      return id;
    };
    /** Many documents in two statements: [{ ...putDoc's fields, key }] → Map key → id. */
    const putDocs = async list => {
      const ids = new Map();
      for (let i = 0; i < list.length; i += 500) {
        const chunk = list.slice(i, i + 500).map(o => ({
          k: o.key, c: o.company || CO, o: o.owner, v: o.visibility, d: o.division || null, l: o.min_level || 'basic', t: o.title || o.key, f: o.filename || 'f.txt',
          kind: o.kind || 'txt', sha: o.sha === undefined ? 'x' : o.sha, s: o.status || 'ready', fo: o.folder == null ? null : o.folder,
          e: o.status === 'no_text' || o.status === 'failed' ? (o.error || 'It did not read.') : null, ec: o.code || null, ua: o.updatedAgo || 0, ca: o.createdAgo || 0, orig: o.original !== false,
          ct: o.contentType || 'text/plain',
        }));
        const rows = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
            content_type, kind, size_bytes, sha256, part_count, status, folder_id, error, error_code, updated_at, created_at)
          SELECT x.c, x.o, 'doc owner', x.v, x.d, x.l, x.k, x.f, x.ct, x.kind, 4, x.sha, 1, x.s, x.fo, x.e, x.ec,
                 NOW() - make_interval(mins => x.ua), NOW() - make_interval(mins => x.ca)
          FROM json_to_recordset($1::json) AS x(k text, c text, o int, v text, d text, l text, t text, f text, kind text, sha text, s text, fo bigint, e text, ec text, ua int, ca int, orig boolean, ct text)
          RETURNING id, title`, [JSON.stringify(chunk)]);
        for (const r of rows) ids.set(r.title, Number(r.id));
        const withParts = chunk.filter(x => x.orig).map(x => ids.get(x.k));
        await q("INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) SELECT d.id, d.company_code, 0, '\\x67726964'::bytea FROM mathis_library_docs d WHERE d.id = ANY($1::bigint[])", [withParts]);
      }
      return ids;
    };
    const have = (u, filing, items) => post(u.token, { action: 'have', filing, items });
    const snapshot = async () => (await q(`SELECT
        (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM mathis_library_docs t WHERE t.company_code = ANY($1)) AS docs,
        (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM mathis_library_folders t WHERE t.company_code = ANY($1)) AS folders,
        (SELECT count(*)::int FROM mathis_library_parts p WHERE p.company_code = ANY($1)) AS parts`, [[CO, CO2]]))[0];
    const clearCo = async () => {
      await q('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]);
      await q('DELETE FROM mathis_library_folders WHERE company_code = ANY($1)', [[CO, CO2]]);
    };
    const TB = { visibility: 'division', division: 'turf', minLevel: 'basic' };

    // ── have: the read rule over random trees ────────────────────────────
    section('have never uses a copy the login may not read (random trees, against the oracle)');
    await part('have grid', async () => {
      // At least three random trees, then more, each with the same checks,
      // until they have reached every verdict and the hard cases (the rare
      // verdicts missed three trees on about one seed in eight), up to 20.
      const MIN_TREES = 3, MAX_TREES = 20, FOLDERS = 30, SHAS = 8, DOCS = 136;
      const wrong = { leak: [], verdict: [], copy: [], away: [] };
      let pairs = 0, used = 0, hiddenOnly = 0;
      const seenVerdicts = new Set();
      const reached = () => ['present', 'present_unread', 'stuck_mine', 'refused_before', 'none'].every(v => seenVerdicts.has(v)) && hiddenOnly > 20;
      let TREES = 0;
      for (let tree = 0; tree < MIN_TREES || (tree < MAX_TREES && !reached()); tree++) {
        TREES = tree + 1;
        await clearCo();
        const folders = new Map();
        const ids = [];
        for (let i = 0; i < FOLDERS; i++) {
          let parent = null;
          if (i > 0 && i < 8) parent = ids[i - 1];
          else if (i >= 8 && rng() < 0.8) { const open = ids.filter(id => folders.get(id)._depth < 8); parent = open.length ? pick(open) : null; }
          const filing = pick(FILINGS);
          const owner = pick(people).id;
          const id = await putFolder({ parent, owner, name: `tree ${tree}.${i}`, ...filing });
          folders.set(id, { id, parent_id: parent, owner_id: owner, company_code: CO, ...filing, _depth: parent == null ? 1 : folders.get(parent)._depth + 1 });
          ids.push(id);
        }
        const shas = Array.from({ length: SHAS }, () => hex(32));
        const names = ['Seed mix.xlsx', 'Turf spec.docx'];
        const docs = [];
        for (let i = 0; i < DOCS; i++) {
          const st0 = pick(['ready', 'ready', 'processing', 'stuck', 'no_text', 'no_text', 'failed', 'failed', 'uploading']);
          const d = {
            key: `t${tree}d${i}`, company_code: CO, owner_id: pick(people).id, ...pick(FILINGS), folder_id: rng() < 0.25 ? null : pick(ids),
            sha: shas[i % SHAS], status: st0 === 'stuck' ? 'processing' : st0, stuck: st0 === 'stuck', code: pick(CODES), original: rng() < 0.65,
            filename: pick(names), kind: rng() < 0.04 ? 'plans' : 'txt',
          };
          docs.push(d);
        }
        const map = await putDocs(docs.map(d => ({ key: d.key, owner: d.owner_id, visibility: d.visibility, division: d.division, min_level: d.min_level,
          folder: d.folder_id, sha: d.sha, status: d.status, code: d.code, original: d.original, filename: d.filename, kind: d.kind, updatedAgo: d.stuck ? 11 : 0 })));
        for (const d of docs) d.id = map.get(d.key);
        // Another company's copies of the same files, in a folder of its own: never anyone's here.
        const foreign = await putFolder({ company: CO2, owner: U.other.id, visibility: 'company', min_level: 'sales' });
        for (const sha of shas) await putDoc({ company: CO2, owner: U.other.id, visibility: 'company', min_level: 'sales', sha, folder: rng() < 0.5 ? foreign : null });
        const byId = new Map(docs.map(d => [d.id, d]));
        for (const u of people) {
          const a = u.authz;
          const fl = filingsOf(a);
          for (let k = 0; k < 2; k++) {
            const run = pick(fl);
            const items = [];
            for (const sha of shas) {
              const holding = docs.filter(d => d.sha === sha && d.folder_id != null).map(d => d.folder_id);
              for (const dest of [null, pick(ids), pick(ids), pick(holding), pick(holding)]) items.push({ sha256: sha, name: pick(names), folderId: dest });
              for (const d of docs.filter(x => x.sha === sha && x.stuck && x.owner_id === u.id)) items.push({ sha256: sha, name: d.filename, folderId: d.folder_id });
              items.push({ sha256: sha.toUpperCase(), name: pick(names), folderId: pick(holding), fresh: true });
            }
            const r = await have(u, run, items);
            if (r.statusCode !== 200) { wrongs(wrong.verdict, `${u.key}: ${show(r)}`); continue; }
            for (const ans of r.body.have) {
              pairs++;
              const item = { sha: ans.sha256, name: ans.name, folderId: ans.folderId, fresh: ans.fresh };
              const o = oracleHave(a, asRow(run), item, docs, folders);
              seenVerdicts.add(ans.verdict);
              for (const x of [ans.copy, ans.elsewhere]) {
                if (!x) continue;
                used++;
                const d = byId.get(x.id);
                if (!d || !oracleDoc(a, d, folders)) wrongs(wrong.leak, `${u.key} × ${x.id}`);
              }
              if (ans.verdict !== o.verdict) wrongs(wrong.verdict, `${u.key} run ${JSON.stringify(run)} item ${JSON.stringify(item)}: ${ans.verdict}, oracle ${o.verdict}`);
              if (ans.copy && !(o.here.some(d => d.id === ans.copy.id) && o.test(byId.get(ans.copy.id)))) wrongs(wrong.copy, `${u.key} ${ans.verdict} copy ${ans.copy.id}`);
              if (!ans.copy && ans.verdict !== 'none') wrongs(wrong.copy, `${u.key} ${ans.verdict} without a copy`);
              if (Boolean(ans.elsewhere) !== o.anyAway || (ans.elsewhere && !(o.there.some(d => d.id === ans.elsewhere.id) && o.away(byId.get(ans.elsewhere.id))))) {
                wrongs(wrong.away, `${u.key} run ${JSON.stringify(run)} item ${JSON.stringify(item)}: ${JSON.stringify(ans.elsewhere)}, oracle ${o.anyAway}`);
              }
              if (docs.some(d => d.sha === item.sha && d.folder_id === item.folderId && oracleFiling(a, d) && !oracleDoc(a, d, folders))) hiddenOnly++;
            }
          }
        }
      }
      console.log(`  (${TREES} random trees from seed ${SEED})`);
      assert(`no copy a login may not read is ever used, in a verdict or as elsewhere (${used} copies used over ${pairs} answers, ${TREES} trees 8 deep)`,
        wrong.leak.length === 0 && used > 200 && pairs > 2000, wrong.leak.slice(0, 4).join('; '));
      assert('every verdict is the oracle\'s', wrong.verdict.length === 0, `${wrong.verdict.length}: ` + wrong.verdict.slice(0, 3).join(' ;; '));
      assert('…and every copy named passes that verdict\'s test, in the item\'s own folder', wrong.copy.length === 0, wrong.copy.slice(0, 3).join('; '));
      assert('…and elsewhere is named exactly when some copy outside that folder covers the run, and the one named does', wrong.away.length === 0, `${wrong.away.length}: ` + wrong.away.slice(0, 3).join(' ;; '));
      assert(`the trees reached every verdict and the hard cases (${hiddenOnly} answers where a copy's own filing let the login in but a folder kept it out)`,
        ['present', 'present_unread', 'stuck_mine', 'refused_before', 'none'].every(v => seenVerdicts.has(v)) && hiddenOnly > 20, [...seenVerdicts].join());
    });

    // ── have: every combination, one copy at a time ──────────────────────
    section('have: every status × error_code × manager × place × width, against the oracle');
    await part('have combinations', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Specs', visibility: 'company', min_level: 'sales' });
      const G = await putFolder({ owner: U.plat.id, name: 'Old Fields', visibility: 'company', min_level: 'sales' });
      const folders = new Map([[F, { id: F, parent_id: null, owner_id: U.plat.id, company_code: CO, visibility: 'company', division: null, min_level: 'sales' }],
        [G, { id: G, parent_id: null, owner_id: U.plat.id, company_code: CO, visibility: 'company', division: null, min_level: 'sales' }]]);
      const widths = [
        { visibility: 'company', division: null, min_level: 'sales' },
        { visibility: 'division', division: 'turf', min_level: 'basic' },
        { visibility: 'division', division: 'turf', min_level: 'full' },
        { visibility: 'private', division: null, min_level: 'basic' },
      ];
      const docs = [];
      let n = 0;
      for (const status of ['ready', 'processing', 'stuck', 'no_text', 'failed']) for (const code of CODES) for (const original of [true, false])
        for (const folder of [F, G]) for (const w of widths) for (const owner of [U.l3, U.l2]) {
          docs.push({ key: `c${n++}`, company_code: CO, owner_id: owner.id, ...w, folder_id: folder, sha: hex(32), status: status === 'stuck' ? 'processing' : status,
            stuck: status === 'stuck', code, original, filename: `Grading plan ${n % 3}.pdf`, kind: 'txt' });
        }
      const map = await putDocs(docs.map(d => ({ key: d.key, owner: d.owner_id, visibility: d.visibility, division: d.division, min_level: d.min_level,
        folder: d.folder_id, sha: d.sha, status: d.status, code: d.code, original: d.original, filename: d.filename, updatedAgo: d.stuck ? 11 : 0 })));
      for (const d of docs) d.id = map.get(d.key);
      const byId = new Map(docs.map(d => [d.id, d]));
      const counts = {};
      const wrong = [];
      for (const u of [U.l3, U.l1, U.coAdm]) {
        const items = [];
        for (const d of docs) {
          items.push({ sha256: d.sha, name: d.filename, folderId: F });
          if (d.status === 'failed' && !d.original) items.push({ sha256: d.sha, name: 'Another name.pdf', folderId: F });
        }
        const run = u === U.coAdm ? { visibility: 'company', division: null, minLevel: 'sales' } : TB;
        for (let i = 0; i < items.length; i += 200) {
          const r = await have(u, run, items.slice(i, i + 200));
          if (r.statusCode !== 200) { wrong.push(`${u.key}: ${show(r)}`); break; }
          for (const ans of r.body.have) {
            const o = oracleHave(u.authz, asRow(run), { sha: ans.sha256, name: ans.name, folderId: ans.folderId, fresh: false }, docs, folders);
            counts[ans.verdict] = (counts[ans.verdict] || 0) + 1;
            const d = docs.find(x => x.sha === ans.sha256);
            if (ans.verdict !== o.verdict || Boolean(ans.elsewhere) !== o.anyAway
              || (ans.copy && ans.copy.id !== d.id) || (ans.elsewhere && ans.elsewhere.id !== d.id)) {
              wrong.push(`${u.key}: ${JSON.stringify({ status: d.status, stuck: d.stuck, code: d.code, original: d.original, in: d.folder_id === F ? 'F' : 'G', vis: d.visibility, lvl: d.min_level, mine: d.owner_id === u.id, name: ans.name })} → ${ans.verdict}/${Boolean(ans.elsewhere)}, oracle ${o.verdict}/${o.anyAway}`);
            }
          }
        }
      }
      assert(`all ${docs.length} copies × 3 logins (a manager, a reader, a company admin filing for everyone): the oracle's verdict and elsewhere, every time`,
        wrong.length === 0, `${wrong.length}: ` + wrong.slice(0, 4).join(' ;; '));
      assert('…each verdict reached many times', ['present', 'present_unread', 'stuck_mine', 'refused_before', 'none'].every(v => (counts[v] || 0) >= 8), JSON.stringify(counts));
      // The ones the owner cares about, spelled out.
      const one = async (u, o, item = {}) => {
        const sha = hex(32);
        await putDoc({ owner: U.l2.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, sha, filename: 'Seed mix.xlsx', ...o });
        const r = await have(u, TB, [{ sha256: sha, name: 'Seed mix.xlsx', folderId: F, ...item }]);
        return r.body && r.body.have && r.body.have[0];
      };
      let a = await one(U.l3, { status: 'no_text', code: 'busy' });
      assert('a busy copy someone else uploaded, for a level 3 who manages it: present_unread, Read again offered (canReread)', a && a.verdict === 'present_unread' && a.copy.canReread === true && a.copy.errorCode === 'busy', JSON.stringify(a));
      a = await one(U.l1, { status: 'no_text', code: 'busy' });
      assert('…for a level 1 who cannot manage it: none (sent again)', a && a.verdict === 'none' && a.copy === null, JSON.stringify(a));
      a = await one(U.l1, { status: 'no_text', code: 'too_big_to_read' });
      assert('a scan too long to read, for anyone: present_unread with its reason, no Read again', a && a.verdict === 'present_unread' && a.copy.errorCode === 'too_big_to_read' && a.copy.canReread === false, JSON.stringify(a));
      a = await one(U.l1, { status: 'no_text', code: null });
      assert('an old copy that did not read (no code kept), for a level 1: none', a && a.verdict === 'none', JSON.stringify(a));
      a = await one(U.l3, { status: 'no_text', code: null });
      assert('…for a level 3 who manages it: present_unread, Read again offered', a && a.verdict === 'present_unread' && a.copy.canReread === true, JSON.stringify(a));
      a = await one(U.l1, { status: 'failed', code: 'wrong_type', original: false });
      assert('a copy refused for its type, the same name: refused_before, with its sentence', a && a.verdict === 'refused_before' && a.copy.error === 'It did not read.', JSON.stringify(a));
      a = await one(U.l1, { status: 'failed', code: 'wrong_type', original: false }, { name: 'C:\\fakepath\\Seed mix.xlsx' });
      assert('…the name compared as the server cleans it (a browser\'s C:\\fakepath\\ is dropped)', a && a.verdict === 'refused_before' && a.name === 'Seed mix.xlsx', JSON.stringify(a));
      a = await one(U.l1, { status: 'failed', code: 'wrong_type', original: false }, { name: 'Seed mix (2).xlsx' });
      assert('…another name: none (sent)', a && a.verdict === 'none', JSON.stringify(a));
      a = await one(U.l1, { status: 'failed', code: 'damaged', original: false });
      assert('a copy cut in transit (damaged): none (sent again)', a && a.verdict === 'none', JSON.stringify(a));
      a = await one(U.l1, { status: 'ready', visibility: 'division', division: 'turf', min_level: 'full' });
      assert('a copy narrower than the run the login cannot read: none, and never named', a && a.verdict === 'none' && a.copy === null && a.elsewhere === null, JSON.stringify(a));
      a = await one(U.l3, { status: 'ready', visibility: 'division', division: 'turf', min_level: 'full' });
      assert('…one it can read but narrower than the run: none too (sent, so no reader of the new copy misses it)', a && a.verdict === 'none' && a.copy === null, JSON.stringify(a));
    });

    section('Stuck: by the database\'s clock, and only your own');
    await part('stuck', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Specs', visibility: 'company', min_level: 'sales' });
      const shaA = hex(32), shaB = hex(32), shaC = hex(32);
      const mine11 = await putDoc({ owner: U.l3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, sha: shaA, status: 'processing', updatedAgo: 11 });
      await putDoc({ owner: U.l2.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, sha: shaB, status: 'processing', updatedAgo: 11 });
      await putDoc({ owner: U.l3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, sha: shaC, status: 'processing', updatedAgo: 9 });
      // The page's clock is never asked: this answer is the same with the process clock a day out.
      const realNow = Date.now;
      Date.now = () => realNow() + 86400000;
      let r;
      try { r = await have(U.l3, TB, [shaA, shaB, shaC].map(s => ({ sha256: s, name: 'x.pdf', folderId: F }))); } finally { Date.now = realNow; }
      const v = r.body && r.body.have ? r.body.have.map(x => x.verdict) : [];
      assert('your own copy processing 11 minutes (database clock): stuck_mine, its id given', v[0] === 'stuck_mine' && r.body.have[0].copy.id === mine11, show(r));
      assert('…someone else\'s processing 11 minutes: none (sent; theirs is not yours to finish)', v[1] === 'none', show(r));
      assert('…your own processing 9 minutes: present (still being read)', v[2] === 'present', show(r));
      // The page calls finish on a stuck_mine copy: the server takes it over and reads it.
      await q("INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3) ON CONFLICT (doc_id, part_no) DO UPDATE SET bytes = EXCLUDED.bytes", [mine11, CO, Buffer.from('grid')]);
      await q('UPDATE mathis_library_docs SET sha256 = $2, size_bytes = 4, filename = $3 WHERE id = $1', [mine11, sha256(Buffer.from('grid')), 'grid.txt']);
      const f = await post(U.l3.token, { action: 'finish', id: mine11 });
      assert('…and a finish on that id takes it over and reads it (ready)', f.statusCode === 200 && f.body.document.status === 'ready', show(f));
    });

    // ── Covers: the chain, read in the same statement ────────────────────
    section('Elsewhere covers the run only through every folder above it');
    await part('covers', async () => {
      await clearCo();
      const R = await putFolder({ owner: U.plat.id, name: 'Root', visibility: 'company', min_level: 'sales' });
      const M = await putFolder({ owner: U.plat.id, parent: R, name: 'Mid', visibility: 'division', division: 'turf', min_level: 'basic' });
      const Lf = await putFolder({ owner: U.plat.id, parent: M, name: 'Leaf', visibility: 'company', min_level: 'sales' });
      const D = await putFolder({ owner: U.plat.id, name: 'Destination', visibility: 'company', min_level: 'sales' });
      const sha = hex(32);
      const copy = await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: Lf, sha, title: 'Old copy' });
      const ask = () => have(U.l3, TB, [{ sha256: sha, name: 'x.pdf', folderId: D }]).then(r => r.body.have[0]);
      let a = await ask();
      assert('a wide copy under folders all at least as open as the run: elsewhere, named with its folder', a.verdict === 'none' && a.elsewhere && a.elsewhere.id === copy
        && a.elsewhere.folderId === Lf && a.elsewhere.title === 'Old copy' && a.elsewhere.status === 'ready', JSON.stringify(a));
      await q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [M]);
      a = await ask();
      assert('a folder two levels up narrowed to level 3 (the login still reads it): no longer covers', a.elsewhere === null, JSON.stringify(a));
      await q("UPDATE mathis_library_folders SET min_level = 'basic' WHERE id = $1", [M]);
      await q("UPDATE mathis_library_docs SET visibility = 'division', division = 'turf', min_level = 'full' WHERE id = $1", [copy]);
      a = await ask();
      assert('the copy\'s own filing narrower than the run (chain wide): no', a.elsewhere === null, JSON.stringify(a));
      await q("UPDATE mathis_library_docs SET visibility = 'company', division = NULL, min_level = 'sales' WHERE id = $1", [copy]);
      await q("UPDATE mathis_library_folders SET visibility = 'private', division = NULL, min_level = 'basic', owner_id = $2 WHERE id = $1", [R, U.l3.id]);
      a = await ask();
      assert('the top folder the login\'s own private one: no (only it reads through)', a.elsewhere === null, JSON.stringify(a));
      a = (await have(U.l3, { visibility: 'private' }, [{ sha256: sha, name: 'x.pdf', folderId: D }])).body.have[0];
      assert('…but for a private run (only the login reads the new copy): yes', a.elsewhere && a.elsewhere.id === copy, JSON.stringify(a));
      await q("UPDATE mathis_library_folders SET visibility = 'company', division = NULL, min_level = 'sales', owner_id = $2 WHERE id = $1", [R, U.plat.id]);

      // A folder made after the page read its tree, narrower than the run: the server reads the chain itself.
      const listed = await call({ token: U.l3.token });
      const sha2 = hex(32), sha3 = hex(32);
      let r = await post(U.l3.token, { action: 'folder_create', name: 'Made just now', visibility: 'division', division: 'turf', minLevel: 'full' });
      const N = r.body.folder.id;
      r = await post(U.l3.token, { action: 'folder_create', name: 'Made just now, open', visibility: 'division', division: 'turf', minLevel: 'basic' });
      const N2 = r.body.folder.id;
      await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: N, sha: sha2 });
      await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: N2, sha: sha3 });
      r = await have(U.l3, TB, [{ sha256: sha2, name: 'x.pdf', folderId: D }, { sha256: sha3, name: 'x.pdf', folderId: D }]);
      assert('a copy in a folder made after the page\'s snapshot, narrower than the run: not covering; in one as open: covering',
        listed.statusCode === 200 && !listed.body.folders.some(f => f.id === N) && r.body.have[0].elsewhere === null && r.body.have[1].elsewhere && r.body.have[1].elsewhere.folderId === N2, show(r));
    });

    section('A tree read a moment before the copies it decides');
    await part('have races', async () => {
      await clearCo();
      const haveStatement = text => /row_number\(\) OVER \(PARTITION BY d\.sha256/.test(text);
      // 1. The destination itself narrowed past the login while have runs: its copy is not used.
      const D = await putFolder({ owner: U.plat.id, name: 'Destination', visibility: 'company', min_level: 'sales' });
      const sha = hex(32);
      await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: D, sha });
      const before = (await have(U.l1, TB, [{ sha256: sha, name: 'x.pdf', folderId: D }])).body.have[0];
      let { out, holding } = await holdWhile(haveStatement, () => have(U.l1, TB, [{ sha256: sha, name: 'x.pdf', folderId: D }]),
        () => q("UPDATE mathis_library_folders SET visibility = 'private', owner_id = $2 WHERE id = $1", [D, U.plat.id]));
      let a = out.body && out.body.have && out.body.have[0];
      assert('the destination made private (someone else\'s) between the tree read and the copies\' read: the copy there is not used',
        holding && before.verdict === 'present' && a && a.verdict === 'none' && a.copy === null && a.elsewhere === null, show(out));
      // 2. A folder above a copy elsewhere narrowed (still readable by the login) mid-request: no longer covering.
      const R = await putFolder({ owner: U.plat.id, name: 'Root', visibility: 'company', min_level: 'sales' });
      const X = await putFolder({ owner: U.plat.id, parent: R, name: 'Old Fields', visibility: 'company', min_level: 'sales' });
      const D2 = await putFolder({ owner: U.plat.id, name: 'New', visibility: 'company', min_level: 'sales' });
      const sha2 = hex(32);
      await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: X, sha: sha2 });
      const b2 = (await have(U.l3, TB, [{ sha256: sha2, name: 'x.pdf', folderId: D2 }])).body.have[0];
      ({ out, holding } = await holdWhile(haveStatement, () => have(U.l3, TB, [{ sha256: sha2, name: 'x.pdf', folderId: D2 }]),
        () => q("UPDATE mathis_library_folders SET visibility = 'division', division = 'turf', min_level = 'full' WHERE id = $1", [R])));
      a = out.body && out.body.have && out.body.have[0];
      assert('a folder above a covering copy narrowed past the run (not past the login) mid-request: elsewhere null — covers reads the chain of that statement, not the tree',
        holding && b2.elsewhere && a && a.elsewhere === null, show(out));
      // 3. That folder narrowed past the login: the copy is not used at all.
      await q("UPDATE mathis_library_folders SET visibility = 'company', division = NULL, min_level = 'sales' WHERE id = $1", [R]);
      ({ out, holding } = await holdWhile(haveStatement, () => have(U.l1, TB, [{ sha256: sha2, name: 'x.pdf', folderId: X }, { sha256: sha2, name: 'x.pdf', folderId: D2 }]),
        () => q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [R])));
      assert('…and narrowed past the login: neither present nor elsewhere',
        holding && out.body.have.every(x => x.verdict === 'none' && x.copy === null && x.elsewhere === null), show(out));
    });

    // ── Caps and input ───────────────────────────────────────────────────
    section('Caps and input');
    await part('caps', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Field 2', visibility: 'company', min_level: 'sales' });
      const G = await putFolder({ owner: U.plat.id, name: 'Elsewhere', visibility: 'company', min_level: 'sales' });
      const sha = hex(32);
      const old = await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: F, sha, createdAgo: 600 });
      await putDocs(Array.from({ length: 30 }, (_, i) => ({ key: `cap${i}`, owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: G, sha })));
      let r = await have(U.l1, TB, [{ sha256: sha, name: 'x.pdf', folderId: F }]);
      assert('30 newer copies elsewhere and the oldest one in the named folder: the named folder\'s copy still decides (present)',
        r.statusCode === 200 && r.body.have[0].verdict === 'present' && r.body.have[0].copy.id === old, show(r));
      // The cap is taken among copies this login may read, and only finished ones: 30 newer private copies
      // of someone else's, or 30 of its own unfinished uploads, in that folder never crowd out the one that decides.
      const shaH = hex(32), shaU = hex(32);
      const oldH = await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: F, sha: shaH, createdAgo: 600 });
      await putDocs(Array.from({ length: 30 }, (_, i) => ({ key: `hid${i}`, owner: U.l3.id, visibility: 'private', folder: F, sha: shaH })));
      const oldU = await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: F, sha: shaU, status: 'failed', code: 'wrong_type', original: false, filename: 'Seed mix.xlsx', createdAgo: 600 });
      await putDocs(Array.from({ length: 30 }, (_, i) => ({ key: `upl${i}`, owner: U.l1.id, visibility: 'private', folder: F, sha: shaU, status: 'uploading', original: false, filename: 'Seed mix.xlsx' })));
      r = await have(U.l1, TB, [{ sha256: shaH, name: 'x.pdf', folderId: F }, { sha256: shaU, name: 'Seed mix.xlsx', folderId: F }]);
      assert('…30 newer copies in that folder the login may not read: the readable older one still decides (present)',
        r.statusCode === 200 && r.body.have[0].verdict === 'present' && r.body.have[0].copy.id === oldH, show(r));
      assert('…30 newer unfinished uploads of its own there: the older copy refused for its type still decides (refused_before)',
        r.statusCode === 200 && r.body.have[1].verdict === 'refused_before' && r.body.have[1].copy.id === oldU, show(r));
      await q("DELETE FROM mathis_library_docs WHERE company_code = $1 AND status = 'uploading'", [CO]);
      // A folder the run has still to make (fresh) holds nothing, whatever id is sent with it.
      r = await have(U.l1, TB, [{ sha256: sha, name: 'x.pdf', folderId: F, fresh: true }]);
      assert('an item for a folder still to be made (fresh): none, even sent with the id of a folder that holds a copy; that copy is elsewhere',
        r.statusCode === 200 && r.body.have[0].verdict === 'none' && r.body.have[0].copy === null && r.body.have[0].fresh === true
          && r.body.have[0].elsewhere && r.body.have[0].elsewhere.id, show(r));
      r = await have(U.l1, TB, [{ sha256: sha, name: 'x.pdf', folderId: F }, { sha256: ' ' + sha.toUpperCase() + ' ', name: 'x.pdf', folderId: String(F) }, { sha256: sha, name: 'y.pdf', folderId: F }]);
      assert('repeats (the same fingerprint, name and folder, however written) answer once; another name is its own item',
        r.statusCode === 200 && r.body.have.length === 2 && r.body.have[0].sha256 === sha && r.body.have[0].folderId === F, show(r));
      const many = Array.from({ length: 200 }, () => ({ sha256: hex(32), name: 'a.pdf', folderId: null }));
      r = await have(U.l1, TB, many);
      assert('200 items: answered, one each, every one none', r.statusCode === 200 && r.body.have.length === 200 && r.body.have.every(x => x.verdict === 'none' && x.folderId === null), show(r));
      const bad = [
        ['an empty list', { items: [] }],
        ['201 items', { items: many.concat([{ sha256: hex(32), name: 'a.pdf' }]) }],
        ['items not a list', { items: { sha256: hex(32), name: 'a.pdf' } }],
        ['no items', { items: undefined }],
        ['an item that is not an object', { items: ['abc'] }],
        ['a fingerprint of 63 characters', { items: [{ sha256: hex(32).slice(1), name: 'a.pdf' }] }],
        ['a fingerprint that is not hex', { items: [{ sha256: 'g'.repeat(64), name: 'a.pdf' }] }],
        ['no name', { items: [{ sha256: hex(32) }] }],
        ['a name that is only a path', { items: [{ sha256: hex(32), name: 'C:\\fakepath\\' }] }],
        ['a folder that is not an id', { items: [{ sha256: hex(32), name: 'a.pdf', folderId: 'abc' }] }],
        ['a visibility that is not one', { filing: { visibility: 'everyone' } }],
        ['no filing at all', { filing: null }],
      ];
      const got = [];
      for (const [label, o] of bad) {
        const body = { action: 'have', filing: TB, items: [{ sha256: hex(32), name: 'a.pdf' }], ...o };
        const x = await post(U.l1.token, body);
        if (x.statusCode !== 400 || typeof x.body.error !== 'string' || !x.body.error) got.push(`${label}: ${show(x)}`);
      }
      assert(`a malformed request is a 400 with a sentence (${bad.length} kinds)`, got.length === 0, got.join(' ;; '));
      r = await have(U.l1, { visibility: 'division', division: 'paving', minLevel: 'basic' }, [{ sha256: hex(32), name: 'a.pdf' }]);
      assert('a filing this login may not file (a division it does not hold): 403 code filing, the start\'s own sentence',
        r.statusCode === 403 && r.body.code === 'filing' && r.body.error === SENT.divHold('document'), show(r));
      r = await have(U.l1, { visibility: 'division', division: 'turf', minLevel: 'full' }, [{ sha256: hex(32), name: 'a.pdf' }]);
      assert('…a level above its own: 403 filing', r.statusCode === 403 && r.body.code === 'filing' && r.body.error === SENT.divLevel('document', 'Turf Management'), show(r));
      r = await have(U.l1, { visibility: 'company', minLevel: 'basic' }, [{ sha256: hex(32), name: 'a.pdf' }]);
      assert('…the whole company, not being a company admin: 403 filing', r.statusCode === 403 && r.body.code === 'filing' && r.body.error === SENT.coAdmin('document'), show(r));
      r = await post(U.field.token, { action: 'have', filing: TB, items: [{ sha256: hex(32), name: 'a.pdf' }] });
      assert('a field login: 403, no library', r.statusCode === 403 && r.body.error === lib.NO_LIBRARY, show(r));
      r = await have(U.l1, TB, [{ sha256: sha, name: 'x.pdf', folderId: 987654321 }]);
      assert('a folder that does not exist (or cannot be read): that item none, never an error that tells them apart', r.statusCode === 200 && r.body.have[0].verdict === 'none' && r.body.have[0].elsewhere && r.body.have[0].elsewhere.id, show(r));
      r = await post(U.l1.token, { action: 'nope' });
      assert('the endpoint\'s list of actions names have', r.statusCode === 400 && /'reread', 'have', 'plan_start'/.test(r.body.error), show(r));
    });

    section('have is read-only, and only finished readable documents count');
    await part('read-only', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Specs', visibility: 'company', min_level: 'sales' });
      const sha = hex(32), shaP = hex(32);
      await putDoc({ owner: U.l1.id, visibility: 'company', min_level: 'sales', folder: F, sha, status: 'uploading' });
      await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: F, sha, status: 'uploading' });
      await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', folder: F, sha, kind: 'plans', status: 'ready' });
      await putDoc({ company: CO2, owner: U.other.id, visibility: 'company', min_level: 'sales', sha, status: 'ready' });
      await putDoc({ owner: U.dual2.id, visibility: 'company', min_level: 'sales', folder: F, sha: shaP, status: 'processing', updatedAgo: 30 });
      const before = await snapshot();
      const answers = [];
      for (let i = 0; i < 12; i++) {
        const u = pick([U.l1, U.l2, U.l3, U.plat]);
        const r = await have(u, pick(filingsOf(u.authz)), [{ sha256: sha, name: 'x.pdf', folderId: F }, { sha256: sha, name: 'x.pdf', folderId: null },
          { sha256: sha, name: 'x.pdf', fresh: true }, { sha256: shaP, name: 'x.pdf', folderId: F }]);
        answers.push(r);
      }
      const after = await snapshot();
      assert('twelve calls change nothing: every row, its updated_at, every folder and every part as before',
        JSON.stringify(before) === JSON.stringify(after) && answers.every(r => r.statusCode === 200), JSON.stringify([before, after]));
      assert('your own unfinished upload, someone else\'s, a plan set and another company\'s copy of the same bytes: none of them is ever there',
        answers.every(r => r.body.have.slice(0, 3).every(x => x.verdict === 'none' && x.copy === null && x.elsewhere === null)), show(answers[0]));
      assert('…someone else\'s copy stuck 30 minutes: none, for everyone (not theirs to finish)', answers.every(r => r.body.have[3].verdict === 'none'), show(answers[0]));
      const r = await have(U.l1, TB, [{ sha256: sha, name: 'x.pdf', folderId: F }]);
      assert('an answer holds only the contract\'s fields', r.statusCode === 200 && JSON.stringify(Object.keys(r.body)) === JSON.stringify(['have'])
        && JSON.stringify(Object.keys(r.body.have[0])) === JSON.stringify(['sha256', 'name', 'folderId', 'fresh', 'verdict', 'copy', 'elsewhere']), show(r));
    });

    // REGRESSION (verify, server nit): a copy failed before error_code was
    // kept, for an upload cut in transit (its parts dropped, no code), was
    // taken as "tried before and refused", so the file was never sent again.
    section('refused_before: only a copy refused for its type, not one cut in transit');
    await part('refused_before', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Refusals', visibility: 'company', min_level: 'sales' });
      const damaged = [
        'The upload is incomplete: 2 of 3 parts arrived. Upload the file again.',
        'Part 1 of the upload is missing. Upload the file again.',
        'Part 0 of the upload is the wrong size. Upload the file again.',
        'The upload is not the size it was declared to be. Upload the file again.',
        'The file arrived damaged (its fingerprint does not match the one sent). Upload it again.',
      ];
      const items = [];
      for (const error of damaged) {
        const sha = hex(32);
        await putDoc({ owner: U.l1.id, ...{ visibility: 'division', division: 'turf', min_level: 'basic' }, folder: F, sha, filename: 'Cut.pdf', status: 'failed', error, original: false });
        items.push({ sha256: sha, name: 'Cut.pdf', folderId: F, want: 'none' });
      }
      for (const [error, code] of [['This file is not a type the library takes.', null], ['This file\'s name says it is .pdf, but its contents are something else. Save it again in the right format and upload that.', null], ['Anything.', 'wrong_type']]) {
        const sha = hex(32);
        await putDoc({ owner: U.l1.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, sha, filename: 'Odd.pdf', status: 'failed', error, code, original: false });
        items.push({ sha256: sha, name: 'Odd.pdf', folderId: F, want: 'refused_before' });
      }
      const sha = hex(32);
      await putDoc({ owner: U.l1.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, sha, filename: 'Cut.pdf', status: 'failed', error: 'Part 1 of the upload is missing. Upload the file again.', code: 'damaged', original: false });
      items.push({ sha256: sha, name: 'Cut.pdf', folderId: F, want: 'none' });
      const r = await have(U.l1, TB, items.map(({ want, ...x }) => x));
      const got = (r.body.have || []).map(x => x.verdict);
      assert(`a failed copy cut in transit before error_code (${damaged.length} sentences, no code) or with code damaged: none (sent again); refused for its type (no code, or wrong_type): refused_before`,
        r.statusCode === 200 && got.length === items.length && items.every((x, i) => got[i] === x.want), JSON.stringify(got));
    });

    // ── start: idempotent on uploadRef ───────────────────────────────────
    section('start with an uploadRef never makes a second upload');
    await part('uploadRef', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Specs', visibility: 'company', min_level: 'sales' });
      const F2 = await putFolder({ owner: U.plat.id, name: 'Other', visibility: 'company', min_level: 'sales' });
      const bytes = Buffer.from('Grading plan: 2% cross slope.\n');
      const base = () => ({ action: 'start', filename: 'Grading plan.txt', sizeBytes: bytes.length, sha256: sha256(bytes), ...TB, folderId: F });
      const rowsOf = async (uid) => (await q("SELECT id, upload_ref FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2 AND status = 'uploading' ORDER BY id", [CO, uid]));
      const ref = hex(16);
      const a = await post(U.l1.token, { ...base(), uploadRef: ref });
      const b = await post(U.l1.token, { ...base(), uploadRef: ref });
      let rows = await rowsOf(U.l1.id);
      assert('the same ref twice in a row: one row, the same answer both times ({ id, partBytes, partCount })',
        a.statusCode === 201 && b.statusCode === 201 && JSON.stringify(a.body) === JSON.stringify(b.body) && rows.length === 1 && rows[0].upload_ref === ref
          && JSON.stringify(Object.keys(a.body)) === JSON.stringify(['id', 'partBytes', 'partCount']), `${show(a)} ${show(b)} ${rows.length}`);
      const differs = [
        ['another name', { filename: 'Other.txt' }],
        ['another size', { sizeBytes: bytes.length + 1 }],
        ['another fingerprint', { sha256: sha256(Buffer.from('x')) }],
        ['another folder', { folderId: F2 }],
        ['the top', { folderId: null }],
        ['another filing', { minLevel: 'sales' }],
        ['private', { visibility: 'private' }],
      ];
      const bad = [];
      for (const [label, o] of differs) {
        const x = await post(U.l1.token, { ...base(), ...o, uploadRef: ref });
        if (!(x.statusCode === 409 && x.body.code === 'ref_conflict' && x.body.error === 'This upload was already started differently. Start it again.')) bad.push(`${label}: ${show(x)}`);
      }
      rows = await rowsOf(U.l1.id);
      assert(`the same ref on anything else (${differs.length} ways): 409 ref_conflict, and still one row`, bad.length === 0 && rows.length === 1, bad.join(' ;; '));
      const otherLogin = await post(U.l2.token, { ...base(), uploadRef: ref });
      assert('another login\'s start with the same ref is its own upload', otherLogin.statusCode === 201 && otherLogin.body.id !== a.body.id, show(otherLogin));
      // Twice at once: both pass the look-up, then meet at the unique index.
      const ref2 = hex(16);
      let arrived = 0, release;
      const gate = new Promise(res => { release = res; });
      const timer = setTimeout(() => release(), 4000);
      HOOK.before = async text => { if (/pg_advisory_xact_lock/.test(text)) { if (++arrived === 2) release(); await gate; } };
      let both;
      try { both = await Promise.all([post(U.l3.token, { ...base(), uploadRef: ref2 }), post(U.l3.token, { ...base(), uploadRef: ref2 })]); }
      finally { clearTimeout(timer); HOOK.before = null; }
      rows = await rowsOf(U.l3.id);
      assert('the same ref twice at once (both past the look-up before either inserts): one row and one id, both answered 201',
        arrived === 2 && both.every(x => x.statusCode === 201) && both[0].body.id === both[1].body.id && rows.length === 1, both.map(show).join(' | '));
      // At the limit: a ref already made answers its row, never the 429.
      await clearCo();
      const F3 = await putFolder({ owner: U.plat.id, name: 'Specs', visibility: 'company', min_level: 'sales' });
      const ref3 = hex(16);
      const first = await post(U.l1.token, { ...base(), folderId: F3, uploadRef: ref3 });
      for (let i = 0; i < 7; i++) await putDoc({ owner: U.l1.id, visibility: 'private', status: 'uploading', original: false });
      const again = await post(U.l1.token, { ...base(), folderId: F3, uploadRef: ref3 });
      const fresh = await post(U.l1.token, { ...base(), folderId: F3, uploadRef: hex(16) });
      assert('holding 8 unfinished: the ref already made answers its row (not 429); a new ref is 429 open_uploads',
        first.statusCode === 201 && again.statusCode === 201 && again.body.id === first.body.id && fresh.statusCode === 429 && fresh.body.code === 'open_uploads'
          && fresh.body.error === SENT.open, `${show(again)} ${show(fresh)}`);
      await q("DELETE FROM mathis_library_docs WHERE owner_id = $1 AND status = 'uploading' AND id <> $2", [U.l1.id, first.body.id]);
      // REGRESSION (verify, server 1): a retry that looked its ref up before
      // the first try's row landed, the login at 7: the first takes the 8th
      // place, and the retry was answered 429 — the page then started the
      // file again under a new ref and the first row was left for a day.
      const raced = [];
      for (const [where, match] of [
        ['held at its sweep (before the count)', text => /^\s*DELETE FROM mathis_library_docs\s+WHERE company_code = \$1 AND owner_id = \$2\s+AND status = 'uploading' AND created_at </.test(text)],
        ['held at the lock (the insert under the limit)', text => /pg_advisory_xact_lock/.test(text)],
      ]) {
        await q('DELETE FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2', [CO, U.l3.id]);
        for (let i = 0; i < 7; i++) await putDoc({ owner: U.l3.id, visibility: 'private', status: 'uploading', original: false });
        const refR = hex(16);
        let firstTry = null;
        const { out, holding } = await holdWhile(match, () => post(U.l3.token, { ...base(), folderId: F3, uploadRef: refR }),
          async () => { firstTry = await post(U.l3.token, { ...base(), folderId: F3, uploadRef: refR }); });
        const n = (await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE owner_id = $1 AND upload_ref = $2', [U.l3.id, refR]))[0].n;
        const open = (await q("SELECT count(*)::int AS n FROM mathis_library_docs WHERE owner_id = $1 AND status = 'uploading'", [U.l3.id]))[0].n;
        raced.push({ ok: holding && firstTry && firstTry.statusCode === 201 && out.statusCode === 201 && out.body.id === firstTry.body.id && n === 1 && open === 8,
          seen: `${where}: first ${firstTry && show(firstTry)} retry ${show(out)} rows ${n} open ${open}` });
      }
      assert('7 unfinished, the retry past its look-up before the first try\'s row landed (held at the sweep, or at the lock): the retry gets that row (201, the same id), never 429; one row, 8 open',
        raced.every(x => x.ok), raced.map(x => x.seen).join(' ;; '));
      await q('DELETE FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2', [CO, U.l3.id]);
      // Without a ref, or with one an older page could never send: as before.
      const n1 = await post(U.l1.token, { ...base(), folderId: F3 });
      const n2 = await post(U.l1.token, { ...base(), folderId: F3 });
      const n3 = await post(U.l1.token, { ...base(), folderId: F3, uploadRef: ref3.toUpperCase() });
      const n4 = await post(U.l1.token, { ...base(), folderId: F3, uploadRef: ref3.toUpperCase() });
      assert('no ref: two starts are two uploads, exactly as today; a ref not 32 lowercase hex is ignored (two more)',
        [n1, n2, n3, n4].every(x => x.statusCode === 201) && new Set([n1, n2, n3, n4].map(x => x.body.id)).size === 4
          && (await rowsOf(U.l1.id)).length === 5, [n1, n2, n3, n4].map(show).join(' | '));
      // A finished upload's ref, sent again: not the same start any more.
      const fin = first.body.id;
      await call({ method: 'PUT', token: U.l1.token, query: { id: String(fin), part: '0' }, body: { data: bytes.toString('base64') } });
      const done = await post(U.l1.token, { action: 'finish', id: fin });
      const late = await post(U.l1.token, { ...base(), folderId: F3, uploadRef: ref3 });
      assert('the ref of an upload that has finished: 409 ref_conflict, no new row', done.statusCode === 200 && done.body.document.status === 'ready'
        && late.statusCode === 409 && late.body.code === 'ref_conflict', show(late));
      // A ref more than a day old: swept with its row by the start itself, and a new upload made.
      const ref4 = hex(16);
      const old = await post(U.l2.token, { ...base(), folderId: F3, uploadRef: ref4 });
      await q("UPDATE mathis_library_docs SET created_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [old.body.id]);
      const renewed = await post(U.l2.token, { ...base(), folderId: F3, uploadRef: ref4 });
      const gone = await q('SELECT id FROM mathis_library_docs WHERE id = $1', [old.body.id]);
      assert('a ref whose upload is more than a day old: that one swept, a new one made under the same ref', renewed.statusCode === 201 && renewed.body.id !== old.body.id && gone.length === 0, show(renewed));
      const ref6 = hex(16);
      const s6 = await post(U.l2.token, { ...base(), folderId: F3, uploadRef: ref6 });
      await call({ method: 'PUT', token: U.l2.token, query: { id: String(s6.body.id), part: '0' }, body: { data: bytes.toString('base64') } });
      const f6 = await post(U.l2.token, { action: 'finish', id: s6.body.id });
      await q("UPDATE mathis_library_docs SET created_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [s6.body.id]);
      const r6 = await post(U.l2.token, { ...base(), folderId: F3, uploadRef: ref6 });
      assert('…a ref whose upload finished more than a day ago (kept, so it holds the ref): 409 ref_conflict, never a 500',
        f6.statusCode === 200 && r6.statusCode === 409 && r6.body.code === 'ref_conflict', show(r6));
      // A start whose folder was narrowed after its first try made the row: the retry still gets that row back.
      const F4 = await putFolder({ owner: U.plat.id, name: 'Narrowed later', visibility: 'company', min_level: 'sales' });
      const ref5 = hex(16);
      const s1 = await post(U.l1.token, { ...base(), folderId: F4, uploadRef: ref5 });
      await q("UPDATE mathis_library_folders SET visibility = 'division', division = 'turf', min_level = 'full' WHERE id = $1", [F4]);
      const s2 = await post(U.l1.token, { ...base(), folderId: F4, uploadRef: ref5 });
      const s3 = await post(U.l1.token, { ...base(), folderId: F4, uploadRef: hex(16) });
      assert('a retry after the folder was narrowed past the login: the row the first try made (so the page can take it back); a new start 404 no_folder',
        s1.statusCode === 201 && s2.statusCode === 201 && s2.body.id === s1.body.id && s3.statusCode === 404 && s3.body.code === 'no_folder', `${show(s2)} ${show(s3)}`);
    });

    // ── folder_create: idempotent on createRef ───────────────────────────
    // REGRESSION (verify, page 2): a folder_create whose answer was lost on a
    // reused connection is sent again by the browser itself, unseen by the
    // page, and made a second, empty folder of the same name, which a later
    // run then filled. The folder upload's createRef makes that resend give
    // the same folder back.
    section('folder_create with a createRef never makes a second folder');
    await part('createRef', async () => {
      await clearCo();
      const P = await putFolder({ owner: U.plat.id, name: 'Specs', visibility: 'company', min_level: 'sales' });
      const P2 = await putFolder({ owner: U.plat.id, name: 'Other', visibility: 'company', min_level: 'sales' });
      const mk = (u, o) => post(u.token, { action: 'folder_create', name: 'Field 1', parentId: P, ...TB, ...o });
      const foldersOf = async uid => q('SELECT id, name, create_ref FROM mathis_library_folders WHERE company_code = $1 AND owner_id = $2 ORDER BY id', [CO, uid]);
      const ref = hex(16);
      const a = await mk(U.l1, { createRef: ref });
      const b = await mk(U.l1, { createRef: ref });
      let rows = await foldersOf(U.l1.id);
      assert('the same createRef twice: one folder, the same answer both times (201 { folder })',
        a.statusCode === 201 && b.statusCode === 201 && JSON.stringify(a.body) === JSON.stringify(b.body) && rows.length === 1 && rows[0].create_ref === ref
          && JSON.stringify(Object.keys(a.body)) === JSON.stringify(['folder']), `${show(a)} ${show(b)} ${rows.length}`);
      const bad = [];
      for (const [label, o] of [['another name', { name: 'Field 2' }], ['another parent', { parentId: P2 }], ['the top', { parentId: null }],
        ['another filing', { minLevel: 'sales' }], ['private', { visibility: 'private', division: undefined, minLevel: undefined }]]) {
        const x = await mk(U.l1, { ...o, createRef: ref });
        if (!(x.statusCode === 409 && x.body.code === 'ref_conflict' && x.body.error === 'This folder was already made differently. Upload the folder again.')) bad.push(`${label}: ${show(x)}`);
      }
      rows = await foldersOf(U.l1.id);
      assert('the same createRef on anything else: 409 ref_conflict, and still one folder', bad.length === 0 && rows.length === 1, bad.join(' ;; '));
      const theirs = await mk(U.l2, { createRef: ref });
      assert('another login\'s create with the same ref is its own folder', theirs.statusCode === 201 && theirs.body.folder.id !== a.body.folder.id, show(theirs));
      // Twice at once: both past the look-up, then at the unique index.
      const ref2 = hex(16);
      let arrived = 0, release;
      const gate = new Promise(res => { release = res; });
      const timer = setTimeout(() => release(), 4000);
      HOOK.before = async text => { if (/^\s*INSERT INTO mathis_library_folders/.test(text)) { if (++arrived === 2) release(); await gate; } };
      let both;
      try { both = await Promise.all([mk(U.l3, { createRef: ref2 }), mk(U.l3, { createRef: ref2 })]); }
      finally { clearTimeout(timer); HOOK.before = null; }
      rows = await foldersOf(U.l3.id);
      assert('the same createRef twice at once (both past the look-up): one folder, both answered 201 with it',
        arrived === 2 && both.every(x => x.statusCode === 201) && both[0].body.folder.id === both[1].body.folder.id && rows.length === 1, both.map(show).join(' | '));
      // Without one (every page but the folder upload), or with one no page sends: as today.
      const n1 = await mk(U.dual, {});
      const n2 = await mk(U.dual, {});
      const n3 = await mk(U.dual, { createRef: ref.toUpperCase() });
      const n4 = await mk(U.dual, { createRef: ref.toUpperCase() });
      rows = await foldersOf(U.dual.id);
      assert('no createRef: two creates are two folders of one name, as today; a ref not 32 lowercase hex is ignored (two more)',
        [n1, n2, n3, n4].every(x => x.statusCode === 201) && new Set([n1, n2, n3, n4].map(x => x.body.folder.id)).size === 4 && rows.length === 4
          && rows.every(r => r.create_ref === null), [n1, n2, n3, n4].map(show).join(' | '));
      // Renamed since: no longer the same create.
      await q("UPDATE mathis_library_folders SET name = 'Field 1 (old)' WHERE id = $1", [a.body.folder.id]);
      const renamed = await mk(U.l1, { createRef: ref });
      assert('…the folder renamed since: the same ref is 409 ref_conflict, nothing made', renamed.statusCode === 409 && renamed.body.code === 'ref_conflict' && (await foldersOf(U.l1.id)).length === 1, show(renamed));
      // Its parent narrowed past the login after the first try made it: the
      // retry still gets it (the run then stops at its first file, no_folder).
      const N = await putFolder({ owner: U.plat.id, name: 'Narrowed later', visibility: 'company', min_level: 'sales' });
      const ref3 = hex(16);
      const c1 = await mk(U.l1, { parentId: N, createRef: ref3 });
      await q("UPDATE mathis_library_folders SET visibility = 'division', division = 'turf', min_level = 'full' WHERE id = $1", [N]);
      const c2 = await mk(U.l1, { parentId: N, createRef: ref3 });
      const c3 = await mk(U.l1, { parentId: N, createRef: hex(16) });
      assert('a retry after the parent was narrowed past the login: the folder the first try made; a new create 404 no_folder',
        c1.statusCode === 201 && c2.statusCode === 201 && c2.body.folder.id === c1.body.folder.id && c3.statusCode === 404 && c3.body.code === 'no_folder', `${show(c2)} ${show(c3)}`);
      // The schema: two statements right after the folders section (the
      // library's trash follows them: scripts/test-mathis-library-trash.js).
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(x => x.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      const refAt = all.findIndex(x => /^ALTER TABLE mathis_library_folders ADD COLUMN IF NOT EXISTS create_ref TEXT$/.test(x));
      assert('the schema: create_ref TEXT and its unique index where set, two statements right after the folders section, additive',
        refAt > 0 && /^CREATE UNIQUE INDEX IF NOT EXISTS idx_mathis_library_folders_ref\s+ON mathis_library_folders \(company_code, owner_id, create_ref\)\s+WHERE create_ref IS NOT NULL$/.test(all[refAt + 1])
          && /idx_mathis_library_docs_folder/.test(all[refAt - 1]), all.slice(Math.max(0, refAt - 1), refAt + 2).map(x => x.slice(0, 80)).join(' | '));
      const raw = fs.readFileSync(root('neon-schema.sql'), 'utf8');
      const tail = raw.slice(raw.lastIndexOf('idx_mathis_library_docs_folder'));
      assert('…no semicolon in any comment line near them', tail.split('\n').filter(l => l.trim().startsWith('--')).every(l => !l.includes(';')), tail.slice(0, 200));
      const col = await q(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'mathis_library_folders' AND column_name = 'create_ref'`);
      const idx = await q(`SELECT indexdef FROM pg_indexes WHERE tablename = 'mathis_library_folders' AND indexname = 'idx_mathis_library_folders_ref'`);
      assert('…a nullable TEXT with no default, and a unique partial index', col.length === 1 && col[0].data_type === 'text' && col[0].is_nullable === 'YES' && col[0].column_default == null
        && idx.length === 1 && /UNIQUE INDEX/.test(idx[0].indexdef) && /WHERE \(create_ref IS NOT NULL\)/.test(idx[0].indexdef), JSON.stringify([col, idx]));
    });

    // ── GET ?folder= ─────────────────────────────────────────────────────
    section('GET ?folder=: one folder\'s documents, by the read rule');
    await part('folder listing', async () => {
      await clearCo();
      const folders = new Map();
      const ids = [];
      for (let i = 0; i < 24; i++) {
        const parent = i > 0 && rng() < 0.7 ? pick(ids.filter(id => folders.get(id)._depth < 8)) : null;
        const filing = pick(FILINGS);
        const owner = pick(people).id;
        const id = await putFolder({ parent, owner, name: `f${i}`, ...filing });
        folders.set(id, { id, parent_id: parent, owner_id: owner, company_code: CO, ...filing, _depth: parent == null ? 1 : folders.get(parent)._depth + 1 });
        ids.push(id);
      }
      const docs = Array.from({ length: 160 }, (_, i) => ({ key: `fl${i}`, company_code: CO, owner_id: pick(people).id, ...pick(FILINGS),
        folder_id: rng() < 0.2 ? null : pick(ids), status: rng() < 0.15 ? 'uploading' : 'ready' }));
      const map = await putDocs(docs.map(d => ({ key: d.key, owner: d.owner_id, visibility: d.visibility, division: d.division, min_level: d.min_level, folder: d.folder_id, status: d.status, sha: hex(32) })));
      for (const d of docs) d.id = map.get(d.key);
      const foreign = await putFolder({ company: CO2, owner: U.other.id, visibility: 'company', min_level: 'sales' });
      const wrong = [];
      let pairs = 0, refused = 0;
      for (const u of people) {
        for (const id of ids.concat(['top', foreign])) {
          const r = await call({ token: u.token, query: { folder: String(id) } });
          const fid = id === 'top' ? null : id;
          const readable = id === 'top' || (id !== foreign && oracleFolder(u.authz, id, folders));
          pairs++;
          if (!readable) {
            refused++;
            if (!(r.statusCode === 404 && r.body.code === 'no_folder' && r.body.error === 'No such folder.' && !('documents' in r.body))) wrongs(wrong, `${u.key} × ${id}: ${show(r)}`);
            continue;
          }
          const want = docs.filter(d => d.folder_id === fid && oracleDoc(u.authz, d, folders)).map(d => d.id).sort((x, y) => x - y);
          const got = (r.body.documents || []).map(d => d.id).sort((x, y) => x - y);
          if (r.statusCode !== 200 || r.body.folder !== fid || JSON.stringify(got) !== JSON.stringify(want) || 'truncated' in r.body
            || !(r.body.documents || []).every(d => d.folderId === fid)) wrongs(wrong, `${u.key} × ${id}: got ${got.length} want ${want.length} ${show(r)}`);
        }
      }
      assert(`every login × every folder (and the top, and another company's): exactly the readable documents in it, or 404 no_folder (${pairs} pairs, ${refused} refused)`,
        wrong.length === 0 && pairs > 200 && refused > 20, wrong.slice(0, 3).join(' ;; '));
      let r = await call({ token: U.l1.token, query: { folder: 'nope' } });
      const r2 = await call({ token: U.l1.token, query: { folder: '0' } });
      assert('a folder that is not an id (nor top): 400 with a sentence', r.statusCode === 400 && /folder must be a folder id, or top/.test(r.body.error) && r2.statusCode === 400, show(r));
      r = await call({ token: U.l1.token, query: { folder: 'TOP' } });
      assert('top, in any case: { folder: null, documents }', r.statusCode === 200 && r.body.folder === null && Array.isArray(r.body.documents), show(r));

      // The drawer's case: 1,050 newer documents elsewhere, a folder's own 20 older ones.
      await clearCo();
      const W = await putFolder({ owner: U.plat.id, name: 'Archive', visibility: 'company', min_level: 'sales' });
      await putDocs(Array.from({ length: 1050 }, (_, i) => ({ key: `new${i}`, owner: U.plat.id, visibility: 'company', min_level: 'sales', sha: hex(32), createdAgo: i % 60 })));
      const own = await putDocs(Array.from({ length: 20 }, (_, i) => ({ key: `old${i}`, owner: U.plat.id, visibility: 'company', min_level: 'sales', folder: W, sha: hex(32), createdAgo: 5000 + i })));
      // …and 1,001 newer ones in that folder the login may not read (someone else's private ones): they never take its places.
      await putDocs(Array.from({ length: 1001 }, (_, i) => ({ key: `priv${i}`, owner: U.l3.id, visibility: 'private', folder: W, sha: hex(32), createdAgo: i % 60 })));
      const main = await call({ token: U.l1.token });
      r = await call({ token: U.l1.token, query: { folder: String(W) } });
      assert('1,050 newer documents elsewhere: the main listing is cut (truncated) and holds none of the folder\'s 20 older ones…',
        main.body.truncated === true && main.body.documents.filter(d => d.folderId === W).length === 0, `${main.body.documents.length}`);
      assert('…?folder= gives all 20, newest first, with no truncated field (the 1,001 newer ones there it may not read take none of its places)', r.statusCode === 200 && r.body.documents.length === 20 && !('truncated' in r.body)
        && JSON.stringify(r.body.documents.map(d => d.id)) === JSON.stringify([...own.values()]), show(r));
      r = await call({ token: U.l1.token, query: { folder: 'top' } });
      assert('the top past 1,000: the newest 1,000 and truncated: true', r.statusCode === 200 && r.body.documents.length === 1000 && r.body.truncated === true, `${r.statusCode} ${r.body.documents && r.body.documents.length}`);
      // EXPLAIN: the per-folder read uses the folder index (the scan of a small table is turned off, so this does not flake).
      const small = await putFolder({ owner: U.plat.id, name: 'Small', visibility: 'company', min_level: 'sales' });
      for (let i = 0; i < 3; i++) await putDoc({ owner: U.plat.id, visibility: 'company', min_level: 'sales', folder: small, sha: hex(32) });
      await q('ANALYZE mathis_library_docs');
      let captured = null;
      HOOK.seen = (text, params) => { if (/d\.folder_id = \$\d+\s+ORDER BY d\.created_at DESC/.test(text)) captured = { text, params }; };
      await lib.folderListing(as(U.l1.authz), U.l1.authz, String(small));
      HOOK.seen = null;
      const c1 = await pool.connect();
      let plan = '';
      try {
        await c1.query('SET enable_seqscan = off');
        plan = (await c1.query({ text: 'EXPLAIN ' + captured.text, values: captured.params })).rows.map(x => x['QUERY PLAN']).join('\n');
      } finally { await c1.query('RESET enable_seqscan').catch(() => {}); c1.release(); }
      assert('EXPLAIN of ?folder= for a folder of 3 among 2,000 (sequential scans off): idx_mathis_library_docs_folder', /idx_mathis_library_docs_folder/.test(plan), plan.slice(0, 400));

      // A folder narrowed past the login between the tree read and the rows: nothing in it served.
      await clearCo();
      const S = await putFolder({ owner: U.plat.id, name: 'Shelf', visibility: 'company', min_level: 'sales' });
      await putDoc({ owner: U.plat.id, visibility: 'company', min_level: 'sales', folder: S, title: 'Secret zqshelf' });
      const pre = await call({ token: U.l1.token, query: { folder: String(S) } });
      const { out, holding } = await holdWhile(text => /d\.folder_id = \$\d+\s+ORDER BY d\.created_at DESC/.test(text),
        () => call({ token: U.l1.token, query: { folder: String(S) } }),
        () => q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [S]));
      assert('a folder narrowed past the login between its tree read and its rows: the documents in it are not served',
        holding && pre.body.documents.length === 1 && out.statusCode === 200 && out.body.documents.length === 0 && !JSON.stringify(out.body).includes('zqshelf'), show(out));
    });

    // ── have's statement uses the fingerprint index ──────────────────────
    section('The fingerprint index');
    await part('explain have', async () => {
      await clearCo();
      await putDocs(Array.from({ length: 800 }, (_, i) => ({ key: `ix${i}`, owner: U.plat.id, visibility: 'company', min_level: 'sales', sha: hex(32) })));
      await q('ANALYZE mathis_library_docs');
      let captured = null;
      HOOK.seen = (text, params) => { if (/row_number\(\) OVER \(PARTITION BY d\.sha256/.test(text)) captured = { text, params }; };
      await lib.haveFiles(as(U.l1.authz), U.l1.authz, { filing: TB, items: [{ sha256: hex(32), name: 'a.pdf', folderId: null }] });
      HOOK.seen = null;
      const c1 = await pool.connect();
      let plan = '';
      try {
        await c1.query('SET enable_seqscan = off');
        plan = (await c1.query({ text: 'EXPLAIN ' + captured.text, values: captured.params })).rows.map(x => x['QUERY PLAN']).join('\n');
      } finally { await c1.query('RESET enable_seqscan').catch(() => {}); c1.release(); }
      assert('EXPLAIN of have\'s statement (sequential scans off): idx_mathis_library_docs_sha', captured && /idx_mathis_library_docs_sha/.test(plan), plan.slice(0, 500));
    });

    // ── GET ?unfinished=1 ────────────────────────────────────────────────
    section('GET ?unfinished=1: the login\'s own unfinished uploads');
    await part('unfinished', async () => {
      await clearCo();
      const P = await putFolder({ owner: U.plat.id, name: 'Private to someone', visibility: 'private' });
      const O = await putFolder({ owner: U.plat.id, name: 'Open', visibility: 'company', min_level: 'sales' });
      const a = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'uploading', title: 'Oldest', filename: 'oldest.pdf', createdAgo: 300 });
      const b = await putDoc({ owner: U.l1.id, visibility: 'company', min_level: 'sales', status: 'uploading', title: 'Set', filename: 'Set', kind: 'plans', createdAgo: 47, folder: O });
      const c = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'uploading', title: 'In a hidden folder', createdAgo: 5, folder: P });
      await putDoc({ owner: U.l1.id, visibility: 'private', status: 'ready', createdAgo: 400 });
      await putDoc({ owner: U.l1.id, visibility: 'private', status: 'processing', createdAgo: 400 });
      await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', status: 'uploading', createdAgo: 500 });
      await putDoc({ company: CO2, owner: U.l1.id, visibility: 'company', min_level: 'sales', status: 'uploading', createdAgo: 600 });
      const r = await call({ token: U.l1.token, query: { unfinished: '1' } });
      const list = r.body.unfinished || [];
      assert('only this login\'s own uploading rows, oldest first (not finished ones, not a colleague\'s, not another company\'s)',
        r.statusCode === 200 && JSON.stringify(list.map(x => x.id)) === JSON.stringify([a, b, c]), show(r));
      assert('…minutes by the database\'s clock, plan sets flagged, a folder named only where the login may read it',
        list[0] && list[0].minutes === 300 && list[1].minutes === 47 && list[1].plan === true && list[0].plan === false && list[1].folderId === O && list[2].folderId === null
          && list[0].title === 'Oldest' && list[0].filename === 'oldest.pdf' && !isNaN(Date.parse(list[0].createdAt))
          && JSON.stringify(Object.keys(list[0])) === JSON.stringify(['id', 'title', 'filename', 'plan', 'folderId', 'createdAt', 'minutes']), show(r));
      const before = await snapshot();
      await call({ token: U.l1.token, query: { unfinished: '1' } });
      assert('…and reading it changes nothing', JSON.stringify(before) === JSON.stringify(await snapshot()));
    });

    // ── DELETE ?ifUploading=1 ────────────────────────────────────────────
    section('DELETE ?ifUploading=1 never deletes a finished document');
    await part('ifUploading', async () => {
      await clearCo();
      const del = (u, id, flag) => call({ method: 'DELETE', token: u.token, query: flag === undefined ? { id: String(id) } : { id: String(id), ifUploading: flag } });
      const alive = async id => (await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE id = $1', [id]))[0].n === 1;
      const up = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'uploading' });
      let r = await del(U.l1, up, '1');
      assert('an unfinished upload: deleted, { ok: true, id }', r.statusCode === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, id: up }) && !(await alive(up)), show(r));
      for (const status of ['processing', 'ready', 'no_text', 'failed']) {
        const id = await putDoc({ owner: U.l1.id, visibility: 'private', status });
        r = await del(U.l1, id, '1');
        assert(`a ${status} one: 409 not_uploading, kept`, r.statusCode === 409 && r.body.code === 'not_uploading'
          && r.body.error === 'This upload has already been finished, so it was not deleted.' && await alive(id), show(r));
      }
      const ready = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'ready' });
      r = await del(U.l1, ready, '0');
      const r2 = await del(U.l1, await putDoc({ owner: U.l1.id, visibility: 'private', status: 'ready' }));
      // Lane D0: a finished one deleted goes to the trash (its row kept, read by nobody).
      const binned = async id => (await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE id = $1 AND deleted_at IS NOT NULL', [id]))[0].n === 1;
      assert('without the flag (or with 0): as today, a finished one deleted (to the trash)', r.statusCode === 200 && r.body.trashed === true && r2.statusCode === 200 && r2.body.trashed === true
        && await binned(ready), `${show(r)} ${show(r2)}`);
      const theirs = await putDoc({ owner: U.l2.id, visibility: 'company', min_level: 'sales', status: 'uploading' });
      r = await del(U.l1, theirs, '1');
      assert('someone else\'s unfinished upload: 404, as for none at all', r.statusCode === 404 && await alive(theirs), show(r));
      // Finished between the read and the delete: the statement itself refuses.
      const racing = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'uploading' });
      const { out, holding } = await holdWhile(text => /^\s*DELETE FROM mathis_library_docs d/.test(text),
        () => del(U.l1, racing, '1'),
        () => q("UPDATE mathis_library_docs SET status = 'processing', updated_at = NOW() WHERE id = $1", [racing]));
      assert('claimed by its finish between the read and the delete: 409 not_uploading, kept', holding && out.statusCode === 409 && out.body.code === 'not_uploading' && await alive(racing), show(out));
      // REGRESSION (verify, server 2): one's own unfinished upload in a folder
      // narrowed past one since the start answered 404 and stayed, holding a
      // place of the 8 for a day, while the page counted it as taken back.
      const later = await putFolder({ owner: U.plat.id, name: 'Narrowed mid-run', visibility: 'company', min_level: 'sales' });
      const txt = Buffer.from('Taken back.\n');
      const st = await post(U.l1.token, { action: 'start', filename: 'Back.txt', sizeBytes: txt.length, sha256: sha256(txt), ...TB, folderId: later });
      await q("UPDATE mathis_library_folders SET visibility = 'division', division = 'turf', min_level = 'full' WHERE id = $1", [later]);
      const listed = await call({ token: U.l1.token, query: { unfinished: '1' } });
      r = await del(U.l1, st.body.id, '1');
      const putAfter = await call({ method: 'PUT', token: U.l1.token, query: { id: String(st.body.id), part: '0' }, body: { data: txt.toString('base64') } });
      const finAfter = await post(U.l1.token, { action: 'finish', id: st.body.id });
      assert('one\'s own unfinished upload in a folder narrowed past one since: listed (folderId null), taken back (200), and a part or finish after it 404',
        st.statusCode === 201 && (listed.body.unfinished || []).some(x => x.id === st.body.id && x.folderId === null)
          && r.statusCode === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, id: st.body.id }) && !(await alive(st.body.id))
          && putAfter.statusCode === 404 && finAfter.statusCode === 404, `${show(r)} ${show(putAfter)} ${show(finAfter)}`);
      const st2 = await post(U.l1.token, { action: 'start', filename: 'Back.txt', sizeBytes: txt.length, sha256: sha256(txt), ...TB, folderId: later }).catch(e => e);
      const plainDel = await (async () => {
        const id = await putDoc({ owner: U.l1.id, visibility: 'division', division: 'turf', min_level: 'basic', status: 'uploading', folder: later });
        const x = await del(U.l1, id);
        return { x, kept: await alive(id) };
      })();
      assert('…without the flag, one\'s own row in a folder one cannot read is still 404 and kept (only the take-back reaches it)',
        st2.statusCode === 404 && plainDel.x.statusCode === 404 && plainDel.kept, `${show(st2)} ${show(plainDel.x)}`);
      const fin = await putDoc({ owner: U.l1.id, visibility: 'division', division: 'turf', min_level: 'basic', status: 'ready', folder: later });
      r = await del(U.l1, fin, '1');
      assert('…a finished one of one\'s own there: 404 as before (nothing finished is reached through the take-back)', r.statusCode === 404 && await alive(fin), show(r));
      const othersHidden = await putDoc({ owner: U.l2.id, visibility: 'division', division: 'turf', min_level: 'basic', status: 'uploading', folder: later });
      r = await del(U.l1, othersHidden, '1');
      assert('…someone else\'s unfinished upload there: 404, kept', r.statusCode === 404 && await alive(othersHidden), show(r));
      // REGRESSION (verify, server nit): the flag empty, or in another letter
      // case, fell back to the plain DELETE and deleted a finished document.
      const mine1 = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'ready' });
      const mine2 = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'ready' });
      const mine3 = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'ready' });
      const e1 = await call({ method: 'DELETE', token: U.l1.token, query: { id: String(mine1), ifUploading: '' } });
      const e2 = await call({ method: 'DELETE', token: U.l1.token, query: { id: String(mine2), ifuploading: '1' } });
      const e3 = await call({ method: 'DELETE', token: U.l1.token, query: { id: String(mine3), IFUPLOADING: 'yes' } });
      assert('the flag empty, or named in another letter case: still the flag (409 not_uploading, kept); only 0 or false turn it off',
        [e1, e2, e3].every(x => x.statusCode === 409 && x.body.code === 'not_uploading') && await alive(mine1) && await alive(mine2) && await alive(mine3),
        [e1, e2, e3].map(show).join(' | '));
      const off = await putDoc({ owner: U.l1.id, visibility: 'private', status: 'ready' });
      r = await call({ method: 'DELETE', token: U.l1.token, query: { id: String(off), ifUploading: 'FALSE' } });
      assert('…ifUploading=FALSE: as today, deleted (to the trash)', r.statusCode === 200 && r.body.trashed === true && await binned(off), show(r));
    });

    // ── The codes, beside sentences unchanged ────────────────────────────
    section('Codes beside the same sentences');
    await part('codes', async () => {
      await clearCo();
      const bytes = Buffer.from('x');
      const st0 = o => ({ action: 'start', filename: 'a.txt', sizeBytes: 1, sha256: sha256(bytes), ...o });
      const check = (label, r, status, code, sentence) => assert(`${label}: ${status} ${code}, the sentence as before`,
        r.statusCode === status && r.body.code === code && r.body.error === sentence, show(r));
      // filing (resolveTarget), at start, folder_create, have and plan_start.
      check('start, a division not held', await post(U.l1.token, st0({ visibility: 'division', division: 'paving' })), 403, 'filing', SENT.divHold('document'));
      check('start, a level above one\'s own', await post(U.l1.token, st0({ visibility: 'division', division: 'turf', minLevel: 'full' })), 403, 'filing', SENT.divLevel('document', 'Turf Management'));
      check('start, the company by a non-admin', await post(U.l1.token, st0({ visibility: 'company' })), 403, 'filing', SENT.coAdmin('document'));
      check('start, the company above one\'s best level', await post(U.coAdm.token, st0({ visibility: 'company', minLevel: 'full' })), 403, 'filing', SENT.coLevel('document'));
      check('folder_create, a division not held', await post(U.l1.token, { action: 'folder_create', name: 'X', visibility: 'division', division: 'paving' }), 403, 'filing', SENT.divHold('folder'));
      check('plan_start, a division not held', await post(U.l1.token, { action: 'plan_start', visibility: 'division', division: 'paving', minLevel: 'basic', sheets: [{ seq: 1, name: 'A1.pdf', sizeBytes: 1, sha256: sha256(bytes) }] }), 403, 'filing', SENT.divHold('plan set'));
      // not_within.
      const narrow = await putFolder({ owner: U.plat.id, name: 'Turf only', visibility: 'division', division: 'turf', min_level: 'basic' });
      check('start, wider than its folder', await post(U.plat.token, st0({ visibility: 'company', minLevel: 'basic', folderId: narrow })), 400, 'not_within', SENT.notWithin('file', 'Turf Management — level 1 and up'));
      check('folder_create, wider than its parent', await post(U.plat.token, { action: 'folder_create', name: 'X', parentId: narrow, visibility: 'company', minLevel: 'basic' }), 400, 'not_within', SENT.notWithin('folder', 'Turf Management — level 1 and up'));
      check('plan_start, wider than its folder', await post(U.plat.token, { action: 'plan_start', visibility: 'company', minLevel: 'basic', folderId: narrow, sheets: [{ seq: 1, name: 'A1.pdf', sizeBytes: 1, sha256: sha256(bytes) }] }), 400, 'not_within', SENT.notWithin('file', 'Turf Management — level 1 and up'));
      // no_folder.
      const hidden = await putFolder({ owner: U.plat.id, name: 'Not yours', visibility: 'private' });
      check('start, a folder the login cannot read', await post(U.l1.token, st0({ ...TB, folderId: hidden })), 404, 'no_folder', SENT.noFolder);
      check('start, a folder that does not exist', await post(U.l1.token, st0({ ...TB, folderId: 99999999 })), 404, 'no_folder', SENT.noFolder);
      check('folder_create, a parent the login cannot read', await post(U.l1.token, { action: 'folder_create', name: 'X', parentId: hidden, ...TB }), 404, 'no_folder', SENT.noFolder);
      // too_deep.
      let parent = null;
      for (let i = 0; i < 8; i++) parent = await putFolder({ owner: U.plat.id, parent, name: `deep ${i}`, visibility: 'company', min_level: 'sales' });
      check('folder_create, a ninth level', await post(U.l1.token, { action: 'folder_create', name: 'X', parentId: parent, ...TB }), 400, 'too_deep', SENT.tooDeep);
      // changed: the folder re-filed between the tree read and the write (start and folder_create).
      const shelf = await putFolder({ owner: U.plat.id, name: 'Shelf', visibility: 'company', min_level: 'sales' });
      let { out, holding } = await holdWhile(text => /^\s*INSERT INTO mathis_library_docs/.test(text),
        () => post(U.l1.token, st0({ ...TB, folderId: shelf })),
        () => q("UPDATE mathis_library_folders SET min_level = 'basic' WHERE id = $1", [shelf]));
      assert('start, its folder re-filed between the read and the write: 409 changed, the sentence as before', holding && out.statusCode === 409 && out.body.code === 'changed' && out.body.error === SENT.changed, show(out));
      ({ out, holding } = await holdWhile(text => /^\s*INSERT INTO mathis_library_folders/.test(text),
        () => post(U.l1.token, { action: 'folder_create', name: 'Inner', parentId: shelf, ...TB }),
        () => q("UPDATE mathis_library_folders SET min_level = 'sales' WHERE id = $1", [shelf])));
      assert('folder_create, its parent re-filed between the read and the write: 409 changed', holding && out.statusCode === 409 && out.body.code === 'changed' && out.body.error === SENT.changed, show(out));
      // open_uploads, at start and plan_start.
      for (let i = 0; i < 8; i++) await putDoc({ owner: U.l3.id, visibility: 'private', status: 'uploading', original: false });
      check('start, 8 unfinished already', await post(U.l3.token, st0({ visibility: 'private' })), 429, 'open_uploads', SENT.open);
      check('plan_start, 8 unfinished already', await post(U.l3.token, { action: 'plan_start', visibility: 'private', sheets: [{ seq: 1, name: 'A1.pdf', sizeBytes: 1, sha256: sha256(bytes) }] }), 429, 'open_uploads', SENT.open);
      // too_many_folders.
      await q(`INSERT INTO mathis_library_folders (company_code, owner_id, name, visibility, min_level)
        SELECT $1, $2, 'bulk ' || g, 'company', 'sales' FROM generate_series(1, $3) g`, [CO, U.plat.id, lib.FOLDER_MAX - (await q('SELECT count(*)::int AS n FROM mathis_library_folders WHERE company_code = $1', [CO]))[0].n]);
      check(`folder_create, ${lib.FOLDER_MAX} folders already`, await post(U.l1.token, { action: 'folder_create', name: 'One more', ...TB }), 409, 'too_many_folders', SENT.tooMany);
      await clearCo();
      // An older page reads none of this: the 400s without a code stay as they were.
      const r = await post(U.l1.token, st0({ visibility: 'nope' }));
      assert('a refusal that is no one\'s to act on keeps its plain shape ({ error } only)', r.statusCode === 400 && JSON.stringify(Object.keys(r.body)) === JSON.stringify(['error']), show(r));
    });

    // ── error_code: every way a read ends ────────────────────────────────
    section('error_code on every way a read ends, and canReread');
    await part('error_code', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Reads', visibility: 'company', min_level: 'sales' });
      /** Upload as `u` and finish, with the readers set by `setup` first. → { r (finish answer), id } */
      const upload = async (u, filename, bytes, setup = () => {}, o = {}) => {
        resetText(); OCR.run = null;
        setup();
        const s = await post(u.token, { action: 'start', filename, sizeBytes: bytes.length, sha256: o.sha || sha256(bytes), ...TB, folderId: F });
        if (s.statusCode !== 201) return { r: s, id: null };
        if (!o.skipParts) {
          for (let k = 0; k * lib.PART_BYTES < bytes.length; k++) {
            await call({ method: 'PUT', token: u.token, query: { id: String(s.body.id), part: String(k) }, body: { data: bytes.subarray(k * lib.PART_BYTES, (k + 1) * lib.PART_BYTES).toString('base64') } });
          }
        }
        const r = await post(u.token, { action: 'finish', id: s.body.id });
        return { r, id: s.body.id };
      };
      const codeOf = async id => (await q('SELECT error_code FROM mathis_library_docs WHERE id = $1', [id]))[0].error_code;
      const txt = Buffer.from('Seed mix: 60% fescue.\n');
      const pdf = Buffer.from('%PDF-1.4 stand-in');
      const jpg = Buffer.from('jpeg stand-in');
      const pdfDetect = () => { TXT.detect = () => ({ kind: 'pdf', contentType: 'application/pdf' }); };
      const jpgDetect = () => { TXT.detect = () => ({ kind: 'image', contentType: 'image/jpeg' }); };
      const thin = n => async () => ({ pages: Array.from({ length: n }, (_, i) => ({ page: i + 1, text: '' })), thin: true, warnings: [], pageCount: n });
      const cases = [
        ['read: ready', 'a.txt', txt, () => {}, {}, 'ready', null],
        ['the text reader refuses the file, with its sentence', 'a.txt', txt, () => { TXT.extract = async () => { throw Object.assign(new Error('This file is not plain text.'), { userFacing: true }); }; }, {}, 'failed', 'unreadable'],
        ['the text reader fails plainly (no sentence: why is not known)', 'a.txt', txt, () => { TXT.extract = async () => { throw new Error('boom'); }; }, {}, 'failed', null],
        ['the PDF reader could not run ("not available ... try again later")', 'a.pdf', Buffer.from('%PDF-1.4 stand-in, reader not available'), () => { pdfDetect(); TXT.extract = async () => { throw Object.assign(new Error('PDF reading is not available on this server right now. The file is kept; try again later.'), { userFacing: true, unavailable: true }); }; }, {}, 'failed', 'busy'],
        ['the PDF reader crashed (doc-text\'s unforeseen)', 'a.pdf', Buffer.from('%PDF-1.4 stand-in, reader crashed'), () => { pdfDetect(); TXT.extract = async () => { throw Object.assign(new Error('“a.pdf” could not be read — it may be damaged. Open it, save a fresh copy, and upload that.'), { userFacing: true, unforeseen: true }); }; }, {}, 'failed', null],
        ['the PDF reader stops for memory alone (pdfTooBig)', 'a.pdf', pdf, () => { pdfDetect(); TXT.extract = async () => { throw Object.assign(new Error('too large'), { memory: true, userFacing: true }); }; }, {}, 'failed', 'too_big_to_read'],
        ['the PDF reader stops beside other big files (pdfBusy)', 'a.pdf', pdf, () => { pdfDetect(); TXT.extract = async () => { throw Object.assign(new Error('busy'), { memory: true, shared: true, userFacing: true }); }; }, {}, 'failed', 'busy'],
        ['the bytes are no type the library takes', 'a.txt', txt, () => { TXT.detect = () => ({ error: 'This file is not a type the library takes.' }); }, {}, 'failed', 'wrong_type'],
        ['the name says PDF, the bytes text', 'a.pdf', txt, () => { TXT.detect = () => ({ kind: 'txt', contentType: 'text/plain' }); }, {}, 'failed', 'wrong_type'],
        ['the fingerprint does not match', 'a.txt', txt, () => {}, { sha: sha256(Buffer.from('other')) }, 'failed', 'damaged'],
        ['a part never arrived', 'a.txt', txt, () => {}, { skipParts: true }, 'failed', 'damaged'],
        ['a scanned PDF of 11 pages', 'a.pdf', pdf, () => { pdfDetect(); TXT.extract = thin(11); }, {}, 'no_text', 'too_big_to_read'],
        ['a scan with no text found', 'a.pdf', pdf, () => { pdfDetect(); TXT.extract = thin(2); OCR.run = async () => ({ pages: [{ page: 1, text: '  ' }] }); }, {}, 'no_text', 'no_text_found'],
        ['a file with no text at all', 'a.txt', Buffer.from('   \n'), () => {}, {}, 'no_text', 'no_text_found'],
        ['an unexpected error while reading (the reason not known)', 'a.txt', txt, () => { TXT.chunk = () => { throw new Error('unexpected'); }; }, {}, 'failed', null],
      ];
      for (const reason of ['unavailable', 'not_configured', 'timeout', 'too_large', 'too_many_pages', 'unsupported', 'refused', 'truncated', 'bad_request', 'failed']) {
        const want = { unavailable: 'busy', not_configured: 'busy', timeout: 'timeout', too_large: 'too_big_to_read', too_many_pages: 'too_big_to_read' }[reason] || 'unreadable';
        cases.push([`the scan reader: ${reason}`, 'a.jpg', jpg, () => { jpgDetect(); OCR.run = async () => { throw Object.assign(new Error(`It said ${reason}.`), { reason, userFacing: true }); }; }, {}, 'no_text', want]);
      }
      const wrong = [];
      const made = {};
      for (const [label, name, bytes, setup, o, status, code] of cases) {
        const { r, id } = await quiet(() => upload(U.l3, name, bytes, setup, o));
        const d = r.body && r.body.document;
        const stored = id ? await codeOf(id) : 'none';
        if (!(r.statusCode === 200 && d && d.status === status && d.errorCode === code && stored === code)) wrongs(wrong, `${label}: ${show(r)} stored ${stored}`);
        made[label] = { id, d };
      }
      assert(`error_code written at every way a read ends (${cases.length} ways), the same word in the answer's errorCode`, wrong.length === 0, wrong.slice(0, 3).join(' ;; '));
      const busy = made['the PDF reader stops beside other big files (pdfBusy)'].d;
      const big = made['the PDF reader stops for memory alone (pdfTooBig)'].d;
      const typ = made['the bytes are no type the library takes'].d;
      const odd = made['an unexpected error while reading (the reason not known)'].d;
      assert('canReread: busy with its original kept, for its uploader: yes; too big: no; refused for its type (original dropped): no; reason not known: yes',
        busy && busy.canReread === true && busy.downloadable === true && big.canReread === false && typ.canReread === false && typ.downloadable === false && odd.canReread === true,
        JSON.stringify([busy, big, typ, odd].map(x => x && [x.errorCode, x.canReread, x.downloadable])));
      const unav = made['the PDF reader could not run ("not available ... try again later")'];
      const crash = made['the PDF reader crashed (doc-text\'s unforeseen)'];
      const refusedText = made['the text reader refuses the file, with its sentence'].d;
      assert('…the PDF reader not available: its sentence says try again later, and Read again is offered to its uploader; a crash: offered too; the file refused with a sentence: not',
        unav.d && /try again later/.test(unav.d.error) && unav.d.canReread === true && crash.d && crash.d.canReread === true && refusedText && refusedText.canReread === false,
        JSON.stringify([unav.d, crash.d, refusedText].map(x => x && [x.errorCode, x.canReread])));
      // A picture the scan reader refused for its size, its sentence naming
      // no sides (the reader's too_large and too_many_pages): smaller copies
      // may read it, so its uploader is offered Read again; a login that can
      // read it but not manage it is not, in the listing.
      const bigPics = ['the scan reader: too_large', 'the scan reader: too_many_pages'].map(k => made[k]);
      const asReader = await call({ token: U.l1.token, query: { folder: String(F) } });
      const readerSees = new Map(((asReader.body && asReader.body.documents) || []).map(x => [x.id, x]));
      assert('a picture refused as too large to read (no sides in its sentence): Read again offered to its uploader, not to a level 1 who can only read it',
        bigPics.every(m => m.d && m.d.kind === 'image' && m.d.errorCode === 'too_big_to_read' && m.d.canReread === true)
          && bigPics.every(m => readerSees.get(Number(m.id)) && readerSees.get(Number(m.id)).canReread === false),
        JSON.stringify(bigPics.map(m => [m.d && m.d.kind, m.d && m.d.errorCode, m.d && m.d.canReread, readerSees.get(Number(m.id)) && readerSees.get(Number(m.id)).canReread])));
      // have: those two may pass, so a folder upload by someone who may not
      // manage them sends the file again (none); their uploader is offered Read again (present_unread).
      const verdictFor = async (u, m) => {
        const row = (await q('SELECT sha256, filename FROM mathis_library_docs WHERE id = $1', [m.id]))[0];
        const r = await have(u, TB, [{ sha256: row.sha256, name: row.filename, folderId: F }]);
        return r.body && r.body.have && r.body.have[0] && r.body.have[0].verdict;
      };
      const vUnavOwner = await verdictFor(U.l3, unav), vUnavOther = await verdictFor(U.l1, unav), vCrashOther = await verdictFor(U.l1, crash);
      assert('…have: the PDF reader not available is present_unread for its uploader (Read again) and none for anyone else (sent); a crash none for anyone else',
        vUnavOwner === 'present_unread' && vUnavOther === 'none' && vCrashOther === 'none', JSON.stringify([vUnavOwner, vUnavOther, vCrashOther]));
      // Cleared by reread's claim, mid-read, then settled afresh.
      let gate, open;
      const hold = new Promise(res => { open = res; });
      resetText();
      pdfDetect();
      let midRow = null;
      TXT.extract = async (b) => { midRow = (await q('SELECT status, error, error_code FROM mathis_library_docs WHERE id = $1', [busy.id]))[0]; await hold; return { pages: [{ page: 1, text: 'Now it reads.' }], thin: false, warnings: [], pageCount: 1 }; };
      gate = post(U.l3.token, { action: 'reread', id: busy.id });
      for (let i = 0; i < 400 && !midRow; i++) await sleep(5);
      open();
      const rr = await gate;
      assert('Read again: its claim clears error and error_code at once; read, it is ready with no code',
        midRow && midRow.status === 'processing' && midRow.error === null && midRow.error_code === null
          && rr.statusCode === 200 && rr.body.document.status === 'ready' && rr.body.document.errorCode === null && await codeOf(busy.id) === null, `${JSON.stringify(midRow)} ${show(rr)}`);
      // Cleared by finish's claim of an upload cut off while being read.
      const cut = made['read: ready'].id;
      await q("UPDATE mathis_library_docs SET status = 'processing', error = 'x', error_code = 'busy', updated_at = NOW() - INTERVAL '11 minutes' WHERE id = $1", [cut]);
      resetText();
      midRow = null;
      let open2;
      const hold2 = new Promise(res => { open2 = res; });
      TXT.extract = async (b) => { midRow = (await q('SELECT status, error_code FROM mathis_library_docs WHERE id = $1', [cut]))[0]; await hold2; return { pages: [{ page: 1, text: b.toString('latin1') }], thin: false, warnings: [], pageCount: 1 }; };
      const fin = post(U.l3.token, { action: 'finish', id: cut });
      for (let i = 0; i < 400 && !midRow; i++) await sleep(5);
      open2();
      const fr = await fin;
      assert('finish taking over a cut-off read: its claim clears error_code too', midRow && midRow.status === 'processing' && midRow.error_code === null && fr.body.document.status === 'ready', `${JSON.stringify(midRow)} ${show(fr)}`);
      resetText();

      // errorCode and canReread in every document, for every combination (a NULL code: recorded before this change).
      await clearCo();
      const G = await putFolder({ owner: U.plat.id, name: 'All of them', visibility: 'company', min_level: 'sales' });
      const docs = [];
      let n = 0;
      for (const status of ['ready', 'processing', 'no_text', 'failed', 'uploading']) for (const code of CODES) for (const original of [true, false])
        for (const owner of [U.l3, U.l1, U.l2]) for (const kind of ['txt', 'plans']) for (const w of [{ visibility: 'division', division: 'turf', min_level: 'basic' }, { visibility: 'company', division: null, min_level: 'sales' }]) {
          docs.push({ key: `m${n++}`, owner_id: owner.id, status, code, original, kind, ...w, folder_id: G });
        }
      const map = await putDocs(docs.map(d => ({ key: d.key, owner: d.owner_id, visibility: d.visibility, division: d.division, min_level: d.min_level, folder: d.folder_id,
        status: d.status, code: d.code, original: d.original, kind: d.kind, sha: hex(32) })));
      for (const d of docs) d.id = map.get(d.key);
      const bad = [];
      let offered = 0, checked = 0;
      for (const u of [U.l3, U.l1, U.coAdm]) {
        const r = await call({ token: u.token, query: { folder: String(G) } });
        const byId = new Map((r.body.documents || []).map(x => [x.id, x]));
        for (const d of docs) {
          const m = byId.get(d.id);
          if (!m) continue;
          checked++;
          const want = (d.status === 'no_text' || d.status === 'failed') && d.original && d.kind !== 'plans'
            && (d.code === null || PASSING.includes(d.code)) && oracleManages(u.authz, { ...d, company_code: CO });
          if (want) offered++;
          if (m.canReread !== want || m.errorCode !== d.code) wrongs(bad, `${u.key}: ${JSON.stringify({ status: d.status, code: d.code, original: d.original, kind: d.kind, mine: d.owner_id === u.id, vis: d.visibility })} → ${m.canReread}/${m.errorCode}`);
        }
      }
      assert(`errorCode is the stored word and canReread exactly where Read again can help, for those who may manage it (${checked} documents × logins, ${offered} offered)`,
        bad.length === 0 && checked > 500 && offered > 40, bad.slice(0, 3).join(' ;; '));

      // Pictures too large to read as uploaded, by the sentence stored with
      // them (as api/lib/doc-ocr.js writes it), crossed with the rest. Read
      // again may help where smaller copies cover the sides it names, or it
      // names none: at most 64 million pixels, in at most 10 pieces.
      const H = await putFolder({ owner: U.plat.id, name: 'Pictures', visibility: 'company', min_level: 'sales' });
      const KEPT_WORDS = 'The original is kept and can still be downloaded.';
      const PICS = [
        { said: 'bytes only', copies: true, error: `This picture is 5.2 MB, too large to read (the limit is 3.6 MB). Save a smaller copy and upload that. ${KEPT_WORDS}` },
        { said: '1500 x 12000', copies: true, error: `This picture is 1500 \u00d7 12000 pixels; the reader takes at most 8000 on a side. Save a smaller copy and upload that. ${KEPT_WORDS}` },
        { said: '20000 x 20000', copies: false, error: `This picture is 20000 \u00d7 20000 pixels; the reader takes at most 8000 on a side. Save a smaller copy and upload that. ${KEPT_WORDS}` },
        { said: 'bytes and 12000 x 9000', copies: false, error: `This picture is 20.0 MB (12000 \u00d7 9000 pixels), too large to read (the limit is 3.6 MB). Save a smaller copy and upload that. ${KEPT_WORDS}` },
      ];
      const pics = [];
      for (const status of ['ready', 'processing', 'no_text', 'failed']) for (const code of ['too_big_to_read', 'no_text_found', null, 'busy']) for (const original of [true, false])
        for (const owner of [U.l3, U.l1, U.l2]) for (const pic of PICS) for (const w of [{ visibility: 'division', division: 'turf', min_level: 'basic' }, { visibility: 'company', division: null, min_level: 'sales' }]) {
          pics.push({ key: `p${n++}`, owner_id: owner.id, status, code, original, kind: 'image', pic, ...w, folder_id: H });
        }
      const pmap = await putDocs(pics.map(d => ({ key: d.key, owner: d.owner_id, visibility: d.visibility, division: d.division, min_level: d.min_level, folder: d.folder_id,
        status: d.status, code: d.code, original: d.original, kind: d.kind, contentType: 'image/png', error: d.pic.error, sha: hex(32) })));
      for (const d of pics) d.id = pmap.get(d.key);
      const pbad = [];
      let pOffered = 0, pChecked = 0, pBig = 0;
      for (const u of [U.l3, U.l1, U.coAdm]) {
        const r = await call({ token: u.token, query: { folder: String(H) } });
        const byId = new Map((r.body.documents || []).map(x => [x.id, x]));
        for (const d of pics) {
          const m = byId.get(d.id);
          if (!m) continue;
          pChecked++;
          const want = (d.status === 'no_text' || d.status === 'failed') && d.original
            && (d.code === null || PASSING.includes(d.code) || (d.code === 'too_big_to_read' && d.pic.copies)) && oracleManages(u.authz, { ...d, company_code: CO });
          if (want) pOffered++;
          if (want && d.code === 'too_big_to_read') pBig++;
          if (m.canReread !== want || m.errorCode !== d.code) wrongs(pbad, `${u.key}: ${JSON.stringify({ status: d.status, code: d.code, original: d.original, pic: d.pic.said, mine: d.owner_id === u.id, vis: d.visibility })} → ${m.canReread}/${m.errorCode}`);
        }
      }
      assert(`pictures too large to read: canReread exactly where smaller copies cover the sides their sentence names (or it names none), for those who may manage them (${pChecked} documents × logins, ${pOffered} offered, ${pBig} of them too large as uploaded)`,
        pbad.length === 0 && pChecked > 500 && pBig > 20, pbad.slice(0, 3).join(' ;; '));
    });

    // ── Read again for a picture too large to read as uploaded ──────────
    section('Read again for a picture too large to read as uploaded (from smaller copies)');
    await part('picture reread', async () => {
      await clearCo();
      const F = await putFolder({ owner: U.plat.id, name: 'Site photos', visibility: 'company', min_level: 'sales' });
      const KEPT_WORDS = 'The original is kept and can still be downloaded.';
      const BYTES = `This picture is 5.2 MB, too large to read (the limit is 3.6 MB). Save a smaller copy and upload that. ${KEPT_WORDS}`;
      const SIDES = (w, h) => `This picture is ${w} \u00d7 ${h} pixels; the reader takes at most 8000 on a side. Save a smaller copy and upload that. ${KEPT_WORDS}`;
      const BOTH = (mb, w, h) => `This picture is ${mb} MB (${w} \u00d7 ${h} pixels), too large to read (the limit is 3.6 MB). Save a smaller copy and upload that. ${KEPT_WORDS}`;
      const pic = o => putDoc({ owner: U.l3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: F, sha: hex(32), status: 'no_text',
        code: 'too_big_to_read', kind: 'image', contentType: 'image/png', filename: 'Sample site photo.png', title: 'Sample site photo', ...o });
      const ids = {
        // Its stored original is the four bytes every row here keeps ("grid"), so a read finds it intact.
        bytes: await pic({ error: BYTES, sha: sha256(Buffer.from('grid')) }),
        tall: await pic({ error: SIDES(1500, 12000) }),
        huge: await pic({ error: SIDES(20000, 20000) }),
        heavy: await pic({ error: BOTH('20.0', 12000, 9000) }),
        failed: await pic({ status: 'failed', error: BYTES }),
        noOriginal: await pic({ error: BYTES, original: false }),
        blank: await pic({ code: 'no_text_found', error: 'No readable text was found in this scan. The original is kept.' }),
        unread: await pic({ code: 'unreadable', error: 'The scan reader declined to transcribe this file. The original is kept and can still be downloaded.' }),
        set: await pic({ kind: 'plans', contentType: 'application/pdf', error: BYTES }),
        scan: await pic({ kind: 'pdf', contentType: 'application/pdf', filename: 'Sample long scan.pdf', error: 'This PDF looks scanned and has 14 pages.' }),
      };
      const listed = async u => new Map((((await call({ token: u.token, query: { folder: String(F) } })).body || {}).documents || []).map(x => [x.id, x]));
      const own = await listed(U.l3), reader = await listed(U.l1);
      const can = (m, k) => m.get(ids[k]) && m.get(ids[k]).canReread;
      assert('its uploader is offered Read again for a picture refused for its MB with no sides on record (stored before they were): offered (it was not before)', can(own, 'bytes') === true, JSON.stringify(own.get(ids.bytes)));
      assert('…and for a 1,500 x 12,000 picture (within what smaller copies cover): offered (it was not before)', can(own, 'tall') === true, JSON.stringify(own.get(ids.tall)));
      assert('…and for one that failed rather than read no text: offered', can(own, 'failed') === true);
      assert('…not for a 20,000 x 20,000 picture (past 64 million pixels), nor one of 12,000 x 9,000 at 20 MB (its MB and its sides on record): the copies cannot read them',
        can(own, 'huge') === false && can(own, 'heavy') === false, JSON.stringify([can(own, 'huge'), can(own, 'heavy')]));
      assert('…nor where the original is not kept, a picture with no text found, one the reader refused, a plan set, a scan too long',
        ['noOriginal', 'blank', 'unread', 'set', 'scan'].every(k => can(own, k) === false), JSON.stringify(['noOriginal', 'blank', 'unread', 'set', 'scan'].map(k => [k, can(own, k)])));
      assert('a level 1 who can read them but not manage them is offered none of them', [...reader.values()].length >= 8 && [...reader.values()].every(x => x.canReread === false),
        JSON.stringify([...reader.values()].map(x => [x.title, x.canReread])));
      assert('no amount of money in any of it', ![...own.values(), ...reader.values()].some(x => /\$\s?\d/.test(JSON.stringify(x))));

      // The endpoint: refused, with no read, wherever it is not offered.
      resetText();
      OCR.calls = 0;
      OCR.run = async () => ({ pages: [{ page: null, text: 'Sample site photo text, sample lot 12.' }] });
      const rowOf = async id => (await q('SELECT status, error, error_code, updated_at FROM mathis_library_docs WHERE id = $1', [id]))[0];
      const SAME = 'Reading this document again would give the same result. The original is kept.';
      for (const k of ['blank', 'unread', 'huge', 'heavy']) {
        const before = await rowOf(ids[k]);
        const r = await post(U.l3.token, { action: 'reread', id: ids[k] });
        const after = await rowOf(ids[k]);
        assert(`Read again of ${k === 'blank' ? 'a document with no text found' : k === 'unread' ? 'a document the reader refused' : k === 'huge' ? 'the 20,000 x 20,000 picture' : 'the 12,000 x 9,000 picture at 20 MB'}: 409 "${SAME}", nothing read, the row as it was`,
          r.statusCode === 409 && r.body.error === SAME && OCR.calls === 0 && JSON.stringify(after) === JSON.stringify(before), `${show(r)} ocr ${OCR.calls} ${JSON.stringify([before, after])}`);
      }
      let r = await post(U.l1.token, { action: 'reread', id: ids.bytes });
      assert('Read again of the offered picture by a level 1 who can only read it: 403, as before, nothing read', r.statusCode === 403 && OCR.calls === 0, show(r));
      r = await post(U.l3.token, { action: 'reread', id: ids.set });
      assert('…a plan set: its own 409, as before', r.statusCode === 409 && r.body.error === 'Plan sets are read by the plan reader.', show(r));
      r = await post(U.l3.token, { action: 'reread', id: ids.noOriginal });
      assert('…a picture whose original is not kept: its own 409, as before', r.statusCode === 409 && /Upload the file again/.test(r.body.error), show(r));
      r = await post(U.l3.token, { action: 'reread', id: ids.bytes });
      assert('Read again of the offered picture by its uploader: read (the scan reader asked once), ready, its text kept',
        r.statusCode === 200 && r.body.document && r.body.document.status === 'ready' && r.body.document.ocr === true && OCR.calls === 1 && r.body.document.errorCode === null,
        `${r.statusCode} ${JSON.stringify(r.body && r.body.document && [r.body.document.status, r.body.document.error, r.body.document.errorCode])} ocr ${OCR.calls}`);
      OCR.run = null;
    });

    // ── Old pages see nothing new ────────────────────────────────────────
    section('Older pages');
    await part('old pages', async () => {
      await clearCo();
      const r = await call({ token: U.l1.token });
      assert('the listing keeps its shape (documents, targets, limits, folders) and its limits gain only have and byFolder',
        r.statusCode === 200 && JSON.stringify(Object.keys(r.body)) === JSON.stringify(['documents', 'targets', 'limits', 'folders'])
          && JSON.stringify(r.body.limits.have) === JSON.stringify({ maxHashes: 200 }) && r.body.limits.byFolder === true
          && JSON.stringify(Object.keys(r.body.limits)) === JSON.stringify(['maxBytes', 'partBytes', 'maxParts', 'types', 'accept', 'ocrMaxPages', 'folders', 'have', 'byFolder', 'plans']), show(r));
      resetText();
      const bytes = Buffer.from('Old page upload.\n');
      const s = await post(U.l1.token, { action: 'start', filename: 'old.txt', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'private' });
      await call({ method: 'PUT', token: U.l1.token, query: { id: String(s.body.id), part: '0' }, body: { data: bytes.toString('base64') } });
      const f = await post(U.l1.token, { action: 'finish', id: s.body.id });
      const d = await call({ method: 'DELETE', token: U.l1.token, query: { id: String(s.body.id) } });
      // Lane D0: the delete's answer keeps ok and id, and gains trashed and keepDays.
      assert('an older page\'s single upload (no uploadRef) and its delete of a finished document: as before (the answer gains only trashed and keepDays)',
        s.statusCode === 201 && f.statusCode === 200 && f.body.document.status === 'ready' && d.statusCode === 200
          && JSON.stringify(d.body) === JSON.stringify({ ok: true, id: s.body.id, trashed: true, keepDays: 30 }), `${show(s)} ${show(f)} ${show(d)}`);
      const keys = Object.keys(f.body.document);
      assert('a document keeps every key it had, and gains errorCode and canReread', ['id', 'title', 'filename', 'kind', 'contentType', 'sizeBytes', 'sha256', 'partCount', 'partBytes', 'pages', 'status', 'ocr',
        'textChars', 'visibility', 'division', 'divisionName', 'minLevel', 'folderId', 'ownerName', 'mine', 'canManage', 'downloadable', 'drawing', 'plan', 'note', 'error', 'createdAt', 'updatedAt']
        .every(k => keys.includes(k)) && keys.includes('errorCode') && keys.includes('canReread'), keys.join());
    });

    // ── Every statement carried the caller's company ─────────────────────
    onCall = null;
    assert(`every one of the ${EXPECT.count} library statements sent carried the caller's company and no other`, EXPECT.count > 1000 && EXPECT.violations.length === 0, EXPECT.violations.slice(0, 3).join(' | '));
    EXPECT.company = null;
  } finally {
    HOOK.before = null;
    HOOK.seen = null;
    EXPECT.company = null;
    lib._deps.docText = savedDeps.docText;
    lib._deps.docOcr = savedDeps.docOcr;
    await pool.query('DELETE FROM mathis_library_docs WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await pool.query('DELETE FROM mathis_library_folders WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await pool.query('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await pool.end().catch(() => {});
  }
}
