#!/usr/bin/env node
'use strict';
/**
 * Two windows of one job page share the daily entries' write-ahead log, in a
 * real browser: Turf (tracker.html), Paving (paving.html), Kiewit Pinetree
 * (kiewit-pinetree.html) and Kiewit Mansio (kiewit-mansio.html, built from it).
 *
 * The log (fct_dr_wal_<division>@<company>) keeps every daily entry's save on
 * this device until the server has it, so one that failed is sent again. Every
 * open window of the page writes the same log. Each window kept its own copy,
 * read once, and wrote that whole copy back on every change: with two windows
 * open, a failed save kept by one was wiped from the log the next time the
 * other saved anything, and was never sent once its window closed; and a
 * window holding an old copy put back writes another window had already sent.
 *
 *   1  the log as stored: a window's write keeps what another window kept,
 *      and what it removed itself stays removed, even when the other window
 *      wrote a moment before (read again just before writing); a removal
 *      made in one window is not undone by another window's later write;
 *      each window's copy follows the other's writes; a window that wrote
 *      the whole log without having heard of the others' last writes has
 *      what it wiped of a write still owed written back, and what it put
 *      back of a write already sent removed again; a window busy while
 *      another's newer save of the same entry came and went drops its own
 *      older one; a newer save of an entry a window removed, kept since by an
 *      older build, stays; a log stored as something other than an object is
 *      written as one, the write kept; a log kept per user is taken over
 *      without wiping a write another window kept a moment before; a
 *      window's own write changed in place (its _ts kept) keeps the change
 *      though another window wrote meanwhile; two windows that keep a save
 *      of one entry in the same millisecond settle on one, and the log is
 *      not written back and forth; a save kept by a window of an older build
 *      is sent once;
 *   2  a real save that fails in window A is still in the log after window B
 *      saves; B leaves it to A while A is open, and neither counts it among
 *      its own unsaved rows nor warns of it on leaving; A sends it once the
 *      server answers again, and the entry arrives once;
 *   3  a window closed with a failed save kept: another window saves, the
 *      entry stays in the log, and that window sends it after the wait;
 *   4  an older kept save, both windows back online at once: sent once, by
 *      the window that kept it, still open;
 *   5  a closed window's kept save, two windows back online at once: sent
 *      once; saved again in another window while one was about to send it:
 *      the older save is not sent, the newer arrives once;
 *   6  a window's lock slow to come: another window leaves its fresh kept
 *      save to it, and it sends it once; a browser with no locks: a window
 *      opened beside one that holds a save it cannot send sends it once as
 *      it loads, not again at every resend; a closed window's kept save is
 *      left for the next load of the page, which sends it once;
 *   7  a window reloaded with a failed save kept sends it at once, once;
 *   8  a window's own resend fails: told it is back online straight after,
 *      it sends the save then (its claim on it let go at once);
 *   9  a window that hears another's writes late (its lock let go first): a
 *      save that window sent is not sent again; a window that heard nothing
 *      at all reads the log as stored before it sends;
 *  10  a tab copied while the first holds a failed save leaves it to the
 *      first while that one is open, and does not ask "Leave site?" for it;
 *  11  a closed window's save sent from another while the entry is saved
 *      again in a third window, which fails and closes: the newer save stays
 *      in the log and arrives after; one window's older save answered after
 *      its newer one failed: the newer stays in the log;
 *  12  a closed window's save another window tried and failed to send: that
 *      window's light says it is unsaved, and its leave question asks;
 *  13  a window below level 3 leaves a closed level 3 window's save that
 *      carries job money, and an older build's, to a window that may send
 *      the money; it is sent whole;
 *  14  a window the server refuses (403) leaves a closed window's save in
 *      the log and does not send it again; a window that may send it does;
 *  15  an entry deleted at the office while another window owes a save of
 *      it: once that save is refused, the entry leaves this window too.
 *
 * Fail before the change: 1, 2's "still in the log", 3, 10 to 12, 14 and 15,
 * and the controls of 4, 5, 6 and 9 (there the other window never hears of
 * the write). Fail on this change's first build: 1's same-millisecond
 * checks, 6's no-lock checks, 8, 10's leave question, 11, 12's leave
 * question and send, 13, 14 and 15. 9 checks what the change keeps: a sent
 * save's claim held a moment, and the log read as stored before a resend.
 *
 * Run: node scripts/test-wal-two-tabs-browser.js
 *      (no database; skips when playwright is not installed; PW_CHROMIUM
 *      picks the browser; WAL_PAGES=tracker.html,paving.html picks pages)
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');

const ROOT   = path.resolve(process.env.PAGES_ROOT || path.resolve(__dirname, '..'));
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0, TAG = '';
const ok = (l, c, d) => {
  const label = `[${TAG}] ${l}`;
  if (c) { passed++; console.log('  ✓ ' + label); }
  else {
    failed++;
    console.log('  ✗ ' + label + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : ''));
    if (process.env.WAL_FAIL_FAST) { console.log(`\n${passed} passed, ${failed} failed`); process.exit(1); }
  }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 15000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

// Invented job and entries.
const JOB = { id: 'p1', 'project-name': 'Sample Field Job A', 'job-number': '0001', status: 'In Progress', bidItems: [] };
const row = (id, hours) => ({
  id, _projectId: 'p1', date: '2027-01-11', field_type: '', employee: 'Test Foreman One', cost_code: '100', sub_code: 'Grade',
  job_class: 'Laborer', rate: '40', labor_hours: String(hours), equipment: '', equip_unit_cost: '', equip_hours: '',
  material: '', supplier: '', po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '',
});

const ALL_PAGES = [
  { file: 'tracker.html',         key: 'turf',   division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          key: 'paving', division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', key: 'kiewit', division: 'kiewit', pre: 'fct_kiewit_' },
  { file: 'kiewit-mansio.html',   key: 'mansio', division: 'mansio', pre: 'fct_mansio_' },
];
const PAGES = process.env.WAL_PAGES
  ? ALL_PAGES.filter(p => process.env.WAL_PAGES.split(',').includes(p.file))
  : ALL_PAGES;

async function run(browser, cfg) {
  TAG = cfg.key;
  console.log(`\n${cfg.file}`);
  // The server's copy of the entries, and every write that reached it.
  const stored = new Map(['r1', 'r2', 'r3', 'r4'].map((id, i) => [id, row(id, 8 - i)]));
  const arrived = [];
  // Writes refused a login (403), and entries deleted at the office.
  const refusedAt = [];
  const deleted = new Set();
  // How long the server takes to answer a write (two windows' sends overlap).
  let answerMs = 0;
  const LISTS = { equipment: [], employees: [{ name: 'Test Foreman One' }], suppliers: [] };

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  await ctx.addInitScript(division => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'test.foreman.one', role: 'admin',
      companyCode: 'SAMPLE', isPlatformAdmin: false, allowedDivisions: [division] }));
    localStorage.setItem('fct_division', division);
    sessionStorage.setItem('fct_mathis_nudge_' + division, '1');
    window.alert = () => {}; window.confirm = () => true;
    // The 30-second resend is left to the test: each window sends again when
    // told it is back online, as a person's browser tells it.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 30000 ? 0 : every(fn, ms, ...rest));
  }, cfg.division);

  const errors = [];
  // A window of the page: its own requests, which can be made to fail ("down").
  async function open(name, opts = {}) {
    const rows = opts.rows || 4;
    const page = await ctx.newPage();
    const w = { name, page, down: Boolean(opts.down), refuse: Boolean(opts.refuse) };
    // A browser with no locks (navigator.locks), as older ones are.
    if (opts.noLocks) await page.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true }); });
    // A window whose hold on its writes (its lock) is slow to come.
    // A tab copied from another: its session carries that tab's name.
    if (opts.session) await page.addInitScript(n => {
      try { if (!sessionStorage.getItem('fct_dr_wal_tab')) sessionStorage.setItem('fct_dr_wal_tab', n); } catch {}
    }, opts.session);
    // A window that hears another window's writes of the log late: each
    // storage event reaches it ms later (ms < 0: never), and, with lagGet, it
    // reads the log as it last heard of it meanwhile. Set by __walLag(ms,
    // lagGet); __walLag(null) puts it right.
    await page.addInitScript(() => {
      const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
      let lag = null, lagGet = false;
      const known = new Map();
      window.__walLag = (ms, byGet) => {
        lag = ms; lagGet = Boolean(byGet); known.clear();
        if (lagGet && typeof _WAL_KEY !== 'undefined') known.set(_WAL_KEY, get.call(localStorage, _WAL_KEY));
      };
      Storage.prototype.getItem = function (k) { return lag !== null && lagGet && this === localStorage && known.has(k) ? known.get(k) : get.call(this, k); };
      Storage.prototype.setItem = function (k, v) { if (lag !== null && lagGet && this === localStorage && known.has(k)) known.set(k, String(v)); return set.call(this, k, v); };
      const add = window.addEventListener;
      window.addEventListener = function (type, fn, ...rest) {
        if (type !== 'storage' || typeof fn !== 'function') return add.call(this, type, fn, ...rest);
        return add.call(this, type, function (e) {
          if (lag === null) return fn.call(this, e);
          if (lag < 0) return undefined;
          setTimeout(() => { if (lagGet && known.has(e.key)) known.set(e.key, e.newValue); fn.call(window, e); }, lag);
          return undefined;
        }, ...rest);
      };
    });
    if (opts.slowTabLock) await page.addInitScript(() => {
      const l = navigator.locks;
      const request = l.request.bind(l);
      l.request = (name, ...rest) => (/#tab:/.test(name) ? new Promise(r => setTimeout(r, 20000)).then(() => request(name, ...rest)) : request(name, ...rest));
    });
    page.on('pageerror', e => errors.push(name + ': ' + e.message));
    // The leave-page question (a reload with a save kept) is answered Leave.
    page.on('dialog', d => (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}));
    await page.route('**/api/**', async route => {
      const req = route.request();
      const u = new URL(req.url());
      const p = u.pathname, m = req.method();
      const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
      if (p === '/api/daily-rows') {
        if (m === 'GET') return json({ rows: [...stored.values()].map(r => ({ ...r })), hasMore: false });
        if (w.down) return route.abort('internetdisconnected');
        let body = {};
        try { body = JSON.parse(req.postData() || '{}'); } catch {}
        const sent = [].concat(body.row || [], body.rows || []).filter(r => r && r.id != null);
        // A login the server refuses (its access to the division taken away).
        if (w.refuse) {
          sent.forEach(r => refusedAt.push({ from: name, id: String(r.id) }));
          return json({ error: 'Forbidden' }, 403);
        }
        // An entry deleted at the office: a later save of it is refused.
        if (m === 'PUT' && sent.some(r => deleted.has(String(r.id)))) return json({ error: 'This cost row was removed' }, 409);
        sent.forEach(r => {
          arrived.push({ from: name, method: m, id: String(r.id), hours: String(r.labor_hours), rate: r.rate === undefined ? null : String(r.rate) });
          if (stored.has(String(r.id))) stored.set(String(r.id), { ...stored.get(String(r.id)), ...r, _projectId: 'p1' });
        });
        if (answerMs) await sleep(answerMs);
        return json({ ok: true });
      }
      if (p === '/api/data/_batch') {
        const keys = (u.searchParams.get('keys') || '').split(',');
        const values = {};
        if (keys.includes(cfg.pre + 'project_p1')) values[cfg.pre + 'project_p1'] = JOB;
        if (keys.includes(cfg.pre + 'lists')) values[cfg.pre + 'lists'] = LISTS;
        return json({ values });
      }
      if (p === '/api/data/' + cfg.pre + 'projects_index') return json({ value: ['p1'] });
      if (p === '/api/data/' + cfg.pre + 'lists' && m === 'GET') return json({ value: LISTS });
      if (p.startsWith('/api/data/')) return json({ value: null });
      return json({});
    });
    await page.goto((await BASE) + '/' + cfg.file);
    try {
      await page.waitForFunction(rows => typeof projectsList !== 'undefined' && projectsList.length === 1
        && (projectsList[0].dailyRows || []).length >= rows && typeof _walRead === 'function', rows, { timeout: 30000 });
    } catch (e) {
      throw new Error(`${name} did not load: ${page.url()} ${await page.evaluate(() => typeof projectsList === 'undefined' ? 'no list'
        : JSON.stringify(projectsList.map(p => [p.id, (p.dailyRows || []).length]))).catch(x => x.message)} ${errors.join(' | ')}`);
    }
    // The boot's own resend has run.
    await page.waitForFunction(() => !_walReplaying, null, { timeout: 30000 });
    await sleep(300);
    return w;
  }
  const E = (w, fn, arg) => w.page.evaluate(fn, arg);
  const logOf = w => E(w, () => { try { return JSON.parse(localStorage.getItem(_WAL_KEY)) || {}; } catch { return {}; } });
  const copyOf = w => E(w, () => _walRead());
  const said = w => E(w, () => (document.querySelector('#dr-save-indicator .si-label') || {}).textContent || '');
  // An edit of one entry's hours, saved as the page saves a cell's change.
  const edit = (w, id, hours) => E(w, ([id, hours]) => {
    const r = projectsList[0].dailyRows.find(x => String(x.id) === id);
    r.labor_hours = String(hours);
    drPutNow(id, r);
  }, [id, String(hours)]);
  const online = w => E(w, () => { window.dispatchEvent(new Event('online')); });
  const entry = (id) => ({ method: 'PUT', rowId: id, row: { id, labor_hours: '1' }, projectId: 'p1' });
  // Another window's write that this one has not heard of yet: the stored log
  // changed under it (a page's own write raises no storage event in itself).
  const underIt = (w, fn) => E(w, fn);
  // Windows a and b have the stored log alike (a write reaches another
  // window a moment after it is made): before a test writes it directly.
  const textOf = w => E(w, () => localStorage.getItem(_WAL_KEY));
  const alike = (a, b) => until(async () => (await textOf(a)) === (await textOf(b)), 3000);
  // A closed window's hold on its writes (its lock) let go, as window w sees
  // it: the browser lets go a moment after the window closes. (None before
  // the change.)
  // The log's leave-page warning, as the browser asks for it (other parts
  // of the page warn of their own unsent changes: not counted here): the
  // lines of the page that asked.
  const leaveAt = fs.readFileSync(path.join(ROOT, cfg.file), 'utf8').split('\n')
    .findIndex(l => l.startsWith("window.addEventListener('beforeunload', (e) => {")) + 1;
  const leaveLines = w => E(w, () => {
    const e = new Event('beforeunload', { cancelable: true });
    const at = [];
    const line = () => Number((new Error().stack.split('\n')[3] || '').replace(/.*:(\d+):\d+\)?$/, '$1'));
    const pd = e.preventDefault.bind(e);
    e.preventDefault = () => { at.push(line()); pd(); };
    Object.defineProperty(e, 'returnValue', { get: () => '', set: () => { at.push(line()); } });
    window.dispatchEvent(e);
    return at;
  });
  const leaveAsks = async w => { const at = await leaveLines(w); return leaveAt > 0 && at.some(n => n > leaveAt && n < leaveAt + 12); };
  const closedLetGo = w => until(() => E(w, async () => {
    if (!navigator.locks || typeof _WAL_TAB === 'undefined') return true;
    const q = await navigator.locks.query();
    return ![].concat(q.held || [], q.pending || []).some(l => l && /#tab:/.test(l.name) && !l.name.endsWith('#tab:' + _WAL_TAB));
  }), 10000);

  const A = await open('A');
  const B = await open('B');
  ok('(both windows open, the log empty)', Object.keys(await logOf(A)).length === 0);

  // A log stored as something other than an object (an array): a window's
  // write stores it as one, the write in it.
  await underIt(A, () => localStorage.setItem(_WAL_KEY, '[1,2]'));
  await E(A, e => _walAdd('put_hP0', e), entry('hP0'));
  const asObject = await E(A, () => JSON.parse(localStorage.getItem(_WAL_KEY) || 'null'));
  ok('a log stored as an array is written as an object, the write kept', Boolean(asObject) && !Array.isArray(asObject) && Boolean(asObject.put_hP0), asObject);
  await E(A, () => _walRemove('put_hP0'));
  await alike(A, B);

  // ── 1. The log as stored ────────────────────────────────────────────────
  await E(A, e => _walAdd('put_hA', e), entry('hA'));
  await E(B, e => _walAdd('put_hB', e), entry('hB'));
  await E(B, () => _walRemove('put_hB'));
  // As A's window has the log once B's two writes reach it.
  await until(async () => { const l = await logOf(A); return Boolean(l.put_hA) && !l.put_hB; }, 3000);
  let log = await logOf(A);
  ok('B\'s save keeps the write A kept in the log', Boolean(log.put_hA), Object.keys(log));
  ok('  and B\'s own removed write is gone from it', !log.put_hB, Object.keys(log));
  ok('B\'s copy of the log holds A\'s kept write (B\'s resend sees it)',
    await until(async () => Boolean((await copyOf(B)).put_hA), 3000), Object.keys(await copyOf(B)));

  // Read again just before writing: another window kept a write a moment ago.
  await underIt(B, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hZ = { method: 'PUT', rowId: 'hZ', row: { id: 'hZ' }, projectId: 'p1', _ts: Date.now() };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  await E(B, e => _walAdd('put_hB2', e), entry('hB2'));
  log = await logOf(B);
  ok('a write kept by another window a moment before this one wrote stays in the log', Boolean(log.put_hZ && log.put_hB2 && log.put_hA), Object.keys(log));
  // ...and this window's own removal still applies, though the log changed under it.
  await underIt(B, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hY = { method: 'PUT', rowId: 'hY', row: { id: 'hY' }, projectId: 'p1', _ts: Date.now() };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  await E(B, () => _walRemove('put_hB2'));
  log = await logOf(B);
  ok('  a write this window removed is removed, though another window wrote a moment before', !log.put_hB2 && Boolean(log.put_hY), Object.keys(log));
  // Another window removed a write (sent it) a moment before: not put back.
  await underIt(B, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    delete now.put_hZ;
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  await E(B, e => _walAdd('put_hB3', e), entry('hB3'));
  log = await logOf(B);
  ok('  a write another window removed a moment before is not put back', !log.put_hZ && Boolean(log.put_hB3), Object.keys(log));
  await E(B, () => { _walRemove('put_hB3'); _walRemove('put_hY'); });
  // A write a window since closed had kept, sent by B and removed, while
  // another window wrote a moment before: it stays removed.
  await alike(A, B);
  await E(A, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hW = { method: 'PUT', rowId: 'hW', row: { id: 'hW' }, projectId: 'p1', _ts: Date.now(), _tab: 'a-window-since-closed' };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  ok('(B has heard of the closed window\'s write)', await until(async () => Boolean((await copyOf(B)).put_hW), 3000));
  await underIt(B, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hX = { method: 'PUT', rowId: 'hX', row: { id: 'hX' }, projectId: 'p1', _ts: Date.now() };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  await E(B, () => _walRemove('put_hW'));
  log = await logOf(B);
  ok('a closed window\'s write B sent and removed stays removed, though another window wrote a moment before',
    !log.put_hW && Boolean(log.put_hX), Object.keys(log));
  await E(B, () => _walRemove('put_hX'));

  // A removal made in A is not undone by a later write of a window that had read it.
  await E(A, e => _walAdd('put_hA2', e), entry('hA2'));
  const C = await open('C', { down: true });
  ok('(C, opened after, read A\'s write)', await until(async () => Boolean((await copyOf(C)).put_hA2), 3000), Object.keys(await copyOf(C)));
  await E(A, () => _walRemove('put_hA2'));
  const letGo = await until(async () => !(await copyOf(C)).put_hA2, 3000);
  await E(C, e => _walAdd('put_hC', e), entry('hC'));
  log = await logOf(C);
  ok('a write A removed is not put back by C\'s later write', !log.put_hA2 && Boolean(log.put_hC), Object.keys(log));
  ok('  C\'s copy let go of it once A removed it', letGo, Object.keys(await copyOf(C)));
  await E(C, () => _walRemove('put_hC'));

  // A newer save of an entry B removed, kept since by a window of an older
  // build (no window named, a later _ts): it stays.
  await alike(A, B);
  await E(B, e => _walAdd('put_hG', e), entry('hG'));
  await E(B, () => _walRemove('put_hG'));
  await alike(A, B);
  await E(A, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hG = { method: 'PUT', rowId: 'hG', row: { id: 'hG', labor_hours: '3' }, projectId: 'p1', _ts: Date.now() + 1000 };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  ok('(B has heard of the older build\'s newer save of the entry B removed)', await until(async () => Boolean((await copyOf(B)).put_hG), 3000),
    Object.keys(await copyOf(B)));
  await E(B, e => _walAdd('put_hB5', e), entry('hB5'));
  log = await logOf(B);
  ok('a newer save of an entry B removed, kept since by an older build, stays in the log', Boolean(log.put_hG && log.put_hB5), Object.keys(log));
  await E(B, () => { _walRemove('put_hB5'); _walRemove('put_hG'); });

  // A log kept per user (as the page did for a while before release), taken
  // over by B while another window's newest write has not reached B: kept.
  await alike(A, B);
  await underIt(B, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hV = { method: 'PUT', rowId: 'hV', row: { id: 'hV' }, projectId: 'p1', _ts: Date.now(), _tab: 'another-window' };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
    localStorage.setItem(_WAL_KEY + '/test.foreman.two', JSON.stringify({ put_hO: { method: 'PUT', rowId: 'hO', row: { id: 'hO' }, projectId: 'p1', _ts: Date.now() } }));
  });
  await E(B, () => _walAdoptPerUser());
  log = await logOf(B);
  ok('a log kept per user is taken over without wiping a write another window kept a moment before',
    Boolean(log.put_hO && log.put_hV) && !(await E(B, () => localStorage.getItem(_WAL_KEY + '/test.foreman.two'))), Object.keys(log));
  await E(B, () => { _walRemove('put_hO'); _walRemove('put_hV'); });

  // A window's own kept write changed in place (a ticket's or inventory
  // entry's change mirrored onto it, its _ts kept) while another window wrote
  // the log, that write in it as it was: the change stays.
  await alike(A, B);
  await E(A, e => _walAdd('put_hQ', e), entry('hQ'));
  await alike(A, B);
  await E(A, () => {
    const w = _walRead();
    w.put_hQ = { ...w.put_hQ, row: { id: 'hQ', labor_hours: '6' } };
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hR = { method: 'PUT', rowId: 'hR', row: { id: 'hR' }, projectId: 'p1', _ts: Date.now(), _tab: 'another-window' };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
    _walWrite(w);
  });
  log = await logOf(A);
  ok('a window\'s own write changed in place keeps the change, though another window wrote meanwhile',
    Boolean(log.put_hQ && log.put_hQ.row && log.put_hQ.row.labor_hours === '6' && log.put_hR), log.put_hQ);
  await E(A, () => { _walRemove('put_hQ'); _walRemove('put_hR'); });

  // Two windows keep a save of one entry in the same millisecond (no signal in
  // either): they settle on one save, and the log is not written back and forth.
  await alike(A, B);
  const E1 = await open('E1', { down: true });
  const E2 = await open('E2', { down: true });
  await E(A, () => { window.__walWrites = 0; window.addEventListener('storage', e => { if (e.key === _WAL_KEY) window.__walWrites++; }); });
  const at = Date.now() + 5000;
  await Promise.all([E1, E2].map(w => E(w, at => { const real = Date.now; window.__realNow = real; Date.now = () => at; }, at)));
  await Promise.all([E1, E2].map(w => E(w, e => _walAdd('put_hE', e), entry('hE'))));
  await Promise.all([E1, E2].map(w => E(w, () => { Date.now = window.__realNow; })));
  await sleep(2000);
  const writes = await E(A, () => window.__walWrites);
  const [c1, c2] = await Promise.all([copyOf(E1), copyOf(E2)]);
  ok('two windows keeping a save of one entry in the same millisecond do not write the log back and forth', writes <= 6, writes);
  ok('  they settle on one save of it', Boolean(c1.put_hE && c2.put_hE) && c1.put_hE._tab === c2.put_hE._tab
    && JSON.stringify((await logOf(A)).put_hE) === JSON.stringify(c1.put_hE), [c1.put_hE, c2.put_hE]);
  await E2.page.close();
  await E1.page.close();
  await E(A, () => _walRemove('put_hE'));

  // A window that wrote the whole log without having heard of the others'
  // last writes (a moment's lag between windows): what it wiped of a write
  // still owed, or put back of a write already sent, is set right.
  await E(A, e => _walAdd('put_hA3', e), entry('hA3'));
  await E(B, e => _walAdd('put_hB4', e), entry('hB4'));
  const allHave = await until(async () => {
    const c = await Promise.all([A, B, C].map(copyOf));
    return c.every(x => x.put_hA3 && x.put_hB4);
  }, 3000);
  const asItWas = await logOf(B);
  await E(B, () => _walRemove('put_hB4'));
  await until(async () => !(await copyOf(A)).put_hB4 && !(await copyOf(C)).put_hB4, 3000);
  const stale = { ...asItWas };
  delete stale.put_hA3;
  ok('(every window had both writes; the stale copy holds B\'s sent one, not A\'s owed one)', allHave && Boolean(stale.put_hB4), Object.keys(stale));
  await E(C, t => localStorage.setItem(_WAL_KEY, t), JSON.stringify(stale));
  ok('A\'s write still owed, wiped by a window that had not heard of it, is written back',
    await until(async () => Boolean((await logOf(A)).put_hA3), 3000), Object.keys(await logOf(A)));
  ok('B\'s write already sent, put back by that window, is removed again',
    await until(async () => !(await logOf(A)).put_hB4, 3000), Object.keys(await logOf(A)));
  await C.page.close();

  // A window that catches up late (busy, or in the background) still sees a
  // write that came and went: B saved the entry A had kept, newer, and it
  // landed. A does not put its own older one back, to be sent after.
  await E(A, e => _walAdd('put_hS', e), { ...entry('hS'), row: { id: 'hS', labor_hours: '9' } });
  await until(async () => Boolean((await copyOf(B)).put_hS), 3000);
  const busy = A.page.evaluate(() => { const end = Date.now() + 2500; while (Date.now() < end) { /* busy */ } });
  await sleep(300);
  await E(B, e => _walAdd('put_hS', e), { ...entry('hS'), row: { id: 'hS', labor_hours: '7' } });
  await sleep(150);
  await E(B, () => _walRemove('put_hS'));
  await busy;
  await sleep(500);
  ok('A, busy while B\'s newer save of the same entry came and went, drops its older one',
    await until(async () => !(await copyOf(A)).put_hS, 3000), (await copyOf(A)).put_hS);
  ok('  and the log does not get it back', !(await logOf(A)).put_hS && !(await logOf(B)).put_hS, (await logOf(A)).put_hS);
  // A browser that hands a window another window's writes late, once both
  // were made (the events say what each write left): taken up in turn, so a
  // newer save of A's entry that came and went is not undone by A.
  await alike(A, B);
  ok('a browser handing over writes late: A takes them up in turn and does not put its older save back', await E(A, () => {
    if (typeof _walSeen === 'undefined') return false;   // no such log before the change
    _walAdd('put_hT', { method: 'PUT', rowId: 'hT', row: { id: 'hT', labor_hours: '9' }, projectId: 'p1' });
    const s1 = _walSeen;
    const l2 = JSON.parse(s1);
    l2.put_hT = { ...l2.put_hT, row: { id: 'hT', labor_hours: '7' }, _ts: l2.put_hT._ts + 1000, _tab: 'another-window' };
    const s2 = JSON.stringify(l2);
    const l3 = JSON.parse(s2);
    delete l3.put_hT;
    const s3 = JSON.stringify(l3);
    localStorage.setItem(_WAL_KEY, s3);
    const fire = (o, n) => window.dispatchEvent(new StorageEvent('storage', { key: _WAL_KEY, oldValue: o, newValue: n, storageArea: localStorage }));
    fire(s1, s2);
    fire(s2, s3);
    return !_walRead().put_hT && !JSON.parse(localStorage.getItem(_WAL_KEY) || '{}').put_hT;
  }));

  // A save a window of an older build kept (no window named, written as that
  // build writes the log): sent as before, once.
  await alike(A, B);
  await E(A, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hU = { method: 'PUT', rowId: 'hU', row: { id: 'hU', labor_hours: '4' }, projectId: 'p1', _ts: Date.now() };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  ok('(B has heard of the older build\'s save)', await until(async () => Boolean((await copyOf(B)).put_hU), 3000));
  await online(B);
  await until(async () => arrived.some(x => x.id === 'hU') && !(await logOf(B)).put_hU, 5000);
  await sleep(1000);
  ok('an older build\'s save is sent once, and leaves the log',
    JSON.stringify(arrived.filter(x => x.id === 'hU').map(x => x.from)) === '["B"]' && !(await logOf(A)).put_hU, arrived);

  await E(A, () => { _walRemove('put_hA'); _walRemove('put_hA3'); });
  ok('(the log empty again)', await until(async () => Object.keys(await logOf(A)).length === 0, 3000), Object.keys(await logOf(A)));
  arrived.length = 0;

  // ── 2. A real failed save in A, a real save in B ────────────────────────
  A.down = true;
  await edit(A, 'r1', 9);
  const failA = await until(async () => /failed/i.test(await said(A)), 20000, 200);
  ok('(A\'s save of entry 1 failed, and is kept)', failA && Boolean((await logOf(A)).put_r1), [await said(A), Object.keys(await logOf(A))]);
  await edit(B, 'r2', 7);
  await until(async () => arrived.some(x => x.id === 'r2') && !(await logOf(B)).put_r2, 10000);
  log = await logOf(B);
  ok('B\'s save landed and left the log', arrived.some(x => x.from === 'B' && x.id === 'r2' && x.hours === '7') && !log.put_r2, [arrived, Object.keys(log)]);
  ok('A\'s failed save is still in the log after B saved', Boolean(log.put_r1 && log.put_r1.row && String(log.put_r1.row.labor_hours) === '9'), Object.keys(log));
  // B, told it is back online, leaves it to A: A is open.
  await E(B, () => { const real = Date.now; Date.now = () => real() + 60 * 1000; });
  await online(B);
  await sleep(1500);
  ok('B does not send A\'s kept save while A is open', !arrived.some(x => x.id === 'r1'), arrived);
  ok('  nor counts it among its own unsaved rows (A\'s save light says so)', !/unsaved/i.test(await said(B)), await said(B));
  // The log's leave-page warning, as the browser asks for it (other parts
  // of the page warn of their own unsent changes: not counted here).
  const warned = await leaveLines(B);
  ok('  nor warns of it when B is closed', leaveAt > 0 && !warned.some(n => n > leaveAt && n < leaveAt + 12), [leaveAt, warned]);
  A.down = false;
  await online(A);
  await until(async () => arrived.some(x => x.id === 'r1') && Object.keys(await logOf(A)).length === 0, 15000);
  const r1s = arrived.filter(x => x.id === 'r1' && x.hours === '9');
  ok('A sends it again once the server answers: it arrives once', r1s.length === 1 && r1s[0].from === 'A', arrived);
  ok('  the server has it', String(stored.get('r1').labor_hours) === '9', stored.get('r1'));
  ok('  and the log is empty', Object.keys(await logOf(B)).length === 0, Object.keys(await logOf(B)));

  // ── 3. A window closed with a failed save kept ──────────────────────────
  arrived.length = 0;
  A.down = true;
  await edit(A, 'r3', 5);
  await until(async () => /failed/i.test(await said(A)), 20000, 200);
  ok('(A\'s save of entry 3 failed, and is kept)', Boolean((await logOf(A)).put_r3), Object.keys(await logOf(A)));
  await A.page.close();
  await edit(B, 'r4', 6);
  await until(async () => arrived.some(x => x.id === 'r4') && !(await logOf(B)).put_r4, 10000);
  log = await logOf(B);
  ok('A closed: its kept save stays in the log after B saves', Boolean(log.put_r3), Object.keys(log));
  // Two minutes on, B takes it over.
  ok('(A\'s hold on its writes let go once it closed)', await closedLetGo(B));
  await E(B, () => { const real = Date.now; Date.now = () => real() + 3 * 60 * 1000; });
  await online(B);
  await until(async () => arrived.some(x => x.id === 'r3') && Object.keys(await logOf(B)).length === 0, 15000);
  const r3s = arrived.filter(x => x.id === 'r3' && x.hours === '5');
  ok('B sends it after the wait: it arrives once', r3s.length === 1 && r3s[0].from === 'B', arrived);
  ok('  and the log is empty', Object.keys(await logOf(B)).length === 0, Object.keys(await logOf(B)));

  // ── 4. An older kept save, both windows back online at once ─────────────
  arrived.length = 0;
  const A2 = await open('A2');
  await E(A2, () => { const real = Date.now; Date.now = () => real() + 3 * 60 * 1000; });
  A2.down = true;
  await edit(A2, 'r1', 11);
  await until(async () => /failed/i.test(await said(A2)), 20000, 200);
  ok('(A2\'s save failed, and is kept; B has heard of it)', await until(async () => Boolean((await copyOf(B)).put_r1), 3000), Object.keys(await copyOf(B)));
  // Both a further three minutes on: the write is old to both.
  await Promise.all([A2, B].map(w => E(w, () => { const real = Date.now; Date.now = () => real() + 3 * 60 * 1000; })));
  A2.down = false;
  await Promise.all([online(A2), online(B)]);
  await until(async () => arrived.some(x => x.id === 'r1') && Object.keys(await logOf(B)).length === 0, 15000);
  await sleep(1500);
  const r1b = arrived.filter(x => x.id === 'r1' && x.hours === '11');
  ok('sent once, by the window that kept it (still open)', r1b.length === 1 && r1b[0].from === 'A2', arrived);
  ok('  and the log is empty', Object.keys(await logOf(B)).length === 0, Object.keys(await logOf(B)));
  await A2.page.close();

  // ── 5. A closed window's kept save, two windows back online at once ─────
  arrived.length = 0;
  const A3 = await open('A3', { down: true });
  await edit(A3, 'r2', 12);
  await until(async () => /failed/i.test(await said(A3)), 20000, 200);
  ok('(A3\'s save failed, and is kept)', Boolean((await logOf(A3)).put_r2), Object.keys(await logOf(A3)));
  await A3.page.close();
  ok('(A3\'s hold on its writes let go once it closed)', await closedLetGo(B));
  // A window opened with a write owed for entry 2 leaves that entry off its
  // table until the write lands (the row loader's rule for a write owed).
  const C2 = await open('C2', { down: true, rows: 3 });
  ok('(C2, opened after A3 closed, has the write and left it while fresh)', Boolean((await copyOf(C2)).put_r2) && !arrived.length,
    [Object.keys(await copyOf(C2)), arrived]);
  C2.down = false;
  // B's clock is already minutes on; C2's too now: the write is old to both.
  await E(C2, () => { const real = Date.now; Date.now = () => real() + 6 * 60 * 1000; });
  answerMs = 1500;
  await Promise.all([online(B), online(C2)]);
  await until(async () => arrived.some(x => x.id === 'r2') && Object.keys(await logOf(B)).length === 0, 15000);
  await sleep(1500);
  answerMs = 0;
  const r2s = arrived.filter(x => x.id === 'r2' && x.hours === '12');
  ok('sent once, by one of the two windows', r2s.length === 1, arrived);
  ok('  and the log is empty', Object.keys(await logOf(B)).length === 0 && Object.keys(await logOf(C2)).length === 0, Object.keys(await logOf(B)));

  // A closed window's kept save, saved again in another window while B was
  // about to send it (B slow a moment, asking which windows are open): B
  // leaves it, and the newer save alone arrives.
  arrived.length = 0;
  const A5 = await open('A5', { down: true });
  await edit(A5, 'r4', 14);
  await until(async () => /failed/i.test(await said(A5)), 20000, 200);
  await A5.page.close();
  ok('(A5\'s save failed and is kept; A5 closed and let go)', Boolean((await logOf(B)).put_r4) && await closedLetGo(B), Object.keys(await logOf(B)));
  await E(B, () => {
    const q = navigator.locks.query.bind(navigator.locks);
    navigator.locks.query = () => new Promise(r => setTimeout(r, 2000)).then(q);
  });
  await online(B);
  await sleep(300);
  C2.down = true;
  await edit(C2, 'r4', 15);
  await sleep(3000);
  ok('B does not send the older save of an entry saved again meanwhile', !arrived.some(x => x.id === 'r4' && x.hours === '14'), arrived);
  await until(async () => /failed/i.test(await said(C2)), 20000, 200);
  C2.down = false;
  await online(C2);
  await until(async () => arrived.some(x => x.id === 'r4') && Object.keys(await logOf(C2)).length === 0, 15000);
  await sleep(1000);
  ok('  the newer save arrives once, from C2', JSON.stringify(arrived.filter(x => x.id === 'r4').map(x => [x.from, x.hours])) === '[["C2","15"]]', arrived);
  await C2.page.close();
  await B.page.close();

  const fromHours = id => JSON.stringify(arrived.filter(x => x.id === id).map(x => [x.from, x.hours]));
  const settled = async w => { await sleep(300); await w.page.waitForFunction(() => !_walReplaying, null, { timeout: 30000 }); };
  const shift = (w, ms) => E(w, ms => { const real = Date.now; Date.now = () => real() + ms; }, ms);
  // A part's windows closed, the last one emptying the log first: the next
  // part starts from an empty log, whatever this one left.
  const done = async (...ws) => {
    for (const w of ws.slice(0, -1)) await w.page.close();
    const last = ws[ws.length - 1];
    await E(last, () => localStorage.removeItem(_WAL_KEY));
    await last.page.close();
  };

  // ── 6. A window's lock slow to come; a browser with no locks ───────────
  arrived.length = 0;
  const A4 = await open('A4', { down: true, slowTabLock: true });
  const B4 = await open('B4');
  await edit(A4, 'r3', 13);
  ok('(B4 has heard of A4\'s kept save; A4\'s lock has not come yet)',
    await until(async () => Boolean((await copyOf(B4)).put_r3), 3000)
      && await E(B4, async () => !navigator.locks || !(await navigator.locks.query()).held.some(l => /#tab:/.test(l.name))),
    Object.keys(await copyOf(B4)));
  await online(B4);
  await sleep(1500);
  ok('B4 leaves A4\'s fresh kept save to A4, though A4\'s lock has not come yet', !arrived.some(x => x.id === 'r3'), arrived);
  await until(async () => /failed/i.test(await said(A4)), 20000, 200);
  A4.down = false;
  await online(A4);
  await until(async () => arrived.some(x => x.id === 'r3') && !(await logOf(A4)).put_r3, 15000);
  await sleep(1000);
  ok('  A4 sends it: it arrives once', JSON.stringify(arrived.filter(x => x.id === 'r3').map(x => [x.from, x.hours])) === '[["A4","13"]]', arrived);
  await A4.page.close();
  await B4.page.close();

  // A browser with no locks to say which windows are open: as before, a
  // window sends what the log holds as it loads. A7 holds a save it cannot
  // send (no signal, or its sign-in gone): B5, opened after, sends it once as
  // it loads, and not again at each resend though A7 writes it back.
  arrived.length = 0;
  const A7 = await open('A7', { down: true, noLocks: true });
  await edit(A7, 'r1', 17);
  await until(async () => /failed/i.test(await said(A7)), 20000, 200);
  ok('(no locks: A7\'s save failed and is kept)', Boolean((await logOf(A7)).put_r1), Object.keys(await logOf(A7)));
  const B5 = await open('B5', { noLocks: true, rows: 3 });
  await until(async () => arrived.some(x => x.id === 'r1'), 5000);
  for (let i = 0; i < 3; i++) { await online(B5); await settled(B5); await sleep(700); }
  ok('with no locks, a window opened beside one holding a save it cannot send sends it once as it loads, not at every resend',
    fromHours('r1') === '[["B5","17"]]', arrived);
  ok('  the window that kept it still holds it, as its own', Boolean((await logOf(A7)).put_r1), Object.keys(await logOf(A7)));
  A7.down = false;
  await online(A7);
  await until(async () => arrived.filter(x => x.id === 'r1').length > 1 && !(await logOf(A7)).put_r1, 15000);
  ok('  and sends it itself once it can', fromHours('r1') === '[["B5","17"],["A7","17"]]', arrived);
  await A7.page.close();
  // A closed window's kept save: left for the next load of the page.
  arrived.length = 0;
  const A7b = await open('A7b', { down: true, noLocks: true });
  await edit(A7b, 'r2', 17);
  await until(async () => /failed/i.test(await said(A7b)), 20000, 200);
  ok('(no locks: A7b\'s save failed and is kept; B5 has heard of it)', await until(async () => Boolean((await copyOf(B5)).put_r2), 3000), Object.keys(await copyOf(B5)));
  await A7b.page.close();
  await online(B5);
  await settled(B5);
  await sleep(700);
  ok('with no locks, a closed window\'s kept save is left by a window already open', !arrived.some(x => x.id === 'r2'), arrived);
  const C5 = await open('C5', { noLocks: true, rows: 3 });
  await until(async () => arrived.some(x => x.id === 'r2') && !(await logOf(C5)).put_r2, 5000);
  await sleep(700);
  ok('  the next load of the page sends it, once', fromHours('r2') === '[["C5","17"]]', arrived);
  ok('  and the log is empty', Object.keys(await logOf(B5)).length === 0, Object.keys(await logOf(B5)));
  // Part 7 starts from an empty log, whatever came before.
  await E(B5, () => localStorage.removeItem(_WAL_KEY));
  await C5.page.close();
  await B5.page.close();

  // ── 7. A window reloaded with a failed save kept ────────────────────────
  // The tab's load before kept it: this load sends it at once, as its own.
  arrived.length = 0;
  const A6 = await open('A6', { down: true });
  await edit(A6, 'r1', 16);
  await until(async () => /failed/i.test(await said(A6)), 20000, 200);
  ok('(A6\'s save failed, and is kept)', Boolean((await logOf(A6)).put_r1), Object.keys(await logOf(A6)));
  A6.down = false;
  await A6.page.reload();
  await A6.page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 1
    && typeof _walRead === 'function' && !_walReplaying, null, { timeout: 30000 });
  ok('(the load before let go of its writes)', await closedLetGo(A6));
  await online(A6);
  await until(async () => arrived.some(x => x.id === 'r1') && !(await logOf(A6)).put_r1, 5000);
  await sleep(1000);
  ok('reloaded, the window sends the save its load before kept at once: it arrives once',
    JSON.stringify(arrived.filter(x => x.id === 'r1').map(x => [x.from, x.hours])) === '[["A6","16"]]' && !(await logOf(A6)).put_r1, arrived);
  await done(A6);

  // ── 8. A window's own resend fails, then the server answers ────────────
  // Its claim on the save goes as the failed resend ends: told it is back
  // online a moment later, it sends the save then, not at a resend 30 s on.
  arrived.length = 0;
  const A8 = await open('A8', { down: true });
  await edit(A8, 'r2', 18);
  await until(async () => /failed/i.test(await said(A8)), 20000, 200);
  await online(A8);
  await settled(A8);
  ok('(A8\'s resend failed too; the save is still kept)', Boolean((await logOf(A8)).put_r2) && !arrived.length, [Object.keys(await logOf(A8)), arrived]);
  A8.down = false;
  await online(A8);
  await until(async () => arrived.some(x => x.id === 'r2'), 2500);
  ok('a window\'s own save is sent at its next resend, straight after a failed one: it arrives once', fromHours('r2') === '[["A8","18"]]', arrived);
  ok('  and the log is empty', await until(async () => !(await logOf(A8)).put_r2, 3000), Object.keys(await logOf(A8)));
  await done(A8);

  // ── 9. A window that hears another's writes late ───────────────────────
  // A9 sends its save and lets go of it; B9 hears of that 3 s late (the lock
  // let go reaches it first), and is told it is back online meanwhile: it
  // does not send the save again.
  arrived.length = 0;
  const A9 = await open('A9', { down: true });
  const B9 = await open('B9');
  await edit(A9, 'r3', 19);
  await until(async () => /failed/i.test(await said(A9)), 20000, 200);
  ok('(B9 has heard of A9\'s kept save)', await until(async () => Boolean((await copyOf(B9)).put_r3), 3000), Object.keys(await copyOf(B9)));
  await shift(B9, 60 * 1000);
  await E(B9, () => window.__walLag(3000, true));
  A9.down = false;
  await online(A9);
  await until(async () => arrived.some(x => x.id === 'r3') && !(await logOf(A9)).put_r3, 15000);
  await settled(A9);
  const aLetGo = await until(() => E(B9, async () => !(await navigator.locks.query()).held.some(l => /#tab:/.test(l.name) && !l.name.endsWith('#tab:' + _WAL_TAB))), 2000, 50);
  await online(B9);
  await sleep(1500);
  ok('(B9 had not heard yet, and A9 had let go of its lock)', aLetGo && Boolean((await copyOf(B9)).put_r3), Object.keys(await copyOf(B9)));
  ok('a window that hears late of a save another sent does not send it again', fromHours('r3') === '[["A9","19"]]', arrived);
  await sleep(2500);
  await E(B9, () => window.__walLag(null));
  ok('  and lets go of it once it hears', await until(async () => !(await copyOf(B9)).put_r3, 3000), Object.keys(await copyOf(B9)));
  // B9 hears nothing at all of A9's writes: told it is back online once A9
  // has long let go, it reads the log as stored before it sends.
  arrived.length = 0;
  A9.down = true;
  await edit(A9, 'r3', 20);
  await until(async () => /failed/i.test(await said(A9)), 20000, 200);
  ok('(B9 has heard of A9\'s new kept save)', await until(async () => Boolean((await copyOf(B9)).put_r3), 3000), Object.keys(await copyOf(B9)));
  await E(B9, () => window.__walLag(-1));
  A9.down = false;
  await online(A9);
  await until(async () => arrived.some(x => x.id === 'r3') && !(await logOf(A9)).put_r3, 15000);
  await settled(A9);
  await sleep(5500);
  await online(B9);
  await settled(B9);
  await sleep(500);
  ok('a window that heard nothing of a save another sent reads the log before it sends: not sent again', fromHours('r3') === '[["A9","20"]]', arrived);
  await E(B9, () => window.__walLag(null));
  await done(B9, A9);

  // ── 10. A tab copied while the first holds a failed save ───────────────
  // The copy carries the first tab's name in its session (as a reload does):
  // it leaves the save to the first tab while that one is open, and does not
  // ask "Leave site?" for it.
  arrived.length = 0;
  const A10 = await open('A10', { down: true });
  await edit(A10, 'r3', 21);
  await until(async () => /failed/i.test(await said(A10)), 20000, 200);
  const nameA10 = await E(A10, () => sessionStorage.getItem('fct_dr_wal_tab'));
  const D10 = await open('D10', { session: nameA10 || 'none', rows: 3 });
  ok('(D10, a copy of tab A10, carries its name and has heard of its save)',
    Boolean(nameA10) && await E(D10, n => typeof _WAL_TAB_BEFORE !== 'undefined' && _WAL_TAB_BEFORE === n, nameA10) && Boolean((await copyOf(D10)).put_r3),
    [nameA10, Object.keys(await copyOf(D10))]);
  await shift(D10, 60 * 1000);
  await online(D10);
  await settled(D10);
  await sleep(500);
  ok('a copied tab leaves the first tab\'s save to it while it is open', !arrived.some(x => x.id === 'r3'), arrived);
  ok('  and does not ask "Leave site?" for it', !(await leaveAsks(D10)), await leaveLines(D10));
  ok('  the first tab does', await leaveAsks(A10), await leaveLines(A10));
  A10.down = false;
  await online(A10);
  await until(async () => arrived.some(x => x.id === 'r3') && !(await logOf(A10)).put_r3, 15000);
  await sleep(1000);
  ok('  the first tab sends it: it arrives once', fromHours('r3') === '[["A10","21"]]', arrived);
  await done(D10, A10);

  // ── 11. A newer save of an entry kept while an older one is out ────────
  // A11 closed with a failed save of entry 1. B11 takes it over, and the
  // server is slow to answer; meanwhile C11 saves entry 1 again, fails (no
  // signal) and closes. The newer save stays in the log, and arrives after.
  arrived.length = 0;
  const B11 = await open('B11');
  const C11 = await open('C11', { down: true });
  const A11 = await open('A11', { down: true });
  await edit(A11, 'r1', 22);
  await until(async () => /failed/i.test(await said(A11)), 20000, 200);
  await A11.page.close();
  ok('(A11 closed with its save kept, and let go)', Boolean((await logOf(B11)).put_r1) && await closedLetGo(B11), Object.keys(await logOf(B11)));
  await shift(B11, 3 * 60 * 1000);
  answerMs = 4000;
  await online(B11);
  await until(() => arrived.some(x => x.id === 'r1'), 5000, 50);
  await edit(C11, 'r1', 23);
  ok('(B11 has heard of C11\'s newer save while its own send is out)',
    await until(async () => { const e = (await copyOf(B11)).put_r1; return Boolean(e && e.row && e.row.labor_hours === '23'); }, 2500, 50),
    (await copyOf(B11)).put_r1);
  await C11.page.close({ runBeforeUnload: false });
  await settled(B11);
  answerMs = 0;
  log = await logOf(B11);
  ok('a newer save of an entry, kept while an older one was out, stays in the log when the older one lands',
    fromHours('r1') === '[["B11","22"]]' && Boolean(log.put_r1 && log.put_r1.row && log.put_r1.row.labor_hours === '23'), [arrived, log.put_r1]);
  ok('(C11 let go once it closed)', await closedLetGo(B11));
  await online(B11);
  await until(async () => arrived.filter(x => x.id === 'r1').length > 1 && !(await logOf(B11)).put_r1, 15000);
  await sleep(500);
  ok('  and arrives after, once', fromHours('r1') === '[["B11","22"],["B11","23"]]' && String(stored.get('r1').labor_hours) === '23', arrived);
  await done(B11);
  // One window: an older save of an entry answered after a newer save of it
  // failed. The newer stays in the log, and is sent.
  arrived.length = 0;
  const A11b = await open('A11b');
  answerMs = 3000;
  await edit(A11b, 'r2', 24);
  await until(() => arrived.some(x => x.id === 'r2'), 3000, 50);
  A11b.down = true;
  await edit(A11b, 'r2', 25);
  await until(async () => /failed/i.test(await said(A11b)), 20000, 200);
  answerMs = 0;
  log = await logOf(A11b);
  ok('one window: a newer save of an entry stays in the log when an older one lands after it failed',
    Boolean(log.put_r2 && log.put_r2.row && log.put_r2.row.labor_hours === '25'), [arrived, log.put_r2]);
  A11b.down = false;
  await online(A11b);
  await until(async () => arrived.filter(x => x.id === 'r2').length > 1 && !(await logOf(A11b)).put_r2, 15000);
  ok('  and is sent', fromHours('r2') === '[["A11b","24"],["A11b","25"]]' && String(stored.get('r2').labor_hours) === '25', arrived);
  await done(A11b);

  // ── 12. A closed window's save another tried and failed to send ────────
  arrived.length = 0;
  const B12 = await open('B12', { down: true });
  const A12 = await open('A12', { down: true });
  await edit(A12, 'r4', 26);
  await until(async () => /failed/i.test(await said(A12)), 20000, 200);
  await A12.page.close();
  ok('(A12 closed with its save kept, and let go)', Boolean((await logOf(B12)).put_r4) && await closedLetGo(B12), Object.keys(await logOf(B12)));
  await shift(B12, 3 * 60 * 1000);
  await online(B12);
  await settled(B12);
  ok('a closed window\'s save that this window tried and failed to send: its light says it is unsaved', /1 unsaved/i.test(await said(B12)), await said(B12));
  ok('  and its leave question asks', await leaveAsks(B12), await leaveLines(B12));
  B12.down = false;
  await online(B12);
  await until(async () => arrived.some(x => x.id === 'r4') && !(await logOf(B12)).put_r4, 15000);
  ok('  sent once it can, once', fromHours('r4') === '[["B12","26"]]', arrived);
  ok('  and asks no more', !(await leaveAsks(B12)), await leaveLines(B12));
  await done(B12);

  // ── 13. A window below level 3, beside a level 3 window's failed save ──
  // The save carries the row's pay rate. Sent from the lower window it would
  // go without it (_drOut), and the rate change would be lost: it is left to
  // a window that may send it. An older build's save with money likewise.
  arrived.length = 0;
  const L13 = await open('L13');
  // As a level 1 or level 2 sign-in's page: job money left out of what it sends.
  await E(L13, () => { perm.canSeeJobCost = false; });
  const A13 = await open('A13', { down: true });
  await edit(A13, 'r2', 27);
  await until(async () => /failed/i.test(await said(A13)), 20000, 200);
  log = await logOf(A13);
  ok('(A13\'s save failed and is kept, the pay rate in it)', Boolean(log.put_r2 && log.put_r2.row && String(log.put_r2.row.rate) === '40'), log.put_r2);
  await A13.page.close();
  await E(L13, () => {
    const now = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    now.put_hM = { method: 'PUT', rowId: 'hM', row: { id: 'hM', labor_hours: '3', rate: '55' }, projectId: 'p1', _ts: Date.now() - 60 * 1000 };
    localStorage.setItem(_WAL_KEY, JSON.stringify(now));
  });
  ok('(A13 closed and let go)', await closedLetGo(L13));
  await shift(L13, 3 * 60 * 1000);
  await online(L13);
  await settled(L13);
  await sleep(500);
  ok('a window below level 3 does not send a closed window\'s save that carries job money', !arrived.some(x => x.id === 'r2'), arrived);
  ok('  nor an older build\'s save that carries it', !arrived.some(x => x.id === 'hM'), arrived);
  ok('  both stay in the log', Boolean((await logOf(L13)).put_r2 && (await logOf(L13)).put_hM), Object.keys(await logOf(L13)));
  const N13 = await open('N13', { rows: 3 });
  await shift(N13, 3 * 60 * 1000);
  await online(N13);
  await until(async () => arrived.some(x => x.id === 'r2') && !(await logOf(N13)).put_r2 && !(await logOf(N13)).put_hM, 15000);
  await sleep(1000);
  const r2n = arrived.filter(x => x.id === 'r2'), hMn = arrived.filter(x => x.id === 'hM');
  ok('  a level 3 window sends them, rate and all: each arrives once',
    r2n.length === 1 && r2n[0].from === 'N13' && r2n[0].rate === '40' && hMn.length === 1 && hMn[0].from === 'N13' && hMn[0].rate === '55', arrived);
  await done(N13, L13);

  // ── 14. A window the server refuses (403) ──────────────────────────────
  // B14's sign-in lost its access to the division while it was open. It
  // takes a closed window's save over and is refused: the save stays in the
  // log for a window that may send it, and B14 does not send it again.
  arrived.length = 0;
  const B14 = await open('B14', { refuse: true });
  const A14 = await open('A14', { down: true });
  await edit(A14, 'r3', 28);
  await until(async () => /failed/i.test(await said(A14)), 20000, 200);
  await A14.page.close();
  ok('(A14 closed with its save kept, and let go)', Boolean((await logOf(B14)).put_r3) && await closedLetGo(B14), Object.keys(await logOf(B14)));
  await shift(B14, 3 * 60 * 1000);
  await online(B14);
  await settled(B14);
  ok('(B14 sent it and was refused)', refusedAt.filter(x => x.id === 'r3').length === 1, refusedAt);
  ok('a window refused by the server leaves another window\'s save in the log', Boolean((await logOf(B14)).put_r3), Object.keys(await logOf(B14)));
  await online(B14);
  await settled(B14);
  ok('  and does not send it again', refusedAt.filter(x => x.id === 'r3').length === 1, refusedAt);
  const N14 = await open('N14', { rows: 3 });
  await shift(N14, 3 * 60 * 1000);
  await online(N14);
  await until(async () => arrived.some(x => x.id === 'r3') && !(await logOf(N14)).put_r3, 15000);
  ok('  a window that may send it does: it arrives once', fromHours('r3') === '[["N14","28"]]', arrived);
  await done(N14, B14);

  // ── 15. An entry deleted at the office while another window owes it ────
  // A15's save of entry 4 fails; the office deletes the entry; A15's save is
  // refused as deleted. B15, which held A15's save, drops the entry with no
  // Reload: no read names the deletion after the feed's two minutes.
  arrived.length = 0;
  const B15 = await open('B15');
  const A15 = await open('A15', { down: true });
  await edit(A15, 'r4', 29);
  await until(async () => /failed/i.test(await said(A15)), 20000, 200);
  ok('(B15 has heard of A15\'s kept save)', await until(async () => Boolean((await copyOf(B15)).put_r4), 3000), Object.keys(await copyOf(B15)));
  await shift(B15, 3 * 60 * 1000);
  stored.delete('r4');
  deleted.add('r4');
  const onB = () => E(B15, () => projectsList[0].dailyRows.some(r => String(r.id) === 'r4'));
  ok('(the office deleted entry 4; B15 still shows it)', await onB());
  A15.down = false;
  await online(A15);
  await until(async () => !(await logOf(A15)).put_r4, 15000);
  ok('(A15\'s save was refused as deleted and left the log)', !(await logOf(A15)).put_r4 && !arrived.some(x => x.id === 'r4'), [Object.keys(await logOf(A15)), arrived]);
  ok('an entry deleted while another window owed a save of it leaves this window once that save is refused',
    await until(async () => !(await onB()), 5000), await E(B15, () => projectsList[0].dailyRows.map(r => r.id)));
  await done(A15, B15);

  ok('no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) await run(browser, cfg);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
