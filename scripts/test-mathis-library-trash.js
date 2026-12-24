#!/usr/bin/env node
'use strict';
/**
 * The Mathis Library's trash (lane D0): Delete moves a finished library file
 * to the trash; the admins who manage it, or for a private file its owner,
 * can put it back for 30 days; then the sweep deletes it for good.
 *
 * Run: node scripts/test-mathis-library-trash.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_library_trash_test)
 *      names the database: auth-schema.sql then neon-schema.sql loaded (the
 *      run applies both twice more itself). It makes and removes companies of
 *      its own (LTA, LTB) and refuses a database whose name lacks "test".
 *      The page checks need playwright (PW_CHROMIUM names the browser); they
 *      are skipped, and say so, without it. SHOTS=<folder> saves pictures.
 *
 * What it holds the library to (api/lib/mathis-library.js, the endpoint
 * api/ai/mathis-library.js, the sweep api/cron/mathis-actions-sweep.js and
 * the drawer in mathis.html):
 *   T(D0)-1   a Turf division file deleted is in the trash, read by nobody,
 *             and a Turf admin puts it back, as it was;
 *   T(D0)-2   a company file inside a "Turf, level 3" folder, trashed, the
 *             folder deleted: a Turf admin puts it back at the top as "Turf,
 *             level 3" (never company-wide); a company admin who is no Turf
 *             admin may not, and does not see it in the trash;
 *   T(D0)-3   a folder holding only trashed files can be deleted (they are
 *             taken out of it and stay restorable), one with a live file
 *             cannot; the clear-out counts trashed files in its files, says
 *             how many apart, and removes them, from an old tab's body too;
 *   T(D0)-5   every statement over the library's tables in api/ carries the
 *             trash check, or is on the allow-list below with its reason;
 *   T(D0)-6   search, have, browse, find, parts, text and filing ignore a
 *             trashed file, and a shared conversation that read it holds;
 *   T(D0)-7   who may put back: never another person's private file, a
 *             division admin only their own division's, not the level 3 who
 *             trashed it (gone for them, held for the admin), the owner of a
 *             private file for TRASH_KEEP_DAYS days and not after;
 *   D0-2      a division file in someone's private folder goes back only to
 *             that folder's owner, only into that folder;
 *   T(D0)-old-code  the read rule as it was before the trash (no trash
 *             clause) shows a trashed file to its uploader alone, a detached
 *             one too, in JavaScript and in SQL;
 *   T(D0)-mixed  a file in two divisions' folders goes back only to its
 *             owner, into the folder unchanged or "Only me" at the top; a
 *             file Mathis made does not go to the top;
 *   T(F3)-words  the trash list's "who can read it when put back" never
 *             names fewer people than Put back gives: a Turf file in a
 *             Paving folder says its own filing "and only those who can open
 *             its folder", not "Only you"; a Turf level 1 file in a company
 *             level 3 folder likewise, not "level 3 and admins only"; with
 *             the folder gone, the recorded words ("Only you");
 *   T(D0)-widened  a folder opened up while its file is in the trash: the
 *             file goes back at the top, as narrow as it was;
 *   T(D0)-below  a company admin below a file's level neither sees it in
 *             the trash nor puts it back (Match the pages); one at its level does;
 *   T(D0)-demoted  a private folder's owner moved down below the file's
 *             level no longer sees it in the trash;
 *   T(D0)-widened-co  a "Turf, level 3" folder re-filed "company, level 3":
 *             put back goes to the top as "Turf, level 3"; a company folder
 *             unchanged since takes its file back exactly as it was;
 *   T(D0)-manages  a company file in a Paving folder: a Paving admin who
 *             could not manage it does not put it back; a company admin who
 *             is a Paving admin too does;
 *   T(D0)-unreadable, -clear, -card  put back where its owner reads it; the
 *             clear-out with other people's trashed files; a chat filing card
 *             confirmed or undone after its file went to the trash: 409;
 *   T(D0)-race  re-filing or reading again a trashed file changes nothing;
 *             nor does a stale put back, or a finish, of one trashed since;
 *   T(D0)-abandon  the old widget's plain DELETE of its own unfinished upload
 *             still deletes it at once and frees its place;
 *   T(D0)-purge  the sweep's last part deletes what is over 30 days old, in
 *             bounded batches (rows, bytes), its parts and text with it;
 *   T(D0)-plans  a plan set is still deleted at once with its sheets, and
 *             the database keeps a plan set out of the trash;
 *   T(D0)-schema  the schema applies twice, cleanly, with the trash's columns;
 *   T(D0)-17  the drawer's Delete says the file goes to the trash and (F3)
 *             who can put it back (a plan set
 *             and an unfinished upload keep "This cannot be undone."), and
 *             "Moved to the trash" only when the server says so; the
 *             clear-out names the files in the trash only when there are some.
 * The rule itself (narrowestFiling, mayRestore, noWider) is checked on its
 * own first, without a database.
 *
 * Every statement runs through the real @neondatabase/serverless driver with
 * only its HTTP hop bridged to the local Postgres. All names are invented.
 */

const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const crypto = require('crypto');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-library-trash';
process.env.CRON_SECRET  = 'test-cron-secret-library-trash';
// Never reaches a network: the bridge below answers it.
process.env.DATABASE_URL = 'postgres://lib:test@ep-library-trash-test.us-east-2.aws.neon.tech/neondb';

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

const jwt     = require('jsonwebtoken');
const lib     = require(root('api/lib/mathis-library.js'));
const handler = require(root('api/ai/mathis-library.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const auth    = require(root('api/lib/auth.js'));
const share   = require(root('api/lib/mathis-share.js'));

const CO = 'LTA', CO2 = 'LTB';
const DAY = 86400000;
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const st = e => (e ? `${e.status || ''} ${e.message}` : 'no error');

const REAL_ERROR = console.error, REAL_INFO = console.info, REAL_LOG = console.log;
let quietDepth = 0;
async function quiet(fn) {
  if (quietDepth++ === 0) { console.error = () => {}; console.info = () => {}; }
  try { return await fn(); } finally { if (--quietDepth === 0) { console.error = REAL_ERROR; console.info = REAL_INFO; } }
}
async function refusal(p) {
  try { await quiet(() => p); return null; } catch (e) { return e; }
}

// ── Who is asking ─────────────────────────────────────────────────────────
function authzOf(id, company, row) {
  return mctx.authzFrom({ userId: id, username: row.username || 'u' + id, companyCode: company, ...auth.accessFromRow(row) });
}
const USERS = {
  turfL1:  { division_roles: { turf: 'level1' }, role: 'level1' },
  turfL3:  { division_roles: { turf: 'level3' }, role: 'level3' },
  turfAdm: { division_roles: { turf: 'admin' }, role: 'level1' },
  pavAdm:  { division_roles: { paving: 'admin' }, role: 'level1' },
  coAdm:   { division_roles: { paving: 'level1' }, role: 'admin' },      // a company admin, no Turf admin role
  coSales: { division_roles: { paving: 'sales' }, role: 'admin' },       // a company admin at the sales level
  coL3:    { division_roles: { paving: 'level3' }, role: 'admin' },      // a company admin at level 3, admin of no division
  coPav:   { division_roles: { paving: 'admin' }, role: 'admin' },       // a company admin and a Paving admin
  plat:    { division_roles: null, role: 'admin', is_platform_admin: true },
  dual:    { division_roles: { turf: 'level1', paving: 'level1' }, role: 'level1' },
  tl1p3:   { division_roles: { turf: 'level1', paving: 'level3' }, role: 'level1' },
  sales:   { division_roles: { turf: 'sales' }, role: 'level1' },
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
async function call({ method = 'GET', query = {}, body, token } = {}) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = mkRes();
  await quiet(() => handler({ method, headers, query, body }, res));
  return res;
}
const post = (u, body) => call({ method: 'POST', token: u.token, body });
const del  = (u, id, query = {}) => call({ method: 'DELETE', token: u.token, query: { id: String(id), ...query } });
const restore = (u, id) => post(u, { action: 'restore', id });
const trashOf = async u => { const r = await call({ token: u.token, query: { trash: '1' } }); return r.statusCode === 200 ? r.body.trash.map(x => x.id) : null; };
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 240)}`;

// ── Statements over the library's tables, as written in api/ ──────────────
// The outermost template literals of a file (a `${…}` with templates inside
// is part of the one around it), skipping strings, comments and regexes.
function templatesOf(src) {
  const out = []; let i = 0; const n = src.length;
  const skipStr = q => { i++; while (i < n && src[i] !== q) { if (src[i] === '\\') i++; i++; } i++; };
  function regexAhead() {
    let k = i - 1; while (k >= 0 && /[ \t]/.test(src[k])) k--;
    const p = k >= 0 ? src[k] : '\n';
    if (/[(,=:[!&|?{};\n+\-*%<>~^]/.test(p)) return true;
    return /\b(return|typeof|in|of|case|else|void|throw)$/.test(src.slice(Math.max(0, k - 8), k + 1));
  }
  function skipRegex() {
    i++; let cls = false;
    while (i < n) { const c = src[i]; if (c === '\\') { i += 2; continue; } if (c === '\n') return; if (cls) { if (c === ']') cls = false; } else if (c === '[') cls = true; else if (c === '/') { i++; return; } i++; }
  }
  function tpl() {
    const start = i; i++;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { i++; return start; }
      if (c === '$' && src[i + 1] === '{') { i += 2; expr(); continue; }
      i++;
    }
    return start;
  }
  function expr() {
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
      if (c === '/' && regexAhead()) { skipRegex(); continue; }
      if (c === '"' || c === "'") { skipStr(c); continue; }
      if (c === '`') { tpl(); continue; }
      if (c === '{') { depth++; i++; continue; }
      if (c === '}') { if (depth === 0) { i++; return; } depth--; i++; continue; }
      i++;
    }
  }
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '/' && regexAhead()) { skipRegex(); continue; }
    if (c === '"' || c === "'") { skipStr(c); continue; }
    if (c === '`') { const s = tpl(); out.push([s, i]); continue; }
    i++;
  }
  return out;
}
const LIB_TABLE = /\b(FROM|JOIN|UPDATE|DELETE\s+FROM|INTO)\s+(mathis_library_(docs|parts|chunks)|mathis_plan_\w+)\b/i;
function libraryStatements() {
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); } else if (e.name.endsWith('.js')) files.push(p);
    }
  })(root('api'));
  const out = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (!/mathis_library_(docs|parts|chunks)|mathis_plan_/.test(src)) continue;
    const lines = src.split('\n');
    for (const [s, e] of templatesOf(src)) {
      const text = src.slice(s, e);
      if (!LIB_TABLE.test(text)) continue;
      const line = src.slice(0, s).split('\n').length;
      let fn = '?';
      for (let k = line - 1; k >= 0; k--) {
        const m = /^(?:async\s+)?function\s*\*?\s*(\w+)|^(?:const|let)\s+(\w+)\s*=/.exec(lines[k] || '');
        if (m) { fn = m[1] || m[2]; break; }
      }
      out.push({ file: path.relative(root('.'), f), line, fn, text });
    }
  }
  return out;
}
// Statements that need no trash check, each with its reason. A plan set's
// own statements need none either, since the database keeps a plan set out
// of the trash (planOnly below): one over the plan tables alone, one that
// asks for kind = 'plans', and the plan modules' statements through
// mathis_plan_sets (a plan table row exists only for a plan set).
const ALLOW = {
  'api/lib/mathis-library.js:DOC_COLS': 'a column list (whether the original is kept), used inside statements that carry the read filter or an allowance of their own',
  'api/lib/mathis-library.js:goneIds': 'reads trashed rows on purpose: one is gone unless mayRestore lets this caller put it back',
  'api/lib/mathis-library.js:sourceOf': 'made_from_tier of a row readableRow has just let through, read whatever its state so a file trashed since never passes for a person\'s upload; its bytes go through readPart, which skips the trash',
  'api/lib/mathis-library.js:openUploads': 'counts unfinished uploads, which are never in the trash (deleteDoc deletes one at once)',
  'api/lib/mathis-library.js:underOpenLimit': 'counts unfinished uploads, which are never in the trash',
  'api/lib/mathis-library.js:startUpload': 'the stale-upload sweep (unfinished uploads only) and a new upload\'s own insert',
  'api/lib/mathis-library.js:settle': 'finishes a reading already under way, a trashed row\'s too, so a file put back is whole; it changes no filing, folder or title',
  'api/lib/mathis-library.js:writeChunks': 'the text of a reading under way (settle\'s reason)',
  'api/lib/mathis-library.js:processClaimed': 'the parts of an upload this call has claimed (settle\'s reason)',
  'api/lib/mathis-library.js:trashList': 'the trash itself: rows in the trash, by mayRestore',
  'api/lib/mathis-library.js:restoreDoc': 'put back: a row in the trash, pinned on deleted_at as read',
  'api/lib/mathis-library.js:purgeTrash': 'the purge: rows in the trash over TRASH_KEEP_DAYS days',
  'api/lib/mathis-library.js:clearTally': 'the clear-out counts every file in the tree, the trash included',
  'api/lib/mathis-library.js:membersDigest': 'the clear-out\'s digest covers every file in the tree, the trash included',
  'api/lib/mathis-library.js:clearFolder': 'the clear-out deletes every file in the tree, the trash included',
  // The branch's cleaned plan passages (plan review): plan sets only.
  'api/lib/mathis-library.js:planShown': 'the sheets of plan-set hits from a search that carried the read filter, for their cleaned snippets: a plan set is never in the trash (the database\'s CHECK)',
  'api/lib/mathis-library.js:readDocument': 'its batch read carries the trash check; its second read is a plan set\'s whole sheets (only when readableRow let a plan set through), and a plan set is never in the trash',
  // docs8 C (combined with D0): a made document's sources.
  'api/lib/doc-make.js:sourcesOf': 'the kind and title of the documents the maker\'s own conversation keys name, in their company, read whatever their state: the kind decides the plan rule (a plan set is never in the trash, and a row not found counts as a plan), the title names a file read this turn whose words the made file holds; no part or text is read',
  // docs8 D: a file Mathis made, saved from its maker's draft.
  'api/lib/mathis-library.js:savedRow': 'a save\'s own document, by the id its card took, read whatever its state: a save that landed counts as landed even once moved to the trash; it is never opened or listed from here',
  'api/lib/mathis-library.js:saveMade': 'a made file\'s own new row, its parts and its text, written in one transaction from its maker\'s draft',
  'api/lib/mathis-actions/kinds/library-save.js:savedDoc': 'whether a save landed: its card\'s own document, whatever its state',
  'api/lib/mathis-actions/kinds/library-save.js:trashedNow': 'whether the save\'s Undo landed: its document in the trash (or gone)',
  'api/lib/mathis-plans.js:planStart': 'the stale plan-upload sweep (unfinished uploads only), then a plan set\'s own rows',
  'api/lib/mathis-plans.js:writeSetChunks': 'a plan set\'s text (plan rows only)',
  'api/lib/mathis-plans.js:finishClaimed': 'the title of a plan set this call has claimed (plan rows only)',
};
const PLAN_MODULE = /^api\/lib\/(mathis-plans|plan-[\w-]+)\.js$/;
const KIND_PLANS = /\b(?:WHERE|AND)\s+(?:\w+\.)?kind\s*=\s*(?:'plans'|\$\{(?:P\.)?PLAN_KIND\})/;
const LIB_ROWS = /\b(FROM|JOIN|UPDATE|DELETE\s+FROM|INTO)\s+mathis_library_(docs|parts|chunks)\b/i;
const planOnly = x => !LIB_ROWS.test(x.text) || KIND_PLANS.test(x.text) || (PLAN_MODULE.test(x.file) && /mathis_plan_/.test(x.text));

// ── The drawer, in a real browser, on the folders page test's stub ─────────
async function pageChecks() {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('  (playwright not installed: the page checks are skipped)'); return; }
  const { startStub } = require('./test-mathis-library-folders-page.js');
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  // Who can put it back is said now that the drawer's Trash view (F3, m27) can do it.
  const NEW_WORDS = t => 'Move "' + t + '" to the trash? Mathis will no longer be able to read it. It is kept for 30 days, then deleted for good.'
    + ' An administrator who manages it (you, for a private file) can put it back.';
  const OLD_WORDS = t => 'Delete "' + t + '" from the library? Mathis will no longer be able to read it. This cannot be undone.';
  const D = (id, title, o = {}) => Object.assign({ id, folderId: null, title, filename: title, kind: 'pdf', sizeBytes: 20480, status: 'ready',
    visibility: 'private', division: null, minLevel: 'basic', ownerName: 'sample.user', mine: true, canManage: true, downloadable: true }, o);
  const deletes = [];
  async function open({ admin = false, trashedAnswer = true, clearTrashed } = {}) {
    S.admin = admin;
    S.lib.docs = S.lib.docs.filter(d => ![290, 291, 292].includes(d.id));
    S.lib.docs.push(D(290, 'Sample plan set', { kind: 'plans', downloadable: false }), D(291, 'Sample upload.pdf', { status: 'uploading', downloadable: false }),
      D(292, 'Sample memo.pdf'));
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    p.errors = []; p.dialogs = []; p.answer = true;
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource: the server responded with a status of (400|403|404|409)/.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => { p.dialogs.push(d.message()); (p.answer ? d.accept() : d.dismiss()).catch(() => {}); });
    // The server's answers as the trash makes them: a finished file's DELETE
    // says trashed (unless asked to answer as an older server), and the
    // clear-out's check says how many files are in the trash.
    await p.route('**/api/ai/mathis-library**', async route => {
      const req = route.request();
      if (req.method() === 'DELETE') {
        const id = Number(new URL(req.url()).searchParams.get('id'));
        const d = S.lib.docs.find(x => x.id === id);
        deletes.push(id);
        if (!d) return route.fulfill({ status: 404, json: { error: 'No such document.' } });
        S.lib.docs = S.lib.docs.filter(x => x !== d);
        const toTrash = d.kind !== 'plans' && d.status !== 'uploading';
        return route.fulfill({ status: 200, json: toTrash && trashedAnswer ? { ok: true, id, trashed: true, keepDays: 30 } : { ok: true, id } });
      }
      const body = req.method() === 'POST' ? JSON.parse(req.postData() || '{}') : null;
      if (body && body.action === 'folder_clear_check' && clearTrashed !== undefined) {
        const resp = await route.fetch();
        const j = await resp.json();
        const out = clearTrashed === null ? { ...j, files: 3, hidden: 1 } : { ...j, files: 3, hidden: 1, trashed: clearTrashed };
        return route.fulfill({ response: resp, json: out });
      }
      return route.continue();
    });
    await p.addInitScript(() => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    });
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function', null, { timeout: 10000 });
    await p.click('#openLibrary');
    await p.waitForFunction(() => document.body.classList.contains('library') && document.querySelectorAll('#libList > li').length > 0, null, { timeout: 8000 });
    await p.waitForTimeout(80);
    return p;
  }
  const row = (p, key) => p.locator(`#libList > li[data-key="${key}"]`);
  const act = (p, key, label) => row(p, key).locator('.lib-acts > button', { hasText: label }).first().click();
  const gone = (p, key) => p.waitForFunction(k => !document.querySelector(`#libList > li[data-key="${k}"]`), key, { timeout: 6000 }).then(() => true, () => false);
  const line = p => p.textContent('#libLine');
  try {
    let p = await open();
    // An ordinary finished file: the trash wording, then the line.
    await act(p, 'd:292', 'Delete');
    const away = await gone(p, 'd:292');
    assert('an ordinary file\'s Delete asks to move it to the trash, in the new words, and says who can put it back (the Trash view does)',
      p.dialogs[0] === NEW_WORDS('Sample memo.pdf') && /An administrator who manages it \(you, for a private file\) can put it back\.$/.test(p.dialogs[0] || ''), p.dialogs[0]);
    assert('…and with the server\'s trashed: true, "Moved to the trash. It is kept for 30 days." shows and the list is read again without it',
      away && (await line(p)) === 'Moved to the trash. It is kept for 30 days.' && !(await p.locator('#libLine').getAttribute('class')).includes('err'), await line(p));
    if (SHOTS) await p.locator('#libDrawer').screenshot({ path: path.join(SHOTS, 'trash-moved-line.png') });
    // A plan set: deleted at once, today's words, no trash line.
    p.dialogs.length = 0;
    await act(p, 'd:290', 'Delete');
    const planGone = await gone(p, 'd:290');
    assert('a plan set\'s Delete keeps "This cannot be undone."', p.dialogs[0] === OLD_WORDS('Sample plan set'), p.dialogs[0]);
    assert('…and no "Moved to the trash" line after it', planGone && !/trash/i.test(await line(p)), await line(p));
    // An unfinished upload: the same.
    p.dialogs.length = 0;
    await act(p, 'd:291', 'Delete');
    const upGone = await gone(p, 'd:291');
    assert('an unfinished upload\'s Delete keeps "This cannot be undone." and shows no trash line',
      p.dialogs[0] === OLD_WORDS('Sample upload.pdf') && upGone && !/trash/i.test(await line(p)), `${p.dialogs[0]} | ${await line(p)}`);
    assert('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await p.context().close();

    // No sent on the question: nothing is deleted.
    p = await open();
    p.answer = false;
    const before = deletes.length;
    await act(p, 'd:292', 'Delete');
    await p.waitForTimeout(250);
    assert('No on the question sends nothing and keeps the row', deletes.length === before && await row(p, 'd:292').count() === 1);
    await p.context().close();

    // An older server (no trashed in its answer): no trash line.
    p = await open({ trashedAnswer: false });
    await act(p, 'd:292', 'Delete');
    const oldGone = await gone(p, 'd:292');
    assert('an older server\'s answer (no trashed): the row goes, and nothing says "Moved to the trash"', oldGone && !/trash/i.test(await line(p)), await line(p));
    await p.context().close();

    // The clear-out's sentence (a company admin, a folder that is not empty).
    const clearText = async (o) => {
      const q = await open({ admin: true, ...o });
      await act(q, 'f:106', 'Delete');
      await q.waitForTimeout(300);
      await row(q, 'f:106').locator('button:text-is("Clear out…")').click();
      await q.waitForSelector('#libList > li[data-key="f:106"] .lib-confirm');
      const t = await q.evaluate(() => document.querySelector('#libList > li[data-key="f:106"] .lib-confirm p').textContent);
      if (SHOTS && o.clearTrashed) await row(q, 'f:106').screenshot({ path: path.join(SHOTS, 'trash-clear-out.png') });
      await q.context().close();
      return t;
    };
    const withTrash = await clearText({ clearTrashed: 2 });
    assert('the clear-out names the files in the trash when there are some: "3 files (including 2 in the trash)"',
      withTrash === 'Delete “Looks empty” and everything in it — 3 files (including 2 in the trash), 1 of them you can’t see. This can’t be undone.', withTrash);
    const noTrash = await clearText({ clearTrashed: 0 });
    assert('…and with none in the trash, word for word as before', noTrash === 'Delete “Looks empty” and everything in it — 3 files, 1 of them you can’t see. This can’t be undone.', noTrash);
    const olderServer = await clearText({ clearTrashed: null });
    assert('…and from an older server (no trashed count), as before', olderServer === noTrash, olderServer);
  } finally {
    await browser.close();
    server.close();
  }
}

// ═════════════════════════════════════════════════════════════════════════
(async () => {
  // ── The rule on its own ────────────────────────────────────────────────
  section('The rule on its own: the narrowest filing, who may put back, never wider');
  await part('the rule', async () => {
    const own = (visibility, division, min_level, owner_id = 7) => ({ visibility, division, min_level, owner_id });
    const fold = (visibility, division, min_level, owner_id = 9) => ({ id: 1, parent_id: null, visibility, division, min_level, owner_id });
    const N = lib.narrowestFiling;
    const same = (a, b) => JSON.stringify({ v: a.visibility, d: a.division, l: a.minLevel, o: a.ownerId }) === JSON.stringify(b);
    assert('at the top, a file\'s own filing', same(N(own('division', 'turf', 'basic'), []), { v: 'division', d: 'turf', l: 'basic', o: null }));
    assert('a company file for sales in a "Turf, level 3" folder: Turf, level 3', same(N(own('company', null, 'sales'), [fold('division', 'turf', 'full')]), { v: 'division', d: 'turf', l: 'full', o: null }));
    assert('the narrowest level on the chain wins', same(N(own('company', null, 'full'), [fold('company', null, 'basic'), fold('company', null, 'sales')]), { v: 'company', d: null, l: 'full', o: null }));
    assert('a private file: its owner', same(N(own('private', null, 'basic', 7), [fold('private', null, 'basic', 9)]), { v: 'private', d: null, l: 'basic', o: 7 }));
    assert('a division file in someone\'s private folder: that folder\'s owner', same(N(own('division', 'turf', 'basic', 7), [fold('division', 'turf', 'basic'), fold('private', null, 'basic', 9)]), { v: 'private', d: null, l: 'basic', o: 9 }));
    const mixed = N(own('division', 'turf', 'basic', 7), [fold('division', 'paving', 'basic')]);
    assert('Turf in a Paving folder: private to the file\'s owner, marked mixed', same(mixed, { v: 'private', d: null, l: 'basic', o: 7 }) && mixed.mixed === true);
    assert('a filing it does not know: private to the file\'s owner', same(N(own('everyone', null, 'basic', 7), []), { v: 'private', d: null, l: 'basic', o: 7 }));
    const under = N(own('division', 'turf', 'basic'), [fold('company', null, 'full')]);
    assert('a Turf level 1 file in a company level 3 folder: Turf, level 3, and its division level (its division filings alone) is level 1',
      same(under, { v: 'division', d: 'turf', l: 'full', o: null }) && under.divisionLevel === 'basic', JSON.stringify(under));

    const scopeOf = (id, row) => lib.libraryScope(authzOf(id, CO, row));
    const turfAdm = scopeOf(11, USERS.turfAdm), turfL3 = scopeOf(12, USERS.turfL3), coAdm = scopeOf(13, USERS.coAdm), plat = scopeOf(14, USERS.plat), owner = scopeOf(7, USERS.turfL1);
    assert('the scope carries the divisions a login is admin of, from the raw level', JSON.stringify(turfAdm.adminDivisions) === '["turf"]'
      && turfL3.adminDivisions.length === 0 && coAdm.adminDivisions.length === 0 && plat.isPlatformAdmin === true && turfAdm.isPlatformAdmin === false);
    const now = Date.parse('2026-12-20T12:00:00Z');
    const trashed = (o, daysAgo = 1) => Object.assign({ company_code: CO, owner_id: 7, deleted_at: new Date(now - daysAgo * DAY) }, o);
    const turfRow = trashed({ trashed_visibility: 'division', trashed_division: 'turf', trashed_min_level: 'full' });
    const M = lib.mayRestore;
    assert('a Turf file: a Turf admin and a platform admin may put it back; a Turf level 3 and a company admin who is no Turf admin may not',
      M(turfAdm, turfRow, now) && M(plat, turfRow, now) && !M(turfL3, turfRow, now) && !M(coAdm, turfRow, now));
    const coRow = trashed({ trashed_visibility: 'company', trashed_division: null, trashed_min_level: 'sales' });
    assert('a company file: a company admin', M(coAdm, coRow, now) && !M(turfL3, coRow, now));
    const privOf = (o = {}) => ({ trashed_visibility: 'private', trashed_owner_id: 7, trashed_own_visibility: 'private', trashed_own_min_level: 'basic', ...o });
    const privRow = trashed(privOf());
    assert('a private file: its owner alone, never an admin', M(owner, privRow, now) && !M(turfAdm, privRow, now) && !M(plat, privRow, now) && !M(coAdm, privRow, now));
    const days = lib.TRASH_KEEP_DAYS;
    assert(`for ${days} days (TRASH_KEEP_DAYS) and not after`, days === 30 && M(owner, trashed(privOf(), days - 0.01), now)
      && !M(owner, trashed(privOf(), days), now));
    // Match the pages: nobody sees in the trash, or puts back, what they could not read.
    const coAt = l => trashed({ trashed_visibility: 'company', trashed_division: null, trashed_min_level: l, trashed_own_visibility: 'company', trashed_own_min_level: l });
    const coSales = scopeOf(15, USERS.coSales), coL3 = scopeOf(16, USERS.coL3), pavAdm = scopeOf(17, USERS.pavAdm), coPav = scopeOf(18, USERS.coPav);
    assert('a company file at level 3: a company admin at level 3 (or a Turf admin, a company admin too), never one at level 1 or sales',
      M(coL3, coAt('full'), now) && M(turfAdm, coAt('full'), now) && !M(coAdm, coAt('full'), now) && !M(coSales, coAt('full'), now)
        && M(coAdm, coAt('basic'), now) && !M(coSales, coAt('basic'), now) && M(coSales, coAt('sales'), now));
    const coInPav = trashed({ trashed_visibility: 'division', trashed_division: 'paving', trashed_min_level: 'full', trashed_own_visibility: 'company', trashed_own_min_level: 'sales' });
    assert('a company file that sat in a Paving folder: a Paving admin who is a company admin too, or a platform admin; never a Paving admin alone, who never managed it',
      M(coPav, coInPav, now) && M(plat, coInPav, now) && !M(pavAdm, coInPav, now) && !M(coAdm, coInPav, now) && !M(coL3, coInPav, now), [M(coPav, coInPav, now), M(plat, coInPav, now), M(pavAdm, coInPav, now)].join());
    const theirs = trashed(privOf({ trashed_owner_id: 12, trashed_own_visibility: 'division', trashed_own_division: 'turf', trashed_own_min_level: 'full' }));
    const demoted = scopeOf(12, USERS.turfL1);
    assert('a file at "Turf, level 3" in a private folder: its folder\'s owner while level 3, not once they are level 1 (they could not read it)',
      M(turfL3, theirs, now) && !M(demoted, theirs, now));
    assert('…and a private file of someone else\'s in their folder: never (they could not read it either)', !M(turfL3, trashed(privOf({ trashed_owner_id: 12 })), now));

    assert('a live row, another company\'s, or a scope of the company alone: never', !M(owner, { ...privRow, deleted_at: null }, now)
      && !M(owner, { ...privRow, company_code: CO2 }, now) && !M({ companyCode: CO }, privRow, now) && !M({ companyCode: CO }, coRow, now));

    const W = lib.noWider;
    const R = (v, d, l, o = null) => ({ visibility: v, division: d, minLevel: l, ownerId: o });
    const doc = { owner_id: 7, made_from_tier: null };
    assert('within the recorded filing: no wider; past it: wider', W(R('division', 'turf', 'full'), R('division', 'turf', 'full'), doc)
      && !W(R('division', 'turf', 'basic'), R('division', 'turf', 'full'), doc) && !W(R('company', null, 'sales'), R('division', 'turf', 'full'), doc));
    assert('a Turf level 1 file in a company level 3 folder is wider than "Turf, level 3" (a Turf level 1 who is level 3 elsewhere reads it), no wider than "company, level 3"',
      !W(under, R('division', 'turf', 'full'), doc) && W(under, R('company', null, 'full'), doc)
        && W(N(own('division', 'turf', 'full'), [fold('company', null, 'full')]), R('division', 'turf', 'full'), doc));
    assert('private to the file\'s owner: always (they regain their own upload), but not for a file Mathis made',
      W(R('private', null, 'basic', 7), R('division', 'turf', 'full'), doc) && !W(R('private', null, 'basic', 7), R('division', 'turf', 'full'), { owner_id: 7, made_from_tier: 'full' })
      && W(R('private', null, 'basic', 7), R('private', null, 'basic', 7), { owner_id: 7, made_from_tier: 'full' }));
    assert('private to someone else: only where recorded private to that same person', W(R('private', null, 'basic', 9), R('private', null, 'basic', 9), doc)
      && !W(R('private', null, 'basic', 9), R('private', null, 'basic', 7), doc) && !W(R('private', null, 'basic', 9), R('division', 'turf', 'full'), doc));
    const mixedNow = N(own('division', 'turf', 'full', 7), [fold('division', 'paving', 'basic')]);
    assert('two divisions at once: no wider when one filing on the chain alone is', W(mixedNow, R('division', 'turf', 'full'), doc)
      && !W(N(own('division', 'turf', 'basic', 7), [fold('division', 'paving', 'full')]), R('division', 'turf', 'full'), doc)
      && !W(mixedNow, R('private', null, 'basic', 7), doc));
    assert('the limits are named constants', lib.TRASH_PURGE_BATCH === 200 && lib.TRASH_PURGE_BYTES === 200 * 1048576 && lib.TRASH_PURGE_TIMEOUT_MS === 20000);
  });

  // ── T(D0)-5: the source check ─────────────────────────────────────────
  section('T(D0)-5: every statement over the library\'s tables carries the trash check, or is allowed with its reason');
  await part('the source check', async () => {
    const all = libraryStatements();
    const used = new Set();
    const bad = [];
    for (const x of all) {
      if (/deleted_at IS NULL/.test(x.text) || /readableFilter\(/.test(x.text)) continue;
      if (planOnly(x)) continue;
      const key = `${x.file}:${x.fn}`;
      if (ALLOW[key]) { used.add(key); continue; }
      bad.push(`${x.file}:${x.line} ${x.fn}: ${x.text.replace(/\s+/g, ' ').slice(0, 90)}`);
    }
    const plan = all.filter(x => !/deleted_at IS NULL/.test(x.text) && !/readableFilter\(/.test(x.text) && planOnly(x)).length;
    assert(`all ${all.length} statements over mathis_library_docs, _parts, _chunks and the plan tables in api/ carry deleted_at IS NULL or the read filter, `
      + `name a plan table or plan set (${plan}, held by the database's CHECK), or are allowed`,
      all.length > 60 && bad.length === 0, bad.slice(0, 6).join(' || '));
    const unused = Object.keys(ALLOW).filter(k => !used.has(k));
    assert('…and every allowance is still used (none left behind to hide a new statement)', unused.length === 0, unused.join(', '));
    const covered = fn => all.some(x => x.fn === fn && /deleted_at IS NULL/.test(x.text));
    assert('…the writes that must not touch a trashed file carry it themselves: updateDoc, rereadDocument, finishUpload, ownRow',
      ['updateDoc', 'rereadDocument', 'finishUpload', 'ownRow'].every(covered), ['updateDoc', 'rereadDocument', 'finishUpload', 'ownRow'].filter(f => !covered(f)).join(', '));
    const s = lib.libraryScope(authzOf(11, CO, USERS.turfL1));
    const f = lib.readableFilter(s);
    assert('the SQL read filter refuses a trashed row (d.deleted_at IS NULL), and so does the JavaScript rule',
      /\bd\.deleted_at IS NULL\b/.test(f.strings.join('?')) && !lib.readableBy(s, { company_code: CO, owner_id: 11, status: 'ready', visibility: 'private', min_level: 'basic', folder_id: null, deleted_at: new Date() })
        && lib.readableBy(s, { company_code: CO, owner_id: 11, status: 'ready', visibility: 'private', min_level: 'basic', folder_id: null, deleted_at: null }));
    const files = fs.readFileSync(root('api/lib/mathis-actions/files.js'), 'utf8');
    assert('filing reads a library file\'s bytes only through readPart (which skips the trash)',
      /library\.readPart\(/.test(files) && !/mathis_library_parts/.test(files));
  });

  // ── T(D0)-17: the drawer ──────────────────────────────────────────────
  section('T(D0)-17: the drawer\'s Delete and the clear-out, in a real browser');
  await part('the drawer', pageChecks);

  // ── The database ──────────────────────────────────────────────────────
  section('The real Postgres, through the real driver');
  await dbSection().catch(err => { failed++; console.error(`  ✗ the database section stopped: ${err && err.stack}`); });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

// ═════════════════════════════════════════════════════════════════════════
async function dbSection() {
  const { Pool } = require('pg');
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_library_trash_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pool = new Pool({ connectionString: URL, max: 6 });
  try { await pool.query('SELECT 1'); }
  catch (err) { throw new Error(`could not connect to ${dbName} (${err.message}).`); }
  const q = (text, values) => pool.query(text, values).then(r => r.rows);

  // The bridge. HOOK.before may change the database just before a statement runs.
  const HOOK = { before: null };
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) if (HOOK.before) await HOOK.before(x.query, x.params || []);
      const tx = await pool.connect();
      let out, status = 200;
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
        status = 400; out = JSON.stringify({ message: e.message, code: e.code });
      } finally { tx.release(); }
      return new Response(out, { status, headers: { 'Content-Type': 'application/json' } });
    }
    const { query, params } = batch;
    if (HOOK.before) await HOOK.before(query, params || []);
    let body, status = 200;
    try {
      const r = await pool.query({ text: query, values: params, rowMode: 'array', types: { getTypeParser: () => v => v } });
      body = JSON.stringify({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const sql = realNeon.neon(process.env.DATABASE_URL);

  try {
    // ── T(D0)-schema ─────────────────────────────────────────────────────
    section('T(D0)-schema: the schema, the way every deploy applies it');
    await part('the schema', async () => {
      const { statementsIn } = require(root('scripts/run-schema.js'));
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pool.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      assert('auth-schema.sql then neon-schema.sql, split by scripts/run-schema.js, apply twice more, cleanly', !error, error);
      const mine = all.filter(s => /\bdeleted_at\b|trashed_/.test(s) && /mathis_library_docs/.test(s));
      assert('the trash: one ADD COLUMN IF NOT EXISTS statement and one CREATE INDEX IF NOT EXISTS, the last two of neon-schema.sql, additive',
        mine.length === 2 && all.indexOf(mine[0]) === all.length - 2 && /^ALTER TABLE mathis_library_docs\s+ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ/.test(mine[0])
          && /^CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_trash\s+ON mathis_library_docs \(company_code, deleted_at\)\s+WHERE deleted_at IS NOT NULL$/.test(mine[1])
          && mine.every(s => !/\bDROP\b|\$\$|^\s*DO\b|'turf'|'paving'/i.test(s)) && (mine[0].match(/ADD COLUMN IF NOT EXISTS/g) || []).length === 10,
        mine.map(s => s.slice(0, 70)).join(' | '));
      const cols = await q(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'mathis_library_docs'
        AND (column_name = 'deleted_at' OR column_name LIKE 'deleted_by%' OR column_name LIKE 'trashed_%') ORDER BY column_name`);
      assert('…ten nullable columns: deleted_at, deleted_by, deleted_by_name, the own filing and the recorded one', cols.length === 10
        && cols.find(c => c.column_name === 'deleted_at').data_type === 'timestamp with time zone' && cols.find(c => c.column_name === 'trashed_owner_id').data_type === 'integer',
        JSON.stringify(cols));
      const chk = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'mathis_library_docs_trash_kind_chk'`);
      assert('…the CHECK that keeps a plan set out of the trash, once', chk.length === 1 && /deleted_at IS NULL.*kind IS DISTINCT FROM 'plans'/.test(chk[0].def), JSON.stringify(chk));
      const raw = fs.readFileSync(root('neon-schema.sql'), 'utf8');
      const tail = raw.slice(raw.indexOf('MATHIS LIBRARY TRASH'));
      assert('…no semicolon in any of its comment lines', tail.split('\n').filter(l => l.trim().startsWith('--')).every(l => !l.includes(';')));
    });

    // ── Companies and people of our own ──────────────────────────────────
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Trash A', '{turf,paving}'), ($2, 'Trash B', '{turf,paving}')", [CO, CO2]);
    const U = {};
    const mkUser = async (key, company, row) => {
      const username = `lt-${key.toLowerCase()}-${company.toLowerCase()}`;
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [username, company, row.role, row.division_roles ? JSON.stringify(row.division_roles) : null, Boolean(row.is_platform_admin)]);
      const id = Number(r[0].id);
      return { id, key, username, authz: authzOf(id, company, { ...row, username }), token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    for (const [k, row] of Object.entries(USERS)) U[k] = await mkUser(k, CO, row);
    U.other = await mkUser('other', CO2, { division_roles: { turf: 'admin', paving: 'admin' }, role: 'admin' });
    const people = Object.values(U).filter(u => u.authz.companyCode === CO);

    const putFolder = async o => Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, 'folder owner', $4, $5, $6, $7) RETURNING id`,
      [o.company || CO, o.parent == null ? null : o.parent, o.owner, o.name || 'Sample folder', o.visibility, o.division || null, o.min_level || 'basic']))[0].id);
    const putDoc = async o => {
      const company = o.company || CO;
      const bytes = o.bytes || Buffer.from('sample ' + crypto.randomBytes(4).toString('hex'));
      const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename, content_type, kind,
          size_bytes, sha256, part_count, status, folder_id, made_from_tier)
        VALUES ($1, $2, 'doc owner', $3, $4, $5, $6, $7, 'text/plain', $8, $9, $10, 1, $11, $12, $13) RETURNING id`,
        [company, o.owner, o.visibility, o.division || null, o.min_level || 'basic', o.title || 'Sample file', o.filename || 'sample.txt', o.kind || 'txt',
         o.size || bytes.length, sha256(bytes), o.status || 'ready', o.folder == null ? null : o.folder, o.made || null]);
      const id = Number(r[0].id);
      await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, company, bytes]);
      await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, company, o.body || 'Sample text.']);
      return id;
    };
    const rowOf = async id => (await q('SELECT * FROM mathis_library_docs WHERE id = $1', [id]))[0] || null;
    const token = () => 'zq' + crypto.randomBytes(6).toString('hex').replace(/[0-9]/g, c => 'ghijklmnop'[c]);
    const readers = async id => {
      const out = [];
      for (const u of people) if (await lib.getDocument(sql, u.authz, id)) out.push(u.key);
      return out.sort().join(',');
    };

    // ── T(D0)-1 ──────────────────────────────────────────────────────────
    section('T(D0)-1: a Turf file to the trash, and a Turf admin puts it back');
    await part('T(D0)-1', async () => {
      const id = await putDoc({ owner: U.turfL1.id, visibility: 'division', division: 'turf', min_level: 'basic', title: 'Sample spec sheet' });
      const before = await readers(id);
      const r = await del(U.turfL1, id);
      assert('its uploader deletes it: 200 { ok, id, trashed: true, keepDays: 30 }', r.statusCode === 200 && r.body.ok === true && r.body.id === id
        && r.body.trashed === true && r.body.keepDays === 30, show(r));
      const row = await rowOf(id);
      assert('…the row is kept, in the trash: deleted_at and who, its live filing private to its uploader, its filings kept beside it',
        row && row.deleted_at && Number(row.deleted_by) === U.turfL1.id && row.deleted_by_name === U.turfL1.username
          && row.visibility === 'private' && row.division === null && Number(row.owner_id) === U.turfL1.id
          && row.trashed_own_visibility === 'division' && row.trashed_own_division === 'turf' && row.trashed_own_min_level === 'basic'
          && row.trashed_visibility === 'division' && row.trashed_division === 'turf' && row.trashed_min_level === 'basic' && row.trashed_owner_id === null,
        JSON.stringify(row && { ...row, deleted_at: String(row.deleted_at) }).slice(0, 400));
      assert('…and nobody reads it now, its uploader neither', before.includes('turfL1') && (await readers(id)) === '', `${before} → ${await readers(id)}`);
      const again = await del(U.turfL1, id);
      assert('…deleting it again: 404, as for no such file', again.statusCode === 404, show(again));
      const byL1 = await restore(U.turfL1, id);
      assert('its uploader (a level 1) may not put a Turf file back: 404 "No such file in the trash."', byL1.statusCode === 404 && byL1.body.error === 'No such file in the trash.', show(byL1));
      const back = await restore(U.turfAdm, id);
      assert('a Turf admin puts it back: 200 { document }, "Turf Management — level 1 and up", at the top',
        back.statusCode === 200 && back.body.document && back.body.document.id === id && back.body.document.visibility === 'division'
          && back.body.document.division === 'turf' && back.body.document.minLevel === 'basic' && back.body.document.folderId == null, show(back));
      const now = await rowOf(id);
      assert('…the trash columns cleared, and the same people read it as before', now.deleted_at === null && now.trashed_visibility === null
        && now.trashed_own_visibility === null && now.deleted_by === null && (await readers(id)) === before, `${before} → ${await readers(id)}`);
      const twice = await restore(U.turfAdm, id);
      assert('…putting it back twice: 404', twice.statusCode === 404, show(twice));
    });

    // ── T(D0)-2 ──────────────────────────────────────────────────────────
    section('T(D0)-2: a company file in a "Turf, level 3" folder, trashed, the folder deleted');
    await part('T(D0)-2', async () => {
      const f = await putFolder({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'full', name: 'Sample level 3 folder' });
      const id = await putDoc({ owner: U.coAdm.id, visibility: 'company', min_level: 'sales', folder: f, title: 'Sample handbook' });
      const before = await readers(id);
      const r = await del(U.turfAdm, id);
      assert('a Turf admin (a company admin too) moves it to the trash', r.statusCode === 200 && r.body.trashed === true, show(r));
      const row = await rowOf(id);
      assert('…recorded as "Turf, level 3 and admins only", the narrowest of the file and its folder', row.trashed_visibility === 'division'
        && row.trashed_division === 'turf' && row.trashed_min_level === 'full' && row.trashed_own_visibility === 'company' && row.trashed_own_min_level === 'sales');
      const fd = await post(U.turfAdm, { action: 'folder_delete', id: f });
      assert('the folder, holding only that trashed file, is deleted', fd.statusCode === 200 && fd.body.ok === true, show(fd));
      assert('…and the file is taken out of it, still in the trash', (await rowOf(id)).folder_id === null && (await rowOf(id)).deleted_at !== null);
      const listCo = await trashOf(U.coAdm);
      const byCo = await restore(U.coAdm, id);
      assert('a company admin with no Turf admin role does not see it in the trash, and may not put it back (404)',
        Array.isArray(listCo) && !listCo.includes(id) && byCo.statusCode === 404, `${JSON.stringify(listCo)} ${show(byCo)}`);
      const listTurf = await trashOf(U.turfAdm);
      assert('a Turf admin sees it in the trash', Array.isArray(listTurf) && listTurf.includes(id), JSON.stringify(listTurf));
      const entry = (await call({ token: U.turfAdm.token, query: { trash: '1' } })).body.trash.find(x => x.id === id);
      assert('…and the trash says who could read it when it was deleted (the narrowest filing, "Turf, level 3"), not its own wider company filing',
        entry && entry.access === 'Turf Management — level 3 and admins only', JSON.stringify(entry));
      const back = await restore(U.turfAdm, id);
      assert('…and puts it back: at the top, "Turf, level 3 and admins only", never company-wide',
        back.statusCode === 200 && back.body.document.folderId == null && back.body.document.visibility === 'division'
          && back.body.document.division === 'turf' && back.body.document.minLevel === 'full', show(back));
      const after = await readers(id);
      assert('…read by no one who could not read it in its folder', after.split(',').every(k => before.split(',').includes(k)), `${before} → ${after}`);
    });

    // ── T(D0)-3 ──────────────────────────────────────────────────────────
    section('T(D0)-3: deleting a folder, and the clear-out, with files in the trash');
    await part('T(D0)-3', async () => {
      const f = await putFolder({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'basic', name: 'Sample old folder' });
      const a = await putDoc({ owner: U.turfL1.id, visibility: 'division', division: 'turf', folder: f });
      const b = await putDoc({ owner: U.turfL1.id, visibility: 'private', folder: f });
      const live = await putDoc({ owner: U.turfL3.id, visibility: 'private', folder: f });
      assert('both of its uploader\'s files go to the trash', (await del(U.turfL1, a)).body.trashed === true && (await del(U.turfL1, b)).body.trashed === true);
      let fd = await post(U.turfAdm, { action: 'folder_delete', id: f });
      assert('a folder that still holds a live file (somebody\'s private one): 409, not empty', fd.statusCode === 409 && /isn't empty/.test(fd.body.error), show(fd));
      assert('…and nothing changed', (await rowOf(a)).folder_id !== null && (await q('SELECT 1 FROM mathis_library_folders WHERE id = $1', [f])).length === 1);
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [live]);
      fd = await post(U.turfAdm, { action: 'folder_delete', id: f });
      assert('with only trashed files in it, it is deleted', fd.statusCode === 200 && fd.body.ok === true, show(fd));
      const ra = await rowOf(a), rb = await rowOf(b);
      assert('…they are taken out of it and stay in the trash', ra.folder_id === null && rb.folder_id === null && ra.deleted_at && rb.deleted_at);
      const backA = await restore(U.turfAdm, a), backB = await restore(U.turfL1, b);
      assert('…still restorable: the Turf file by a Turf admin, the private one by its owner, at the top',
        backA.statusCode === 200 && backA.body.document.folderId == null && backA.body.document.division === 'turf'
          && backB.statusCode === 200 && backB.body.document.visibility === 'private' && backB.body.document.folderId == null, `${show(backA)} ${show(backB)}`);

      // The clear-out: a readable file, a hidden one, a trashed one.
      const g = await putFolder({ owner: U.coAdm.id, visibility: 'company', min_level: 'basic', name: 'Sample clear folder' });
      const seen = await putDoc({ owner: U.coAdm.id, visibility: 'company', folder: g });
      const hidden = await putDoc({ owner: U.turfL3.id, visibility: 'private', folder: g });
      const binned = await putDoc({ owner: U.coAdm.id, visibility: 'company', folder: g });
      assert('a file in it goes to the trash', (await del(U.coAdm, binned)).body.trashed === true);
      const chk = await post(U.coAdm, { action: 'folder_clear_check', id: g });
      assert('the clear-out check counts the trashed file among its files and says how many apart; hidden never counts it',
        chk.statusCode === 200 && chk.body.files === 3 && chk.body.trashed === 1 && chk.body.hidden === 1 && chk.body.folders === 0, show(chk));
      const clr = await post(U.coAdm, { action: 'folder_clear', id: g, files: chk.body.files, folders: chk.body.folders, hidden: chk.body.hidden, token: chk.body.token });
      assert('an old tab\'s clear (no trashed in its body) clears it as before, the trashed file too',
        clr.statusCode === 200 && clr.body.files === 3 && (await q('SELECT id FROM mathis_library_docs WHERE id = ANY($1)', [[seen, hidden, binned]])).length === 0, show(clr));
    });

    // ── T(D0)-6 ──────────────────────────────────────────────────────────
    section('T(D0)-6: a trashed file is read by nothing');
    await part('T(D0)-6', async () => {
      const word = token();
      const bytes = Buffer.from('Sample bytes ' + word);
      const title = 'Sample ' + word + ' notes';
      const id = await putDoc({ owner: U.turfL1.id, visibility: 'division', division: 'turf', min_level: 'basic', title, bytes, body: `Sample text about ${word} and drainage.` });
      const a = U.turfL1.authz, v = U.turfL3.authz;
      const found = async () => ({
        search: (await lib.searchLibrary(sql, v, word, { limit: 25 })).results.some(x => x.documentId === id),
        find: ((await lib.findInLibrary(sql, v, word)).documents || []).some(x => x.id === id),
        byName: ((await lib.findLibraryByName(sql, v, word)).documents || []).some(x => x.id === id),
        browse: ((await lib.browseLibrary(sql, v, {})).documents || []).some(x => x.id === id),
        list: ((await lib.listing(sql, v)).documents || []).some(x => x.id === id),
        part: (await refusal(lib.readPart(sql, v, id, 0))) === null,
        text: (await refusal(lib.textPages(sql, v, id, 0))) === null,
        head: Boolean(await lib.headText(sql, v, id)),
        read: Boolean(await lib.readDocument(sql, v, id)),
        have: ((await lib.haveFiles(sql, a, { filing: { visibility: 'private' }, items: [{ sha256: sha256(bytes), name: 'x.txt', folderId: null }] })).have[0] || {}).verdict,
      });
      const before = await found();
      const msg = { sourcesRecorded: true, keys: [{ ref: 'ver', key: 'ver:1' }, { ref: 'lib', key: 'doc:' + id }] };
      const liveBefore = await share.liveChecks(sql, v, [msg], { owner: false });
      assert('live, everything finds it (search, find, by name, browse, list, parts, text, head, read, have), and a shared answer that read it is shown',
        Object.entries(before).every(([k, x]) => (k === 'have' ? x === 'present' : x === true)) && share.meets('doc:' + id, v, { owner: false, live: liveBefore }), JSON.stringify(before));
      assert('it goes to the trash', (await del(U.turfL1, id)).body.trashed === true);
      const after = await found();
      assert('in the trash, nothing finds it: search, the drawer\'s search, find by name, browse, the list, parts (download, preview, filing), text, head, read',
        ['search', 'find', 'byName', 'browse', 'list', 'part', 'text', 'head', 'read'].every(k => after[k] === false), JSON.stringify(after));
      assert('…and a trashed copy does not count as already in the library (have: none)', after.have === 'none', after.have);
      const live = await share.liveChecks(sql, v, [msg], { owner: false });
      assert('…a shared conversation that read it holds that answer for its viewer', !share.meets('doc:' + id, v, { owner: false, live }));
      const src = await refusal(lib.fileSource(sql, a, id));
      const fsrc = src === null ? await lib.fileSource(sql, a, id) : null;
      assert('…and Mathis cannot file it (fileSource has nothing)', src !== null || !fsrc, st(src));
    });

    // ── T(D0)-7 ──────────────────────────────────────────────────────────
    section('T(D0)-7: who may put back');
    await part('T(D0)-7', async () => {
      const priv = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample private notes' });
      await del(U.turfL1, priv);
      for (const u of [U.turfAdm, U.plat, U.coAdm]) {
        const r = await restore(u, priv);
        const list = await trashOf(u);
        assert(`${u.key} (an admin) neither sees nor puts back another person's private file`, r.statusCode === 404 && Array.isArray(list) && !list.includes(priv), `${show(r)} ${JSON.stringify(list)}`);
      }
      const other = await restore(U.other, priv);
      assert('…nor does an admin of another company', other.statusCode === 404, show(other));
      const goneOwn = await lib.goneIds(sql, lib.libraryScope(U.turfL1.authz), { docs: [priv] });
      const goneAdm = await lib.goneIds(sql, lib.libraryScope(U.turfAdm.authz), { docs: [priv] });
      assert('for its owner, who may put it back, it is not gone (their answers that read it are held); for an admin it is',
        goneOwn.docs.length === 0 && JSON.stringify(goneAdm.docs) === JSON.stringify([priv]), `${JSON.stringify(goneOwn)} ${JSON.stringify(goneAdm)}`);
      const pav = await putDoc({ owner: U.dual.id, visibility: 'division', division: 'paving', min_level: 'basic', title: 'Sample paving file' });
      await del(U.dual, pav);
      const byTurf = await restore(U.turfAdm, pav);
      assert('a Turf admin may not put back a Paving file', byTurf.statusCode === 404, show(byTurf));
      const byPav = await restore(U.pavAdm, pav);
      assert('…a Paving admin may', byPav.statusCode === 200 && byPav.body.document.division === 'paving', show(byPav));

      const div = await putDoc({ owner: U.turfL1.id, visibility: 'division', division: 'turf', min_level: 'basic', title: 'Sample division file' });
      const t = await del(U.turfL3, div);
      assert('a Turf level 3 may delete a Turf file (as today)', t.statusCode === 200 && t.body.trashed === true, show(t));
      const byL3 = await restore(U.turfL3, div);
      const s3 = lib.libraryScope(U.turfL3.authz), sa = lib.libraryScope(U.turfAdm.authz);
      const gone3 = await lib.goneIds(sql, s3, { docs: [div] });
      const goneA = await lib.goneIds(sql, sa, { docs: [div] });
      assert('…but may not put it back, and for them it is gone', byL3.statusCode === 404 && JSON.stringify(gone3.docs) === JSON.stringify([div]), `${show(byL3)} ${JSON.stringify(gone3)}`);
      const listA = await trashOf(U.turfAdm);
      assert('for a Turf admin it is not gone (held), and the trash lists it', goneA.docs.length === 0 && listA.includes(div), `${JSON.stringify(goneA)} ${JSON.stringify(listA)}`);
      const goneNoLib = await lib.goneIds(sql, { companyCode: CO }, { docs: [div] });
      assert('…and for a login with no library (the company alone) it is gone', JSON.stringify(goneNoLib.docs) === JSON.stringify([div]));
      const entry = (await call({ token: U.turfAdm.token, query: { trash: '1' } })).body;
      const e = entry.trash.find(x => x.id === div);
      assert('the trash list says what it is, how big, when and by whom it was deleted, when it goes for good, and who could read it',
        entry.keepDays === 30 && e && e.title === 'Sample division file' && typeof e.sizeBytes === 'number' && e.deletedBy === U.turfL3.username
          && Date.parse(e.purgeAt) - Date.parse(e.deletedAt) === 30 * DAY && e.access === 'Turf Management — level 1 and up', JSON.stringify(e));

      // The owner of a private file: for TRASH_KEEP_DAYS days, not after.
      const late = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample late file' });
      const inTime = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample in-time file' });
      await del(U.turfL1, late); await del(U.turfL1, inTime);
      const days = lib.TRASH_KEEP_DAYS;
      await q(`UPDATE mathis_library_docs SET deleted_at = deleted_at - make_interval(days => $2) - interval '1 minute' WHERE id = $1`, [late, days]);
      await q(`UPDATE mathis_library_docs SET deleted_at = deleted_at - make_interval(days => $2) + interval '1 hour' WHERE id = $1`, [inTime, days]);
      const list1 = await trashOf(U.turfL1);
      const lateR = await restore(U.turfL1, late);
      assert(`the owner may not put back a private file in the trash past ${days} days (404), nor see it there`, lateR.statusCode === 404 && !list1.includes(late), `${show(lateR)} ${JSON.stringify(list1)}`);
      const inR = await restore(U.turfL1, inTime);
      assert(`…and may just inside ${days} days`, list1.includes(inTime) && inR.statusCode === 200 && inR.body.document.visibility === 'private', show(inR));
    });

    // ── T(D0)-private-folder ─────────────────────────────────────────────
    section('A division file inside someone\'s private folder (D0-2)');
    await part('T(D0)-private-folder', async () => {
      const f = await putFolder({ owner: U.turfL3.id, visibility: 'private', name: 'Sample own folder' });
      const id = await putDoc({ owner: U.turfL1.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: f, title: 'Sample kept file' });
      const t = await del(U.turfL3, id);
      const row = await rowOf(id);
      assert('the folder\'s owner (a Turf level 3) moves it to the trash: recorded private to the folder\'s owner, not the file\'s',
        t.statusCode === 200 && t.body.trashed === true && row.trashed_visibility === 'private' && row.trashed_owner_id === U.turfL3.id, show(t));
      const byOwner = await restore(U.turfL1, id), byAdm = await restore(U.turfAdm, id);
      assert('neither the file\'s uploader nor a Turf admin may put it back', byOwner.statusCode === 404 && byAdm.statusCode === 404, `${show(byOwner)} ${show(byAdm)}`);
      let back = await restore(U.turfL3, id);
      assert('the folder\'s owner puts it back, into that folder, as it was', back.statusCode === 200 && back.body.document.folderId === f
        && back.body.document.visibility === 'division' && back.body.document.division === 'turf', show(back));
      await del(U.turfL3, id);
      assert('trashed again, the folder (only that file in it) is deleted', (await post(U.turfL3, { action: 'folder_delete', id: f })).statusCode === 200);
      back = await restore(U.turfL3, id);
      assert('…then not to the top: 409 "…has changed or gone…", still in the trash', back.statusCode === 409 && back.body.error === lib.RESTORE_GONE
        && (await rowOf(id)).deleted_at !== null, show(back));
    });

    // ── T(D0)-old-code ───────────────────────────────────────────────────
    section('T(D0)-old-code: the read rule as it was before the trash, over trashed rows');
    await part('T(D0)-old-code', async () => {
      const top = await putDoc({ owner: U.turfL1.id, visibility: 'company', min_level: 'sales', title: 'Sample wide file' });
      const f = await putFolder({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'full', name: 'Sample narrow folder' });
      const inner = await putDoc({ owner: U.coAdm.id, visibility: 'company', min_level: 'sales', folder: f, title: 'Sample wide inner file' });
      assert('both go to the trash', (await del(U.turfL1, top)).body.trashed === true && (await del(U.turfAdm, inner)).body.trashed === true);
      assert('the folder (only a trashed file in it) is deleted, the file taken out of it', (await post(U.turfAdm, { action: 'folder_delete', id: f })).statusCode === 200 && (await rowOf(inner)).folder_id === null);
      // af639632's rule: today's, without its trash clause, in both twins.
      const oldFilter = s => {
        const fr = lib.readableFilter(s);
        return { ...fr, strings: fr.strings.map(x => x.replace(/\s*AND d\.deleted_at IS NULL/, '')) };
      };
      const wrong = [];
      for (const u of people) {
        const s = await lib.withFolders(sql, lib.libraryScope(u.authz));
        const ids = (await lib._test.run(sql, lib._test.F`SELECT d.id FROM mathis_library_docs d WHERE d.id = ANY(${[top, inner]}::bigint[]) AND ${oldFilter(s)}`)).map(r => Number(r.id));
        for (const [id, uploader] of [[top, U.turfL1], [inner, U.coAdm]]) {
          const row = await rowOf(id);
          const js = lib.readableBy(s, { ...row, deleted_at: null });
          const want = u === uploader;
          if (js !== want || ids.includes(id) !== want) wrong.push(`${u.key} × ${id === top ? 'top' : 'detached'} js=${js} sql=${ids.includes(id)}`);
        }
      }
      assert('under the rule without its trash clause (JavaScript and SQL), each trashed file is read by its uploader alone — a detached one too', wrong.length === 0, wrong.join('; '));
    });

    // ── T(D0)-mixed ──────────────────────────────────────────────────────
    section('T(D0)-mixed: a Turf file in a Paving folder');
    await part('T(D0)-mixed', async () => {
      const f = await putFolder({ owner: U.pavAdm.id, visibility: 'division', division: 'paving', min_level: 'basic', name: 'Sample paving folder' });
      const id = await putDoc({ owner: U.dual.id, visibility: 'division', division: 'turf', min_level: 'basic', title: 'Sample mixed file' });
      const mv = await call({ method: 'PATCH', token: U.dual.token, query: { id: String(id) }, body: { folderId: f } });
      assert('a plain move into the Paving folder (allowed today)', mv.statusCode === 200 && mv.body.document.folderId === f, show(mv));
      await del(U.dual, id);
      let row = await rowOf(id);
      assert('trashed: recorded as private to its owner', row.trashed_visibility === 'private' && row.trashed_owner_id === U.dual.id);
      const t = await restore(U.turfAdm, id), p = await restore(U.pavAdm, id);
      assert('no Turf admin and no Paving admin may put it back', t.statusCode === 404 && p.statusCode === 404, `${show(t)} ${show(p)}`);
      let back = await restore(U.dual, id);
      assert('its owner puts it back into the folder, unchanged, as it was (Turf, level 1, in the Paving folder)',
        back.statusCode === 200 && back.body.document.folderId === f && back.body.document.division === 'turf' && back.body.document.minLevel === 'basic', show(back));
      await del(U.dual, id);
      assert('trashed again, the folder (only that file in it) is deleted', (await post(U.pavAdm, { action: 'folder_delete', id: f })).statusCode === 200);
      back = await restore(U.dual, id);
      assert('…its owner puts it back at the top as "Only me"', back.statusCode === 200 && back.body.document.folderId == null && back.body.document.visibility === 'private', show(back));

      // A file Mathis made: the same, but never to the top.
      const g = await putFolder({ owner: U.pavAdm.id, visibility: 'division', division: 'paving', min_level: 'basic', name: 'Sample paving folder 2' });
      const made = await putDoc({ owner: U.dual.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: g, made: 'basic', title: 'Sample made file' });
      await del(U.dual, made);
      back = await restore(U.dual, made);
      assert('a made file goes back into its folder unchanged', back.statusCode === 200 && back.body.document.folderId === g, show(back));
      await del(U.dual, made);
      await post(U.pavAdm, { action: 'folder_delete', id: g });
      back = await restore(U.dual, made);
      row = await rowOf(made);
      assert('…but with the folder gone, not to the top: 409 "…has changed or gone…", and it stays in the trash',
        back.statusCode === 409 && back.body.error === 'This file was in a folder that has changed or gone, so it cannot be put back.' && row.deleted_at !== null, show(back));
      // A changed folder (here re-filed back and forth) is not "unchanged":
      // a two-division file then goes to the top.
      const h = await putFolder({ owner: U.pavAdm.id, visibility: 'division', division: 'paving', min_level: 'basic', name: 'Sample paving folder 3' });
      const m2 = await putDoc({ owner: U.dual.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: h, title: 'Sample mixed file 2' });
      await del(U.dual, m2);
      await q('UPDATE mathis_library_folders SET updated_at = NOW() + interval \'1 second\' WHERE id = $1', [h]);
      back = await restore(U.dual, m2);
      assert('a folder changed since: its owner gets it back at the top as "Only me", not into the folder', back.statusCode === 200 && back.body.document.folderId == null && back.body.document.visibility === 'private', show(back));
    });

    // ── T(F3)-words ──────────────────────────────────────────────────────
    section('T(F3)-words: "who can read it when put back" never names fewer people than Put back gives');
    await part('T(F3)-words', async () => {
      const IN_FOLDER = ', and only those who can open its folder';
      const entryOf = async (u, id) => {
        const r = await call({ token: u.token, query: { trash: '1' } });
        return r.statusCode === 200 ? (r.body.trash.find(x => x.id === id) || null) : null;
      };
      // (a) A Turf file in a Paving folder: recorded as private to its owner.
      const f = await putFolder({ owner: U.pavAdm.id, visibility: 'division', division: 'paving', min_level: 'basic', name: 'Sample paving folder 4' });
      const a = await putDoc({ owner: U.dual.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: f, title: 'Sample words file' });
      const readA = await readers(a);
      await del(U.dual, a);
      const ea = await entryOf(U.dual, a);
      assert('a Turf file in a Paving folder: its owner\'s entry says its own filing within the folder, not "Only you"',
        ea && ea.access === 'Turf Management — level 1 and up' + IN_FOLDER, JSON.stringify(ea));
      const backA = await restore(U.dual, a);
      const afterA = await readers(a);
      assert('…and Put back gives it back into the folder, read by others too (as before the delete)', backA.statusCode === 200
        && backA.body.document.folderId === f && afterA === readA && afterA.split(',').some(k => k !== 'dual'), `${show(backA)} ${readA} → ${afterA}`);
      // With the folder gone, Put back goes to the top as "Only me": the recorded words.
      await del(U.dual, a);
      assert('(setup) the folder (only that file in it) is deleted', (await post(U.pavAdm, { action: 'folder_delete', id: f })).statusCode === 200);
      const eGone = await entryOf(U.dual, a);
      assert('…with the folder gone, the recorded words: "Only you"', eGone && eGone.access === 'Only you', JSON.stringify(eGone));
      const backGone = await restore(U.dual, a);
      assert('…and Put back gives exactly that (at the top, private)', backGone.statusCode === 200 && backGone.body.document.folderId == null
        && backGone.body.document.visibility === 'private' && (await readers(a)) === 'dual', `${show(backGone)} ${await readers(a)}`);

      // (b) A Turf level 1 file in a company level 3 folder: recorded at level 3.
      const g = await putFolder({ owner: U.turfAdm.id, visibility: 'company', min_level: 'full', name: 'Sample level 3 company folder' });
      const b = await putDoc({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: g, title: 'Sample words file 2' });
      const readB = await readers(b);
      await del(U.turfAdm, b);
      const eb = await entryOf(U.turfAdm, b);
      const row = await rowOf(b);
      assert('(setup) recorded as "Turf, level 3"', row.trashed_visibility === 'division' && row.trashed_min_level === 'full', JSON.stringify({ v: row.trashed_visibility, l: row.trashed_min_level }));
      assert('a Turf level 1 file in a company level 3 folder: the entry says level 1 within the folder, not "level 3 and admins only"',
        eb && eb.access === 'Turf Management — level 1 and up' + IN_FOLDER, JSON.stringify(eb));
      const backB = await restore(U.turfAdm, b);
      const afterB = await readers(b);
      assert('…and after Put back a Turf level 1 who is level 3 in Paving reads it again (as before)', backB.statusCode === 200
        && backB.body.document.folderId === g && afterB === readB && afterB.split(',').includes('tl1p3'), `${show(backB)} ${readB} → ${afterB}`);

      // (c) No fold: a Turf file in a Turf folder keeps the plain words.
      const h = await putFolder({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'basic', name: 'Sample turf folder for words' });
      const c = await putDoc({ owner: U.turfL3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: h, title: 'Sample words file 3' });
      await del(U.turfL3, c);
      const ec = await entryOf(U.turfAdm, c);
      assert('a Turf file in a Turf folder: the plain words, "Turf Management — level 1 and up"', ec && ec.access === 'Turf Management — level 1 and up', JSON.stringify(ec));
      await restore(U.turfAdm, c);

      // (d) The folders are read for the entries listed, never for one left out: a file Mathis
      // made that an admin may not open (only its maker may), alone in their trash (the second
      // company's, otherwise empty), reads no folder.
      const maker = await mkUser('wordsmaker', CO2, { division_roles: { turf: 'level3' }, role: 'level1' });
      const k = await putFolder({ company: CO2, owner: U.other.id, visibility: 'division', division: 'turf', min_level: 'basic', name: 'Sample turf folder, second company' });
      const m = await putDoc({ company: CO2, owner: maker.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: k, made: 'basic', title: 'Sample made file for words' });
      const md = await del(maker, m);
      assert('(setup) its maker moves the made file to the trash', md.statusCode === 200, show(md));
      let folderReads = 0;
      HOOK.before = async text => { if (/mathis_library_folders/.test(text)) folderReads++; };
      const lm = await call({ token: U.other.token, query: { trash: '1' } });
      HOOK.before = null;
      assert('a made file the admin may not open is not listed for them, and their trash list reads no folder for it',
        lm.statusCode === 200 && !lm.body.trash.some(x => x.id === m) && folderReads === 0, `${show(lm)}; folder statements: ${folderReads}`);
    });

    // ── T(D0)-widened ────────────────────────────────────────────────────
    section('T(D0)-widened: a folder opened up while its file is in the trash');
    await part('T(D0)-widened', async () => {
      const f = await putFolder({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'full', name: 'Sample closed folder' });
      const id = await putDoc({ owner: U.turfL3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: f, title: 'Sample closed file' });
      await del(U.turfL3, id);
      const up = await post(U.turfAdm, { action: 'folder_update', id: f, visibility: 'company', minLevel: 'sales' });
      assert('the folder is re-filed "Everyone in the company — sales included"', up.statusCode === 200 && up.body.folder.visibility === 'company', show(up));
      const back = await restore(U.turfAdm, id);
      assert('put back goes to the top at "Turf, level 3 and admins only", not into the opened folder',
        back.statusCode === 200 && back.body.document.folderId == null && back.body.document.division === 'turf' && back.body.document.minLevel === 'full', show(back));
      assert('…so no Turf level 1 reads it', !(await lib.getDocument(sql, U.turfL1.authz, id)));
    });

    // ── Match the pages: a company admin below a file's level ───────────
    section('T(D0)-below: a company admin below a file\'s level neither sees it in the trash nor puts it back');
    await part('T(D0)-below', async () => {
      const f = await putFolder({ owner: U.turfAdm.id, visibility: 'company', min_level: 'basic', name: 'Sample level 1 folder' });
      const top = await putDoc({ owner: U.turfAdm.id, visibility: 'company', min_level: 'full', title: 'Sample level three memo' });
      const inner = await putDoc({ owner: U.turfAdm.id, visibility: 'company', min_level: 'full', folder: f, title: 'Sample level three memo in a folder' });
      const l1 = await putDoc({ owner: U.turfAdm.id, visibility: 'company', min_level: 'basic', title: 'Sample level one memo' });
      const before = await readers(inner), beforeL1 = await readers(l1);
      assert('live, a company admin at level 1 does not read the level 3 files, and one at sales none of them',
        !before.split(',').includes('coAdm') && !before.split(',').includes('coSales') && !beforeL1.split(',').includes('coSales') && beforeL1.split(',').includes('coAdm'),
        `${before} | ${beforeL1}`);
      for (const id of [top, inner, l1]) { const r = await del(U.turfAdm, id); if (!r.body || r.body.trashed !== true) throw new Error('not trashed: ' + show(r)); }
      const listLow = await trashOf(U.coAdm), listSales = await trashOf(U.coSales);
      assert('in the trash, the company admin at level 1 sees the level 1 file only; the one at sales sees none',
        Array.isArray(listLow) && !listLow.includes(top) && !listLow.includes(inner) && listLow.includes(l1)
          && Array.isArray(listSales) && ![top, inner, l1].some(id => listSales.includes(id)), `${JSON.stringify(listLow)} ${JSON.stringify(listSales)}`);
      const rTop = await restore(U.coAdm, top), rIn = await restore(U.coAdm, inner), rS = await restore(U.coSales, l1);
      assert('…and put back answers them "No such file in the trash." (404), never a filing refusal that tells the file is there, and changes nothing',
        [rTop, rIn, rS].every(r => r.statusCode === 404 && r.body.error === 'No such file in the trash.') && (await rowOf(inner)).deleted_at !== null,
        [rTop, rIn, rS].map(show).join(' | '));
      const goneLow = await lib.goneIds(sql, lib.libraryScope(U.coAdm.authz), { docs: [inner, l1] });
      assert('…for the level 1 company admin the level 3 file is gone (not held), the level 1 file held', JSON.stringify(goneLow.docs) === JSON.stringify([inner]), JSON.stringify(goneLow));
      const listL3 = await trashOf(U.coL3);
      const back = await restore(U.coL3, inner);
      assert('a company admin at level 3 sees both and puts one back, into its folder, as it was', Array.isArray(listL3) && listL3.includes(top) && listL3.includes(inner)
        && back.statusCode === 200 && back.body.document.folderId === f && back.body.document.minLevel === 'full' && (await readers(inner)) === before,
        `${JSON.stringify(listL3)} ${show(back)}`);
    });

    // ── A private filing: only while its owner could read the file ──────
    section('T(D0)-demoted: a private folder\'s owner moved down a level');
    await part('T(D0)-demoted', async () => {
      const who = await mkUser('demo', CO, { division_roles: { turf: 'level3' }, role: 'level1' });
      const f = await putFolder({ owner: who.id, visibility: 'private', name: 'Sample own folder' });
      const id = await putDoc({ owner: who.id, visibility: 'division', division: 'turf', min_level: 'full', folder: f, title: 'Sample level three notes' });
      const t = await del(who, id);
      assert('its owner, a Turf level 3, moves a "Turf, level 3" file of their private folder to the trash: recorded private to them',
        t.body && t.body.trashed === true && (await rowOf(id)).trashed_owner_id === who.id, show(t));
      await q(`UPDATE users SET division_roles = $2 WHERE id = $1`, [who.id, JSON.stringify({ turf: 'level1' })]);
      const list = await trashOf(who), r = await restore(who, id);
      assert('moved down to level 1, they no longer see it in the trash nor put it back (404), as they could not read it',
        Array.isArray(list) && !list.includes(id) && r.statusCode === 404 && (await rowOf(id)).deleted_at !== null, `${JSON.stringify(list)} ${show(r)}`);
      await q(`UPDATE users SET division_roles = $2 WHERE id = $1`, [who.id, JSON.stringify({ turf: 'level3' })]);
      const back = await restore(who, id);
      assert('…back at level 3, they put it back into their folder', back.statusCode === 200 && back.body.document.folderId === f, show(back));
    });

    // ── A folder re-filed company-wide at its own level ─────────────────
    section('T(D0)-widened-co: a "Turf, level 3" folder re-filed "company, level 3" while its file is in the trash');
    await part('T(D0)-widened-co', async () => {
      const f = await putFolder({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'full', name: 'Sample turf level 3 folder' });
      const id = await putDoc({ owner: U.turfL3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: f, title: 'Sample spec' });
      const before = await readers(id);
      const t = await del(U.turfAdm, id);
      const up = await post(U.turfAdm, { action: 'folder_update', id: f, visibility: 'company', minLevel: 'full' });
      assert('trashed, then its folder re-filed "Everyone in the company — level 3 and admins only"', t.body.trashed === true && up.statusCode === 200, `${show(t)} ${show(up)}`);
      const back = await restore(U.turfAdm, id);
      const after = await readers(id);
      assert('put back goes to the top at "Turf, level 3 and admins only", not into the re-filed folder', back.statusCode === 200 && back.body.document.folderId == null
        && back.body.document.division === 'turf' && back.body.document.minLevel === 'full', show(back));
      assert('…so a Turf level 1 who is level 3 in Paving, who could not read it when it was deleted, cannot now', !before.split(',').includes('tl1p3')
        && !after.split(',').includes('tl1p3') && after.split(',').every(k => before.split(',').includes(k)), `${before} → ${after}`);
      // Under a company level 3 folder that has not changed: back into it, exactly as it was.
      const g = await putFolder({ owner: U.turfAdm.id, visibility: 'company', min_level: 'full', name: 'Sample company level 3 folder' });
      const id2 = await putDoc({ owner: U.turfL3.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: g, title: 'Sample spec 2' });
      const before2 = await readers(id2);
      await del(U.turfAdm, id2);
      const back2 = await restore(U.turfAdm, id2);
      assert('a Turf level 1 file in a company level 3 folder unchanged since: back into it at its own filing, read by exactly those who read it before',
        back2.statusCode === 200 && back2.body.document.folderId === g && back2.body.document.minLevel === 'basic' && (await readers(id2)) === before2
          && before2.split(',').includes('tl1p3'), `${show(back2)} ${before2} → ${await readers(id2)}`);
    });

    // ── Who manages it: a company file in a division's folder ───────────
    section('T(D0)-manages: a company file that sat in a "Paving, level 3" folder');
    await part('T(D0)-manages', async () => {
      const f = await putFolder({ owner: U.pavAdm.id, visibility: 'division', division: 'paving', min_level: 'full', name: 'Sample paving level 3 folder' });
      const id = await putDoc({ owner: U.coL3.id, visibility: 'company', min_level: 'sales', folder: f, title: 'Sample company memo' });
      const pre = await del(U.pavAdm, id);
      assert('a Paving admin who is no company admin may not delete it (403), as today', pre.statusCode === 403, show(pre));
      const t = await del(U.plat, id);
      assert('a platform admin moves it to the trash: recorded "Paving, level 3"', t.body && t.body.trashed === true && (await rowOf(id)).trashed_division === 'paving', show(t));
      const list = await trashOf(U.pavAdm), byPav = await restore(U.pavAdm, id);
      assert('…the Paving admin, who could not manage it, neither sees it in the trash nor puts it back (404)', Array.isArray(list) && !list.includes(id) && byPav.statusCode === 404,
        `${JSON.stringify(list)} ${show(byPav)}`);
      const byCo = await restore(U.coL3, id);
      assert('…nor a company admin who is no Paving admin (404)', byCo.statusCode === 404, show(byCo));
      const back = await restore(U.coPav, id);
      assert('a company admin who is a Paving admin too puts it back, into its folder, as it was', back.statusCode === 200 && back.body.document.folderId === f
        && back.body.document.visibility === 'company' && back.body.document.minLevel === 'sales', show(back));
      const co = await putDoc({ owner: U.coAdm.id, visibility: 'company', min_level: 'basic', title: 'Sample company file' });
      await del(U.coAdm, co);
      const r = await restore(U.pavAdm, co), l = await trashOf(U.pavAdm);
      assert('a company file at the top: a Paving admin who is no company admin neither sees it nor puts it back (404)', r.statusCode === 404 && Array.isArray(l) && !l.includes(co),
        `${show(r)} ${JSON.stringify(l)}`);
    });

    // ── Put back into a folder its restorer cannot read ─────────────────
    section('T(D0)-unreadable: its owner\'s private file in a folder they cannot read');
    await part('T(D0)-unreadable', async () => {
      const f = await putFolder({ owner: U.pavAdm.id, visibility: 'division', division: 'paving', min_level: 'basic', name: 'Sample paving folder 4' });
      const id = await putDoc({ owner: U.turfL1.id, visibility: 'private', folder: f, title: 'Sample own note' });
      await q(`UPDATE mathis_library_docs SET deleted_at = NOW(), trashed_own_visibility = 'private', trashed_own_min_level = 'basic',
        trashed_visibility = 'private', trashed_min_level = 'basic', trashed_owner_id = owner_id WHERE id = $1`, [id]);
      const r = await restore(U.turfL1, id);
      const sees = Boolean(await lib.getDocument(sql, U.turfL1.authz, id));
      assert('put back at the top, where its owner reads it, not into a folder they cannot read', r.statusCode === 200 && r.body.document.folderId == null && sees, `${show(r)} sees=${sees}`);
    });

    // ── The clear-out and other people's files in the trash ─────────────
    section('T(D0)-clear: the clear-out with other people\'s files in the trash');
    await part('T(D0)-clear', async () => {
      const g = await putFolder({ owner: U.coAdm.id, visibility: 'company', min_level: 'basic', name: 'Sample clear folder 2' });
      await putDoc({ owner: U.coAdm.id, visibility: 'company', folder: g });
      await putDoc({ owner: U.turfL3.id, visibility: 'private', folder: g });
      const binned = await putDoc({ owner: U.turfL1.id, visibility: 'company', folder: g });
      assert('another person\'s file in it goes to the trash', (await del(U.turfL1, binned)).body.trashed === true);
      const chk = await post(U.coAdm, { action: 'folder_clear_check', id: g });
      assert('the check: 3 files, 1 in the trash, 1 hidden (somebody\'s private file); a trashed file is never counted hidden, whoever\'s it is',
        chk.statusCode === 200 && chk.body.files === 3 && chk.body.trashed === 1 && chk.body.hidden === 1, show(chk));
      // A file the admin cannot see, moved to the trash between the check and the clear-out: the safe way, a 409 and a fresh check.
      const h = await putFolder({ owner: U.coAdm.id, visibility: 'company', min_level: 'basic', name: 'Sample clear folder 3' });
      const hid = await putDoc({ owner: U.turfL1.id, visibility: 'private', folder: h, title: 'Sample private note' });
      const c1 = await post(U.coAdm, { action: 'folder_clear_check', id: h });
      await del(U.turfL1, hid);
      const x1 = await post(U.coAdm, { action: 'folder_clear', id: h, files: c1.body.files, folders: c1.body.folders, hidden: c1.body.hidden, token: c1.body.token });
      assert('a hidden file moved to the trash after the check: the clear-out answers 409 "changed since you checked", and nothing is deleted',
        c1.body.hidden === 1 && x1.statusCode === 409 && /changed since you checked/.test(x1.body.error) && Boolean(await rowOf(hid)), `${show(c1)} ${show(x1)}`);
      const c2 = await post(U.coAdm, { action: 'folder_clear_check', id: h });
      const x2 = await post(U.coAdm, { action: 'folder_clear', id: h, files: c2.body.files, folders: c2.body.folders, hidden: c2.body.hidden, trashed: c2.body.trashed, token: c2.body.token });
      assert('…checked again (1 file, 0 hidden, 1 in the trash), it clears', c2.body.files === 1 && c2.body.hidden === 0 && c2.body.trashed === 1
        && x2.statusCode === 200 && !(await rowOf(hid)), `${show(c2)} ${show(x2)}`);
    });

    // ── A chat filing card for a file moved to the trash since ──────────
    section('T(D0)-card: a library filing card (lane B) for a file moved to the trash since');
    await part('T(D0)-card', async () => {
      const actions = require(root('api/lib/mathis-actions'));
      const actHandler = require(root('api/ai/mathis-actions.js'));
      const act = async (u, body) => {
        const res = mkRes();
        await quiet(() => actHandler({ method: 'POST', headers: { authorization: `Bearer ${u.token}` }, query: {}, body: { caps: ['files', 'multi', 'places'], ...body } }, res));
        return res;
      };
      let turns = 0;
      const u = U.dual;
      const folder = await putFolder({ owner: u.id, visibility: 'division', division: 'paving', min_level: 'basic', name: 'Sample paving specs' });
      const propose = async docId => {
        const threadId = Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, u.id]))[0].id);
        const openNeeds = await actions.store.openNeeds(sql, { companyCode: CO, userId: u.id, threadId });
        const out = await quiet(() => actions.propose({ sql, authz: u.authz, authorization: 'Bearer ' + u.token, threadId, turnId: 'turn-trash-' + (++turns),
          message: 'put this in my library folder Sample paving specs, shared with Paving level 1', today: '2026-12-23',
          attachments: [{ id: docId, title: 'file', text: '' }], openNeeds, seenLibraryIds: [], multi: true, places: true },
        'propose_library_filing', { file: { attached: 1 }, folder: 'Sample paving specs', who: 'division', division: 'Paving', level: 'level 1' }));
        return { ...out, thread: threadId };
      };
      const d1 = await putDoc({ owner: u.id, visibility: 'private', title: 'Sample spec one', filename: 'sample-spec-one.txt' });
      const p1 = await propose(d1);
      assert('a card to file a private file into a Paving folder is proposed', p1.card && p1.card.kind === 'library.file' && p1.card.status === 'proposed', JSON.stringify(p1.error || p1.card).slice(0, 300));
      assert('its file is moved to the trash', (await del(u, d1)).body.trashed === true);
      const c1 = await act(u, { op: 'confirm', id: p1.card && p1.card.id, thread: p1.thread, acks: ['audience'] });
      const r1 = await rowOf(d1);
      assert('Confirm then answers 409, and nothing is written (still in the trash, "Only me", in no folder)', c1.statusCode === 409 && r1.deleted_at !== null
        && r1.visibility === 'private' && r1.folder_id === null, `${show(c1)} ${JSON.stringify({ v: r1.visibility, f: r1.folder_id })}`);
      const d2 = await putDoc({ owner: u.id, visibility: 'private', title: 'Sample spec two', filename: 'sample-spec-two.txt' });
      const p2 = await propose(d2);
      const c2 = await act(u, { op: 'confirm', id: p2.card && p2.card.id, thread: p2.thread, acks: ['audience'] });
      assert('a second card is confirmed: filed into the Paving folder', c2.statusCode === 200 && c2.body.card && c2.body.card.status === 'done'
        && Number((await rowOf(d2)).folder_id) === folder, show(c2));
      assert('…then its file is moved to the trash', (await del(u, d2)).body.trashed === true);
      const u2 = await act(u, { op: 'undo', id: p2.card && p2.card.id, thread: p2.thread, today: '2026-12-23' });
      const r2 = await rowOf(d2);
      assert('…Undo is then refused (409, "changed since"), and the file stays in the trash', u2.statusCode === 409 && /changed since/.test(u2.body.error || '')
        && r2.deleted_at !== null, show(u2));
    });

    // ── T(D0)-race ───────────────────────────────────────────────────────
    section('T(D0)-race: a trashed file is not re-filed, renamed or read again');
    await part('T(D0)-race', async () => {
      const trashNow = id => q(`UPDATE mathis_library_docs SET deleted_at = NOW(), trashed_own_visibility = visibility, trashed_own_division = division,
        trashed_own_min_level = min_level, trashed_visibility = 'private', trashed_min_level = 'basic', trashed_owner_id = owner_id WHERE id = $1`, [id]);
      const a = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample race file' });
      await trashNow(a);
      const r1 = await call({ method: 'PATCH', token: U.turfL1.token, query: { id: String(a) }, body: { title: 'Sample renamed' } });
      assert('a rename of a file trashed before it was read: 404', r1.statusCode === 404 && (await rowOf(a)).title === 'Sample race file', show(r1));
      const b = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample race file 2' });
      HOOK.before = async text => { if (/^UPDATE mathis_library_docs d SET\s+title =/.test(text.trim())) { HOOK.before = null; await trashNow(b); } };
      const r2 = await call({ method: 'PATCH', token: U.turfL1.token, query: { id: String(b) }, body: { title: 'Sample renamed 2' } });
      HOOK.before = null;
      const rb = await rowOf(b);
      assert('trashed between its read and its write: 409 "changed just now", and nothing written', r2.statusCode === 409 && rb.title === 'Sample race file 2' && rb.deleted_at !== null, show(r2));
      const c = await putDoc({ owner: U.turfL1.id, visibility: 'private', status: 'no_text', title: 'Sample unread file' });
      await trashNow(c);
      const r3 = await post(U.turfL1, { action: 'reread', id: c });
      assert('reading again a file trashed before: 404', r3.statusCode === 404 && (await rowOf(c)).status === 'no_text', show(r3));
      const d = await putDoc({ owner: U.turfL1.id, visibility: 'private', status: 'no_text', title: 'Sample unread file 2' });
      HOOK.before = async text => { if (/^UPDATE mathis_library_docs d\s+SET status = 'processing'/.test(text.trim())) { HOOK.before = null; await trashNow(d); } };
      const r4 = await post(U.turfL1, { action: 'reread', id: d });
      HOOK.before = null;
      const rd = await rowOf(d);
      assert('trashed between its read and its claim: nothing claimed (still no_text, still in the trash), and no such document',
        (r4.statusCode === 404 || r4.statusCode === 409) && rd.status === 'no_text' && rd.deleted_at !== null, show(r4));

      // Put back read before the file was put back by someone else, made
      // "Only me" by its owner and trashed again: pinned on deleted_at as read.
      const f = await putFolder({ owner: U.turfAdm.id, visibility: 'division', division: 'turf', min_level: 'full', name: 'Sample turf race folder' });
      const e = await putDoc({ owner: U.turfL1.id, visibility: 'division', division: 'turf', min_level: 'basic', folder: f, title: 'Sample race put back' });
      await del(U.turfL3, e);
      HOOK.before = async text => {
        if (/^UPDATE mathis_library_docs d SET\s+visibility =/.test(text.trim())) {
          HOOK.before = null;
          await q(`UPDATE mathis_library_docs SET deleted_at = NOW() + interval '1 second', visibility = 'private', division = NULL,
            trashed_own_visibility = 'private', trashed_own_division = NULL, trashed_own_min_level = 'basic',
            trashed_visibility = 'private', trashed_division = NULL, trashed_min_level = 'basic', trashed_owner_id = owner_id WHERE id = $1`, [e]);
        }
      };
      const r5 = await restore(U.turfAdm, e);
      HOOK.before = null;
      const re = await rowOf(e);
      assert('a put back of a file trashed again since its read: 409, and nothing (still in the trash, private to its owner, read by nobody)',
        r5.statusCode === 409 && re.deleted_at !== null && re.trashed_visibility === 'private' && re.visibility === 'private' && (await readers(e)) === '', `${show(r5)} ${await readers(e)}`);
      // A finish whose file is moved to the trash while it is read.
      const bytes = Buffer.from('Sample text file for the reading race.');
      const st0 = await post(U.turfL1, { action: 'start', filename: 'sample.txt', title: 'Sample reading race', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'private' });
      await call({ method: 'PUT', token: U.turfL1.token, query: { id: String(st0.body.id), part: '0' }, body: { data: bytes.toString('base64') } });
      let binned = null;
      HOOK.before = async text => { if (/^UPDATE mathis_library_docs d SET\s+status = /.test(text.trim())) { HOOK.before = null; binned = await del(U.turfL1, st0.body.id); } };
      const fin = await post(U.turfL1, { action: 'finish', id: st0.body.id });
      HOOK.before = null;
      assert('a finish whose file was moved to the trash while it was read: "No such upload." (404), never the trashed document',
        binned && binned.body.trashed === true && fin.statusCode === 404 && !fin.body.document, `${binned && show(binned)} ${show(fin)}`);
    });

    // ── T(D0)-abandon ────────────────────────────────────────────────────
    section('T(D0)-abandon: the old widget takes back its own unfinished upload');
    await part('T(D0)-abandon', async () => {
      const bytes = Buffer.from('sample upload never finished');
      const s = await post(U.turfL1, { action: 'start', filename: 'sample.txt', title: 'Sample upload', sizeBytes: bytes.length, sha256: sha256(bytes), visibility: 'private' });
      assert('an upload is started', s.statusCode === 201 && s.body.id > 0, show(s));
      const open = async () => Number((await q("SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2 AND status = 'uploading'", [CO, U.turfL1.id]))[0].n);
      const n0 = await open();
      const r = await del(U.turfL1, s.body.id);
      assert('a plain DELETE ?id of it (no ifUploading): 200 { ok, id }, deleted at once, not to the trash, and its place freed',
        r.statusCode === 200 && r.body.ok === true && r.body.trashed === undefined && !(await rowOf(s.body.id)) && (await open()) === n0 - 1, show(r));
      const fin = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample finished file' });
      const r2 = await del(U.turfL1, fin);
      assert('…while a finished file deleted the same way goes to the trash', r2.body.trashed === true && (await rowOf(fin)).deleted_at !== null, show(r2));
    });

    // ── T(D0)-plans ──────────────────────────────────────────────────────
    section('T(D0)-plans: plan sets keep today\'s delete');
    await part('T(D0)-plans', async () => {
      const mkPlan = async () => {
        const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename, content_type, kind, size_bytes, sha256, part_count, status, pages)
          VALUES ($1, $2, 'plans', 'division', 'turf', 'basic', 'Sample plan set', 'plans', 'application/x-plan-set', 'plans', 100, NULL, 0, 'ready', 1) RETURNING id`, [CO, U.turfL1.id]);
        const id = Number(r[0].id);
        await q("INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes) VALUES ($1, $2, 'ready', 1, 100)", [id, CO]);
        await q("INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, size_bytes, sha256, part_count, status, sheet_number, sheet_title) VALUES ($1, $2, 1, 100, $3, 1, 'stored', 'C-101', 'SAMPLE')", [id, CO, 'c'.repeat(64)]);
        return id;
      };
      const id = await mkPlan();
      const r = await del(U.turfL1, id);
      const sheets = await q('SELECT 1 FROM mathis_plan_sheets WHERE doc_id = $1', [id]);
      assert('deleting a plan set: 200 { ok, id }, gone at once with its sheets', r.statusCode === 200 && r.body.ok === true && r.body.trashed === undefined
        && !(await rowOf(id)) && sheets.length === 0, show(r));
      const id2 = await mkPlan();
      let err = null;
      try { await q('UPDATE mathis_library_docs SET deleted_at = NOW() WHERE id = $1', [id2]); } catch (e) { err = e; }
      assert('the database refuses a plan set in the trash (its CHECK)', err && /mathis_library_docs_trash_kind_chk/.test(err.message), err && err.message);
    });

    // ── T(D0)-purge ──────────────────────────────────────────────────────
    section('T(D0)-purge: the sweep deletes for good what is past 30 days');
    await part('T(D0)-purge', async () => {
      const sweep = require(root('api/cron/mathis-actions-sweep.js'));
      const run = async () => {
        const res = mkRes();
        console.log = () => {};
        try { await quiet(() => sweep({ method: 'GET', headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } }, res)); }
        finally { console.log = REAL_LOG; }
        return res;
      };
      const days = lib.TRASH_KEEP_DAYS;
      await q('DELETE FROM mathis_library_docs WHERE deleted_at IS NOT NULL');
      const old = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample old trash' });
      const young = await putDoc({ owner: U.turfL1.id, visibility: 'private', title: 'Sample young trash' });
      await q(`UPDATE mathis_library_docs SET deleted_at = NOW() - make_interval(days => $2) - interval '1 hour', trashed_visibility = 'private', trashed_owner_id = owner_id, visibility = 'private' WHERE id = $1`, [old, days]);
      await q(`UPDATE mathis_library_docs SET deleted_at = NOW() - make_interval(days => $2) + interval '1 hour', trashed_visibility = 'private', trashed_owner_id = owner_id, visibility = 'private' WHERE id = $1`, [young, days]);
      let res = await run();
      assert('the sweep answers, its library part last: libraryTrash { purged: 1 }', res.statusCode === 200 && res.body.libraryTrash && res.body.libraryTrash.purged === 1, JSON.stringify(res.body).slice(0, 300));
      const parts = await q('SELECT 1 FROM mathis_library_parts WHERE doc_id = $1 UNION ALL SELECT 1 FROM mathis_library_chunks WHERE doc_id = $1', [old]);
      assert(`…a file in the trash over ${days} days is gone for good, its parts and text with it`, !(await rowOf(old)) && parts.length === 0);
      assert('…a younger one stays', Boolean(await rowOf(young)));
      // The row batch.
      const batch = lib.TRASH_PURGE_BATCH;
      await q(`INSERT INTO mathis_library_docs (company_code, owner_id, visibility, min_level, title, filename, size_bytes, part_count, status, deleted_at, trashed_visibility, trashed_owner_id)
        SELECT $1, $2, 'private', 'basic', 'Sample bulk ' || g, 'bulk.txt', 10, 1, 'ready', NOW() - make_interval(days => $3) - make_interval(mins => g), 'private', $2
          FROM generate_series(1, $4) g`, [CO, U.turfL1.id, days + 1, batch + 5]);
      res = await run();
      const left = Number((await q("SELECT count(*)::int AS n FROM mathis_library_docs WHERE title LIKE 'Sample bulk %'"))[0].n);
      assert(`a run stops at ${batch} files (TRASH_PURGE_BATCH), oldest first; the next run takes the rest`, res.body.libraryTrash.purged === batch && left === 5
        && (await q("SELECT 1 FROM mathis_library_docs WHERE title = 'Sample bulk ' || $1", [String(batch + 5)])).length === 0, `${JSON.stringify(res.body.libraryTrash)} left ${left}`);
      res = await run();
      assert('…and it does', res.body.libraryTrash.purged === 5);
      // The byte budget: 150 MB each (the size the row says), 200 MB a run.
      const big = Math.floor(lib.TRASH_PURGE_BYTES * 0.75);
      await q(`INSERT INTO mathis_library_docs (company_code, owner_id, visibility, min_level, title, filename, size_bytes, part_count, status, deleted_at, trashed_visibility, trashed_owner_id)
        SELECT $1, $2, 'private', 'basic', 'Sample big ' || g, 'big.bin', $5, 1, 'ready', NOW() - make_interval(days => $3) - make_interval(mins => g), 'private', $2
          FROM generate_series(1, $4) g`, [CO, U.turfL1.id, days + 1, 3, big]);
      res = await run();
      assert('a run stops at the byte budget (TRASH_PURGE_BYTES): one 150 MB file of three', res.body.libraryTrash.purged === 1 && res.body.libraryTrash.bytes === big, JSON.stringify(res.body.libraryTrash));
      await q(`UPDATE mathis_library_docs SET size_bytes = $1 WHERE title LIKE 'Sample big %'`, [lib.TRASH_PURGE_BYTES * 2]);
      res = await run();
      assert('…and always takes at least one, a file over the budget alone too', res.body.libraryTrash.purged === 1);
      await q("DELETE FROM mathis_library_docs WHERE title LIKE 'Sample big %'");
      const src = fs.readFileSync(root('api/cron/mathis-actions-sweep.js'), 'utf8');
      const at = k => src.indexOf(k);
      assert('the purge is the sweep\'s last part, in its own try, loaded there',
        at('purgeTrash(sql)') > at('sweepDailyRows(sql)') && at('purgeTrash(sql)') > at('sweepListRows(sql)') && at('purgeTrash(sql)') > at('sweepBlobEntries(sql)')
          && /try \{\s*const \{ purgeTrash \} = require\('\.\.\/lib\/mathis-library'\);/.test(src) && /libraryTrash = 'not finished'/.test(src));
    });
  } finally {
    HOOK.before = null;
    await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = ANY($1))', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_action_log WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_actions WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = ANY($1))', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM mathis_threads WHERE company_code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q('DELETE FROM users WHERE username LIKE $1', ['lt-%']).catch(() => {});
    await pool.end();
  }
}
