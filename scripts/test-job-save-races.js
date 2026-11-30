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
 *     landed, it put the job back as it had been.
 *
 * Every scenario ends with the next edit to the job saved, and checks what
 * the server then holds: the invoice deleted stays deleted.
 */

const fs   = require('fs');
const path = require('path');

const PAGES = [
  ['tracker.html',         'fct_project_',        'fct_projects_index'],
  ['paving.html',          'fct_paving_project_', 'fct_paving_projects_index'],
  ['kiewit-pinetree.html', 'fct_kiewit_project_', 'fct_kiewit_projects_index'],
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
// lands only when the test lands it.
function makeServer(init) {
  const store = clone(init);
  const held = [];      // saves sent, not landed: { key, keepalive, land }
  const sent = [];      // every save sent: { key, keepalive }
  let holding = false;
  const waiting = [];   // reads answered, held: { what: 'index' | 'jobs', go }
  let batchReads = 0;
  const res = body => ({ ok: true, status: 200, json: async () => clone(body) });
  const answer = (what, body) => holding ? new Promise(r => waiting.push({ what, go: () => r(res(body)) })) : res(body);
  async function fetch(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url, 'http://x');
    if (method === 'PUT' && u.pathname.startsWith('/api/data/')) {
      const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
      const { value } = JSON.parse(init.body);
      sent.push({ key, keepalive: !!init.keepalive });
      return new Promise(r => held.push({ key, keepalive: !!init.keepalive,
        land: () => { store[key] = clone(value); r(res({})); } }));
    }
    if (method === 'PUT' && u.pathname === '/api/bid-items') {
      const { bidItem } = JSON.parse(init.body);
      const jobKey = u.searchParams.get('projectKey');
      const key = 'bid line ' + bidItem.id;
      sent.push({ key, keepalive: !!init.keepalive });
      return new Promise(r => held.push({ key, keepalive: !!init.keepalive, land: () => {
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
    if (method === 'GET' && u.pathname.startsWith('/api/data/')) {
      const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
      return answer('index', { value: key in store ? clone(store[key]) : null });
    }
    if (method === 'GET') return res({ rows: [], ids: [] });
    throw new Error('unexpected ' + method + ' ' + url);
  }
  return {
    store, sent, fetch,
    batchReads: () => batchReads,
    // The saves still out, by key.
    out: () => held.map(h => h.key),
    // Land the saves whose key matches; their promises settle a turn later.
    land(re = /./) { held.filter(h => re.test(h.key)).forEach(h => { held.splice(held.indexOf(h), 1); h.land(); }); },
    // Reads held from now on: each is answered with what the server holds as
    // it arrives, and the answer goes when the test lets it.
    holdReads() { holding = true; },
    releaseWaiting() { waiting.splice(0).forEach(w => w.go()); },
    stopHolding() { holding = false; waiting.splice(0).forEach(w => w.go()); },
    waitingFor: () => waiting.map(w => w.what),
  };
}

// One page's own code over the stub server. Timers run when the test says
// (runTimers: the 600 ms debounces have passed).
const FNS = ['apiGetChecked', 'apiGet', 'apiBatchGetChecked', 'apiBatchGet', 'apiPut', '_projBlob', 'getProj',
  'saveProject', 'saveProjectIndex', '_projSavesPending', '_flushPendingProjectSaves', 'patchBidItem', '_doBidItemPut',
  'loadProjects', '_indexSig', '_pollProjects', 'closeBidView',
  '_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_invOwn', '_invSync', '_invMoney', 'invDel', 'invSet', 'fmt'];
function makePage(file, server) {
  const src = read(file);
  const own = file === 'tracker.html' ? ['_bidSaveOut', '_putProjectThenRenamedLines'] : ['_projSaveOut'];
  const code = [...FNS, ...own].map(n => extractFunction(src, n)).join('\n') + '\n' + extractConst(src, 'INV_LEGACY_ID');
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
    const _homeRedrawData = () => {}, renderHomeTab = () => {}, _procRerender = () => {}, renderProjectInfoComputed = () => {};
    const _loadAndMigrateDailyRows = async () => {}, _jobRowsInResolve = () => {}, _AUTO_REPORT = false;
    const drGetAll = async () => [], _countFilledQty = () => 0;
    const _projectsReadFailed = async () => false;
    const logout = () => {}, _showSaveError = () => {}, _unloadedSaveRefused = () => {};
    const perm = { canEdit: true }, confirm = () => true, _invRender = () => {}, _invRefresh = () => {}, _bidMatPopClose = () => {};
    const style = {};
    const document = { getElementById: () => ({ style }), activeElement: null };
    const console = { log() {}, warn() {}, error() {} };
    ${code}
    return {
      boot: () => loadProjects(),
      poll: () => _pollProjects(),
      pending: () => _projSavesPending(),
      job: id => getProj(id),
      invoices: id => (getProj(id).invoices || []).map(l => l.id),
      invDel, invSet, patchBidItem, closeBidView,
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

async function start(file, prefix, indexKey) {
  const server = makeServer({ [indexKey]: { ids: ['wh', 'lg'], _ts: 1000 }, [prefix + 'wh']: job(), [prefix + 'lg']: other() });
  const page = makePage(file, server);
  await page.boot();
  await page.poll();   // the first tick: the index as boot read it
  return { server, page, onServer: () => (server.store[prefix + 'wh'].invoices || []).map(l => l.id),
           invoicedOnServer: () => server.store[prefix + 'wh'].invoiced };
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
  for (const [file, prefix, indexKey] of PAGES) {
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
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
