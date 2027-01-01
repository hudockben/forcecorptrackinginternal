#!/usr/bin/env node
'use strict';
/**
 * What an open job page does with the server's "too large" answer to a daily
 * entry's save (400, "A number in this change is too large to store on a
 * daily entry."). Runs each page's own save and write-ahead-log functions in
 * a sandbox, lifted from tracker.html, paving.html, kiewit-pinetree.html and
 * kiewit-mansio.html, with fetch answered here.
 *
 * What every build does (builds 5 to 8, so a tab open for days is held to
 * it with no reload):
 *   1  one entry's save (_drPutNow) answered 400: shown as failed ("Update
 *      failed"), dropped from the write-ahead log, not sent again; answered
 *      500 it is sent again and kept (why the database's 500 looped)
 *   2  a new entry (drPost) answered 400: "Row not saved", dropped
 *   3  a bulk save (drPostBulk) answered 400: "Bulk save failed", every
 *      entry kept; the next replay (_walReplay) sends each alone, the good
 *      ones land and are dropped, the refused one is dropped as "Rejected by
 *      server", and a second replay sends nothing
 * What this build adds, so the reason reaches the person:
 *   4  each refusal's plain reason is said in a line of its own that stays
 *      until closed (_jobNotice, by _drSayRefused): one entry's save, a new
 *      entry, each row a replay sends alone, and a save sent as the tab is
 *      hidden (_drFlushPending); a 400 with no reason, and a 500, say none
 *   5  a replay that had a row refused ends on "1 row(s) not saved", not on
 *      a green "Recovered 2 row(s)"
 * The server's other plain 400s on a daily entry's save, a text too long for
 * its column ("The Employee is too long (255 characters at most)."), a text
 * with a hidden character ("The Supplier has a hidden character that cannot
 * be stored on a daily entry.") and a division no daily entry is kept in
 * ("Daily entries are not kept for this division."), on these pages and on
 * builds 5 to 8 as each first shipped and as each last stood (read from git):
 *   6  one entry's save, a new entry, a bulk save and its replay: each a
 *      plain failed save, dropped from the write-ahead log and not sent
 *      again, the other rows landing; this build says why in its line
 *
 * Run: node scripts/test-daily-too-large-page.js   (no database, no browser;
 *      the old builds are read from this clone's git history)
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const ROOT = path.resolve(__dirname, '..');
const PAGES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
const TOO_LARGE = { error: 'Invalid', detail: 'A number in this change is too large to store on a daily entry.' };

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}

// A top-level function of the page, by its first line, to the first closing
// brace in column 0.
function extractFn(src, sig) {
  // Several first lines: the one this build has (drPostBulk took an option).
  if (Array.isArray(sig)) { for (const one of sig) { const f = extractFn(src, one); if (f) return f; } return null; }
  const i = src.indexOf(sig);
  if (i < 0) return null;
  const end = src.indexOf('\n}\n', i);
  return end < 0 ? null : src.slice(i, end + 2);
}
const LIFTED = [
  'function _drShowSave(state, text) {',
  'function _drSaveStart() {',
  'function _drSaveOk() {',
  'function _drSaveFail(msg) {',
  'async function _fetchRetry(url, opts, retries) {',
  'function _walRead() {',
  'function _walWrite(wal) {',
  'function _walAdd(id, entry) {',
  ['function _walRemove(id, onlyTs) {', 'function _walRemove(id) {'],
  'async function _walReplay() {',
  'function drPost(projectId, row) {',
  ['async function drPostBulk(projectId, allRows, opts) {', 'async function drPostBulk(projectId, allRows) {'],
  'function _drPutNow(rowId, row) {',
  'function _drFlushPending() {',
];
// This build's: where it is missing (an older build), each check of it fails.
const LIFTED_NEW = ['function _drSayRefused(r, rowId, projectId, isNew) {',
  // The log merged with another window's writes (two windows of a job page).
  'function _walParse(text) {', 'function _walMerge(seenText, mine, nowText) {', 'function _walSync(text) {',
  'function _walLocks() {', 'function _walHoldTab() {', 'function _walTheirs(entry) {', 'async function _walMaySend(id, entry, now, claims) {',
  'function _walRecheckLeft(was, wal) {', 'function _walMoneyLeftOut(entry) {'];

/** A fresh page: its functions, a log of what it showed, and fetch answered by `answer(url, opts)`. */
function pageOf(src, answer) {
  const parts = LIFTED.map(sig => extractFn(src, sig));
  const missing = LIFTED.filter((sig, i) => !parts[i]);
  LIFTED_NEW.forEach(sig => { const f = extractFn(src, sig); if (f) parts.push(f); });
  const store = new Map();
  const shown = [], sent = [], tracked = [], dropped = [], notices = new Map(), flushed = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    // Waits are run at once: the retries' back-off is not what is tested.
    setTimeout: fn => { fn(); return 0; },
    clearTimeout: () => {},
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: k => { store.delete(k); },
      key: i => [...store.keys()][i] || null,
      get length() { return store.size; },
    },
    document: { getElementById: () => ({ querySelector: () => null, classList: { contains: () => false }, className: '' }) },
    fetch: async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      sent.push({ url, method: opts && opts.method, body });
      const [status, json] = answer(url, opts, body);
      const r = { ok: status >= 200 && status < 300, status, json: async () => json, headers: { get: () => null } };
      if (opts && opts.keepalive !== undefined) flushed.push(Promise.resolve(r).then(() => new Promise(ok => setImmediate(ok))));
      return r;
    },
    API_BASE: '/api', DIVISION: 'turf', fctToken: 't',
    _deletedRowIds: new Set(),
    _drIsInjectedRow: () => false,
    _drPoJobOf: () => null,
    _drOut: r => r,
    _drTrackWrite: (id, p) => { tracked.push(p); },
    _drAdoptPO: () => {},
    _drTakeKeptCodes: () => {},
    _drDropRowLocally: id => { dropped.push(String(id)); },
    _showSaveError: () => {},
    saveProjectIndex: () => {},
    _walAdoptLegacy: () => {},
    _walAdoptPerUser: () => {},
    _fctSetMakingRoom: () => false,
    _keepaliveTake: () => null,
    _drSavePending: {}, _drSaveTimers: {},
    // The message list beside the save banner: one line per key, kept until closed.
    _jobNotice: (key, text) => { notices.set(key, text); },
    _jobNameOf: id => (id === 'job-a' ? 'Test Job A' : 'an unnamed job'),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const prelude = `var _drInflight = 0; var _drSaveHideTimer = null; var _walCache = null; var _walReplaying = false;
var _walSeen = null; var _walTabHeld = null; var _walGone = new Map(); var _WAL_TAB = 'tab-test'; var _WAL_TAB_BEFORE = null;
var _WAL_THEIRS_MS = 15 * 1000; var _walTried = new Map(); var _walRefused = new Map(); var _walBeforeOpen = false; var _walLoadDone = false;
var _aggCacheRowCount = 0; var _projSubAggCacheRowCount = 0;
var _WAL_KEY = 'fct_dr_wal_turf@TST'; var _WAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;`;
  const shim = `_drShowSave = function (state, text) { __shown.push(state + ': ' + text); };`;
  sandbox.__shown = shown;
  vm.runInContext(prelude + '\n' + parts.filter(Boolean).join('\n\n') + '\n' + shim, sandbox);
  const wal = () => Object.keys(JSON.parse(store.get('fct_dr_wal_turf@TST') || '{}'));
  const settle = async () => { await Promise.all(tracked.splice(0)); await Promise.all(flushed.splice(0)); await new Promise(ok => setImmediate(ok)); };
  return { S: sandbox, missing, shown, sent, tracked, dropped, wal, notices, settle };
}

const ROW = (id, extra) => Object.assign({ id, date: '2026-12-10', cost_code: 'Materials', sub_code: 'Sod', material: 'Test Sod',
  units_purchased: '10', labor_hours: '', quantity: '', _projectId: 'job-a' }, extra || {});

async function checkPage(file) {
  console.log(`\n[${file}]`);
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');

  // 1 — one entry's save.
  {
    const p = pageOf(src, () => [400, TOO_LARGE]);
    assert('the page\'s save and write-ahead-log functions are all there', p.missing.length === 0, p.missing.join(' | '));
    if (p.missing.length) return;
    p.S._drPutNow('r1', ROW('r1', { units_purchased: '2000000' }));
    await p.settle();
    assert('one entry\'s save answered 400 (too large): sent once, not again', p.sent.length === 1 && p.sent[0].method === 'PUT', JSON.stringify(p.sent));
    assert('…dropped from the write-ahead log', !p.wal().includes('put_r1'), JSON.stringify(p.wal()));
    assert('…shown as failed ("Update failed")', p.shown.includes('error: Update failed'), JSON.stringify(p.shown));
    assert('…the row kept on the page (not taken as deleted)', p.dropped.length === 0, JSON.stringify(p.dropped));
    assert('…and why, said in a line of its own that stays: "Your change to a daily entry on Test Job A was not saved: A number in this change is too large…"',
      p.notices.get('dr-refused:r1') === `Your change to a daily entry on Test Job A was not saved: ${TOO_LARGE.detail}` && p.notices.size === 1,
      JSON.stringify([...p.notices]));
  }
  {
    const p = pageOf(src, () => [500, { error: 'Database error' }]);
    p.S._drPutNow('r2', ROW('r2'));
    await p.settle();
    assert('(why a 500 looped) answered 500: sent 4 times and kept in the write-ahead log to send again',
      p.sent.length === 4 && p.wal().includes('put_r2'), `${p.sent.length} ${JSON.stringify(p.wal())}`);
    assert('…a 500 says no reason in a line (the database\'s words are never shown)', p.notices.size === 0, JSON.stringify([...p.notices]));
  }
  {
    const p = pageOf(src, () => [400, { error: 'row required in body' }]);
    p.S._drPutNow('r2b', ROW('r2b'));
    await p.settle();
    assert('a 400 that gives no reason: "Update failed", and no line', p.shown.includes('error: Update failed') && p.notices.size === 0
      && extractFn(src, LIFTED_NEW[0]) !== null, `${JSON.stringify(p.shown)} ${JSON.stringify([...p.notices])}`);
  }
  {
    // Typed, then the tab hidden before the save's wait was up: sent as the tab goes (keepalive).
    const p = pageOf(src, () => [400, TOO_LARGE]);
    p.S._drSavePending.r2c = ROW('r2c', { units_purchased: '3000000' });
    p.S._drFlushPending();
    await p.settle();
    assert('a save sent as the tab is hidden, answered 400: its reason is waiting in a line when the tab is back',
      p.sent.length === 1 && p.notices.get('dr-refused:r2c') === `Your change to a daily entry on Test Job A was not saved: ${TOO_LARGE.detail}`,
      `${p.sent.length} ${JSON.stringify([...p.notices])}`);
  }

  // 2 — a new entry.
  {
    const p = pageOf(src, () => [400, TOO_LARGE]);
    p.S.drPost('job-a', ROW('r3', { units_purchased: '2000000' }));
    await p.settle();
    assert('a new entry answered 400: sent once, dropped, shown as "Row not saved"', p.sent.length === 1 && !p.wal().includes('post_r3')
      && p.shown.includes('error: Row not saved'), `${p.sent.length} ${JSON.stringify(p.wal())} ${JSON.stringify(p.shown)}`);
    assert('…and why, in a line that stays: "A new daily entry on Test Job A was not saved: …"',
      p.notices.get('dr-refused:r3') === `A new daily entry on Test Job A was not saved: ${TOO_LARGE.detail}`, JSON.stringify([...p.notices]));
  }

  // 3 — a bulk save, then the replay.
  {
    const p = pageOf(src, (url, opts, body) => {
      if (body && Array.isArray(body.rows)) return [400, TOO_LARGE];
      const row = body && body.row;
      return row && row.id === 'b2' ? [400, TOO_LARGE] : [200, { ok: true, inserted: 1, skipped: 0 }];
    });
    let threw = null;
    try { await p.S.drPostBulk('job-a', [ROW('b1'), ROW('b2', { units_purchased: '2000000' }), ROW('b3')]); }
    catch (err) { threw = err; }
    assert('a bulk save answered 400: "Bulk save failed", every entry kept in the write-ahead log',
      Boolean(threw) && p.shown.includes('error: Bulk save failed') && ['post_b1', 'post_b2', 'post_b3'].every(k => p.wal().includes(k)),
      `${threw && threw.message} ${JSON.stringify(p.shown)} ${JSON.stringify(p.wal())}`);
    const before = p.sent.length;
    await p.S._walReplay();
    const one = p.sent.slice(before);
    assert('the next replay sends each entry alone (3 sends, one row each)', one.length === 3 && one.every(x => x.method === 'POST' && x.body && x.body.row && !x.body.rows),
      JSON.stringify(one));
    assert('…the good ones land and are dropped, the refused one is dropped as "Rejected by server"', p.wal().length === 0
      && p.shown.includes('error: Rejected by server'), `${JSON.stringify(p.wal())} ${JSON.stringify(p.shown)}`);
    assert('…what is left on screen when the replay ends: "1 row(s) not saved", not a green "Recovered 2 row(s)"',
      p.shown[p.shown.length - 1] === 'error: 1 row(s) not saved' && !p.shown.some(x => /^saved: Recovered/.test(x)), JSON.stringify(p.shown));
    assert('…and the refused row\'s reason in a line of its own that stays; none for the rows that landed',
      p.notices.get('dr-refused:b2') === `A new daily entry on Test Job A was not saved: ${TOO_LARGE.detail}` && p.notices.size === 1,
      JSON.stringify([...p.notices]));
    const after = p.sent.length;
    await p.S._walReplay();
    assert('…a second replay sends nothing: nothing loops', p.sent.length === after, `${p.sent.length - after} sent`);
  }
}

// ── 6: the other plain 400s, on every build from 5 ───────────────────────
const { execFileSync } = require('child_process');
const TOO_LONG = { error: 'Invalid', detail: 'The Employee is too long (255 characters at most).' };
const NO_DAILY = { error: 'Invalid', detail: 'Daily entries are not kept for this division.' };
const HIDDEN = { error: 'Invalid', detail: 'The Supplier has a hidden character that cannot be stored on a daily entry.' };
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
/** Each build from 5 to 8 as it first shipped, and 5 to 7 as each last stood: [label, commit]. */
function oldBuilds() {
  const first = {};
  for (const n of [5, 6, 7, 8]) {
    try { first[n] = git('log', '--format=%H', `-Sconst FCT_PAGE_REV = '${n}';`, '--', 'tracker.html').trim().split('\n').filter(Boolean).pop() || ''; }
    catch { first[n] = ''; }
  }
  const out = [];
  for (const n of [5, 6, 7, 8]) {
    if (!first[n]) return null;
    out.push([`build ${n} as it first shipped (${first[n].slice(0, 8)})`, first[n]]);
    if (n < 8) {
      let last = '';
      try { last = git('rev-parse', '--verify', '--quiet', first[n + 1] + '^').trim(); } catch { last = ''; }
      if (last && last !== first[n]) out.push([`build ${n} as it last stood (${last.slice(0, 8)})`, last]);
    }
  }
  return out;
}
const fileAt = (sha, file) => { try { return git('show', `${sha}:${file}`); } catch { return null; } };

/** One page source answered `answer` (400) on every save path; `says`: this build's line with the reason. */
async function checkRefusal(tag, src, answer, says) {
  {
    const p = pageOf(src, () => [400, answer]);
    if (p.missing.length) { assert(`${tag}: the page's save and write-ahead-log functions are all there`, false, p.missing.join(' | ')); return; }
    p.S._drPutNow('s1', ROW('s1'));
    await p.settle();
    assert(`${tag}, one entry's save: sent once, dropped from the write-ahead log, "Update failed", the row kept on the page`,
      p.sent.length === 1 && !p.wal().includes('put_s1') && p.shown.includes('error: Update failed') && p.dropped.length === 0,
      `${p.sent.length} ${JSON.stringify(p.wal())} ${JSON.stringify(p.shown)} ${JSON.stringify(p.dropped)}`);
    if (says) {
      assert(`${tag}: …its line says why: "Your change to a daily entry on Test Job A was not saved: ${answer.detail}"`,
        p.notices.get('dr-refused:s1') === `Your change to a daily entry on Test Job A was not saved: ${answer.detail}` && p.notices.size === 1,
        JSON.stringify([...p.notices]));
    }
  }
  {
    const p = pageOf(src, () => [400, answer]);
    p.S.drPost('job-a', ROW('s2'));
    await p.settle();
    assert(`${tag}, a new entry: sent once, dropped, "Row not saved"`,
      p.sent.length === 1 && !p.wal().includes('post_s2') && p.shown.includes('error: Row not saved'),
      `${p.sent.length} ${JSON.stringify(p.wal())} ${JSON.stringify(p.shown)}`);
    if (says) {
      assert(`${tag}: …its line: "A new daily entry on Test Job A was not saved: …"`,
        p.notices.get('dr-refused:s2') === `A new daily entry on Test Job A was not saved: ${answer.detail}`, JSON.stringify([...p.notices]));
    }
  }
  {
    const p = pageOf(src, (url, opts, body) => {
      if (body && Array.isArray(body.rows)) return [400, answer];
      const row = body && body.row;
      return row && row.id === 's4' ? [400, answer] : [200, { ok: true, inserted: 1, skipped: 0 }];
    });
    let threw = null;
    try { await p.S.drPostBulk('job-a', [ROW('s3'), ROW('s4'), ROW('s5')]); }
    catch (err) { threw = err; }
    assert(`${tag}, a bulk save: "Bulk save failed", every entry kept in the write-ahead log`,
      Boolean(threw) && p.shown.includes('error: Bulk save failed') && ['post_s3', 'post_s4', 'post_s5'].every(k => p.wal().includes(k)),
      `${threw && threw.message} ${JSON.stringify(p.shown)} ${JSON.stringify(p.wal())}`);
    const before = p.sent.length;
    await p.S._walReplay();
    const one = p.sent.slice(before);
    assert(`${tag}: …the replay sends each alone; the other two land, the refused one is dropped as "Rejected by server"`,
      one.length === 3 && one.every(x => x.method === 'POST' && x.body && x.body.row && !x.body.rows)
        && p.wal().length === 0 && p.shown.includes('error: Rejected by server'),
      `${JSON.stringify(one.map(x => x.body && x.body.row && x.body.row.id))} ${JSON.stringify(p.wal())} ${JSON.stringify(p.shown)}`);
    const after = p.sent.length;
    await p.S._walReplay();
    assert(`${tag}: …a second replay sends nothing: nothing loops`, p.sent.length === after, `${p.sent.length - after} sent`);
    if (says) {
      assert(`${tag}: …the refused row's line says why, none for the two that landed`,
        p.notices.get('dr-refused:s4') === `A new daily entry on Test Job A was not saved: ${answer.detail}` && p.notices.size === 1,
        JSON.stringify([...p.notices]));
    }
  }
}

async function checkOtherRefusals() {
  for (const [name, answer] of [['a text too long', TOO_LONG], ['a hidden character', HIDDEN], ['a division with no daily entries', NO_DAILY]]) {
    console.log(`\n[6: ${name} ("${answer.detail}"), this checkout's pages]`);
    for (const f of PAGES) await checkRefusal(f, fs.readFileSync(path.join(ROOT, f), 'utf8'), answer, true);
  }
  const builds = oldBuilds();
  if (!builds) {
    failed++;
    console.error('  ✗ SKIP: builds 5 to 8 are not in this clone\'s history (git fetch --deepen=300, then run again)');
    return;
  }
  for (const [label, sha] of builds) {
    console.log(`\n[6: ${label}]`);
    for (const f of PAGES) {
      const src = fileAt(sha, f);
      if (!src) { assert(`${label}: ${f} read from git`, false); continue; }
      for (const [name, answer] of [['too long', TOO_LONG], ['a hidden character', HIDDEN], ['no daily entries', NO_DAILY]]) {
        await checkRefusal(`${f}, ${name}`, src, answer, false);
      }
    }
  }
}

(async () => {
  try {
    for (const f of PAGES) await checkPage(f);
    await checkOtherRefusals();
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
