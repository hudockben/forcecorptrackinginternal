#!/usr/bin/env node
'use strict';
/**
 * Open job pages learn of other people's Daily Tracking rows, and the ✕ on a
 * row deletes it in one call (PR 6 G3, build 9), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-daily-feed-page.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *      FEED_PAGE=<file> runs it on another copy of the page (an older build,
 *      to see which checks it fails).
 *
 * The page's own functions — its DAILY ROWS FEED block (_drApplyFeed, the
 * feed's read _pollDailyRows, the ✕'s _drRemoveRow), its row writes, its
 * write-ahead log, _detachLinkedRows and Cost Tracking's sub code delete —
 * are lifted from tracker.html into a sandbox whose fetch calls the real
 * api/daily-rows.js, with the neon driver swapped for a pool on this
 * database. Other people's writes go straight to the handler.
 *
 *   1  a row added, changed and deleted elsewhere shows at the next feed read
 *   2  an edit of this page's still to be saved keeps its value; the later save wins
 *   3  a late feed answer: a write that landed after it was sent keeps its copy
 *   4  a row deleted elsewhere while this page owes a write of it
 *   5  a row deleted here: not taken back from a read sent before its delete
 *      landed; taken back, un-marked, from one sent after (put back since)
 *   6  a job still waiting for its older rows takes the feed's rows once they land
 *   7  the merge waits for the cursor to leave a box, and for the tab to show;
 *      the records message and the polls reach the feed
 *   8  the cursor: only a feed answer moves it; a load's re-read keeps what is owed;
 *      tooMany reads every row again
 *   9  money a read below level 3 leaves out is kept as the page holds it
 *  10  the ✕: one call, none of the ticket, inventory or order lists saved whole
 *  11  the ✕ behind an order save still out; refused, the row comes back
 *  12  the ✕'s answer lost: sent again under the same request id
 *  13  fallbacks: a server without the call, a feed answer with no time
 *  14  X-A: Cost Tracking's sub code delete by a login lowered below level 3
 *  15  X-B: the write-ahead log replayed over a row deleted meanwhile
 *  16  the block is one, word for word, on every page; build 10 on all four
 *  17  a job's Reload merges: a row with an edit owed keeps its value, one
 *      deleted elsewhere leaves, one deleted here is not put back
 *  18  the write-ahead log replayed: a logged POST the server skipped as
 *      deleted (removedIds: another tab's delete, or a ticket's delete that
 *      took the row before it was stored) is counted as deleted, once, and
 *      leaves the page; its logged edits are not sent. Rows saved are counted
 *      by row too: a row's POST and edit both landing is one row recovered
 *  19  a row deleted elsewhere while an order save owes it leaves the page,
 *      quietly, once that save is answered, however long it took; one put
 *      back meanwhile stays
 *  20  Cost Tracking's sub code delete takes the bid lines off the jobs as
 *      they are when the server answers (a jobs reload meanwhile)
 *
 * Run as it is, it runs again on paving.html, kiewit-pinetree.html and
 * kiewit-mansio.html (each page's own functions, FEED_PAGE), and counts all.
 *
 * Invented, round data only: company TST, jobs job-a and job-b, "Test Worker
 * One", 8 hours at $40, PO-0100.
 */

const path   = require('path');
const fs     = require('fs');
const vm     = require('vm');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'daily-feed-page-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const jwt       = require('jsonwebtoken');
const dailyRows = require(path.join(ROOT, 'api/daily-rows.js'));
// The ticket list's whole save, for a ticket's delete that takes its row (18).
const trucking  = require(path.join(ROOT, 'api/trucking.js'));
const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const wait = ms => new Promise(r => setTimeout(r, ms));

const CO = 'TST';
const REMOVED = 'This cost row was removed';
const BULK_LEVEL = "Deleting a job's or a code's rows takes level 3 or above in that division.";
const DELETE_LEVEL = 'Deleting or bringing back a daily entry takes level 2 or above in that division.';

// ── Who signs in ─────────────────────────────────────────────────────────
const PEOPLE = {
  admin: [CO, 'feed.admin', 'admin',  { turf: 'admin' }],
  t_l1:  [CO, 'feed.l1',    'level1', { turf: 'level1' }],
  t_l2:  [CO, 'feed.l2',    'level2', { turf: 'level2' }],
  t_l3:  [CO, 'feed.l3',    'level3', { turf: 'level3' }],
  t_l3b: [CO, 'feed.l3b',   'level3', { turf: 'level3' }],
};
const TOKENS = {};

async function wipe() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]).catch(() => {});
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function seedJob(id) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [`${CO}:fct_project_${id}`, JSON.stringify({ id, 'project-name': 'Test ' + id, name: 'Test ' + id, status: 'In Progress', dailyRows: [] })]);
}
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', '{turf,payroll,timesheet}')`, [CO]);
  for (const [key, [co, username, role, roles]] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
                         VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, co, role, JSON.stringify(roles)]))[0].id;
    TOKENS[key] = jwt.sign({ userId: id, username, name: username, companyCode: co, role, divisionRoles: roles }, process.env.JWT_SECRET);
  }
  for (const job of ['job-a', 'job-b']) await seedJob(job);
}

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, opts = {}) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[opts.as || 'admin'], 'x-fct-page-rev': '9',
               referer: 'https://app.example.test/tracker.html' } };
  await h(req, res);
  return res;
}
const ROW = (id, over = {}) => ({ id, date: '2026-12-01', field_type: '', employee: 'Test Worker One', cost_code: 'Labor',
  sub_code: 'Install', job_class: 'Laborer', labor_hours: '8', rate: '40', quantity: '10', ...over });
// Another person's writes, straight to the handler.
const other = {
  add: (id, over = {}, job = 'job-a') => call(dailyRows, 'POST', '/api/daily-rows?division=turf', { projectId: job, row: ROW(id, over) }, { as: 't_l3b' }),
  put: (id, over = {}, job = 'job-a') => call(dailyRows, 'PUT', `/api/daily-rows?division=turf&id=${id}`, { projectId: job, row: ROW(id, over) }, { as: 't_l3b' }),
  del: id => call(dailyRows, 'DELETE', `/api/daily-rows?division=turf&id=${id}`, null, { as: 't_l3b' }),
};
const rowById = async id => (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;

// ── The page ─────────────────────────────────────────────────────────────
const PAGE = process.env.FEED_PAGE || path.join(ROOT, 'tracker.html');
const PAGE_SRC = fs.readFileSync(PAGE, 'utf8');
const FEED_BEGIN = '/* ══ DAILY ROWS FEED: begin', FEED_END = '/* ══ DAILY ROWS FEED: end';
const feedOf = src => {
  const a = src.indexOf(FEED_BEGIN), b = src.indexOf(FEED_END);
  return a >= 0 && b > a ? src.slice(a, src.indexOf('\n', b) + 1) : null;
};
const PAGE_FNS = ['uid', '_drShowSave', '_drSaveStart', '_drSaveOk', '_drSaveFail', '_fetchRetry', '_drSayRefused',
  '_walParse', '_walMerge', '_walRead', '_walWrite', '_walSync', '_walRecheckLeft', '_walAdd', '_walRemove', '_walLocks', '_walHoldTab',
  '_walTheirs', '_walOwedHere', '_walMoneyLeftOut', '_walMaySend', '_walReplay', '_drIsInjectedRow', '_drDropRowLocally', '_drOut',
  'drGetAll', '_drTrackWrite', '_drWaitForWrites', '_drMarkDeleted', '_drForgetRow', '_drPoJobOf', 'drPost', '_drPutNow',
  'drPutDebounced', 'drPutNow', 'drDelete', 'drDeleteBySubCode', '_poRowDelete', '_poSplits', '_poSplitById', '_poLineJob',
  '_lineAmt', '_lineTaxPct', '_lineTax', '_lineUnitCostWithTax', '_detachLinkedRows', 'deleteDailyRowsBySubCode', 'reloadDailyRows'];
function lift(n) {
  const body = requireFn(PAGE_SRC, n, path.basename(PAGE));
  const i = PAGE_SRC.indexOf(body);
  return (PAGE_SRC.slice(Math.max(0, i - 6), i) === 'async ' ? 'async ' : '') + body;
}
// A fake element: enough of one for the sub code's dialog and the indicator.
function el(tag) {
  const e = { tagName: (tag || 'div').toUpperCase(), style: {}, value: '', disabled: false, className: '', textContent: '', dataset: {},
    handlers: {}, kids: [], sel: {}, removed: false,
    addEventListener(t, f) { (this.handlers[t] = this.handlers[t] || []).push(f); },
    remove() { this.removed = true; }, focus() {}, appendChild(c) { this.kids.push(c); return c; },
    querySelector(s) { return (this.sel[s] = this.sel[s] || el('input')); }, querySelectorAll() { return []; },
    closest() { return null; } };
  e.classList = { contains: c => e.className.split(/\s+/).includes(c) };
  return e;
}
// A page open as `who`: its requests answered by the handler here, or held
// (hold(pred) → release()), lost after the server did them (lose(pred, n)), or
// answered by the stand-in `answer(url, opts)` where it gives one.
function page(who, perm = { canSeeJobCost: true, canEdit: true }) {
  const label = el('span');
  const indicator = el('div');
  indicator.querySelector = () => label;
  const store = new Map(), inflight = new Set(), sent = [], answers = [], holds = [], losses = [];
  const docListeners = [];
  const document = {
    visibilityState: 'visible', activeElement: null, body: el('body'),
    createElement: t => el(t), getElementById: id => (id === 'dr-save-indicator' ? indicator : null),
    addEventListener(t, f, o) { docListeners.push({ t, f, once: Boolean(o && o.once) }); },
    fire(t) {
      const due = docListeners.filter(x => x.t === t);
      due.forEach(x => { if (x.once) docListeners.splice(docListeners.indexOf(x), 1); x.f({ type: t }); });
    },
  };
  let stand = null;
  const fetch = (url, opts = {}) => {
    const u = new URL(url, 'http://x');
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    sent.push({ method, url: u.pathname + u.search, body });
    const p = (async () => {
      const made = stand && stand(u.pathname + u.search, method, body);
      let res;
      if (made) res = made;
      else if (u.pathname === '/api/daily-rows') res = await call(dailyRows, method, u.pathname + u.search, body, { as: who });
      else res = { statusCode: 200, body: { ok: true } };
      answers.push({ method, url: u.pathname + u.search, status: res.statusCode, body: res.body });
      const h = holds.find(x => x.pred(u.pathname + u.search, method, body));
      if (h) await h.gate;
      const l = losses.find(x => x.left > 0 && x.pred(u.pathname + u.search, method, body));
      if (l) { l.left--; throw new TypeError('Failed to fetch'); }
      return new Response(res.body == null ? null : JSON.stringify(res.body), { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  };
  const notices = [], calls = { trucking: 0, inventory: 0, po: 0, project: 0, drawn: 0, adopted: [] };
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, Promise, setTimeout, clearTimeout, JSON, Date, Math, Object, Array,
    String, Number, Set, Map, WeakSet, Boolean, Error, TypeError, Infinity, encodeURIComponent, URLSearchParams, parseFloat, parseInt, isNaN,
    Response, fetch, document, window: { addEventListener() {} }, alert() {},
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    __notice: (key, text, opts) => notices.push({ key, text, info: Boolean(opts && opts.info) }), __calls: calls,
  });
  vm.runInContext(`
    var API_BASE = '/api', DIVISION = 'turf', fctToken = ${JSON.stringify(TOKENS[who])};
    var _aggCacheRowCount = 0, _projSubAggCacheRowCount = 0, _poSaving = false, _poAfterSave = [];
    var _deletedRowIds = new Set(), _drRowWrites = {}, _drSaveTimers = {}, _drSavePending = {}, _drDeletesOwed = new Set();
    var _DR_WRITE_WAIT_MS = 2000;
    var _WAL_KEY = 'fct_dr_wal_turf@TST', _WAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000, _walCache = null, _walReplaying = false;
    // The log as last read or written, this window's lock, what it removed, its name (two windows of a job page).
    var _walSeen = null, _walTabHeld = null, _walGone = new Map(), _WAL_TAB = 'tab-test', _WAL_TAB_BEFORE = null,
      _WAL_THEIRS_MS = 15 * 1000, _walTried = new Map(), _walRefused = new Map(), _walBeforeOpen = false, _walLoadDone = false;
    var _drInflight = 0, _drSaveHideTimer = null;
    var projectsList = [], archivedProjects = [], purchaseOrders = [], truckingEntries = [], inventoryEntries = [];
    var dailyViewProjId = 'job-a', activeTab = 'daily', _projectsLoaded = true, _AUTO_REPORT = false;
    var perm = ${JSON.stringify(perm)};
    var _drHistoryWaiting = new WeakSet();
    var _poLinkChanges = new Map(), _poDeletedLines = {};
    function _walAdoptLegacy() {} function _walAdoptPerUser() {} function _fctSetMakingRoom() { return false; }
    function _showSaveError() {} function saveProjectIndex() {} function _drTakeKeptCodes() {} function _drAdoptNoPrice() {}
    function renderDailyTable() { __calls.drawn++; } function renderPOTab() {} function renderProjectPOs() {} function renderCostTable() {}
    function saveTruckingEntries() { __calls.trucking++; } function saveInventoryEntries() { __calls.inventory++; }
    function savePurchaseOrders() { __calls.po++; } function saveProject() { __calls.project++; }
    function _jobNotice(key, text, opts) { __notice(key, text, opts); } function _jobNoticeClear() {}
    function _jobNameOf(id) { return 'Test ' + id; } function logout() {} function esc(s) { return String(s); }
    function _poNoteLinkChange(id, v) { _poLinkChanges.set(String(id), v); }
    function _poLineFromDaily(l) { return Boolean(l && l.source === 'daily'); }
    function _poProjectIds(po) { return po && po.project_id ? [po.project_id] : []; }
    function _drJobs() { return projectsList.concat(archivedProjects); }
    function getProj(id) { return projectsList.find(p => String(p.id) === String(id)) || null; }
    function getArchivedProj() { return null; }
    function defaultDailyRow() { return { date: '', field_type: '', employee: '', cost_code: '', sub_code: '', labor_hours: '', quantity: '' }; }
    function _localDateStr() { return '2026-12-01'; }
    function _poNum(v) { return parseFloat(String(v == null ? '' : v).replace(/[$,\\s]/g, '')); }
    function _poNum0(v) { const f = _poNum(v); return isNaN(f) ? 0 : f; }
    function _ensurePOLineRow() {}
    // The orders a write's answer carries, taken by id (the page's own adoption is the PO block's).
    function _drAdoptPO(r) {
      if (!r || !r.ok || typeof r.clone !== 'function') return;
      r.clone().json().then(j => {
        if (!j || !j.po || !Array.isArray(j.po.orders)) return;
        __calls.adopted.push(j.po.orders.map(o => o.id));
        j.po.orders.forEach(o => { const i = purchaseOrders.findIndex(x => x.id === o.id); if (i >= 0) purchaseOrders[i] = o; });
      }).catch(() => {});
    }
  `, ctx);
  const feed = feedOf(PAGE_SRC);
  if (feed) vm.runInContext(feed, ctx);
  for (const n of PAGE_FNS) {
    let code;
    try { code = lift(n); } catch (e) { continue; }
    vm.runInContext(code, ctx);
  }
  const run = code => vm.runInContext(code, ctx);
  const api = {
    ctx, run, sent, answers, notices, calls, store, document, hasFeed: Boolean(feed),
    label: () => label.textContent, state: () => indicator.className,
    stand: f => { stand = f; },
    hold(pred) { let release; const gate = new Promise(r => { release = r; }); const h = { pred, gate }; holds.push(h); return () => { holds.splice(holds.indexOf(h), 1); release(); }; },
    lose(pred, n = 1) { losses.push({ pred, left: n }); },
    job: id => run(`getProj(${JSON.stringify(id)})`),
    rows: (id = 'job-a') => run(`(getProj(${JSON.stringify(id)}) || { dailyRows: [] }).dailyRows.map(r => r.id).sort().join(' ')`),
    row: (rid, id = 'job-a') => run(`(getProj(${JSON.stringify(id)}) || { dailyRows: [] }).dailyRows.find(r => String(r.id) === ${JSON.stringify(String(rid))}) || null`),
    // The load's first read, as _loadAndMigrateDailyRows makes it: asOf=1, the cursor from it.
    async load(jobs = ['job-a', 'job-b']) {
      run(`projectsList = ${JSON.stringify(jobs.map(id => ({ id, dailyRows: [] })))};`);
      if (!feed) {
        const d = await run(`drGetAll({ since: '2026-01-01' })`);
        run('projectsList').forEach(p => { p.dailyRows = d.rows.filter(r => r._projectId === p.id); });
        return;
      }
      ctx.__d = await run(`(async () => { const s = _drNextSeq(); const d = await drGetAll({ since: '2026-01-01', asOf: true });
        if (_drFeedCursor === null && typeof d.asOf === 'string') _drFeedCursor = d.asOf;
        _drApplyFeed(d.rows, [], s, { load: true, now: true, whole: _drJobs().map(p => p.id) }); return d; })()`);
    },
    poll: () => run(`typeof _pollDailyRows === 'function' ? _pollDailyRows() : Promise.resolve()`),
    async settle() {
      for (let i = 0; i < 600; i++) {
        await wait(5);
        if (!inflight.size && !Object.keys(run('_drRowWrites')).length) {
          await wait(15);
          if (!inflight.size) return;
        }
      }
    },
  };
  return api;
}

async function section(title, fn) {
  console.log('\n' + title);
  const p0 = passed, f0 = failed;
  try { await fn(); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err)); }
  console.log(`  (${passed - p0} passed, ${failed - f0} failed)`);
}
const sentLike = (P, re, method) => P.sent.filter(s => (!method || s.method === method) && re.test(s.url));

(async () => {
  await setUp();
  console.log(`(page: ${path.basename(PAGE)}${feedOf(PAGE_SRC) ? '' : ' — no DAILY ROWS FEED block'})`);

  await section('[1] a row added, changed and deleted elsewhere shows at the next feed read', async () => {
    for (const id of ['f1-a', 'f1-b']) await other.add(id);
    const A = page('t_l3');
    await A.load();
    ok('(the load read both rows)', A.rows() === 'f1-a f1-b', A.rows());
    ok('  asking for the time of its read (asOf=1)', sentLike(A, /daily-rows\?(?:division=turf&)?since=2026-01-01.*asOf=1/).length === 1, A.sent.map(s => s.url));
    const kept = A.row('f1-a');
    await other.add('f1-new');
    await other.put('f1-a', { labor_hours: '6' });
    await other.del('f1-b');
    const drawn = A.calls.drawn;
    await A.poll();
    ok('a row someone else added shows at the next read, no reload, no focus change', A.rows().split(' ').includes('f1-new'), A.rows());
    ok('  their change of a row shows, on the same row object (an open cell edits it as it is)', A.row('f1-a') && Number(A.row('f1-a').labor_hours) === 6 && A.row('f1-a') === kept,
      A.row('f1-a'));
    ok('  a row they deleted leaves', !A.rows().split(' ').includes('f1-b'), A.rows());
    ok('  the open Daily Tracking view is drawn again', A.calls.drawn > drawn);
    ok('  read with the cursor (changedSince), one request', sentLike(A, /changedSince=/).length === 1, A.sent.map(s => s.url));
    ok('  no version kept on a row', !('version' in A.row('f1-a')) && !('version' in A.row('f1-new')), A.row('f1-new'));
    const drawn2 = A.calls.drawn;
    await A.poll();
    ok('  a read that changes nothing draws nothing', A.calls.drawn === drawn2 && A.rows() === 'f1-a f1-new', [A.calls.drawn, drawn2, A.rows()]);
  });

  await section('[2] an edit of this page\'s still to be saved keeps its value; the later save wins', async () => {
    await other.add('f2-a'); await other.add('f2-b');
    const A = page('t_l3');
    await A.load();
    A.run(`(() => { const r = getProj('job-a').dailyRows.find(x => x.id === 'f2-a'); r.quantity = '77'; drPutDebounced('f2-a', r); })()`);
    await other.put('f2-a', { quantity: '55' });
    await other.put('f2-b', { quantity: '33' });
    await A.poll();
    ok('the row with a write owed here keeps this page\'s value', A.row('f2-a').quantity === '77', A.row('f2-a'));
    ok('  the other rows take the read\'s', Number(A.row('f2-b').quantity) === 33, A.row('f2-b'));
    await wait(1000); await A.settle();
    ok('  its save lands: the stored row is this page\'s (the later save wins)', Number((await rowById('f2-a')).quantity) === 77, await rowById('f2-a'));
    await A.poll();
    ok('  and the next read keeps it', Number(A.row('f2-a').quantity) === 77, A.row('f2-a'));
  });

  await section('[3] a late feed answer: a write that landed after it was sent keeps its copy', async () => {
    await other.add('f3-a');
    const A = page('t_l3');
    await A.load();
    await other.put('f3-a', { quantity: '11' });
    const release = A.hold(url => /changedSince=/.test(url));
    const reading = A.poll();
    await wait(50);
    A.run(`(() => { const r = getProj('job-a').dailyRows.find(x => x.id === 'f3-a'); r.quantity = '22'; drPutNow('f3-a', r); })()`);
    await A.settle();
    ok('(this page\'s write landed while the read was out)', Number((await rowById('f3-a')).quantity) === 22);
    release();
    await reading;
    ok('the late answer, read before that write, does not replace it', A.row('f3-a').quantity === '22', A.row('f3-a'));
    A.run(`(() => { const r = getProj('job-a').dailyRows.find(x => x.id === 'f3-a'); r.labor_hours = '5'; drPutNow('f3-a', r); })()`);
    await A.settle();
    const s = await rowById('f3-a');
    ok('  a later edit of another field sends this page\'s landed value, not the late answer\'s', Number(s.quantity) === 22 && Number(s.labor_hours) === 5, s);
  });

  await section('[4] a row deleted elsewhere while this page owes a write of it', async () => {
    await other.add('f4-a');
    const A = page('t_l3');
    await A.load();
    A.run(`(() => { const r = getProj('job-a').dailyRows.find(x => x.id === 'f4-a'); r.quantity = '9'; drPutDebounced('f4-a', r); })()`);
    await other.del('f4-a');
    await A.poll();
    ok('it stays while the write is owed', Boolean(A.row('f4-a')), A.rows());
    await wait(1000); await A.settle();
    const put = A.answers.find(a => a.method === 'PUT' && /f4-a/.test(a.url));
    ok('  its write is answered 409 "This cost row was removed", and the row goes with those words',
      put && put.status === 409 && !A.row('f4-a') && A.label() === REMOVED, [put, A.label()]);
    ok('  the row is still gone', !(await rowById('f4-a')));
  });

  await section('[5] a row deleted here: not taken back from a read sent before its delete landed; taken back from one sent after', async () => {
    await other.add('f5-a'); await other.add('f5-b');
    const A = page('t_l3');
    await A.load();
    await other.put('f5-a', { quantity: '12' });
    const release = A.hold(url => /changedSince=/.test(url));
    const reading = A.poll();
    await wait(50);
    A.run(`(() => { const p = getProj('job-a'); p.dailyRows = p.dailyRows.filter(r => r.id !== 'f5-a'); drDelete('f5-a'); })()`);
    await A.settle();
    ok('(its delete landed)', !(await rowById('f5-a')));
    release();
    await reading;
    ok('a read sent before the delete landed, still carrying the row, does not put it back', !A.row('f5-a') && A.run(`_deletedRowIds.has('f5-a')`), A.rows());
    // Put back since (an Undo): the row is there again, its tombstone gone.
    A.run(`(() => { const p = getProj('job-a'); p.dailyRows = p.dailyRows.filter(r => r.id !== 'f5-b'); drDelete('f5-b'); })()`);
    await A.settle();
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND record_id = 'f5-b'`, [CO]).catch(() => {});
    await other.add('f5-b', { quantity: '14' });
    await A.poll();
    ok('a read sent after the delete landed that carries the row again shows it, un-marked', A.row('f5-b') && Number(A.row('f5-b').quantity) === 14 && !A.run(`_deletedRowIds.has('f5-b')`),
      [A.rows(), A.run(`[..._deletedRowIds].join(' ')`)]);
  });

  await section('[6] a job still waiting for its older rows takes the feed\'s rows once they land', async () => {
    const A = page('t_l3');
    await A.load();
    if (!A.hasFeed) { ok('the page has the feed', false); return; }
    A.run(`_drHistoryWaiting.add(getProj('job-b'))`);
    await other.add('f6-b', {}, 'job-b');
    await A.poll();
    ok('not before', !A.row('f6-b', 'job-b'), A.rows('job-b'));
    A.run(`_drHistoryWaiting.delete(getProj('job-b')); _drFeedHistoryIn();`);
    ok('  merged when its history lands', Boolean(A.row('f6-b', 'job-b')), A.rows('job-b'));
  });

  await section('[7] the merge waits for the cursor to leave a box, and for the tab to show', async () => {
    const A = page('t_l3');
    await A.load();
    if (!A.hasFeed) { ok('the page has the feed', false); return; }
    A.document.activeElement = { tagName: 'INPUT', closest: () => null };
    await other.add('f7-a');
    await A.poll();
    ok('with a box focused, the answer waits', !A.row('f7-a') && A.run('_drFeedQueue.length') === 1);
    await A.poll();
    ok('  and no other read goes while it waits', sentLike(A, /changedSince=/).length === 1);
    A.document.activeElement = null;
    A.document.fire('focusout');
    await wait(20);
    ok('  merged, and drawn, once the cursor leaves it', Boolean(A.row('f7-a')) && A.run('_drFeedQueue.length') === 0);
    A.document.visibilityState = 'hidden';
    await other.add('f7-b');
    await A.poll();
    ok('with the tab hidden, it waits', !A.row('f7-b'));
    A.document.visibilityState = 'visible';
    A.document.fire('visibilitychange');
    await wait(20);
    ok('  merged once the tab shows', Boolean(A.row('f7-b')));
    // The page's wiring (inside the polls' closure).
    const kinds = (/const _RECORDS_KINDS = [\s\S]*?\]\);/.exec(PAGE_SRC) || [''])[0];
    ok("'daily' among the records the page reads again, after 'job' (and 'conschedule' where the page has it)", /'job', (?:'conschedule', )?'daily'/.test(kinds), kinds);
    ok("  its message reads the feed at once (_fctRecordsRead('daily') → _pollDailyRows)", /kind === 'daily'\) \{[^}]*_pollDailyRows\(\)/.test(PAGE_SRC));
    ok('  and the minute poll reads it (_pollAll)', /async function _pollAll\(\) \{[\s\S]{0,700}_pollDailyRows\(\),[\s\S]{0,40}\]\);/.test(PAGE_SRC));
    ok('  a focus refresh merges as the feed does (reloadDailyRows → _drApplyFeed)', /async function reloadDailyRows[\s\S]{0,4000}_drApplyFeed\(rows, \[\], startSeq/.test(PAGE_SRC)
      && !/function _mergeReloadedRows/.test(PAGE_SRC));
  });

  await section('[8] the cursor: only a feed answer moves it; a re-read keeps what is owed; tooMany reads every row again', async () => {
    await other.add('f8-a');
    const A = page('t_l3');
    await A.load();
    if (!A.hasFeed) { ok('the page has the feed', false); return; }
    const c0 = A.run('_drFeedCursor');
    ok('(the load set it)', typeof c0 === 'string' && c0.length > 10, c0);
    // A reload of the jobs (a 'job' message) runs the load again: its 90-day read merges, never moves the cursor.
    A.run(`(() => { const r = getProj('job-a').dailyRows.find(x => x.id === 'f8-a'); r.quantity = '31'; drPutDebounced('f8-a', r); })()`);
    await other.add('f8-b');
    await wait(20);
    await A.run(`(async () => { const s = _drNextSeq(); const d = await drGetAll({ since: '2026-01-01', asOf: true });
      _drApplyFeed(d.rows, [], s, { load: true, now: true, whole: _drJobs().map(p => p.id), within: r => r.date >= '2026-01-01' }); })()`);
    ok('a re-read of the jobs keeps the row with a write owed, takes the rest, and leaves the cursor', A.row('f8-a').quantity === '31' && Boolean(A.row('f8-b'))
      && A.run('_drFeedCursor') === c0, [A.row('f8-a'), A.run('_drFeedCursor'), c0]);
    const loader = requireFn(PAGE_SRC, '_loadAndMigrateDailyRows', 'page');
    ok('  the load sets the cursor only once, from its first read, and merges every read through _drApplyFeed (no asOf)',
      /if \(!recentFailed && _drFeedCursor === null && typeof dbRows\.asOf === 'string' && dbRows\.asOf\) _drFeedCursor = dbRows\.asOf;/.test(loader)
      && /_drApplyFeed\(rows, \[\], merge \? options\.seq : recentSeq, \{\s*load: true, now: true,/.test(loader) && !/asOf:/.test(loader.replace(/asOf: true \}\)/, '')));
    await wait(1000); await A.settle();
    // tooMany: every row read again, with no date filter, and merged whole.
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, quantity, updated_at)
             VALUES ('f8-old', 'job-a', $1, 'turf', '2025-01-15', 'Test Worker One', 'Labor', 'Install', 4, NOW() - interval '1 day')`, [CO]);
    A.run(`getProj('job-a').dailyRows.push({ id: 'f8-old', _projectId: 'job-a', date: '2025-01-15', quantity: '4' })`);
    await q(`UPDATE daily_tracking SET quantity = 6, updated_at = NOW() WHERE company_code = $1 AND row_id = 'f8-old'`, [CO]);
    A.stand((url, method) => (/changedSince=/.test(url) ? { statusCode: 200, body: { tooMany: true, asOf: new Date().toISOString() } } : null));
    await A.poll();
    A.stand(null);
    const every = sentLike(A, /daily-rows\?division=turf&asOf=1$/);
    ok('tooMany: every row is read again with no date filter (asOf=1), and a held row older than 90 days takes its change',
      every.length === 1 && Number(A.row('f8-old').quantity) === 6, [A.sent.slice(-2).map(s => s.url), A.row('f8-old')]);
    ok('  and the cursor moves to that read', A.run('_drFeedCursor') > c0, [A.run('_drFeedCursor'), c0]);
  });

  await section('[9] money a read below level 3 leaves out is kept as the page holds it', async () => {
    const A = page('t_l3');
    await A.load();
    if (!A.hasFeed) { ok('the page has the feed', false); return; }
    A.run(`getProj('job-a').dailyRows.push({ id: 'f9-a', _projectId: 'job-a', date: '2026-12-01', quantity: '4', rate: '40', total_cost: '320' })`);
    A.run(`_drApplyFeed([{ id: 'f9-a', _projectId: 'job-a', date: '2026-12-01', quantity: '5', noPrice: false }], [], _drNextSeq(), { moneyHidden: true, now: true })`);
    ok('a read sent without money (the login lowered since) keeps the money this page holds, and takes the rest',
      A.row('f9-a').rate === '40' && A.row('f9-a').total_cost === '320' && A.row('f9-a').quantity === '5', A.row('f9-a'));
    const B = page('t_l2', { canSeeJobCost: false, canEdit: true });
    await other.add('f9-b', { rate: '40' });
    await B.load();
    ok('below level 3 the page is given no money by a read', B.row('f9-b') && !('rate' in B.row('f9-b')), B.row('f9-b'));
    await other.put('f9-b', { rate: '45', quantity: '7' });
    await B.poll();
    ok('  nor by the feed', Number(B.row('f9-b').quantity) === 7 && !('rate' in B.row('f9-b')), B.row('f9-b'));
  });

  await section('[10] the ✕: one call, none of the ticket, inventory or order lists saved whole', async () => {
    await other.add('f10-a');
    const A = page('t_l3');
    await A.load();
    A.run(`truckingEntries = [{ id: 't1', tr_row_id: 'f10-a' }]; inventoryEntries = [{ id: 'i1', inv_row_id: 'f10-a' }];
      purchaseOrders = [{ id: 'po1', po_number: 'PO-0100', project_id: 'job-a', lines: [{ id: 'l9', qty: '2', unit_cost: '20', po_row_id: 'f10-a' }] }];`);
    A.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => r.id === 'f10-a'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    await A.settle();
    const rem = sentLike(A, /action=remove/, 'POST');
    ok('one request deletes it (POST action=remove, with a request id)', rem.length === 1 && rem[0].body && rem[0].body.id === 'f10-a' && /^tab\./.test(rem[0].body.rid || ''), A.sent);
    ok('  no DELETE ?id, and no whole save of the ticket, inventory or order lists',
      !sentLike(A, /&id=f10-a/, 'DELETE').length && A.calls.trucking === 0 && A.calls.inventory === 0 && A.calls.po === 0, A.calls);
    ok('  this page\'s copies let go of it: ticket and inventory unlinked, the delivery off its order',
      A.run(`truckingEntries[0].tr_row_id`) === null && A.run(`inventoryEntries[0].inv_row_id`) === null && A.run(`purchaseOrders[0].lines.length`) === 0,
      A.run(`JSON.stringify([truckingEntries, inventoryEntries, purchaseOrders])`));
    ok('  nothing noted for a later order save to send (the server did it)', A.run(`_poLinkChanges.size`) === 0 && !A.run(`_poDeletedLines.po1`));
    ok('  the row is gone on the server', !(await rowById('f10-a')));
  });

  await section('[11] the ✕ behind an order save still out; refused, the row comes back', async () => {
    await other.add('f11-a'); await other.add('f11-b');
    const A = page('t_l3');
    await A.load();
    A.run(`_poSaving = true;`);
    A.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => r.id === 'f11-a'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    await wait(50);
    ok('while an order save is out, it waits, the row marked deleted at once', !sentLike(A, /action=remove/).length && A.run(`_deletedRowIds.has('f11-a')`) && A.run('_poAfterSave.length') === 1);
    A.run(`_poSaving = false; while (_poAfterSave.length) { const n = _poAfterSave.shift(); if (typeof n === 'function') n(); else drDelete(n); }`);
    await A.settle();
    ok('  sent once the save is over, and the row is gone', sentLike(A, /action=remove/).length === 1 && !(await rowById('f11-a')));
    ok('  the order save drains a ✕ queued behind it (savePurchaseOrders\' finally)',
      /const next = _poAfterSave\.shift\(\);\s*if \(typeof next === 'function'\) next\(\); else drDelete\(next\);/.test(PAGE_SRC));
    // Refused: a level 1 login.
    const L = page('t_l1', { canSeeJobCost: false, canEdit: false });
    await L.load();
    const before = L.rows();
    L.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => r.id === 'f11-b'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    await L.settle();
    const n = L.notices.find(x => /f11-b$/.test(x.key));
    ok('refused: the row is back where it was, un-marked', L.rows() === before && !L.run(`_deletedRowIds.has('f11-b')`), [L.rows(), before]);
    ok('  with the server\'s words, and that a change typed on it must be typed again',
      n && n.text.includes(DELETE_LEVEL) && /type it again/.test(n.text), L.notices);
    L.run(`(() => { const r = getProj('job-a').dailyRows.find(x => x.id === 'f11-b'); r.quantity = '3'; drPutNow('f11-b', r); })()`);
    await L.settle();
    ok('  a later edit of it is sent', sentLike(L, /&id=f11-b/, 'PUT').length === 1, L.sent.map(s => s.method + ' ' + s.url));
  });

  await section('[12] the ✕\'s answer lost: sent again under the same request id', async () => {
    await other.add('f12-a');
    const A = page('t_l3');
    await A.load();
    A.lose(url => /action=remove/.test(url), 1);
    A.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => r.id === 'f12-a'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    await wait(1500); await A.settle();
    const rem = A.answers.filter(a => /action=remove/.test(a.url));
    const rids = sentLike(A, /action=remove/).map(s => s.body.rid);
    ok('sent again with the same request id, and answered as the delete it already did', rem.length === 2 && rids[0] === rids[1] && rem[1].status === 200
      && rem[1].body && (rem[1].body.replayed || rem[1].body.status === 'alreadyGone' || rem[1].body.status === 'ok'), rem);
    ok('  the row stays off the screen, and gone on the server', !A.row('f12-a') && !(await rowById('f12-a')) && !A.run(`_drDeletesOwed.has('f12-a')`));
    ok('  the request id is never kept in the browser', ![...A.store.values()].some(v => v.includes(rids[0])));
    // No answer at all, through every retry: owed, and sent again later under the same id.
    await other.add('f12-b');
    await A.poll();
    A.lose(url => /action=remove/.test(url), 4);
    A.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => r.id === 'f12-b'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    for (let i = 0; i < 100 && !A.run(`_drRemovesOwed.has('f12-b')`); i++) await wait(100);
    ok('no answer through every retry: kept owed while the page is open, and said',
      A.run(`_drRemovesOwed.has('f12-b')`) && /will retry/.test(A.label()) && !A.row('f12-b'), [A.label(), A.rows()]);
    A.run('clearTimeout(_drRemoveTimer); _drRemoveResend();');
    await A.settle();
    const rids2 = sentLike(A, /action=remove/).filter(x => x.body.id === 'f12-b').map(x => x.body.rid);
    ok('  sent again later under the same id: deleted once', rids2.length === 5 && new Set(rids2).size === 1 && !(await rowById('f12-b'))
      && !A.run(`_drRemovesOwed.has('f12-b')`), rids2);
  });

  await section('[13] fallbacks: a server without the call, a feed answer with no time', async () => {
    await other.add('f13-a');
    const A = page('t_l3');
    await A.load();
    A.run(`truckingEntries = [{ id: 't1', tr_row_id: 'f13-a' }];`);
    A.stand((url, method) => (/action=remove/.test(url) ? { statusCode: 400, body: { error: 'Unknown action' } } : null));
    A.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => r.id === 'f13-a'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    await A.settle();
    ok('remove answered 400: today\'s DELETE ?id and the whole save', sentLike(A, /&id=f13-a/, 'DELETE').length === 1 && A.calls.trucking === 1 && !(await rowById('f13-a')),
      [A.sent.map(s => s.method + ' ' + s.url), A.calls]);
    A.stand(url => (/changedSince=/.test(url) ? { statusCode: 200, body: { rows: [], hasMore: false } } : null));
    await A.poll(); await A.poll();
    ok('a feed answer with no time stops the feed after one read', sentLike(A, /changedSince=/).length === 1 && A.run('_drFeedOff') === true);
  });

  await section('[14] X-A: Cost Tracking\'s sub code delete by a login lowered below level 3 saves nothing first', async () => {
    // PO-0100: a line typed on the order (l1, 10 @ $20) raised mat1; mat2 (Stone) names PO-0100 from Daily Tracking.
    await other.add('mat1', { cost_code: '02-200', sub_code: 'Gravel', po_num: 'PO-0100', quantity: '10', unit_cost: '20' });
    await other.add('mat2', { cost_code: '02-200', sub_code: 'Stone', po_num: 'PO-0100', quantity: '15', unit_cost: '20' });
    const A = page('t_l3');
    await A.load();
    A.run(`purchaseOrders = [{ id: 'po-100', po_number: 'PO-0100', project_id: 'job-a', lines: [
      { id: 'l1', qty: '10', unit_cost: '20', po_row_id: 'mat1' },
      { id: 'd-mat2', source: 'daily', qty: '15', unit_cost: '20', po_row_id: 'mat2' }] }];`);
    const ordersBefore = A.run('JSON.stringify(purchaseOrders)');
    // The login is lowered to level 2 with the tab open.
    await q(`UPDATE users SET division_roles = '{"turf":"level2"}'::jsonb WHERE username = 'feed.l3'`);
    A.run(`deleteDailyRowsBySubCode('02-200', 'Stone')`);
    const dlg = A.document.body.kids[A.document.body.kids.length - 1];
    const input = dlg.sel['#dsc-input'], confirm = dlg.sel['#dsc-confirm'];
    input.value = 'Stone';
    (input.handlers.input || []).forEach(f => f());
    await Promise.all((confirm.handlers.click || []).map(f => f()));
    await A.settle();
    const del = A.answers.find(a => a.method === 'DELETE' && /subCode=Stone/.test(a.url));
    ok('(the server refuses the delete: 403)', del && del.status === 403 && del.body.error === BULK_LEVEL, A.answers);
    ok('nothing is saved before it: no order save, no ticket or inventory save, no job save',
      A.calls.po === 0 && A.calls.trucking === 0 && A.calls.inventory === 0 && A.calls.project === 0, A.calls);
    ok('  the order is as it was (its delivery still there, no double count)', A.run('JSON.stringify(purchaseOrders)') === ordersBefore,
      A.run('JSON.stringify(purchaseOrders)'));
    ok('  the rows are still on the page and on the server, not marked deleted', Boolean(A.row('mat2')) && Boolean(await rowById('mat2')) && !A.run(`_deletedRowIds.has('mat2')`));
    const n = A.notices.find(x => /Stone/.test(x.key) || /Stone/.test(x.text));
    ok('  and it says so plainly, in the server\'s words', n && n.text.includes(BULK_LEVEL) && /Nothing was changed/.test(n.text), A.notices);
    await q(`UPDATE users SET division_roles = '{"turf":"level3"}'::jsonb WHERE username = 'feed.l3'`);
    // Allowed: the rows go first, then their links and the job's bid lines.
    const B = page('t_l3');
    await B.load();
    B.run(`purchaseOrders = [{ id: 'po-100', po_number: 'PO-0100', project_id: 'job-a', lines: [
      { id: 'l1', qty: '10', unit_cost: '20', po_row_id: 'mat1' },
      { id: 'd-mat2', source: 'daily', qty: '15', unit_cost: '20', po_row_id: 'mat2' }] }];`);
    B.run(`deleteDailyRowsBySubCode('02-200', 'Stone')`);
    const dlg2 = B.document.body.kids[B.document.body.kids.length - 1];
    dlg2.sel['#dsc-input'].value = 'Stone';
    (dlg2.sel['#dsc-input'].handlers.input || []).forEach(f => f());
    await Promise.all((dlg2.sel['#dsc-confirm'].handlers.click || []).map(f => f()));
    await B.settle();
    ok('allowed (level 3): the rows are deleted, then the page lets go of them and saves the order once',
      !B.row('mat2') && !(await rowById('mat2')) && B.calls.po === 1 && B.run(`purchaseOrders[0].lines.map(l => l.id).join(' ')`) === 'l1',
      [B.rows(), B.calls, B.run('JSON.stringify(purchaseOrders)')]);
  });

  await section('[15] X-B: the write-ahead log replayed over a row deleted meanwhile', async () => {
    await other.add('lab3'); await other.add('lab4');
    const B = page('t_l2', { canSeeJobCost: false, canEdit: true });
    await B.load();
    // Tab B, offline, edits both: the writes wait in its log.
    B.run(`_walWrite({
      put_lab3: { method: 'PUT', rowId: 'lab3', row: ${JSON.stringify(ROW('lab3', { labor_hours: '6' }))}, projectId: 'job-a', _ts: Date.now() },
      put_lab4: { method: 'PUT', rowId: 'lab4', row: ${JSON.stringify(ROW('lab4', { labor_hours: '7' }))}, projectId: 'job-a', _ts: Date.now() } })`);
    // Tab A (level 3) deletes lab3.
    const del = await call(dailyRows, 'DELETE', '/api/daily-rows?division=turf&id=lab3', null, { as: 't_l3' });
    ok('(lab3 deleted by the other tab)', del.statusCode === 200);
    await B.run('_walReplay()');
    await B.settle();
    const puts = B.answers.filter(a => a.method === 'PUT').map(a => a.url.replace(/.*id=/, '') + ' ' + a.status).sort();
    ok('(B back online: PUT lab3 409, PUT lab4 200)', JSON.stringify(puts) === JSON.stringify(['lab3 409', 'lab4 200']), puts);
    ok('only the row saved is counted, and the deleted one is said plainly',
      B.label() === 'Recovered 1 row; 1 row had been deleted, so its change was not saved', B.label());
    const n = B.notices.find(x => x.key === 'dr-wal-gone');
    ok('  in a line that stays until closed', n && /not saved: its daily entry had been deleted by someone else/.test(n.text), B.notices);
    ok('  lab4\'s edit is stored, lab3 is still gone and off the page, the log empty',
      Number((await rowById('lab4')).labor_hours) === 7 && !(await rowById('lab3')) && !B.row('lab3') && B.run('Object.keys(_walRead()).length') === 0,
      [await rowById('lab4'), B.rows()]);
  });

  await section('[16] the block is one, word for word, on every page; build 11 on all four', async () => {
    const T = feedOf(fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8'));
    ok('tracker.html has it', Boolean(T));
    const pages = ['paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
    for (const f of pages) ok(`  ${f} has it word for word`, feedOf(fs.readFileSync(path.join(ROOT, f), 'utf8')) === T);
    ok('  one _drApplyFeed, inside it', (PAGE_SRC.match(/function _drApplyFeed\(/g) || []).length === 1 && Boolean(T) && T.includes('function _drApplyFeed('));
    for (const f of ['tracker.html'].concat(pages)) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      ok(`${f}: FCT_PAGE_REV is '11'`, /\nconst FCT_PAGE_REV = '11';\n/.test(src));
      ok(`  its ✕ on a Daily Tracking row is the one call (_drRemoveRow), not DELETE ?id and whole saves`,
        /\n        _drRemoveRow\(deletedRow, projId, at\);\n/.test(src) && !/_poRowDelete\(deletedRow\.id\)/.test(src));
      ok('  no _mergeReloadedRows, and no job\'s rows replaced by a Reload\'s read',
        !/function _mergeReloadedRows/.test(src) && !/\n          p\.dailyRows = rows;\n/.test(src));
    }
    let built = '';
    try { built = require('child_process').execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-kiewit-mansio.js'), '--check'], { cwd: ROOT, encoding: 'utf8' }); }
    catch (e) { built = 'FAILED ' + String(e.stdout || e.message); }
    ok('kiewit-mansio.html is built from kiewit-pinetree.html as it stands (build-kiewit-mansio --check)', /up to date/.test(built), built);
  });

  await section('[17] a job\'s Reload merges: a row with an edit owed keeps its value; one deleted elsewhere leaves; one deleted here is not put back', async () => {
    for (const id of ['f17-a', 'f17-b', 'f17-c']) await other.add(id);
    const A = page('t_l3');
    await A.load();
    // An edit typed here, its PUT still waiting out its debounce.
    A.run(`(() => { const r = getProj('job-a').dailyRows.find(x => x.id === 'f17-a'); r.quantity = '41'; drPutDebounced('f17-a', r); })()`);
    // A row deleted here whose delete waits behind an order save still out.
    A.run(`_poSaving = true; (() => { const p = getProj('job-a'); p.dailyRows = p.dailyRows.filter(r => r.id !== 'f17-c'); _poRowDelete('f17-c'); })()`);
    await other.put('f17-a', { quantity: '50' });
    await other.del('f17-b');
    await other.add('f17-d');
    await A.run(`reloadDailyRows('job-a')`);
    ok('the row with an edit owed keeps the value typed here', A.row('f17-a') && A.row('f17-a').quantity === '41', A.row('f17-a'));
    ok('  a row deleted elsewhere leaves, and one added elsewhere shows', !A.row('f17-b') && Boolean(A.row('f17-d')), A.rows());
    ok('  the row deleted here (its delete still waiting) is not put back', !A.row('f17-c') && A.run(`_deletedRowIds.has('f17-c')`), A.rows());
    A.run(`_poSaving = false; while (_poAfterSave.length) { const n = _poAfterSave.shift(); if (typeof n === 'function') n(); else drDelete(n); }`);
    await wait(1000); await A.settle();
    ok('  the edit lands (the later save wins), and the delete goes', Number((await rowById('f17-a')).quantity) === 41 && !(await rowById('f17-c')),
      [await rowById('f17-a'), Boolean(await rowById('f17-c'))]);
  });

  await section('[18] the write-ahead log: a logged POST the server skipped as deleted is counted as deleted, once', async () => {
    const W = (method, id, over = {}) => ({ method, rowId: id, row: ROW(id, over), projectId: 'job-a', _ts: Date.now() });
    // w18-a was stored, then deleted by another tab; this tab's POST of it (its answer lost) and a later edit wait in its
    // log, beside a POST of a row never stored (w18-b) and an edit of a stored row (w18-c).
    await other.add('w18-a'); await other.del('w18-a');
    await other.add('w18-c');
    const B = page('t_l3');
    await B.load();
    B.run(`getProj('job-a').dailyRows.push(${JSON.stringify(ROW('w18-a'))}, ${JSON.stringify(ROW('w18-b'))})`);
    B.run(`_walWrite(${JSON.stringify({ 'post_w18-a': W('POST', 'w18-a'), 'put_w18-a': W('PUT', 'w18-a', { labor_hours: '6' }),
      'post_w18-b': W('POST', 'w18-b'), 'put_w18-c': W('PUT', 'w18-c', { labor_hours: '5' }) })})`);
    await B.run('_walReplay()');
    await B.settle();
    const postA = B.answers.find(a => a.method === 'POST' && a.body && Array.isArray(a.body.removedIds) && a.body.removedIds.includes('w18-a'));
    ok('(the POST of w18-a is answered 200, skipped, naming it in removedIds)', Boolean(postA) && postA.status === 200, B.answers);
    ok('w18-a is counted deleted, not recovered: the rows saved are counted, each row once',
      B.label() === 'Recovered 2 rows; 1 row had been deleted, so its change was not saved', B.label());
    ok('  its logged edit is not sent (no 409 for the same row), and leaves the log', !sentLike(B, /&id=w18-a/, 'PUT').length
      && B.run('Object.keys(_walRead()).length') === 0, [B.sent.map(x => x.method + ' ' + x.url), B.run('Object.keys(_walRead())')]);
    ok('  it leaves the page, and the line that stays until closed says so', !B.row('w18-a')
      && B.notices.filter(n => n.key === 'dr-wal-gone').length === 1
      && /not saved: its daily entry had been deleted by someone else/.test(B.notices.find(n => n.key === 'dr-wal-gone').text), [B.rows(), B.notices]);
    ok('  the POST that inserted is stored and stays (recovered), and the other row\'s edit is stored',
      Boolean(await rowById('w18-b')) && Boolean(B.row('w18-b')) && Number((await rowById('w18-c')).labor_hours) === 5 && !(await rowById('w18-a')),
      [await rowById('w18-b'), await rowById('w18-c')]);
    // A row whose logged POST and logged edit both land is one row recovered, counted by row as the deleted are,
    // not once per write ("Recovered 2 rows" for the one row).
    await other.add('w18-h'); await other.del('w18-h');
    const G = page('t_l3');
    await G.load();
    G.run(`getProj('job-a').dailyRows.push(${JSON.stringify(ROW('w18-g'))}, ${JSON.stringify(ROW('w18-h'))})`);
    G.run(`_walWrite(${JSON.stringify({ 'post_w18-g': W('POST', 'w18-g'), 'put_w18-g': W('PUT', 'w18-g', { labor_hours: '6' }),
      'post_w18-h': W('POST', 'w18-h') })})`);
    await G.run('_walReplay()');
    await G.settle();
    ok('a row\'s POST and its edit both saved, beside a row deleted: one row recovered, one deleted',
      G.label() === 'Recovered 1 row; 1 row had been deleted, so its change was not saved', [G.label(), G.answers.map(a => a.method + ' ' + a.status)]);
    ok('  the row and its edit are stored and stay; the deleted row leaves', Boolean(G.row('w18-g')) && !G.row('w18-h')
      && Number(((await rowById('w18-g')) || {}).labor_hours) === 6 && !(await rowById('w18-h')) && G.run('Object.keys(_walRead()).length') === 0,
      [G.rows(), await rowById('w18-g')]);
    const H = page('t_l3');
    await H.load();
    H.run(`getProj('job-a').dailyRows.push(${JSON.stringify(ROW('w18-i'))})`);
    H.run(`_walWrite(${JSON.stringify({ 'post_w18-i': W('POST', 'w18-i'), 'put_w18-i': W('PUT', 'w18-i', { labor_hours: '4' }) })})`);
    await H.run('_walReplay()');
    await H.settle();
    ok('only one row\'s POST and edit logged: "Recovered 1 row(s)", not 2', H.label() === 'Recovered 1 row(s)'
      && Boolean(H.row('w18-i')) && Number(((await rowById('w18-i')) || {}).labor_hours) === 4, [H.label(), H.rows()]);
    // The POST lands, then another tab deletes the row before its logged edit goes (409): the one row is counted
    // as deleted, not also as recovered.
    const J = page('t_l3');
    await J.load();
    J.run(`getProj('job-a').dailyRows.push(${JSON.stringify(ROW('w18-j'))})`);
    J.run(`_walWrite(${JSON.stringify({ 'post_w18-j': W('POST', 'w18-j'), 'put_w18-j': W('PUT', 'w18-j', { labor_hours: '2' }) })})`);
    const letGo = J.hold((u, m) => m === 'POST' && /daily-rows\?division=turf$/.test(u));
    const replayJ = J.run('_walReplay()');
    for (let i = 0; i < 600 && !J.answers.some(a => a.method === 'POST'); i++) await wait(5);
    const delJ = await other.del('w18-j');
    letGo();
    await replayJ;
    await J.settle();
    const putJ = J.answers.find(a => a.method === 'PUT' && /&id=w18-j/.test(a.url));
    ok('(the POST of w18-j is stored, the other tab deletes it, its edit is answered 409)',
      J.answers.some(a => a.method === 'POST' && a.status === 200) && delJ.statusCode === 200 && Boolean(putJ) && putJ.status === 409,
      [J.answers.map(a => a.method + ' ' + a.status), delJ.statusCode]);
    ok('  the one row is counted once, as deleted ("Recovered" nowhere), and leaves the page',
      J.label() === '1 row had been deleted, so its change was not saved' && !J.row('w18-j')
      && J.notices.filter(n => n.key === 'dr-wal-gone').length === 1 && !(await rowById('w18-j')), [J.label(), J.rows(), J.notices]);
    // Only the POST in the log: no "Recovered", and the row leaves at once.
    await other.add('w18-d'); await other.del('w18-d');
    const C = page('t_l3');
    await C.load();
    C.run(`getProj('job-a').dailyRows.push(${JSON.stringify(ROW('w18-d'))})`);
    C.run(`_walWrite(${JSON.stringify({ 'post_w18-d': W('POST', 'w18-d') })})`);
    await C.run('_walReplay()');
    await C.settle();
    ok('only the POST logged: "1 row had been deleted", not "Recovered", and the row leaves the page',
      C.label() === '1 row had been deleted, so its change was not saved' && !C.row('w18-d') && C.notices.some(n => n.key === 'dr-wal-gone'),
      [C.label(), C.rows(), C.notices]);
    // The edit logged before the POST (an older entry first): still one row deleted, and the POST not sent.
    await other.add('w18-e'); await other.del('w18-e');
    const E = page('t_l3');
    await E.load();
    E.run(`getProj('job-a').dailyRows.push(${JSON.stringify(ROW('w18-e'))})`);
    E.run(`_walWrite(${JSON.stringify({ 'put_w18-e': W('PUT', 'w18-e', { labor_hours: '3' }), 'post_w18-e': W('POST', 'w18-e') })})`);
    await E.run('_walReplay()');
    await E.settle();
    ok('the edit first (409), then the POST: counted once, the POST not sent',
      E.label() === '1 row had been deleted, so its change was not saved' && !sentLike(E, /daily-rows\?division=turf$/, 'POST').length
      && !E.row('w18-e') && E.run('Object.keys(_walRead()).length') === 0, [E.label(), E.sent.map(x => x.method + ' ' + x.url)]);
    // A ticket's delete in an old tab took the row before it was stored (the take, via trucking-remove): the POST and an
    // edit of it wait in this tab's log.
    const TK = (id, over = {}) => Object.assign({ id, tr_number: 'TR-' + id, driver: 'Worker A', truck_type: 'Tri-Axle 1', project_id: 'job-a',
      date: '2026-12-02', material_hauled: 'Stone', loads: '4', rate: '90', hours: '3', status: 'pending', notes: '', cost_code: '', sub_code: '' }, over);
    const truckPut = (list, as) => call(trucking, 'PUT', '/api/trucking?division=turf', { truckingEntries: list }, { as });
    const F = page('t_l3');
    await F.load();
    const s0 = await truckPut([TK('T18-0'), TK('T18-1', { tr_row_id: 'n18' })], 't_l3');
    const TROW = { id: 'n18', _projectId: 'job-a', date: '2026-12-02', employee: 'Worker A', job_class: 'Trucking', equipment: 'Tri-Axle 1',
      equip_unit_cost: '90', equip_hours: '3', quantity: '4', cost_code: '', sub_code: '' };
    F.run(`getProj('job-a').dailyRows.push(${JSON.stringify(TROW)})`);
    F.run(`_walWrite(${JSON.stringify({ post_n18: { method: 'POST', rowId: 'n18', row: TROW, projectId: 'job-a', _ts: Date.now() },
      put_n18: { method: 'PUT', rowId: 'n18', row: Object.assign({}, TROW, { equip_hours: '4' }), projectId: 'job-a', _ts: Date.now() } })})`);
    const list = ((await call(trucking, 'GET', '/api/trucking?division=turf', null, { as: 'admin' })).body.truckingEntries || []);
    const take = await truckPut(list.filter(t => t.id !== 'T18-1'), 'admin');
    const tomb = (await q(`SELECT via FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'n18'`, [CO]))[0];
    ok('(the ticket saved linked to n18, not stored; an up-to-date tab\'s save without it takes n18: trucking-remove)',
      s0.statusCode === 200 && take.statusCode === 200 && Boolean(tomb) && tomb.via === 'trucking-remove', [s0.body, take.body, tomb]);
    await F.run('_walReplay()');
    await F.settle();
    ok('the replay counts the one row never saved once, as deleted ("Recovered" nowhere), its edit not sent',
      F.label() === '1 row had been deleted, so its change was not saved' && !sentLike(F, /&id=n18/, 'PUT').length, [F.label(), F.sent.map(x => x.method + ' ' + x.url)]);
    ok('  n18 leaves the page, the log is empty, the notice says so, and nothing is stored', !F.row('n18') && F.run('Object.keys(_walRead()).length') === 0
      && F.notices.some(n => n.key === 'dr-wal-gone') && !(await rowById('n18')), [F.rows(), F.notices]);
  });

  await section('[19] a row deleted elsewhere while an order save owes it leaves once that save is answered', async () => {
    const MAT = { po_num: 'PO-0400', cost_code: '02-400', sub_code: 'Sand', material: 'Sand', field_type: 'Material', quantity: '5', unit_cost: '10' };
    for (const id of ['o19-a', 'o19-b', 'o19-k']) await other.add(id, MAT);
    const B = page('t_l3');
    await B.load();
    if (!B.hasFeed) { ok('the page has the feed', false); return; }
    // Their figures set from an order whose save is still owed (_poOweRows); another tab deletes two of them.
    B.run(`_drPoOwe(['o19-a', 'o19-b', 'o19-k'])`);
    await other.del('o19-a'); await other.del('o19-b');
    await B.poll(); await B.settle();
    ok('(kept while the order save is owed)', Boolean(B.row('o19-a')) && Boolean(B.row('o19-b')), B.rows());
    // o19-b is put back (an Undo) before the save is answered; the save stays owed past the feed's overlap, so no later
    // read names o19-a again.
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND record_id = 'o19-b'`, [CO]);
    await other.add('o19-b', Object.assign({}, MAT, { quantity: '6' }));
    await q(`UPDATE record_tombstones SET deleted_at = deleted_at - INTERVAL '3 minutes' WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'o19-a'`, [CO]);
    await B.poll(); await B.settle();
    ok('(still owed: both kept)', Boolean(B.row('o19-a')) && Boolean(B.row('o19-b')), B.rows());
    const label = B.label(), notes = B.notices.length;
    B.run(`_drPoSaved(['o19-a', 'o19-b', 'o19-k'], true)`);
    await wait(20); await B.settle();
    await B.poll(); await B.settle();
    ok('the order save answered: the row deleted elsewhere leaves the page (it is not on the server)', !B.row('o19-a') && !(await rowById('o19-a')), B.rows());
    ok('  quietly: no notice, the save line as it was', B.notices.length === notes && B.label() === label, [B.label(), label, B.notices]);
    ok('  the row put back before the save was answered stays, as stored', Boolean(B.row('o19-b')) && Number(B.row('o19-b').quantity) === 6, B.row('o19-b'));
    ok('  the row never deleted stays', Boolean(B.row('o19-k')), B.rows());
    // The read that checks is lost: tried again with the minute's read.
    await other.add('o19-c', MAT);
    await B.poll(); await B.settle();
    B.run(`_drPoOwe('o19-c')`);
    await other.del('o19-c');
    await B.poll(); await B.settle();
    await q(`UPDATE record_tombstones SET deleted_at = deleted_at - INTERVAL '3 minutes' WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'o19-c'`, [CO]);
    await B.poll(); await B.settle();
    B.lose((url, method) => method === 'GET' && /projectId=job-a/.test(url) && !/changedSince=/.test(url), 1);
    B.run(`_drPoSaved([], true)`);
    await wait(20); await B.settle();
    const keptAfterLoss = Boolean(B.row('o19-c'));
    await B.poll(); await B.settle();
    ok('a check whose read is lost is made again with the next minute\'s read: the row leaves then', keptAfterLoss && !B.row('o19-c'), B.rows());
  });

  await section('[20] Cost Tracking\'s sub code delete: the bid lines go from the jobs as they are when the server answers', async () => {
    let n = 0;
    for (const when of ['while the delete is out', 'while the dialog is open']) {
      const rid = 's20-' + (++n);
      await other.add(rid, { cost_code: '02-200', sub_code: 'Stone' });
      const A = page('t_l3');
      await A.load();
      A.run(`getProj('job-a').bidItems = [{ id: 'b1', cost_code: '02-200', sub_code: 'Stone', quantity: '10' }, { id: 'b2', cost_code: '02-200', sub_code: 'Gravel', quantity: '5' }];`);
      // What saveProject sends: the job as getProj holds it (the page's own sends _putProjectThenRenamedLines(id, getProj(id) || p)).
      A.run(`var __sentBids = []; saveProject = function (id) { __calls.project++; const p = getProj(id); __sentBids.push(p ? (p.bidItems || []).map(b => b.id).join(' ') : 'none'); };`);
      // A jobs reload (the minute's poll, a colleague's job save): new job objects, the rows carried over (_drCarryRows).
      const reload = () => A.run(`(function () { const held = new Map(_drJobs().map(p => [String(p.id), p]));
        projectsList = projectsList.map(p => { const { dailyRows, ...blob } = p; return JSON.parse(JSON.stringify(blob)); });
        projectsList.forEach(p => { p.dailyRows = []; });
        held.forEach((was, id) => { const p = getProj(id); if (p) p.dailyRows = was.dailyRows; }); })()`);
      const release = A.hold((url, method) => method === 'DELETE' && /subCode=Stone/.test(url));
      A.run(`deleteDailyRowsBySubCode('02-200', 'Stone')`);
      const dlg = A.document.body.kids[A.document.body.kids.length - 1];
      dlg.sel['#dsc-input'].value = 'Stone';
      (dlg.sel['#dsc-input'].handlers.input || []).forEach(f => f());
      if (when === 'while the dialog is open') reload();
      const clicked = Promise.all((dlg.sel['#dsc-confirm'].handlers.click || []).map(f => f()));
      await wait(50);
      if (when === 'while the delete is out') reload();
      release();
      await clicked;
      await A.settle();
      const sent = A.run('__sentBids'), shown = A.run("getProj('job-a').bidItems.map(b => b.id).join(' ')");
      ok(`a jobs reload ${when}: the rows are deleted`, !(await rowById(rid)) && !A.row(rid), A.rows());
      ok('  the job saved once, without the sub code\'s bid line; the job on screen without it too',
        sent.length === 1 && sent[0] === 'b2' && shown === 'b2', [sent, shown]);
    }
  });

  await section('[21] a read row that names no job leaves the row held as it is; one naming a job not held still takes it off', async () => {
    for (const id of ['f21-a', 'f21-b']) await other.add(id, { quantity: '7' });
    const A = page('t_l3');
    await A.load();
    ok('(the load read both rows)', Boolean(A.row('f21-a')) && Boolean(A.row('f21-b')), A.rows());
    // A read whose row carries no _projectId (the server always sends one; a stand-in may not).
    A.run(`_drApplyFeed([{ id: 'f21-a', project_id: 'job-a', quantity: '99' }], [], _drNextSeq(), { now: true, quiet: true })`);
    ok('a row naming no job stays on its job with its own values', Boolean(A.row('f21-a')) && Number(A.row('f21-a').quantity) === 7, A.row('f21-a'));
    // The 90-day read whole for the job, its rows naming no job: none is taken as deleted.
    A.run(`_drApplyFeed([{ id: 'f21-a' }, { id: 'f21-b' }], [], _drNextSeq(), { now: true, quiet: true, whole: ['job-a'] })`);
    ok('  a whole read of the job whose rows name no job takes none off', Boolean(A.row('f21-a')) && Boolean(A.row('f21-b')), A.rows());
    // Control: a row naming a job this page does not hold leaves (moved there).
    A.run(`_drApplyFeed([{ id: 'f21-b', _projectId: 'job-not-held', quantity: '7' }], [], _drNextSeq(), { now: true, quiet: true })`);
    ok('  (control) a row naming a job this page does not hold leaves the one it was on', !A.row('f21-b') && Boolean(A.row('f21-a')), A.rows());
  });

  await wipe();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  // The same checks on each other job page's own functions, one at a time.
  if (!process.env.FEED_PAGE) {
    const { spawnSync } = require('child_process');
    for (const f of ['paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']) {
      console.log(`\n══ ${f} ══`);
      const r = spawnSync(process.execPath, [__filename], { cwd: ROOT, env: Object.assign({}, process.env, { FEED_PAGE: path.join(ROOT, f) }), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      process.stdout.write(r.stdout || '');
      if (r.stderr) process.stdout.write(r.stderr);
      const m = /(\d+) passed, (\d+) failed\s*$/.exec(r.stdout || '');
      if (m) { passed += Number(m[1]); failed += Number(m[2]); }
      if (!m || r.status !== 0) { if (!m || !Number(m[2])) failed++; console.log(`  ✗ ${f}: the run did not finish cleanly (exit ${r.status})`); }
    }
    console.log(`\nall pages: ${passed} passed, ${failed} failed`);
  }
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error(e); try { await wipe(); await pool.end(); } catch { /* */ } process.exit(1); });
