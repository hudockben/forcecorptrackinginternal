#!/usr/bin/env node
'use strict';
/**
 * The jobs poll and this page's own job saves, run for real.
 *
 * Run: node scripts/test-job-save-races.js
 *
 * The jobs poll (_pollProjects: every minute, and at once on coming back to
 * the tab) reads every job from the server and puts what it read in place of
 * the jobs in hand. A job read before a change of this page's had landed came
 * back without the change: the card was drawn without it, and the next edit
 * to the job saved that copy whole over it — an invoice deleted was back on
 * the card, and back on the server.
 *
 * Over each division page's own code — its network calls (apiGetChecked,
 * apiBatchGetChecked, apiPut), saveProject, patchBidItem, saveProjectIndex,
 * _flushPendingProjectSaves, closeBidView, loadProjects, the jobs poll and the
 * invoice list's delete and edit — and a stub server whose saves land when
 * the test says, checked here:
 *
 *   - a job save sent by the flush (the tab hidden, the bid view closed) is
 *     waited for as the debounced save it stands in for is. Paving and Kiewit
 *     sent it uncounted, so the poll run on coming back to the tab read the
 *     job back before it had landed;
 *   - closing the bid view flushes as ordinary requests, which a whole-job
 *     save of any size fits. Paving and Kiewit sent keepalive ones, which the
 *     browser refuses over 64 KB: the save never went, and the change was
 *     gone at the next poll. Leaving the page still sends keepalive ones;
 *   - a read of the jobs that was out while this page changed a job — an
 *     invoice deleted, a bid line edited — is dropped, the jobs in hand kept,
 *     and read again on the next tick. Answered before the change's save had
 *     landed, it put the job back as it had been. Each kind of change is
 *     checked with its save landed before the answer, where only the change's
 *     own mark on the page tells the read was overtaken: a whole job's save
 *     (sent by the debounce, or by the flush as the tab is hidden), a bid
 *     line's, the job list's (a job deleted, a job added);
 *   - so is a read begun before the jobs were in: boot's and the poll's run on
 *     coming back to the tab can both be out, or a failed boot's retry and the
 *     poll's, and the first to land brings the jobs in to be edited before the
 *     other lands. The retry, dropped so, still does what follows a load. And
 *     a read that lands after a later one was taken is older than the list in
 *     hand, and is dropped though nothing was edited: taken, it put the older
 *     list back — a colleague's change gone — and the poll read no more;
 *   - a dropped read leaves the job list as last acted on, so the next tick
 *     reads again though this page's own save has since stamped the list;
 *     and the poll takes as its reload's own only the stamp the reload wrote
 *     itself — not one of a save of this page's that landed while the reload
 *     was finishing, after a colleague's change, which then went unread;
 *   - the job list found there and empty is a job list: the jobs are the
 *     blobs still stored (a deleted one is null there), not the old single
 *     list or this browser's copy saved over them — the division's last job,
 *     deleted by a colleague, came back from this page's copy — and this
 *     browser's copy is written empty too. A listing or read of the stored
 *     blobs that fails says nothing of them: the jobs in hand stay. Nor is
 *     the old list migrated over jobs a read has already brought in;
 *   - the schedules' completion is read for the jobs the poll brings in with
 *     none read (boot's read having failed, a job a colleague added);
 *   - what goes as keepalive is decided before it is sent, against all the
 *     page has out as keepalive in UTF-8 bytes, as the browser counts it: one
 *     that would not fit goes as an ordinary request — a job too big alone,
 *     past what the bid lines or daily rows flushed with it left, or beside a
 *     job save of an earlier hide still out. Nothing is sent again after it fails:
 *     to the page the browser's refusal and a connection lost once the
 *     server had stored the save look the same, and sent again, an older
 *     copy landed over a newer save — a bid line's, a colleague's.
 *
 * Every scenario ends with the next edit to the job saved, and checks what
 * the server then holds: the invoice deleted stays deleted.
 */

const fs   = require('fs');
const path = require('path');

const PAGES = [
  ['tracker.html',         'fct_project_',        'fct_projects_index',        'fct_projects'],
  ['paving.html',          'fct_paving_project_', 'fct_paving_projects_index', 'fct_paving_projects'],
  ['kiewit-pinetree.html', 'fct_kiewit_project_', 'fct_kiewit_projects_index', 'fct_kiewit_projects'],
];
const read = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
const { sliceSource } = require('./lib/fn-source');

let passed = 0, failed = 0;
function check(label, cond, detail) {
  let ok = false, why;
  try { ok = Boolean(cond()); } catch (e) { why = 'threw: ' + e.message; }
  if (ok) { passed++; console.log('  ✓ ' + label); return; }
  failed++;
  if (why === undefined && detail) { try { why = typeof detail === 'function' ? detail() : detail; } catch (e) { why = 'detail threw: ' + e.message; } }
  console.error('  ✗ ' + label + (why ? '  — ' + why : ''));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = v => JSON.parse(JSON.stringify(v));

// A function's source, from its name to its closing brace — past its
// parameter list first, where a default such as `opts = {}` holds a brace.
function extractFunction(src, name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let k = src.indexOf('(', start);
  for (let par = 0; k < src.length; k++) {
    if (src[k] === '(') par++;
    else if (src[k] === ')' && --par === 0) break;
  }
  let depth = 0;
  for (let j = src.indexOf('{', k); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
function extractConst(src, name) {
  const m = new RegExp(`const ${name}\\s*=`).exec(src);
  if (!m) throw new Error(`${name} not found`);
  const end = src.slice(m.index).search(/;[ \t]*\r?\n/);
  return src.slice(m.index, m.index + end + 1);
}

// The server: a read is answered from what it holds when the read arrives —
// at once, or, once holdReads() is called, when the test releases it. A save
// lands only when the test lands it. Reads are of four kinds: the job list
// ('index'), another single key — the old single list — ('key'), the list of
// stored job blobs ('keys': null ones, deleted jobs, left out, as the server
// does), and the jobs ('jobs').
const ALL_READS = ['index', 'key', 'keys', 'jobs'];
// Chromium refuses a keepalive request unsent — fetch rejects with a
// TypeError — once the keepalive bodies in flight, in UTF-8 bytes, would pass
// 64 KB.
const KEEPALIVE_BYTES = 65536;
const utf8 = s => Buffer.byteLength(s, 'utf8');
// Versions (G1b): a job key's version moves at every write; a read asked
// with versions=1 hands it out with the record's age, and a job save from a
// page that sends them (versions=1, a baseVersion) lands only on the version
// it names, or, naming none, only where nothing is stored (create-only):
// otherwise 409 Conflict, as api/data/[key].js answers. A page from before
// versions (Paving and Kiewit until they are ported) is written as before.
function makeServer(init, jobPrefix) {
  const store = clone(init);
  let vseq = 0;
  const ver = {}, written = {};
  const stamp = key => { ver[key] = 'v' + (++vseq); written[key] = Date.now(); return ver[key]; };
  Object.keys(store).forEach(stamp);
  const versioned = (key, u, body) => Boolean(jobPrefix) && key.startsWith(jobPrefix) && (u.searchParams.get('versions') === '1' || (body && 'baseVersion' in body));
  const conflict = () => ({ ok: false, status: 409, json: async () => ({ error: 'Conflict', detail: 'This job was changed by someone else since this page read it, so this save was not written.' }) });
  // A save from a page that sends versions, as the server answers it when it arrives.
  const miss = (key, body) => (body.baseVersion ? ver[key] !== body.baseVersion || store[key] == null : store[key] != null && body.value != null);
  const held = [];      // saves sent, not landed: { key, keepalive, bytes, land }
  const sent = [];      // every save sent: { key, keepalive }
  const refused = [];   // keepalive saves the browser refused unsent: { key, bytes }
  let holding = null;   // the kinds of read held, or none
  const waiting = [];   // reads answered, held: { what, go }
  let batchReads = 0;
  const res = body => ({ ok: true, status: 200, json: async () => clone(body) });
  const failing = new Set();   // kinds of read the server answers with a 500
  const answer = (what, body) => failing.has(what) ? { ok: false, status: 500, json: async () => ({}) }
    : holding && holding.includes(what)
    ? new Promise(r => waiting.push({ what, go: () => r(res(body)) })) : res(body);
  const keepaliveOut = () => held.filter(h => h.keepalive).reduce((s, h) => s + h.bytes, 0);
  async function fetch(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url, 'http://x');
    if (init.keepalive && init.body && keepaliveOut() + utf8(init.body) > KEEPALIVE_BYTES) {
      refused.push({ key: decodeURIComponent(u.pathname.slice('/api/data/'.length)), bytes: utf8(init.body) });
      throw new TypeError('Failed to fetch');
    }
    if (method === 'DELETE') return res({});
    if (method === 'PUT' && u.pathname.startsWith('/api/data/')) {
      const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
      const body = JSON.parse(init.body);
      const { value } = body;
      const vs = versioned(key, u, body);
      sent.push({ key, keepalive: !!init.keepalive, baseVersion: body.baseVersion || null });
      return new Promise((r, j) => {
        const h = { key, keepalive: !!init.keepalive, bytes: utf8(init.body), value,
          // Stored by the server (take), its answer not back yet.
          store: () => { if (vs && miss(key, body)) { h.missed = true; return; } store[key] = clone(value); h.version = stamp(key); h.stored = true; },
          land: () => {
            if (!h.stored && !h.missed) h.store();
            r(h.missed ? conflict() : res(vs ? { ok: true, version: h.version } : {}));
          },
          // Lost on the network, after it went: fetch rejects with a TypeError.
          fail: () => j(new TypeError('Failed to fetch')) };
        held.push(h);
      });
    }
    if (method === 'PUT' && u.pathname === '/api/bid-items') {
      const body = JSON.parse(init.body);
      const { bidItem } = body;
      const jobKey = u.searchParams.get('projectKey');
      const key = 'bid line ' + bidItem.id;
      const vs = u.searchParams.get('versions') === '1' || 'baseVersion' in body;
      sent.push({ key, keepalive: !!init.keepalive, baseVersion: body.baseVersion || null });
      return new Promise(r => held.push({ key, keepalive: !!init.keepalive, bytes: utf8(init.body), land: () => {
        if (vs && (ver[jobKey] !== body.baseVersion || store[jobKey] == null)) return r(conflict());
        const job = store[jobKey];
        const i = job.bidItems.findIndex(b => b.id === bidItem.id);
        if (i >= 0) job.bidItems[i] = clone(bidItem);
        const version = stamp(jobKey);
        r(res(vs ? { ok: true, version } : {}));
      } }));
    }
    if (method === 'PUT' && u.pathname === '/api/daily-rows') {
      const key = 'daily row ' + u.searchParams.get('id');
      sent.push({ key, keepalive: !!init.keepalive, body: JSON.parse(init.body) });
      return new Promise(r => held.push({ key, keepalive: !!init.keepalive, bytes: utf8(init.body), land: () => r(res({})) }));
    }
    if (method === 'GET' && u.pathname === '/api/data/_batch') {
      batchReads++;
      const values = {}, versions = {}, ages = {};
      u.searchParams.get('keys').split(',').forEach(k => {
        if (k in store) { values[k] = clone(store[k]); versions[k] = ver[k] || null; ages[k] = Date.now() - (written[k] || 0); }
      });
      return answer('jobs', u.searchParams.get('versions') === '1' ? { values, versions, ages, renames: {} } : { values });
    }
    if (method === 'GET' && u.pathname === '/api/data/_keys') {
      const prefix = u.searchParams.get('prefix') || '';
      return answer('keys', { ids: Object.keys(store).filter(k => k.startsWith(prefix) && store[k] != null).map(k => k.slice(prefix.length)) });
    }
    if (method === 'GET' && u.pathname.startsWith('/api/data/')) {
      const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
      const value = key in store ? clone(store[key]) : null;
      return answer(/projects_index$/.test(key) ? 'index' : 'key', u.searchParams.get('versions') === '1'
        ? { value, version: ver[key] || null, age: Date.now() - (written[key] || 0), renames: {} } : { value });
    }
    if (method === 'GET') return res({ rows: [], ids: [] });
    throw new Error('unexpected ' + method + ' ' + url);
  }
  return {
    store, sent, refused, fetch,
    batchReads: () => batchReads,
    // The saves still out, by key.
    out: () => held.map(h => h.key),
    // Land the saves whose key matches; their promises settle a turn later.
    land(re = /./) { held.filter(h => re.test(h.key)).forEach(h => { held.splice(held.indexOf(h), 1); h.land(); }); },
    // The newest save of a key still out, landed.
    landNewest(key) { const h = held.filter(x => x.key === key).pop(); if (h) { held.splice(held.indexOf(h), 1); h.land(); } return Boolean(h); },
    // The first save of a key still out, stored by the server — its answer
    // not back yet.
    take(key) { const h = held.find(x => x.key === key && 'value' in x); if (h) h.store(); return Boolean(h); },
    // A job key's version as stored now.
    version: key => ver[key] || null,
    // The first save of a key still out, lost on the network instead.
    failFirst(key) { const h = held.find(x => x.key === key && x.fail); if (h) { held.splice(held.indexOf(h), 1); h.fail(); } return Boolean(h); },
    // Reads held from now on, of every kind or of those named: each is
    // answered with what the server holds as it arrives, and the answer goes
    // when the test lets it.
    holdReads(kinds = ALL_READS) { holding = kinds; },
    // Reads of these kinds answered with a 500 from now on, or none again.
    failReads(kinds = []) { failing.clear(); kinds.forEach(k => failing.add(k)); },
    releaseWaiting() { waiting.splice(0).forEach(w => w.go()); },
    // One held answer let go: the first held of its kind, or the last.
    release(what, last = false) {
      const of = waiting.filter(w => w.what === what);
      const w = last ? of[of.length - 1] : of[0];
      if (w) { waiting.splice(waiting.indexOf(w), 1); w.go(); }
      return Boolean(w);
    },
    // Every held answer of a kind let go but the first `keep`.
    releaseAllBut(what, keep) { waiting.filter(w => w.what === what).slice(keep).forEach(w => { waiting.splice(waiting.indexOf(w), 1); w.go(); }); },
    stopHolding() { holding = null; waiting.splice(0).forEach(w => w.go()); },
    waitingFor: () => waiting.map(w => w.what),
  };
}

// One page's own code over the stub server. Timers run when the test says
// (runTimers: the 600 ms debounces have passed).
const FNS = ['apiGetChecked', 'apiGet', 'apiBatchGetChecked', 'apiBatchGet', 'apiPut', '_projBlob', 'getProj',
  'saveProject', 'saveProjectIndex', '_projSavesPending', '_flushPendingProjectSaves', 'patchBidItem', '_doBidItemPut',
  'loadProjects', '_retryLoadProjects', '_indexSig', '_pollProjects', 'closeBidView', 'addProject', 'deleteProject',
  '_keepaliveTake', '_drFlushPending', '_drPoJobOf', '_poSplits', '_poSplitById', '_poLineJob', '_poLineFromDaily',
  '_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_invOwn', '_invSync', '_invMoney', 'invDel', 'invSet', 'fmt',
  // What this browser keeps of a job, and what a daily row goes as (build 4):
  // as they were at level 3, which this page is at (perm).
  '_projCopy', '_projWithoutPrices', '_drOut'];
// Build 4's helpers, absent from the pages before it.
const BUILD4_FNS = ['_projCopy', '_projWithoutPrices', '_drOut'];
function makePage(file, server) {
  const src = read(file);
  // Turf's archived jobs (archivedProjects): read beside the job list, and
  // listed beside it in the job index.
  // A job deleted through its dialog goes by _deleteJobEverywhere, the dialog
  // laid over the screen (_jobDialogFit).
  const ARCHIVE_FNS = ['_isArchivedJob', '_archivedIdsOf', '_archivedTaken', '_deleteJobEverywhere', '_jobDialogFit'];
  // The job saves (G1b): the block between its markers, and the page's
  // hooks into it (where a job goes when it left, what is drawn again).
  // Turf's hooks file a job into its archive too; Paving and Kiewit keep none.
  const jobSaves = /\/\* ══ JOB SAVES: begin/.test(src);
  const JOB_FNS = ['_jobFileAs', '_jobRedraw', ...(file === 'tracker.html' ? ['_jobTakeRecord', 'getArchivedProj'] : [])];
  const own = file === 'tracker.html' ? [...(jobSaves ? JOB_FNS : ['_bidSaveOut']), '_putProjectThenRenamedLines', ...ARCHIVE_FNS]
    : jobSaves ? JOB_FNS : ['_projSaveOut'];
  // A page from before what goes as keepalive was counted has no
  // _keepaliveTake: run without it, its keepalive scenarios fail rather than
  // the whole run. One from before the archive has none of its helpers. One
  // from before a raised row's write named its delivery (_drPoJobOf, which
  // _drFlushPending calls) has neither. One from before build 4 has none of
  // BUILD4_FNS, and calls none.
  const absent = n => (n === '_keepaliveTake' || n === '_drPoJobOf' || ARCHIVE_FNS.includes(n) || BUILD4_FNS.includes(n)) && !new RegExp(`function ${n}\\(`).test(src);
  const code = [...FNS, ...own].map(n => (absent(n) ? '' : extractFunction(src, n))).join('\n') + '\n' + extractConst(src, 'INV_LEGACY_ID')
    + '\n' + extractConst(src, '_PROJ_RETRY_MS') + '\n' + extractConst(src, 'PO_DAILY_SOURCE')
    // deleteProject's dialog shows the job's name escaped with it.
    + '\n' + extractConst(src, '_cbEsc')
    + (jobSaves ? '\n' + extractConst(src, '_JOB_KEY') + '\n' + sliceSource(src, '/* ══ JOB SAVES: begin', '/* ══ JOB SAVES: end', file + "'s job saves block") : '');
  return new Function('fetch', `
    const API_BASE = '/api', fctToken = 't', PROJECTS_KEY = 'pk';
    let projectsList = [], _projectsLoaded = false, _lastProjIndexTs = 0, _lastIndexSig = null, _projSaveSeq = 0;
    let archivedProjects = [];
    let activeTab = 'info', bidFilters = {}, bidViewProjId = null;
    const localStorage = { m: {}, getItem(k) { return k in this.m ? this.m[k] : null; }, setItem(k, v) { this.m[k] = String(v); }, removeItem(k) { delete this.m[k]; } };
    const _saveProjTimers = {}, _biSaveTimers = {}, _biSavePending = {}, _bidRenamedLines = {};
    ${jobSaves ? '' : 'const _bidSavesOut = {};'}
    // What the job saves block draws again, and the planner it asks (stubs).
    const _pp = { open: false }, _ppWaiting = () => false, _ppReopen = () => {}, renderBidTable = () => {};
    const _bidTakeMarks = () => {}, _loggingOut = false, setInterval = () => 0;
    const performance = { now: () => Date.now() };
    // Daily rows waiting out their debounce, flushed as the tab is hidden (_drFlushPending).
    const _drSavePending = {}, _drSaveTimers = {}, _walRemove = () => {}, DIVISION = 'x';
    // The page's copy of the purchase orders: a raised cost row's write names
    // its delivery's job and codes as this copy has them (_drPoJobOf).
    let purchaseOrders = [];
    let _projSavesOut = 0;
    const timers = new Map(); let tid = 0;
    const setTimeout = fn => { timers.set(++tid, fn); return tid; }, clearTimeout = id => { timers.delete(id); };
    const _isEditing = () => false;
    // What follows a load, counted: the schedules' completion read, the
    // Project Dashboard drawn again.
    const spies = { bidCs: 0, info: 0 };
    // The schedules' completion read (Turf, Kiewit): each job read gets its set.
    const _bidCsComplete = {};
    const _loadAllBidCsCompletion = async () => { spies.bidCs++; projectsList.forEach(p => { if (p && p.id) _bidCsComplete[p.id] = new Set(); }); };
    const _homeRedrawData = () => {}, renderHomeTab = () => {}, _procRerender = () => {}, renderProjectInfoComputed = () => { spies.info++; };
    // The jobs' daily rows read after a load: held when the test says.
    const rowsHold = { on: false, waiting: [] };
    const _loadAndMigrateDailyRows = () => rowsHold.on ? new Promise(r => rowsHold.waiting.push(r)) : Promise.resolve();
    const _jobRowsInResolve = () => {}, _AUTO_REPORT = false;
    const drGetAll = async () => [], _countFilledQty = () => 0;
    const _projectsReadFailed = async () => false;
    let _projRetries = 0, _projRetryTimer = null;
    const _fctSessionOver = () => false, _homePickerFocused = () => false;
    const logout = () => {}, _showSaveError = () => {}, _unloadedSaveRefused = () => {};
    const perm = { canEdit: true }, confirm = () => true, _invRender = () => {}, _invRefresh = () => {}, _bidMatPopClose = () => {};
    // A job added; a job deleted through its dialog, the name typed in it.
    const uid = () => 'nj';
    let projSearch = '', projPage = 0;
    const renderProjectsTab = () => {}, drDeleteByProject = () => {}, DOCS_DIVISION = 'x', PROC_DIVISION = 'x';
    const el = () => {
      const on = {}, kids = {};
      return { style: {}, classList: { add() {}, remove() {}, contains: () => false }, value: '', disabled: false,
        addEventListener(t, f) { (on[t] = on[t] || []).push(f); }, fire(t) { (on[t] || []).forEach(f => f({ target: null })); },
        querySelector(s) { return kids[s] || (kids[s] = el()); }, querySelectorAll: () => [], appendChild() {}, insertBefore() {},
        setAttribute() {}, remove() {}, focus() {}, scrollIntoView() {} };
    };
    let dialog = null;
    const document = { getElementById: () => el(), querySelector: () => null, activeElement: null, visibilityState: 'visible',
      addEventListener() {}, createElement: () => (dialog = el()), body: { appendChild() {} } };
    const console = { log() {}, warn() {}, error() {} };
    // No visualViewport: the dialog's overlay is left as laid out (_jobDialogFit).
    const window = { addEventListener() {} };
    ${code}
    return {
      boot: () => loadProjects(),
      poll: () => _pollProjects(),
      // Boot's read failed (_projectsReadFailed): the retry armed.
      retry: () => _retryLoadProjects(),
      pending: () => _projSavesPending(),
      loaded: () => _projectsLoaded,
      list: () => projectsList.map(p => p.id),
      job: id => getProj(id),
      invoices: id => ((getProj(id) || {}).invoices || []).map(l => l.id),
      spies: () => ({ ...spies }),
      // This browser's copy of the job list, as kept.
      cache: () => JSON.parse(localStorage.getItem(PROJECTS_KEY) || 'null'),
      save: id => saveProject(id),
      put: (key, value, opts) => apiPut(key, value, opts),
      invDel, invSet, patchBidItem, closeBidView, addProject,
      deleteJob: (id, name) => {
        deleteProject(id);
        const typed = dialog.querySelector('#dp-input');
        typed.value = name;
        typed.fire('input');
        dialog.querySelector('#dp-confirm').fire('click');
      },
      flush: opts => _flushPendingProjectSaves(opts),
      // Daily rows edited, waiting out their debounce; flushed as the tab is hidden.
      rowsEdited: rows => rows.forEach(r => { _drSavePending[r.id] = r; }),
      flushRows: () => _drFlushPending(),
      orders: list => { purchaseOrders = list; },
      keepaliveOut: () => (typeof _keepaliveTake === 'function' ? _keepaliveTake.out || 0 : 0),
      holdRows: on => { rowsHold.on = on; if (!on) rowsHold.waiting.splice(0).forEach(r => r()); },
      rowsHeld: () => rowsHold.waiting.length,
      runTimers: () => { const due = [...timers.values()]; timers.clear(); due.forEach(f => f()); },
      // The note for the sign-in page (logout() writes it), and what else
      // the page names in it (the list block's keys signed out, G2's hook).
      signoutNote: () => { _jobSignoutNote(); return JSON.parse(localStorage.getItem('fct_signout_note') || 'null'); },
      namesSignedOut: fn => { if (typeof _jobSignedOutNamers === 'undefined') return false; _jobSignedOutNamers.push(fn); return true; },
    };`)(server.fetch);
}

// A turn of the event loop: the promises the page is waiting on move on.
const turn = () => new Promise(r => setImmediate(r));
const turns = async (n = 6) => { for (let i = 0; i < n; i++) await turn(); };

// Woodland Hills: two invoices and a bid line; a second job beside it.
const job = () => ({
  id: 'wh', 'project-name': 'Woodland Hills', invoiced: '5000',
  invoices: [{ id: 'i1', date: '2025-12-15', amount: '2000', number: '1001', note: '' },
             { id: 'i2', date: '2026-03-31', amount: '3000', number: '1002', note: '' }],
  bidItems: [{ id: 'b1', cost_code: 'Base', qty: '10', unit_cost: '5' }],
});
const other = () => ({ id: 'lg', 'project-name': 'Lincoln Green', invoiced: '' });
// Woodland Hills with 300 bid lines: saved whole, over the browser's 64 KB
// keepalive allowance (the pages' own note puts 200 lines at about 80 KB).
const bigJob = () => ({ ...job(), bidItems: Array.from({ length: 300 }, (_, i) => ({ id: 'b' + (i + 1), cost_code: 'Base',
  sub_code: 'Sod ' + (i + 1), description: 'Sod, big roll, installed and rolled, north fields, station ' + (i + 1), unit: 'SY',
  qty: '10', unit_cost: '5', start_date: '2026-04-01', target_date: '2026-05-15', change_orders: [] })) });
// The old single list, from before each job had a blob of its own: a 2024
// copy of Woodland Hills.
const oldList = () => [{ ...job(), 'project-name': 'Woodland Hills (2024 copy)', invoiced: '900',
  invoices: [{ id: 'i0', date: '2024-10-01', amount: '900', number: '0901', note: '' }] }];

// A page over a server holding `store` (Woodland Hills and Lincoln Green, by
// default), not yet booted.
function fresh(file, prefix, indexKey, store) {
  const server = makeServer(store || { [indexKey]: { ids: ['wh', 'lg'], _ts: 1000 }, [prefix + 'wh']: job(), [prefix + 'lg']: other() }, prefix);
  const page = makePage(file, server);
  return { server, page, onServer: () => ((server.store[prefix + 'wh'] || {}).invoices || []).map(l => l.id),
           invoicedOnServer: () => (server.store[prefix + 'wh'] || {}).invoiced };
}
async function start(file, prefix, indexKey, opts = {}) {
  const t = fresh(file, prefix, indexKey, opts.job && { [indexKey]: { ids: ['wh', 'lg'], _ts: 1000 }, [prefix + 'wh']: opts.job(), [prefix + 'lg']: other() });
  await t.page.boot();
  await t.page.poll();   // the first tick: the index as boot read it
  return t;
}
// Turns of the event loop until `n` answers of a kind are held.
async function heldUntil(server, what, n = 1) {
  const count = () => server.waitingFor().filter(w => w === what).length;
  for (let i = 0; i < 40 && count() < n; i++) await turn();
  return count() >= n;
}
// A poll started with the server's reads held, let through to where its read
// of the jobs is out: the jobs as the server holds them now are its answer.
async function pollUntilJobsRead(t) {
  t.server.holdReads();
  const polling = t.page.poll();
  for (let i = 0; i < 20 && !t.server.waitingFor().includes('jobs'); i++) {
    await turns();
    if (!t.server.waitingFor().includes('jobs')) t.server.releaseWaiting();
  }
  // In a box: awaited as it stands, it would wait for the read it holds.
  return { polling };
}
// The next edit to the job, saved: a note on the invoice left.
async function nextEdit(t) {
  t.page.invSet('wh', 'i2', 'note', 'retention');
  t.page.runTimers();
  await turns();
  t.server.land();
  await turns();
}

(async () => {
  for (const [file, prefix, indexKey, legacyKey] of PAGES) {
    console.log(`\n══════════ ${file} ══════════`);
    // A page with the job saves block (G1b) sends one request per job: a
    // bid line waiting beside a whole save goes inside it (spec T20).
    const perJob = /\/\* ══ JOB SAVES: begin/.test(read(file));

    // ── The tab hidden within the debounce: the flush's save is waited for.
    {
      const t = await start(file, prefix, indexKey);
      t.page.invDel('wh', 'i1');
      t.page.flush();                         // visibilitychange → hidden
      await turns();
      check('a job save sent by the flush as the tab is hidden goes as keepalive',
        () => t.server.sent.some(s => s.key === prefix + 'wh' && s.keepalive), () => JSON.stringify(t.server.sent));
      check('  and is waited for, as the debounced save it stands in for is (_projSavesPending)',
        () => t.page.pending() === true, () => `pending: ${t.page.pending()}, out: ${JSON.stringify(t.server.out())}`);
      t.server.land(/projects_index$/);       // the small index save lands first
      await turns();
      const before = t.server.batchReads();
      await t.page.poll();                    // back on the tab: the poll runs at once
      check('  the poll on coming back leaves the jobs alone while it is out',
        () => t.server.batchReads() === before && same(t.page.invoices('wh'), ['i2']),
        () => `reads: ${t.server.batchReads() - before}, invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}`);
      t.server.land();
      await turns();
      await t.page.poll();
      check('  once it has landed, the next tick reads the jobs, the invoice still deleted',
        () => t.server.batchReads() === before + 1 && same(t.page.invoices('wh'), ['i2']),
        () => `reads: ${t.server.batchReads() - before}, invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}`);
      await nextEdit(t);
      check('  and the next edit saved leaves it deleted on the server',
        () => same(t.onServer(), ['i2']) && t.invoicedOnServer() === '3000',
        () => `server: ${JSON.stringify(t.onServer())}, invoiced ${t.invoicedOnServer()}`);
    }

    // ── Closing the bid view: ordinary requests; leaving the page: keepalive.
    {
      const t = await start(file, prefix, indexKey);
      t.page.job('wh').bidItems.push({ id: 'b2', cost_code: 'Base', qty: '4', unit_cost: '9' });
      t.page.invDel('wh', 'i1');              // a whole-job save waiting out its debounce
      t.page.job('wh').bidItems[0].qty = '12';
      t.page.patchBidItem('wh', 'b1');        // and a bid line's
      t.page.closeBidView();
      await turns();
      const keys = t.server.sent.map(s => s.key + (s.keepalive ? ' (keepalive)' : ''));
      check(perJob ? 'closing the bid view sends the job (its bid line inside it: one request per job) and the job list as ordinary requests — a whole-job save of any size fits'
          : 'closing the bid view sends the job, its bid line and the job list as ordinary requests — a whole-job save of any size fits',
        () => same(keys.slice().sort(), (perJob ? [indexKey, prefix + 'wh'] : [indexKey, 'bid line b1', prefix + 'wh']).sort()), () => JSON.stringify(keys));
      check('  each counted until it lands', () => t.page.pending() === true);
      t.server.land();
      await turns();
      check('  and once landed, none is left out', () => t.page.pending() === false && same(t.onServer(), ['i2'])
        && t.server.store[prefix + 'wh'].bidItems.length === 2);
    }
    for (const [how, arg] of [['the tab hidden', undefined], ['the page closing', { type: 'beforeunload' }]]) {
      const t = await start(file, prefix, indexKey);
      t.page.invDel('wh', 'i1');
      t.page.job('wh').bidItems[0].qty = '12';
      t.page.patchBidItem('wh', 'b1');
      t.page.flush(arg);
      await turns();
      check(`${how}: the flush still sends keepalive requests` + (perJob ? ', one per job' : ''),
        () => t.server.sent.length === (perJob ? 2 : 3) && t.server.sent.every(s => s.keepalive), () => JSON.stringify(t.server.sent));
    }

    // ── A read that a change of the page's own overtook is dropped.
    for (const [what, edit, sentBefore] of [
      ['an invoice deleted, its save landed before the read was answered', t => t.page.invDel('wh', 'i1'), true],
      ['an invoice deleted, its save still in its debounce when the read was answered', t => t.page.invDel('wh', 'i1'), false],
    ]) {
      const t = await start(file, prefix, indexKey);
      // A colleague's save moves the job list; the next tick reads the jobs.
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      t.server.store[prefix + 'lg']['project-name'] = 'Lincoln Green (renamed)';
      const { polling } = await pollUntilJobsRead(t);
      check(`[${what}] the poll is reading the jobs`, () => same(t.server.waitingFor(), ['jobs']), () => JSON.stringify(t.server.waitingFor()));
      edit(t);                                 // the read is answered with the job as it was
      if (sentBefore) { t.page.runTimers(); await turns(); t.server.land(); await turns(); }
      t.server.stopHolding();
      await polling;
      check('  the read is dropped: the job in hand keeps the change, nothing of the read is taken',
        () => same(t.page.invoices('wh'), ['i2']) && t.page.job('lg')['project-name'] === 'Lincoln Green',
        () => `invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}, other job: ${t.page.job('lg')['project-name']}`);
      await nextEdit(t);                       // before the next tick: the card still open
      check('  the next edit, saved before the next tick, leaves the invoice deleted on the server',
        () => same(t.onServer(), ['i2']) && t.invoicedOnServer() === '3000',
        () => `server: ${JSON.stringify(t.onServer())}, invoiced ${t.invoicedOnServer()}`);
      const reads = t.server.batchReads();
      await t.page.poll();
      check('  the next tick reads the jobs again, and takes the colleague\'s change and this page\'s',
        () => t.server.batchReads() === reads + 1 && same(t.page.invoices('wh'), ['i2'])
          && t.page.job('lg')['project-name'] === 'Lincoln Green (renamed)',
        () => `reads: ${t.server.batchReads() - reads}, invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}, other job: ${t.page.job('lg')['project-name']}`);
      await t.page.poll();
      check('  once', () => t.server.batchReads() === reads + 1);
    }
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      const { polling } = await pollUntilJobsRead(t);
      t.page.job('wh').bidItems[0].qty = '12';  // a bid line edited while the jobs are read
      t.page.patchBidItem('wh', 'b1');
      t.server.stopHolding();
      await polling;
      check('a bid line edited while the jobs are read: the read is dropped, the edit kept in hand',
        () => t.page.job('wh').bidItems[0].qty === '12', () => `qty in hand: ${t.page.job('wh').bidItems[0].qty}`);
      t.page.runTimers(); await turns(); t.server.land(); await turns();
      await t.page.poll();
      check('  and once its save has landed, the next tick reads it back as edited',
        () => t.page.job('wh').bidItems[0].qty === '12' && t.server.store[prefix + 'wh'].bidItems[0].qty === '12');
    }
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      t.server.store[prefix + 'lg']['project-name'] = 'Lincoln Green (renamed)';
      const reads = t.server.batchReads();
      await t.page.poll();
      check('a read nothing overtook is taken as before',
        () => t.server.batchReads() === reads + 1 && t.page.job('lg')['project-name'] === 'Lincoln Green (renamed)');
    }

    // ── Each kind of change, its save landed before the read was answered:
    //    nothing of the page's is still out then, and only the change's own
    //    mark on the page (_projSaveSeq) tells the read was overtaken.
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      const { polling } = await pollUntilJobsRead(t);
      t.page.job('wh').bidItems[0].qty = '12';  // a bid line edited while the jobs are read
      t.page.patchBidItem('wh', 'b1');
      t.page.runTimers(); await turns();        // its 600 ms past: sent,
      t.server.land(); await turns();           // and landed before the answer
      check('[a bid line edited while the jobs are read, its save landed before the answer] nothing of the page\'s is still out',
        () => t.page.pending() === false);
      t.server.stopHolding();
      await polling;
      check('  the read is dropped: the edit kept in hand', () => t.page.job('wh').bidItems[0].qty === '12',
        () => `qty in hand: ${t.page.job('wh').bidItems[0].qty}`);
      await nextEdit(t);
      check('  and the next whole-job save keeps it on the server', () => t.server.store[prefix + 'wh'].bidItems[0].qty === '12',
        () => `server qty: ${t.server.store[prefix + 'wh'].bidItems[0].qty}`);
    }
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      const { polling } = await pollUntilJobsRead(t);
      t.page.invDel('wh', 'i1');
      t.page.flush();                           // the tab hidden within the debounce: sent at once, the job list beside it
      await turns();
      t.server.land(); await turns();
      check('[an invoice deleted while the jobs are read, sent by the flush as the tab is hidden, landed before the answer] nothing still out',
        () => t.page.pending() === false);
      t.server.stopHolding();
      await polling;
      check('  the read is dropped: the invoice stays deleted in hand', () => same(t.page.invoices('wh'), ['i2']),
        () => `invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}`);
      await nextEdit(t);
      check('  and on the server after the next edit', () => same(t.onServer(), ['i2']) && t.invoicedOnServer() === '3000',
        () => `server: ${JSON.stringify(t.onServer())}, invoiced ${t.invoicedOnServer()}`);
    }
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      const { polling } = await pollUntilJobsRead(t);
      t.page.deleteJob('lg', 'Lincoln Green');  // its dialog, the name typed, Delete
      await turns();
      t.server.land(); await turns();
      t.server.stopHolding();
      await polling;
      check('[a job deleted while the jobs are read, its saves landed before the answer] the read is dropped: the job stays deleted in hand',
        () => same(t.page.list(), ['wh']), () => `jobs in hand: ${JSON.stringify(t.page.list())}`);
      await nextEdit(t);
      check('  and the next save leaves it off the job list on the server, its blob deleted',
        () => same(t.server.store[indexKey].ids, ['wh']) && t.server.store[prefix + 'lg'] === null,
        () => `job list: ${JSON.stringify(t.server.store[indexKey])}, blob: ${JSON.stringify(t.server.store[prefix + 'lg'])}`);
    }
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      const { polling } = await pollUntilJobsRead(t);
      t.page.addProject();                      // its blob and the job list saved at once
      await turns();
      t.server.land(); await turns();
      const added = t.page.job('nj'), sentBefore = t.server.sent.length;
      t.server.stopHolding();
      await polling;
      // Taken, the read's list has no new job, and the recovery pass that
      // lists the stored blobs puts it back and saves it and the list again:
      // what tells the read was dropped is the job in hand still the one
      // added, and nothing saved again.
      check('[a job added while the jobs are read, its saves landed before the answer] the read is dropped: the job added stays in hand, nothing saved again',
        () => t.page.job('nj') === added && t.server.sent.length === sentBefore && same(t.page.list(), ['wh', 'lg', 'nj']),
        () => `jobs in hand: ${JSON.stringify(t.page.list())}, the one added: ${t.page.job('nj') === added}, saved again: ${JSON.stringify(t.server.sent.slice(sentBefore).map(x => x.key))}`);
      await nextEdit(t);
      check('  and the next save keeps it on the job list on the server', () => same(t.server.store[indexKey].ids, ['wh', 'lg', 'nj']),
        () => JSON.stringify(t.server.store[indexKey]));
    }

    // ── A read dropped, its save landed — the job list's with it — and
    //    nothing edited before the next tick. The job list on the server now
    //    carries this page's own stamp; a colleague's change is still to read.
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      t.server.store[prefix + 'lg']['project-name'] = 'Lincoln Green (renamed)';
      const { polling } = await pollUntilJobsRead(t);
      t.page.invDel('wh', 'i1');
      t.page.runTimers(); await turns(); t.server.land(); await turns();
      t.server.stopHolding();
      await polling;
      check('[a read dropped, nothing edited before the next tick] it took nothing in',
        () => same(t.page.invoices('wh'), ['i2']) && t.page.job('lg')['project-name'] === 'Lincoln Green');
      const reads = t.server.batchReads();
      await t.page.poll();
      check('  the next tick reads the jobs again — though the job list now carries this page\'s own stamp — and takes the colleague\'s change in',
        () => t.server.batchReads() === reads + 1 && t.page.job('lg')['project-name'] === 'Lincoln Green (renamed)' && same(t.page.invoices('wh'), ['i2']),
        () => `reads: ${t.server.batchReads() - reads}, other job: ${t.page.job('lg')['project-name']}`);
      t.page.save('lg'); t.page.runTimers(); await turns(); t.server.land(); await turns();
      check('  so this page\'s next save of that job keeps the colleague\'s change on the server',
        () => t.server.store[prefix + 'lg']['project-name'] === 'Lincoln Green (renamed)', () => t.server.store[prefix + 'lg']['project-name']);
    }

    // ── Two reads begun before the jobs were in: boot's, and the poll's run on
    //    coming back to the tab. The first to land brings the jobs in, an
    //    invoice is deleted, and the other — answered before — lands after.
    for (const [which, pollFirst] of [['the poll\'s lands first, boot\'s after', true], ['boot\'s lands first, the poll\'s after', false]]) {
      const t = fresh(file, prefix, indexKey);
      t.server.holdReads(['jobs']);
      const booting = t.page.boot();
      await heldUntil(t.server, 'jobs', 1);
      const polling = t.page.poll();            // back on the tab while boot's read is out
      const both = await heldUntil(t.server, 'jobs', 2);
      check(`[two first reads, ${which}] boot's read of the jobs and the poll's are both out`, () => both, () => JSON.stringify(t.server.waitingFor()));
      t.server.release('jobs', pollFirst);       // boot's was held first
      await (pollFirst ? polling : booting);
      check('  the first to land brings the jobs in', () => t.page.loaded() && same(t.page.invoices('wh'), ['i1', 'i2']),
        () => `loaded: ${t.page.loaded()}, invoices: ${JSON.stringify(t.page.invoices('wh'))}`);
      t.page.invDel('wh', 'i1');
      t.server.release('jobs');
      await (pollFirst ? booting : polling);
      check('  the other, answered before the delete, is dropped: the invoice stays deleted in hand', () => same(t.page.invoices('wh'), ['i2']),
        () => `invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}`);
      t.server.stopHolding();
      await nextEdit(t);
      check('  and on the server after the next edit', () => same(t.onServer(), ['i2']) && t.invoicedOnServer() === '3000',
        () => `server: ${JSON.stringify(t.onServer())}, invoiced ${t.invoicedOnServer()}`);
    }
    {
      // Boot's read failed: the retry's read and the poll's are both out.
      const t = fresh(file, prefix, indexKey);
      t.server.holdReads(['jobs']);
      t.page.retry();
      t.page.runTimers();                       // the retry's time comes
      await heldUntil(t.server, 'jobs', 1);
      const polling = t.page.poll();
      await heldUntil(t.server, 'jobs', 2);
      t.server.release('jobs', true);            // the poll's lands first
      await polling;
      t.page.invDel('wh', 'i1');
      const before = t.page.spies();
      t.server.release('jobs');                  // the retry's, answered before the delete
      await turns(12);
      check('[a failed boot\'s retry and the poll\'s read both out, the poll\'s landed first] the retry\'s, landed after a delete, is dropped',
        () => same(t.page.invoices('wh'), ['i2']), () => `invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}`);
      const after = t.page.spies();
      const readsSchedules = extractFunction(read(file), '_retryLoadProjects').includes('_loadAllBidCsCompletion');
      check(`  and still does what follows a load, for the jobs the poll brought in: the Project Dashboard drawn${readsSchedules ? ', the schedules\' completion read' : ''}`,
        () => after.info === before.info + 1 && after.bidCs === before.bidCs + (readsSchedules ? 1 : 0), () => JSON.stringify([before, after]));
      t.server.stopHolding();
      await nextEdit(t);
      check('  the invoice still deleted on the server after the next edit', () => same(t.onServer(), ['i2']),
        () => `server: ${JSON.stringify(t.onServer())}`);
    }

    // ── The job list there and empty.
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[legacyKey] = oldList();
      t.server.store[indexKey] = { ids: [], _ts: 5000 };   // written empty by some fault
      const sentBefore = t.server.sent.length;
      await t.page.poll();
      await turns();
      const putJobs = t.server.sent.slice(sentBefore).filter(s => s.key.startsWith(prefix)).map(s => s.key);
      check('[the job list found empty, every job\'s blob still stored, the old single list too] the jobs in hand are the blobs stored',
        () => same(t.page.list().slice().sort(), ['lg', 'wh']) && same(t.page.invoices('wh'), ['i1', 'i2'])
          && t.page.job('wh')['project-name'] === 'Woodland Hills',
        () => `jobs: ${JSON.stringify(t.page.list())}, invoices: ${JSON.stringify(t.page.invoices('wh'))}`);
      check('  none is saved over: not the old list\'s copy, nor this browser\'s', () => putJobs.length === 0, () => JSON.stringify(putJobs));
      t.server.land(); await turns();
      check('  and the job list is written again with them', () => same(t.server.store[indexKey].ids.slice().sort(), ['lg', 'wh'])
        && same(t.onServer(), ['i1', 'i2']), () => `job list: ${JSON.stringify(t.server.store[indexKey])}, server: ${JSON.stringify(t.onServer())}`);
    }
    {
      const t = fresh(file, prefix, indexKey, { [indexKey]: { ids: ['wh'], _ts: 1000 }, [prefix + 'wh']: job() });
      await t.page.boot();
      await t.page.poll();
      t.server.store[indexKey] = { ids: [], _ts: 3000 };   // a colleague deletes the division's last job
      t.server.store[prefix + 'wh'] = null;
      const sentBefore = t.server.sent.length;
      await t.page.poll();
      await turns();
      check('[the division\'s last job deleted by a colleague] the page holds no job', () => same(t.page.list(), []),
        () => `jobs in hand: ${JSON.stringify(t.page.list())}`);
      check('  and saves nothing back: the job stays deleted on the server',
        () => t.server.sent.length === sentBefore && t.server.store[prefix + 'wh'] === null && same(t.server.store[indexKey].ids, []),
        () => `sent: ${JSON.stringify(t.server.sent.slice(sentBefore))}`);
      check('  and this browser\'s copy holds no job either: kept, it drew the deleted job at every open, as current with the server out of reach',
        () => same(t.page.cache(), []), () => `copy: ${JSON.stringify((t.page.cache() || []).map(p => p.id))}`);
    }
    {
      // The job list found empty, the stored blobs listed, and the read of
      // them failing: it says nothing of the jobs, not that there are none.
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: [], _ts: 5000 };
      t.server.failReads(['jobs']);
      await t.page.poll();
      await turns();
      check('[the job list found empty, the read of the blobs it lists failing] the jobs in hand stay, and this browser\'s copy',
        () => same(t.page.list(), ['wh', 'lg']) && same((t.page.cache() || []).map(p => p.id), ['wh', 'lg']),
        () => `jobs: ${JSON.stringify(t.page.list())}, copy: ${JSON.stringify((t.page.cache() || []).map(p => p.id))}`);
      t.server.failReads([]);
      await t.page.poll();
      await turns();
      check('  and once a read works, the blobs are read in', () => same(t.page.list().slice().sort(), ['lg', 'wh']) && t.server.batchReads() > 0,
        () => `jobs: ${JSON.stringify(t.page.list())}`);
    }
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: [], _ts: 5000 };
      const { polling } = await pollUntilJobsRead(t);       // the blobs still stored, read
      t.page.invDel('wh', 'i1');
      t.page.runTimers(); await turns(); t.server.land(); await turns();
      t.server.stopHolding();
      await polling;
      check('[the job list found empty: the blobs stored read while an invoice is deleted, saved before the answer] the read is dropped',
        () => same(t.page.invoices('wh'), ['i2']), () => `invoices in hand: ${JSON.stringify(t.page.invoices('wh'))}`);
      await nextEdit(t);
      check('  and the invoice is still deleted on the server after the next edit', () => same(t.onServer(), ['i2']),
        () => `server: ${JSON.stringify(t.onServer())}`);
    }
    {
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: [], _ts: 5000 };   // a colleague deletes every job
      t.server.store[prefix + 'wh'] = null;
      t.server.store[prefix + 'lg'] = null;
      t.server.holdReads(['keys']);
      const polling = t.page.poll();
      const listing = await heldUntil(t.server, 'keys', 1);
      t.page.invDel('wh', 'i1');                // an edit of this page's while the stored blobs are listed
      t.server.release('keys');
      await polling;
      check('[the job list found empty, no job stored: read while a job is edited] the read is dropped, the jobs in hand kept for the next tick',
        () => listing && same(t.page.list(), ['wh', 'lg']) && same(t.page.invoices('wh'), ['i2']),
        () => `listing: ${listing}, jobs in hand: ${JSON.stringify(t.page.list())}`);
      t.server.stopHolding();
    }
    {
      // No job list yet as boot reads: the jobs are in the old single list.
      const t = fresh(file, prefix, indexKey, { [legacyKey]: oldList() });
      t.server.holdReads(['key']);
      const booting = t.page.boot();
      const reading = await heldUntil(t.server, 'key', 1);
      // Meanwhile another page has moved them to a blob each and listed them,
      // and they have been worked on since.
      Object.assign(t.server.store, { [indexKey]: { ids: ['wh', 'lg'], _ts: 1500 }, [prefix + 'wh']: job(), [prefix + 'lg']: other() });
      const polling = t.page.poll();            // back on the tab: the jobs read from the job list
      let polled = false;
      polling.then(() => { polled = true; });
      for (let i = 0; i < 40 && !polled; i++) { await turn(); t.server.releaseAllBut('key', 1); }
      check('[boot\'s read of the old single list out, the poll\'s of the jobs landed first] the jobs come in from the job list',
        () => reading && polled && same(t.page.list(), ['wh', 'lg']) && same(t.page.invoices('wh'), ['i1', 'i2']),
        () => `polled: ${polled}, jobs: ${JSON.stringify(t.page.list())}`);
      const sentBefore = t.server.sent.length;
      t.server.release('key');                   // boot's read of the old list lands
      await booting;
      const saves = t.server.sent.slice(sentBefore).map(s => s.key);
      check('  then boot\'s, landed, is not migrated over them: the jobs in hand stay, nothing saved',
        () => t.page.job('wh')['project-name'] === 'Woodland Hills' && same(t.page.invoices('wh'), ['i1', 'i2']) && saves.length === 0,
        () => `in hand: ${t.page.job('wh')['project-name']} ${JSON.stringify(t.page.invoices('wh'))}, saves: ${JSON.stringify(saves)}`);
      t.server.stopHolding();
    }

    {
      // The jobs in hand, and the job list gone from the server between the
      // poll's read of it and its reload's (a fault): the reload, finding no
      // list, would migrate the old single list or this browser's copy. Not
      // over jobs a read has already brought in.
      const t = await start(file, prefix, indexKey);
      t.server.store[legacyKey] = oldList();
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };   // a change: the poll reloads
      t.server.holdReads(['index']);
      const polling = t.page.poll();
      const seen = await heldUntil(t.server, 'index', 1);           // the poll's read of the list, as it was,
      t.server.release('index');
      delete t.server.store[indexKey];                              // answered — and the list gone before
      const reloading = await heldUntil(t.server, 'index', 1);      // the reload reads it
      t.server.release('index');
      const sentBefore = t.server.sent.length;
      t.server.stopHolding();
      await polling;
      await turns();
      const saves = t.server.sent.slice(sentBefore).map(x => x.key);
      check('[the job list gone between the poll\'s read of it and its reload\'s, the old single list stored] nothing is migrated over the jobs in hand',
        () => seen && reloading && t.page.job('wh')['project-name'] === 'Woodland Hills' && same(t.page.invoices('wh'), ['i1', 'i2']) && !saves.length,
        () => `in hand: ${t.page.job('wh')['project-name']}, saves: ${JSON.stringify(saves)}`);
    }

    // ── What goes as keepalive is counted against everything the page has
    //    out as keepalive, in UTF-8 bytes, as the browser counts it.
    {
      // Hidden twice: the first flush's job save still out (a slow answer)
      // when the second flush sends the job again. Each fits alone; together
      // they do not, and the browser refused the second, unsent — lost.
      const lines = n => Array.from({ length: n }, (_, i) => ({ id: 'b' + (i + 1), cost_code: 'Base', sub_code: 'Sod ' + (i + 1),
        description: 'Sod, big roll, installed and rolled, north fields, station ' + (i + 1), unit: 'SY', qty: '10', unit_cost: '5',
        start_date: '2026-04-01', target_date: '2026-05-15', change_orders: [] }));
      const t = await start(file, prefix, indexKey, { job: () => ({ ...job(), bidItems: lines(170) }) });
      const bytes = Buffer.byteLength(JSON.stringify({ value: t.page.job('wh') }));
      t.page.invDel('wh', 'i1');
      t.page.flush();                           // hidden: the job sent as keepalive, its answer slow
      await turns();
      t.page.invSet('wh', 'i2', 'note', 'retention');   // back, and an edit, and hidden again
      t.page.flush();
      await turns();
      const jobSaves = t.server.sent.filter(x => x.key === prefix + 'wh');
      if (perJob) {
        // One request per job: the second waits for the first's answer, and
        // goes once it is back, on its version.
        check(`[hidden twice, the first flush's ${bytes}-byte job save still out] the second waits for its answer (one request per job), nothing refused`,
          () => !t.server.refused.length && jobSaves.length === 1 && jobSaves[0].keepalive,
          () => `refused: ${JSON.stringify(t.server.refused)}, job saves: ${JSON.stringify(jobSaves)}`);
        const first = t.server.version(prefix + 'wh');
        t.server.land(); await turns();
        const again = t.server.sent.filter(x => x.key === prefix + 'wh');
        check('  then goes, on the version the first landed as', () => again.length === 2 && again[1].baseVersion !== first
          && again[1].baseVersion === t.server.version(prefix + 'wh'), () => JSON.stringify({ first, again, now: t.server.version(prefix + 'wh') }));
      } else check(`[hidden twice, the first flush's ${bytes}-byte job save still out] the second goes as an ordinary request, not refused`,
        () => !t.server.refused.length && jobSaves.length === 2 && jobSaves[0].keepalive && !jobSaves[1].keepalive,
        () => `refused: ${JSON.stringify(t.server.refused)}, job saves: ${JSON.stringify(jobSaves)}`);
      t.server.land(); await turns();
      check('  both land: the note is on the server', () => ((t.server.store[prefix + 'wh'].invoices || []).find(l => l.id === 'i2') || {}).note === 'retention',
        () => JSON.stringify(t.server.store[prefix + 'wh'].invoices));
      check('  and once answered, nothing is counted out', () => t.page.keepaliveOut() === 0, () => String(t.page.keepaliveOut()));
    }
    {
      // A job whose text is mostly not ASCII (each '—' three bytes): its
      // length in characters fits, its bytes do not.
      const t = await start(file, prefix, indexKey, { job: () => ({ ...job(), notes: '—'.repeat(23000) }) });
      const body = JSON.stringify({ value: t.page.job('wh') });
      check(`[a job of ${body.length} characters, ${Buffer.byteLength(body)} bytes] (more bytes than the browser carries)`,
        () => body.length < 60000 && Buffer.byteLength(body) > KEEPALIVE_BYTES);
      t.page.invDel('wh', 'i1');
      t.page.flush();
      await turns();
      check('  flushed as the tab is hidden, it goes as an ordinary request, not refused',
        () => !t.server.refused.length && t.server.sent.some(x => x.key === prefix + 'wh' && !x.keepalive),
        () => `refused: ${JSON.stringify(t.server.refused)}`);
      t.server.land(); await turns();
      check('  and lands', () => same(t.onServer(), ['i2']));
    }
    {
      // Daily rows flushed just before the jobs on the same hide take their
      // share: what they leave is what the job's save can use.
      const lines = n => Array.from({ length: n }, (_, i) => ({ id: 'b' + (i + 1), cost_code: 'Base', sub_code: 'Sod ' + (i + 1),
        description: 'Sod, big roll, installed and rolled, north fields, station ' + (i + 1), unit: 'SY', qty: '10', unit_cost: '5',
        start_date: '2026-04-01', target_date: '2026-05-15', change_orders: [] }));
      const t = await start(file, prefix, indexKey, { job: () => ({ ...job(), bidItems: lines(170) }) });
      const rows = Array.from({ length: 12 }, (_, i) => ({ id: 'r' + i, _projectId: 'wh', date: '2026-03-0' + (1 + (i % 9)), notes: 'x'.repeat(2000) }));
      t.page.rowsEdited(rows);
      t.page.invDel('wh', 'i1');
      t.page.flushRows();                       // the tab hidden: the daily rows' flush, then the jobs'
      t.page.flush();
      await turns();
      const rowSaves = t.server.sent.filter(x => /^daily row/.test(x.key));
      check('[daily rows flushed with the job on the same hide] they go as keepalive, the job — past what they left — as an ordinary request; nothing refused',
        () => !t.server.refused.length && rowSaves.length === 12 && rowSaves.every(x => x.keepalive)
          && t.server.sent.some(x => x.key === prefix + 'wh' && !x.keepalive),
        () => `refused: ${JSON.stringify(t.server.refused)}, sent: ${JSON.stringify(t.server.sent.map(x => x.key + (x.keepalive ? ' (keepalive)' : '')).slice(-4))}`);
      t.server.land(); await turns();
      check('  and the job lands', () => same(t.onServer(), ['i2']));
    }
    {
      // A cost row an order raised, flushed as the tab is hidden: it goes with
      // its delivery's job and codes as this page's copy of the order has them
      // (poJob), as _drPutNow sends it — so a copy that missed a re-code of
      // the delivery (moved from Drainage to Stone Base elsewhere) does not
      // write the old codes back (api/daily-rows.js keeps the row's own). A
      // Daily Tracking delivery's row (its codes its own) and a row no order
      // raised go without it.
      const t = await start(file, prefix, indexKey, { job });
      t.page.orders([{ id: 'po7', po_number: 'PO-0700', project_id: 'wh', cost_code: '02-200', sub_code: '10',
        splits: [{ id: 'sp7', project_id: 'wh', cost_code: '03-100', sub_code: '' }],
        lines: [{ id: 'l7', po_row_id: 'r7', split: 'sp7', qty: '10' }, { id: 'l8', po_row_id: 'r8', source: 'daily', qty: '5' }] }]);
      t.page.rowsEdited([{ id: 'r7', _projectId: 'wh', date: '2026-12-08', quantity: 8, cost_code: '03-100', sub_code: '' },
        { id: 'r8', _projectId: 'wh', date: '2026-12-08', quantity: 5, cost_code: '02-200', sub_code: '10' },
        { id: 'r9', _projectId: 'wh', date: '2026-12-08', quantity: 2 }]);
      t.page.flushRows();
      await turns();
      const bodyOf = id => (t.server.sent.find(x => x.key === 'daily row ' + id) || {}).body || null;
      check('[a raised cost row flushed as the tab is hidden] its write names the delivery and its codes as this copy of the order has them (poJob)',
        () => same(bodyOf('r7') && bodyOf('r7').poJob, { orderId: 'po7', lineId: 'l7', project_id: 'wh', cost_code: '03-100', sub_code: '' }),
        () => JSON.stringify(bodyOf('r7')));
      check('  a Daily Tracking delivery\'s row, and a row no order raised, go without it',
        () => bodyOf('r8') && bodyOf('r9') && !('poJob' in bodyOf('r8')) && !('poJob' in bodyOf('r9')),
        () => JSON.stringify([bodyOf('r8'), bodyOf('r9')]));
      t.server.land(); await turns();
    }

    // ── A job too big for a keepalive request, flushed as the tab is hidden.
    {
      const t = await start(file, prefix, indexKey, { job: bigJob });
      check('[a job with 300 bid lines] its whole save is over 64 KB',
        () => JSON.stringify({ value: t.page.job('wh') }).length > KEEPALIVE_BYTES);
      t.page.invDel('wh', 'i1');
      t.page.flush();                           // the tab hidden within the debounce
      await turns();
      check('  flushed as the tab is hidden, it goes as an ordinary request: too big for a keepalive one, which the browser refuses unsent',
        () => !t.server.refused.length && t.server.sent.some(s => s.key === prefix + 'wh' && !s.keepalive),
        () => `refused: ${JSON.stringify(t.server.refused)}, sent: ${JSON.stringify(t.server.sent.map(s => s.key + (s.keepalive ? ' (keepalive)' : '')))}`);
      check('  counted until it lands', () => t.page.pending() === true);
      t.page.put('fct_lists', { notes: 'x'.repeat(70000) }, { keepalive: true });
      await turns();
      check('  and any save asked to go as keepalive but too big for it goes as an ordinary request',
        () => !t.server.refused.length && t.server.sent.some(x => x.key === 'fct_lists' && !x.keepalive),
        () => `refused: ${JSON.stringify(t.server.refused)}`);
      t.server.land(); await turns();
      await t.page.poll();                      // back on the tab
      check('  landed: the poll on coming back keeps the deletion, and the server has it',
        () => same(t.page.invoices('wh'), ['i2']) && same(t.onServer(), ['i2']),
        () => `in hand: ${JSON.stringify(t.page.invoices('wh'))}, server: ${JSON.stringify(t.onServer())}`);
    }
    {
      // A keepalive save lost on the network goes again only while it is
      // still the newest save of its key: a network error can come long
      // after, and by then a newer save may have landed — sent again then,
      // the older one landed over it.
      const t = await start(file, prefix, indexKey);
      t.page.invDel('wh', 'i1');
      t.page.flush();                           // the tab hidden: the job sent as keepalive, and out
      await turns();
      t.page.invSet('wh', 'i2', 'note', 'retention');   // back on the tab, the job edited again:
      t.page.runTimers(); await turns();        // its newer save sent,
      t.server.landNewest(prefix + 'wh'); await turns();   // and landed
      const lost = t.server.failFirst(prefix + 'wh');      // then the keepalive one is lost on the network
      await turns();
      t.server.land(); await turns();           // whatever went again, landed
      const i2 = (t.server.store[prefix + 'wh'].invoices || []).find(l => l.id === 'i2') || {};
      check('[a keepalive save lost on the network after a newer save of the job has landed] it is not sent again over the newer',
        () => lost && i2.note === 'retention' && same(t.onServer(), ['i2']),
        () => `lost: ${lost}, server: ${JSON.stringify(t.server.store[prefix + 'wh'].invoices)}`);
    }
    for (const [what, between, held] of [
      ['a bid line\'s save', t => { t.page.job('wh').bidItems[0].qty = '12'; t.page.patchBidItem('wh', 'b1'); t.page.runTimers(); },
        t => t.server.store[prefix + 'wh'].bidItems[0].qty === '12'],
      ['a colleague\'s save of the job', t => { t.server.store[prefix + 'wh'].invoices.push({ id: 'i9', date: '2026-04-30', amount: '700', number: '1009', note: '' }); },
        t => (t.server.store[prefix + 'wh'].invoices || []).some(l => l.id === 'i9')],
    ]) {
      // The keepalive save stored by the server, its answer lost on the
      // network later, after a newer write to the job this page's own count
      // of its saves does not see. To the page the loss looks like the
      // browser's refusal; sent again, its older copy landed over the newer.
      const t = await start(file, prefix, indexKey);
      t.page.invDel('wh', 'i1');
      t.page.flush();                           // the tab hidden: the job sent as keepalive
      await turns();
      t.server.take(prefix + 'wh');             // stored, its answer not back
      between(t); await turns();
      t.server.land(/^bid line/); await turns();
      const lost = t.server.failFirst(prefix + 'wh');
      await turns();
      t.server.land(); await turns();           // whatever went again, landed
      check(`[a keepalive save stored, its answer lost after ${what}] it is not sent again over it`,
        () => lost && held(t) && !(t.server.store[prefix + 'wh'].invoices || []).some(l => l.id === 'i1')
          && t.server.sent.filter(x => x.key === prefix + 'wh').length === 1,
        () => `lost: ${lost}, job saves sent: ${t.server.sent.filter(x => x.key === prefix + 'wh').length}, server: ${JSON.stringify(t.server.store[prefix + 'wh'])}`);
    }
    {
      // A job whose own save fits a keepalive request, flushed with forty bid
      // lines' saves: together they are over what the browser carries. What
      // would not fit goes as an ordinary request, decided before sending.
      const lines = n => Array.from({ length: n }, (_, i) => ({ id: 'b' + (i + 1), cost_code: 'Base', sub_code: 'Sod ' + (i + 1),
        description: 'Sod, big roll, installed and rolled, north fields, station ' + (i + 1), unit: 'SY', qty: '10', unit_cost: '5',
        start_date: '2026-04-01', target_date: '2026-05-15', change_orders: [] }));
      const t = await start(file, prefix, indexKey, { job: () => ({ ...job(), bidItems: lines(235) }) });
      const jobBytes = JSON.stringify({ value: t.page.job('wh') }).length;
      t.page.invDel('wh', 'i1');
      const edited = t.page.job('wh').bidItems.slice(0, 40);
      edited.forEach(b => { b.qty = '11'; t.page.patchBidItem('wh', b.id); });
      const lineBytes = edited.reduce((n, b) => n + JSON.stringify({ bidItem: b, ts: 0 }).length, 0);
      check(`[a job of ${jobBytes} bytes flushed with forty bid lines, ${lineBytes} bytes: each fits a keepalive request, together they do not]`,
        () => jobBytes < 60000 && jobBytes + lineBytes > KEEPALIVE_BYTES);
      t.page.flush();                           // the tab hidden within the debounce
      await turns();
      check(perJob ? '  nothing is refused: one request for the job, its forty lines inside it'
          : '  nothing is refused: the bid lines go as keepalive, the job — past what is left — as an ordinary request',
        () => !t.server.refused.length && (perJob
          ? !t.server.sent.some(x => /^bid line/.test(x.key)) && t.server.sent.filter(x => x.key === prefix + 'wh').length === 1
          : t.server.sent.filter(x => /^bid line/.test(x.key)).every(x => x.keepalive)
            && t.server.sent.some(x => x.key === prefix + 'wh' && !x.keepalive)),
        () => `refused: ${JSON.stringify(t.server.refused)}, sent: ${JSON.stringify(t.server.sent.map(x => x.key + (x.keepalive ? ' (keepalive)' : '')).slice(-6))}`);
      t.server.land(); await turns();
      await t.page.poll();                      // back on the tab
      check('  landed: the server and the page keep every edit',
        () => same(t.onServer(), ['i2']) && t.server.store[prefix + 'wh'].bidItems.slice(0, 40).every(b => b.qty === '11')
          && same(t.page.invoices('wh'), ['i2']),
        () => `server: ${JSON.stringify(t.onServer())}`);
    }

    {
      // A reload that has taken the jobs, its last step — the listing of the
      // stored blobs — slow. Meanwhile a colleague renames Lincoln Green, and
      // this page's own save of a note, the job list's stamp with it, lands
      // after theirs. Taken for the reload's own rewrite of the list, that
      // stamp matched the server's at every later tick: the rename was never
      // read, and this page's next save of the job put the old name back.
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };   // a change elsewhere: the next tick reloads
      t.server.holdReads(['keys']);
      const polling = t.page.poll();
      const listing = await heldUntil(t.server, 'keys', 1);           // its listing of the stored blobs, out
      t.server.store[prefix + 'lg']['project-name'] = 'Lincoln Green (renamed)';
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 3000 };
      t.page.invSet('wh', 'i2', 'note', 'retention');                 // this page's own save, landing after it
      t.page.runTimers(); await turns(); t.server.land(); await turns();
      t.server.stopHolding();
      await polling;
      const reads = t.server.batchReads();
      await t.page.poll();
      check('[this page\'s own save landed while a reload was finishing, after a colleague\'s] not taken for the reload\'s own rewrite: the next tick reads the jobs again, the rename with them',
        () => listing && t.server.batchReads() === reads + 1 && t.page.job('lg')['project-name'] === 'Lincoln Green (renamed)',
        () => `listing: ${listing}, reads: ${t.server.batchReads() - reads}, in hand: ${t.page.job('lg')['project-name']}`);
      t.page.save('lg'); t.page.runTimers(); await turns(); t.server.land(); await turns();
      check('  so this page\'s next save of that job keeps it on the server',
        () => t.server.store[prefix + 'lg']['project-name'] === 'Lincoln Green (renamed)', () => t.server.store[prefix + 'lg']['project-name']);
    }

    // ── Two first reads again, nothing edited on this page: a colleague's
    //    change lands between the server's answers, and the answer to the
    //    later read — the newer list — lands first.
    {
      const t = fresh(file, prefix, indexKey);
      t.server.holdReads(['jobs']);
      const booting = t.page.boot();
      await heldUntil(t.server, 'jobs', 1);     // boot's read answered with Lincoln Green as it was
      t.server.store[prefix + 'lg']['project-name'] = 'Lincoln Green (renamed)';
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      const polling = t.page.poll();            // back on the tab
      await heldUntil(t.server, 'jobs', 2);
      t.server.release('jobs', true);            // the poll's, the newer, lands first
      await polling;
      t.server.release('jobs');                  // boot's, the older, after
      await booting;
      check('[two first reads, the newer landed first, nothing edited] the older is dropped: the colleague\'s change stays in hand',
        () => t.page.job('lg')['project-name'] === 'Lincoln Green (renamed)', () => `in hand: ${t.page.job('lg')['project-name']}`);
      t.server.stopHolding();
      t.page.save('lg'); t.page.runTimers(); await turns(); t.server.land(); await turns();
      check('  and this page\'s next save of the job keeps it on the server',
        () => t.server.store[prefix + 'lg']['project-name'] === 'Lincoln Green (renamed)', () => t.server.store[prefix + 'lg']['project-name']);
    }
    {
      // The same with the job list empty as boot reads it: boot's listing of
      // the stored blobs is out when a colleague adds a job, which the poll
      // reads in; boot's answer, no job, lands after.
      const t = fresh(file, prefix, indexKey, { [indexKey]: { ids: [], _ts: 1000 } });
      t.server.holdReads(['keys']);
      const booting = t.page.boot();
      const listing = await heldUntil(t.server, 'keys', 1);
      Object.assign(t.server.store, { [indexKey]: { ids: ['j1'], _ts: 2000 }, [prefix + 'j1']: { id: 'j1', 'project-name': 'Hempfield' } });
      const polling = t.page.poll();
      let polled = false;
      polling.then(() => { polled = true; });
      for (let i = 0; i < 40 && !polled; i++) { await turn(); t.server.releaseAllBut('keys', 1); }
      t.server.release('keys');                  // boot's listing, from before the add, lands
      await booting;
      check('[two first reads, the job list empty as boot read it, a job added since and read in by the poll] boot\'s, landed after, is dropped: the job stays',
        () => listing && polled && same(t.page.list(), ['j1']), () => `listing: ${listing}, polled: ${polled}, jobs: ${JSON.stringify(t.page.list())}`);
      t.server.stopHolding();
    }

    {
      // Boot's read of the jobs out when a colleague deletes both; the poll,
      // on coming back to the tab, reads the job list empty and takes that.
      // Boot's older answer lands after: dropped. Taken, both deleted jobs
      // were back, and this page's next save listed them again.
      const t = fresh(file, prefix, indexKey);
      t.server.holdReads(['jobs']);
      const booting = t.page.boot();
      await heldUntil(t.server, 'jobs', 1);
      Object.assign(t.server.store, { [indexKey]: { ids: [], _ts: 2000 }, [prefix + 'wh']: null, [prefix + 'lg']: null });
      await t.page.poll();                      // the list empty, no blob stored: no job, taken
      t.server.release('jobs');                 // boot's, from before the deletes
      await booting;
      check('[two first reads, the newer one the empty list] boot\'s older answer is dropped: no job in hand, none in this browser\'s copy',
        () => same(t.page.list(), []) && same(t.page.cache(), []),
        () => `jobs: ${JSON.stringify(t.page.list())}, copy: ${JSON.stringify((t.page.cache() || []).map(p => p.id))}`);
      t.server.stopHolding();
    }
    {
      // Boot's read of the jobs out; the job list then written empty by a
      // fault, and Lincoln Green renamed by a colleague. The poll rescues the
      // jobs from their stored blobs and takes them; boot's older answer
      // lands while the rescue still reads their daily rows. Dropped: taken,
      // it put the old name back, in hand and in this browser's copy.
      const t = fresh(file, prefix, indexKey);
      t.server.holdReads(['jobs']);
      const booting = t.page.boot();
      await heldUntil(t.server, 'jobs', 1);
      t.server.store[indexKey] = { ids: [], _ts: 2000 };
      t.server.store[prefix + 'lg']['project-name'] = 'Lincoln Green (renamed)';
      t.page.holdRows(true);
      const polling = t.page.poll();
      await heldUntil(t.server, 'jobs', 2);     // the rescue's read of the blobs
      t.server.release('jobs', true);
      for (let i = 0; i < 40 && !t.page.rowsHeld(); i++) await turn();
      const rescuing = t.page.rowsHeld() > 0;   // taken, the rescue reading the daily rows
      t.server.release('jobs');                 // boot's, from before, lands
      await turns(6);
      t.page.holdRows(false);
      await Promise.all([booting, polling]);
      check('[the poll rescuing the jobs from their blobs, boot\'s older read landing as it reads their rows] dropped: the rescued jobs stay, in hand and in this browser\'s copy',
        () => rescuing && t.page.job('lg')['project-name'] === 'Lincoln Green (renamed)'
          && ((t.page.cache() || []).find(p => p.id === 'lg') || {})['project-name'] === 'Lincoln Green (renamed)',
        () => `rescuing: ${rescuing}, in hand: ${t.page.job('lg')['project-name']}`);
      t.server.stopHolding();
    }
    {
      // The job list found empty (written so by a fault, the blobs still
      // stored) while the listing of the stored blobs fails: a failed read,
      // which says nothing of the jobs. Taken for "no job", every job in hand
      // was dropped, and the poll, having recorded the empty list, read no more.
      const t = await start(file, prefix, indexKey);
      t.server.store[indexKey] = { ids: [], _ts: 5000 };
      t.server.failReads(['keys']);
      await t.page.poll();
      await turns();
      check('[the job list found empty, the listing of the stored blobs failing] the jobs in hand stay, and this browser\'s copy',
        () => same(t.page.list(), ['wh', 'lg']) && same((t.page.cache() || []).map(p => p.id), ['wh', 'lg']),
        () => `jobs: ${JSON.stringify(t.page.list())}, copy: ${JSON.stringify((t.page.cache() || []).map(p => p.id))}`);
      t.server.failReads([]);
      const reads = t.server.batchReads();
      await t.page.poll();
      await turns();
      check('  and once the listing works, the next tick rescues them from their blobs',
        () => t.server.batchReads() === reads + 1 && same(t.page.list().slice().sort(), ['lg', 'wh']),
        () => `reads: ${t.server.batchReads() - reads}, jobs: ${JSON.stringify(t.page.list())}`);
    }

    // ── The sign-in note names a list change held signed out (G2): the
    // list block names its keys through _jobSignedOutNamers.
    if (perJob) {
      const t = await start(file, prefix, indexKey);
      check('[nothing held] no note for the sign-in page', () => t.page.signoutNote() === null);
      let names = ['the Suppliers list'];
      const hooked = t.page.namesSignedOut(() => names);
      check('[a list change held signed out] the page takes what else it holds signed out (_jobSignedOutNamers)', () => hooked);
      const note = t.page.signoutNote();
      check('  the note for the sign-in page names the list', () => note && same(note.jobs, ['the Suppliers list']), () => JSON.stringify(note));
      names = [];
      check('  and goes once nothing is held', () => t.page.signoutNote() === null);
      let calls = 0;
      t.page.namesSignedOut(() => { calls++; throw new Error('not loaded'); });
      names = ['the lists'];
      const note2 = t.page.signoutNote();
      check('  one that throws is passed over, the rest still named', () => calls === 1 && note2 && same(note2.jobs, ['the lists']), () => JSON.stringify(note2));
    }

    // ── The schedules' completion, read for the jobs the poll brings in.
    {
      const readsSchedules = /function _loadAllBidCsCompletion\(/.test(read(file));
      const t = fresh(file, prefix, indexKey);  // boot's read failed: the poll's brings the jobs in
      await t.page.poll();
      check(`[the poll's read brings the jobs in, boot's having failed] ${readsSchedules ? 'their schedules\' completion is read' : '(Paving has no schedules: nothing read)'}`,
        () => t.page.loaded() && t.page.spies().bidCs === (readsSchedules ? 1 : 0), () => JSON.stringify(t.page.spies()));
      t.server.store[indexKey] = { ids: ['wh', 'lg'], _ts: 2000 };
      await t.page.poll();
      check('  not again for a reload of the same jobs', () => t.page.spies().bidCs === (readsSchedules ? 1 : 0), () => JSON.stringify(t.page.spies()));
      Object.assign(t.server.store, { [indexKey]: { ids: ['wh', 'lg', 'j9'], _ts: 3000 }, [prefix + 'j9']: { id: 'j9', 'project-name': 'Hempfield' } });
      await t.page.poll();
      check('  and again when a colleague adds a job', () => t.page.spies().bidCs === (readsSchedules ? 2 : 0), () => JSON.stringify(t.page.spies()));
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
