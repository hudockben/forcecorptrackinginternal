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
 *     other lands. The retry, dropped so, still does what follows a load;
 *   - a dropped read leaves the job list as last acted on, so the next tick
 *     reads again though this page's own save has since stamped the list;
 *   - the job list found there and empty is a job list: the jobs are the
 *     blobs still stored (a deleted one is null there), not the old single
 *     list or this browser's copy saved over them — the division's last job,
 *     deleted by a colleague, came back from this page's copy. Nor is the old
 *     list migrated over jobs another read has brought in;
 *   - a job too big for a keepalive request, flushed as the tab is hidden, is
 *     refused unsent by the browser and goes again as an ordinary request —
 *     only while it is the newest save of the job: one lost on the network
 *     after a newer save has landed is not sent again over it.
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
// TypeError — once the keepalive bodies in flight would pass 64 KB.
const KEEPALIVE_BYTES = 65536;
function makeServer(init) {
  const store = clone(init);
  const held = [];      // saves sent, not landed: { key, keepalive, bytes, land }
  const sent = [];      // every save sent: { key, keepalive }
  const refused = [];   // keepalive saves the browser refused unsent: { key, bytes }
  let holding = null;   // the kinds of read held, or none
  const waiting = [];   // reads answered, held: { what, go }
  let batchReads = 0;
  const res = body => ({ ok: true, status: 200, json: async () => clone(body) });
  const answer = (what, body) => holding && holding.includes(what)
    ? new Promise(r => waiting.push({ what, go: () => r(res(body)) })) : res(body);
  const keepaliveOut = () => held.filter(h => h.keepalive).reduce((s, h) => s + h.bytes, 0);
  async function fetch(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url, 'http://x');
    if (init.keepalive && init.body && keepaliveOut() + init.body.length > KEEPALIVE_BYTES) {
      refused.push({ key: decodeURIComponent(u.pathname.slice('/api/data/'.length)), bytes: init.body.length });
      throw new TypeError('Failed to fetch');
    }
    if (method === 'DELETE') return res({});
    if (method === 'PUT' && u.pathname.startsWith('/api/data/')) {
      const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
      const { value } = JSON.parse(init.body);
      sent.push({ key, keepalive: !!init.keepalive });
      return new Promise((r, j) => held.push({ key, keepalive: !!init.keepalive, bytes: init.body.length,
        land: () => { store[key] = clone(value); r(res({})); },
        // Lost on the network, after it went: fetch rejects with a TypeError.
        fail: () => j(new TypeError('Failed to fetch')) }));
    }
    if (method === 'PUT' && u.pathname === '/api/bid-items') {
      const { bidItem } = JSON.parse(init.body);
      const jobKey = u.searchParams.get('projectKey');
      const key = 'bid line ' + bidItem.id;
      sent.push({ key, keepalive: !!init.keepalive });
      return new Promise(r => held.push({ key, keepalive: !!init.keepalive, bytes: init.body.length, land: () => {
        const job = store[jobKey];
        const i = job.bidItems.findIndex(b => b.id === bidItem.id);
        if (i >= 0) job.bidItems[i] = clone(bidItem);
        r(res({}));
      } }));
    }
    if (method === 'GET' && u.pathname === '/api/data/_batch') {
      batchReads++;
      const values = {};
      u.searchParams.get('keys').split(',').forEach(k => { if (k in store) values[k] = clone(store[k]); });
      return answer('jobs', { values });
    }
    if (method === 'GET' && u.pathname === '/api/data/_keys') {
      const prefix = u.searchParams.get('prefix') || '';
      return answer('keys', { ids: Object.keys(store).filter(k => k.startsWith(prefix) && store[k] != null).map(k => k.slice(prefix.length)) });
    }
    if (method === 'GET' && u.pathname.startsWith('/api/data/')) {
      const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
      return answer(/projects_index$/.test(key) ? 'index' : 'key', { value: key in store ? clone(store[key]) : null });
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
    // The first save of a key still out, lost on the network instead.
    failFirst(key) { const h = held.find(x => x.key === key && x.fail); if (h) { held.splice(held.indexOf(h), 1); h.fail(); } return Boolean(h); },
    // Reads held from now on, of every kind or of those named: each is
    // answered with what the server holds as it arrives, and the answer goes
    // when the test lets it.
    holdReads(kinds = ALL_READS) { holding = kinds; },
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
  '_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_invOwn', '_invSync', '_invMoney', 'invDel', 'invSet', 'fmt'];
function makePage(file, server) {
  const src = read(file);
  const own = file === 'tracker.html' ? ['_bidSaveOut', '_putProjectThenRenamedLines'] : ['_projSaveOut'];
  const code = [...FNS, ...own].map(n => extractFunction(src, n)).join('\n') + '\n' + extractConst(src, 'INV_LEGACY_ID')
    + '\n' + extractConst(src, '_PROJ_RETRY_MS');
  return new Function('fetch', `
    const API_BASE = '/api', fctToken = 't', PROJECTS_KEY = 'pk';
    let projectsList = [], _projectsLoaded = false, _lastProjIndexTs = 0, _lastIndexSig = null, _projSaveSeq = 0;
    let activeTab = 'info', bidFilters = {}, bidViewProjId = null;
    const localStorage = { m: {}, getItem(k) { return k in this.m ? this.m[k] : null; }, setItem(k, v) { this.m[k] = String(v); } };
    const _saveProjTimers = {}, _biSaveTimers = {}, _biSavePending = {}, _bidSavesOut = {}, _bidRenamedLines = {};
    let _projSavesOut = 0;
    const timers = new Map(); let tid = 0;
    const setTimeout = fn => { timers.set(++tid, fn); return tid; }, clearTimeout = id => { timers.delete(id); };
    const _isEditing = () => false;
    // What follows a load, counted: the schedules' completion read, the
    // Project Dashboard drawn again.
    const spies = { bidCs: 0, info: 0 };
    const _loadAllBidCsCompletion = async () => { spies.bidCs++; };
    const _homeRedrawData = () => {}, renderHomeTab = () => {}, _procRerender = () => {}, renderProjectInfoComputed = () => { spies.info++; };
    const _loadAndMigrateDailyRows = async () => {}, _jobRowsInResolve = () => {}, _AUTO_REPORT = false;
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
        querySelector(s) { return kids[s] || (kids[s] = el()); }, remove() {}, focus() {}, scrollIntoView() {} };
    };
    let dialog = null;
    const document = { getElementById: () => el(), querySelector: () => null, activeElement: null,
      createElement: () => (dialog = el()), body: { appendChild() {} } };
    const console = { log() {}, warn() {}, error() {} };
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
      save: id => saveProject(id),
      invDel, invSet, patchBidItem, closeBidView, addProject,
      deleteJob: (id, name) => {
        deleteProject(id);
        const typed = dialog.querySelector('#dp-input');
        typed.value = name;
        typed.fire('input');
        dialog.querySelector('#dp-confirm').fire('click');
      },
      flush: opts => _flushPendingProjectSaves(opts),
      runTimers: () => { const due = [...timers.values()]; timers.clear(); due.forEach(f => f()); },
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
  const server = makeServer(store || { [indexKey]: { ids: ['wh', 'lg'], _ts: 1000 }, [prefix + 'wh']: job(), [prefix + 'lg']: other() });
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
      check('closing the bid view sends the job, its bid line and the job list as ordinary requests — a whole-job save of any size fits',
        () => same(keys.slice().sort(), [indexKey, 'bid line b1', prefix + 'wh'].sort()), () => JSON.stringify(keys));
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
      check(`${how}: the flush still sends keepalive requests`,
        () => t.server.sent.length === 3 && t.server.sent.every(s => s.keepalive), () => JSON.stringify(t.server.sent));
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
      t.server.stopHolding();
      await polling;
      check('[a job added while the jobs are read, its saves landed before the answer] the read is dropped: the new job stays in hand',
        () => same(t.page.list(), ['wh', 'lg', 'nj']), () => `jobs in hand: ${JSON.stringify(t.page.list())}`);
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

    // ── A job too big for a keepalive request, flushed as the tab is hidden.
    {
      const t = await start(file, prefix, indexKey, { job: bigJob });
      check('[a job with 300 bid lines] its whole save is over 64 KB',
        () => JSON.stringify({ value: t.page.job('wh') }).length > KEEPALIVE_BYTES);
      t.page.invDel('wh', 'i1');
      t.page.flush();                           // the tab hidden within the debounce
      await turns();
      check('  flushed as the tab is hidden, the browser refuses it as a keepalive request, and it goes again as an ordinary one',
        () => t.server.refused.some(r => r.key === prefix + 'wh') && t.server.sent.some(s => s.key === prefix + 'wh' && !s.keepalive),
        () => `refused: ${JSON.stringify(t.server.refused)}, sent: ${JSON.stringify(t.server.sent.map(s => s.key + (s.keepalive ? ' (keepalive)' : '')))}`);
      check('  counted until it lands', () => t.page.pending() === true);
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
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
