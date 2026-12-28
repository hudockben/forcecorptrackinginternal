#!/usr/bin/env node
'use strict';
/**
 * The job pages' purchase-order blocks after PR 3, G1, in a real browser:
 * tracker.html, paving.html and kiewit-pinetree.html (kiewit-mansio.html is
 * built from the last, and scripts/build-kiewit-mansio.js --check keeps it so).
 *
 *   - Numbering skips retired numbers. The list is read with ?retired=1, and
 *     nextPONumber() follows the Purchase Orders page's rule: one past the
 *     list's highest (or the retired run), then past every retired number. A
 *     deleted PO-0043 with PO-0042 the highest on the list gives PO-0044
 *     (before this, PO-0043 again).
 *   - A single-order POST answered "deleted" or "moved" (createPOFromDaily on
 *     every page, fctCreatePurchaseOrder on tracker) puts no order on the list
 *     and says so in the save banner, in _poTakeDropped's words (before this,
 *     the order was pushed as if stored).
 *   - A change confirmed from a Mathis card posts { kind, division, ids } on
 *     the 'fct-records' channel: an order of the page's division is read now
 *     (with the retired numbers); the Turf page also reads the Procurement
 *     sheet again for 'procurement' and the supplier contacts for
 *     'supplier-contact'. Another division's message is ignored, and nothing
 *     is read while a box has the focus: it waits for the focus to leave.
 *     FCT_RECORDS_LISTENS says which kinds each page reads again.
 *   - PR 3, G2: a 'deadline' message of the page's division reads the Home
 *     tab's deadlines again while Home is showing (and nothing otherwise),
 *     and the Schedule's (a job with no end date takes its deadline from
 *     them) while the Schedule is showing, else when it is next opened; an
 *     'equipment-hours' message of the division 'company' drops the
 *     equipment figures (EquipCost.invalidate); and the pages list 'doc',
 *     'deadline' and 'equipment-hours' in FCT_RECORDS_LISTENS.
 *   - PR 3, G3: a saved custom report ('custom-report') or report contact
 *     ('report-contact') of the page's division, and the company's report
 *     branding ('branding', division 'company'), are handed to Custom
 *     Reporting (FCTCustomReports.recordsChanged), which reads them again
 *     where its tab is showing; the pages list the three.
 *
 *   - A page loaded new while the browser holds an older copy of a shared
 *     script (cached at the URL it was pinned at before its hook): the page
 *     asks for the script at its new pin, so each kind in its
 *     FCT_RECORDS_LISTENS has its hook (procurement.js?v=2 on tracker.html,
 *     PR 3, G1; equipment-cost.js?v=4 on the job pages, executive.html and
 *     quarry.html, G2; custom-reports.js?v=3 on the job pages, G3).
 *
 * Run: node scripts/test-mathis-records-jobpages-browser.js
 *      (skips cleanly when playwright is not installed; PW_CHROMIUM picks the browser binary)
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');

const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 4000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v || Date.now() > end) return v;
    await sleep(50);
  }
}

const PROJECT = { id: 'p1', 'project-name': 'Hollow Creek Fields', 'job-number': '26301', status: 'In Progress',
  bidItems: [{ id: 'b1', cost_code: 'Base', sub_code: 'Stone', unit: 'TON', quantity: '500' }] };
const order = (id, num) => ({ id, po_number: num, title: 'Stone', supplier: 'Granite Ridge Supply', status: 'pending',
  date_created: '2026-12-01', project_id: 'p1', cost_code: 'Base', sub_code: 'Stone', notes: '', lines: [] });

async function openPage(browser, file, division, { storage = {} } = {}) {
  const W = { pos: [order('o41', 'PO-0041'), order('o42', 'PO-0042')], retired: ['PO-0043'], retiredThrough: 0,
    poGets: [], posts: [], postAnswer: null, procGets: 0, scGets: 0, dlGets: [] };
  const ctx = await browser.newContext({ viewport: { width: 1474, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  const user = { id: 7, username: 'ada', name: 'Ada', role: 'admin', companyCode: 'FCT', divisionRoles: { [division]: 'admin' }, allowedDivisions: [division] };
  await page.addInitScript(({ user, division, storage }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    const scope = '@' + encodeURIComponent(user.companyCode) + '/' + encodeURIComponent(user.username);
    for (const [k, v] of Object.entries(storage)) localStorage.setItem(/^fct_proc_/.test(k) ? k + scope : k, v);
  }, { user, division, storage });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname;
    const m = req.method();
    const q = Object.fromEntries(u.searchParams);
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/purchase-orders') {
      if (m === 'GET') {
        W.poGets.push(q);
        const out = { purchaseOrders: JSON.parse(JSON.stringify(W.pos)), updatedAt: '2026-12-01T00:00:00.000Z' };
        if (q.retired === '1') {
          out.retiredNumbers = W.retired.slice();
          if (W.retiredThrough) out.retiredThrough = W.retiredThrough;
        }
        return send(200, out);
      }
      if (m === 'POST' && body && body.purchaseOrder) {
        W.posts.push(body.purchaseOrder);
        if (W.postAnswer) return send(200, W.postAnswer);
        W.pos.push(body.purchaseOrder);
        return send(200, { ok: true, purchaseOrder: body.purchaseOrder, rows: [] });
      }
      return send(200, { ok: true, updatedAt: '2026-12-01T00:00:00.000Z' });
    }
    if (p === '/api/procurement') {
      if (m === 'GET' && !q.action) W.procGets++;
      if (m === 'GET' && q.action === 'materials') return send(200, { ok: true, materials: [], canEdit: true });
      if (m === 'GET' && q.action === 'breakdowns') return send(200, { ok: true, breakdowns: [] });
      return send(200, { ok: true, items: [], canEdit: true });
    }
    if (p === '/api/supplier-contacts') {
      if (m === 'GET') W.scGets++;
      return send(200, { ok: true, contacts: [{ id: 'sc1', supplier_name: 'Granite Ridge Supply', name: 'Robin Vale', email: 'robin@granite.example', phone: '', updated_at: '2026-12-01T00:00:00.000Z' }], canEdit: true });
    }
    if (p === '/api/daily-rows') return m === 'GET' ? send(200, { rows: [], hasMore: false }) : send(200, { ok: true });
    if (p === '/api/deadlines') {
      if (m === 'GET') W.dlGets.push(q.division);
      return send(200, { deadlines: [{ id: 1, message: 'Seed walk', deadline_date: '2027-01-15', project_name: 'Hollow Creek Fields', author_user: 'ada', created_at: '2026-12-01T00:00:00.000Z' }].concat(W.dlExtra || []) });
    }
    const value = k => {
      if (/_projects_index$/.test(k)) return ['p1'];
      if (/_project_p1$/.test(k)) return PROJECT;
      if (/_lists$/.test(k)) return { suppliers: [{ name: 'Granite Ridge Supply', state: '', address: '', phone: '', website: '' }], employees: [], equipment: [], _crm_lists_seeded: true };
      return null;
    };
    if (p === '/api/data/_batch') {
      const values = {};
      for (const k of (q.keys || '').split(',')) { const v = value(k); if (v != null) values[k] = v; }
      return send(200, { values });
    }
    if (m === 'GET' && /^\/api\/data\/[^/]*_lists$/.test(p)) W.listGets = (W.listGets || 0) + 1;
    if (m === 'GET' && /^\/api\/data\/fct_(?:[a-z]+_)?fin_settings$/.test(p)) W.finGets = (W.finGets || 0) + 1;
    if (m === 'GET' && /^\/api\/data\/fct_(?:paving_)?crm_people$/.test(p)) W.crmGets = (W.crmGets || 0) + 1;
    if (p.startsWith('/api/data/')) return send(200, m === 'GET' ? { value: value(p.slice('/api/data/'.length)), updated_at: '2026-12-01T00:00:00.000Z' } : { ok: true });
    if (p === '/api/documents') return send(200, { documents: [], folders: [], counts: {} });
    return send(200, {});
  });
  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 1 && typeof _poLoadOk !== 'undefined' && _poLoadOk,
    null, { timeout: 25000 });
  // The start-up backfill of the older rows (2 s after the recent ones) and a
  // redraw of the job figures it put off (a box had the caret) land before
  // any check: with Home showing, that redraw reads the deadlines again, and
  // one landing in a check's window was counted as that check's read.
  // _drBackfillDone is a promise the row loader puts in place as it ends
  // (_drBackfillGen counts its runs): until then it is the resolved one the
  // page starts with, so the loader is waited for first.
  await page.waitForFunction(() => _drBackfillGen > 0, null, { timeout: 25000 });
  await page.evaluate(() => _drBackfillDone);
  await page.waitForFunction(() => _jobFiguresTimer === null, null, { timeout: 10000 });
  await sleep(400);
  return { page, ctx, W, errors };
}

const post = (page, d) => page.evaluate(d => new BroadcastChannel('fct-records').postMessage(d), d);
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});

async function pageChecks(browser, file, division) {
  console.log(`\n[${file}]`);
  const { page, ctx, W, errors } = await openPage(browser, file, division);

  // ── Retired numbers ──
  ok('the list is read with the retired numbers (?retired=1)', W.poGets.some(q => q.retired === '1' && q.division === division), W.poGets);
  const next = await page.evaluate(() => nextPONumber());
  ok('a deleted PO-0043 with PO-0042 the highest on the list: the next number is PO-0044', next === 'PO-0044', next);
  W.retired = ['PO-0045', 'PO-0046', 'PO-0048'];
  W.retiredThrough = 44;
  W.pos.push(order('o43', 'PO-0043'));

  // ── Records messages ──
  const listens = await page.evaluate(() => window.FCT_RECORDS_LISTENS || null);
  const G3 = ['custom-report', 'report-contact', 'branding'];
  // 'lists' (build 6): a change to the division's lists recorded is read
  // again; nothing records one yet (Mathis's list changes come later).
  // 'crm' (build 7): the same for the CRM, on the two pages with a CRM tab.
  // 'cs-template' and 'scale' (build 8): the construction templates (the
  // pages with a construction schedule) and the Scale of Economy.
  const hasCrm = division === 'turf' || division === 'paving';
  const hasTemplates = division !== 'paving';
  const want = (division === 'turf' ? ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours'] : ['doc', 'po', 'deadline', 'equipment-hours'])
    .concat(G3, ['lists'], hasCrm ? ['crm'] : [], hasTemplates ? ['cs-template'] : [], ['scale'],
      // 'job' (PR 4 G2): a job record Mathis changed reads the jobs again.
      ['job'],
      // 'conschedule' (PR 4 G6): a Construction Schedule Mathis changed reads the open one again.
      hasTemplates ? ['conschedule'] : [],
      // 'daily' (PR 6 G3, build 9): another person's Daily Tracking rows, read
      // by the change feed — on a page that carries the feed's block.
      fs.readFileSync(path.join(ROOT, file), 'utf8').includes('/* ══ DAILY ROWS FEED: begin') ? ['daily'] : [],
      // 'trucking' (PR 6 G5, build 10): the Trucking tab's tickets, read
      // again — on a page that carries the ticket ops' block.
      fs.readFileSync(path.join(ROOT, file), 'utf8').includes('/* ══ TICKET OPS: begin') ? ['trucking'] : [],
      // 'inventory' (PR 6 G7, build 11): the Infill Inventory tab's entries,
      // read again — on the page that carries the inventory ops' block (Turf).
      fs.readFileSync(path.join(ROOT, file), 'utf8').includes('/* ══ INVENTORY OPS: begin') ? ['inventory'] : [],
      // 'fin-settings' (PR 4 G5): the bonus figures Mathis changed, read again by the Financials tab.
      ['fin-settings']);
  ok(`FCT_RECORDS_LISTENS is ${JSON.stringify(want)}`, JSON.stringify(listens) === JSON.stringify(want), listens);
  let n = W.poGets.length;
  await post(page, { kind: 'po', division: division === 'turf' ? 'paving' : 'turf', ids: ['x'] });
  await sleep(700);
  ok('another division\'s order message reads nothing', W.poGets.length === n, W.poGets.slice(n));
  n = W.poGets.length;
  await post(page, { kind: 'po', division, ids: ['o43'] });
  const got = await until(() => W.poGets.length >= n + 2 && page.evaluate(() => purchaseOrders.some(o => o.po_number === 'PO-0043')));
  ok('an order message of this division reads the list now, and takes on what it holds', got, W.poGets.slice(n));
  ok('  and reads the retired numbers above the list\'s highest (&above=43)', W.poGets.slice(n).some(q => q.retired === '1' && q.above === '43'), W.poGets.slice(n));
  const after = await until(async () => (await page.evaluate(() => nextPONumber())) === 'PO-0047');
  ok('  the next number then starts past the retired run and skips the retired ones: PO-0047', after, await page.evaluate(() => nextPONumber()));
  // Nothing is read while a box has the focus; it is read once the focus leaves.
  await page.evaluate(() => {
    const i = document.createElement('input');
    i.id = '__records_probe';
    document.body.appendChild(i);
    i.focus();
  });
  n = W.poGets.length;
  await post(page, { kind: 'po', division, ids: ['o43'] });
  await sleep(700);
  ok('with the focus in a box, nothing is read', W.poGets.length === n, W.poGets.slice(n));
  await page.evaluate(() => { document.getElementById('__records_probe').blur(); });
  ok('  and once it leaves, the list is read', await until(() => W.poGets.length > n), W.poGets.slice(n));
  await page.evaluate(() => document.getElementById('__records_probe').remove());
  W.retired = ['PO-0043'];
  W.retiredThrough = 0;

  // ── PR 3, G2: deadlines and the hours a work day ──
  const tab = t => page.evaluate(t => {
    const b = t === 'home' ? document.querySelector('.tab-btn[data-tab="home"]')
      : [...document.querySelectorAll('.tab-btn[data-tab]')].find(x => x.dataset.tab !== 'home' && x.offsetParent !== null);
    if (b) b.click();
    return typeof activeTab !== 'undefined' ? activeTab : null;
  }, t);
  ok('(setup) Home is showing', (await tab('home')) === 'home');
  await until(() => W.dlGets.length > 0, 3000);
  await sleep(300);
  let d = W.dlGets.length;
  await post(page, { kind: 'deadline', division, ids: ['1'] });
  ok('a deadline message of this division, with Home showing: the deadlines are read again', await until(() => W.dlGets.length > d, 2500)
    && W.dlGets.slice(d).every(x => x === division), W.dlGets.slice(d));
  d = W.dlGets.length;
  await post(page, { kind: 'deadline', division: division === 'paving' ? 'turf' : 'paving', ids: ['1'] });
  await sleep(700);
  ok('  another division\'s deadline message reads nothing', W.dlGets.length === d, W.dlGets.slice(d));
  const away = await tab('other');
  await sleep(200);
  d = W.dlGets.length;
  await post(page, { kind: 'deadline', division, ids: ['1'] });
  await sleep(700);
  ok('  with another tab showing (' + away + '), nothing is read: Home reads them when it opens', away && away !== 'home' && W.dlGets.length === d, W.dlGets.slice(d));
  await tab('home');
  ok('  and opening Home reads them', await until(() => W.dlGets.length > d, 2500));
  // The Schedule: a job with no end date takes its deadline from these.
  const toSchedule = () => page.evaluate(() => {
    if (typeof schedulesSwitchTab === 'function' && document.getElementById('schedules-item-schedule')) schedulesSwitchTab('schedule');
    else { const b = document.querySelector('.tab-btn[data-tab="schedule"]'); if (b) b.click(); }
    return typeof activeTab !== 'undefined' ? activeTab : null;
  });
  ok('(setup) the Schedule is showing', (await toSchedule()) === 'schedule');
  await until(() => page.evaluate(() => _schedDeadlinesLoaded === true), 3000);
  await sleep(300);
  await page.evaluate(() => {
    window.__schedRenders = 0;
    const was = window.renderScheduleTab;
    window.renderScheduleTab = function () { window.__schedRenders++; return was.apply(this, arguments); };
  });
  W.dlExtra = [{ id: 2, message: 'Infill top-off', deadline_date: '2027-02-14', project_name: 'Hollow Creek Fields', author_user: 'ada', created_at: '2026-12-02T00:00:00.000Z' }];
  d = W.dlGets.length;
  await post(page, { kind: 'deadline', division, ids: ['2'] });
  ok('a deadline message with the Schedule showing: its deadlines are read again', await until(() => W.dlGets.length > d, 2500)
    && W.dlGets.slice(d).every(x => x === division), W.dlGets.slice(d));
  ok('  and it is drawn again with the new one', await until(() => page.evaluate(() => window.__schedRenders > 0
    && _schedDeadlines.some(x => x.id === 2)), 2500), await page.evaluate(() => [window.__schedRenders, _schedDeadlines.map(x => x.id)]));
  await tab('other');
  await sleep(200);
  W.dlExtra = [];
  d = W.dlGets.length;
  await post(page, { kind: 'deadline', division, ids: ['2'] });
  await sleep(700);
  ok('  with another tab showing, nothing is read, and the Schedule\'s copy is marked old', W.dlGets.length === d
    && await page.evaluate(() => _schedDeadlinesLoaded === false), [W.dlGets.slice(d), await page.evaluate(() => _schedDeadlinesLoaded)]);
  await toSchedule();
  ok('  and opening the Schedule reads them', await until(() => W.dlGets.length > d
    && page.evaluate(() => !_schedDeadlines.some(x => x.id === 2)), 2500), W.dlGets.slice(d));
  await tab('home');
  await sleep(300);
  await page.evaluate(() => {
    window.__invalidated = 0;
    const was = window.EquipCost.invalidate;
    window.EquipCost.invalidate = function () { window.__invalidated++; return was.apply(this, arguments); };
  });
  await post(page, { kind: 'equipment-hours', division: 'company', ids: [] });
  ok('the company\'s hours a work day changed: the equipment figures are dropped (EquipCost.invalidate)',
    await until(() => page.evaluate(() => window.__invalidated === 1), 2500), await page.evaluate(() => window.__invalidated));
  await post(page, { kind: 'equipment-hours', division, ids: [] });
  await sleep(600);
  ok('  an hours message filed under a division (not the company) is ignored', await page.evaluate(() => window.__invalidated === 1));

  // ── PR 3, G3: Custom Reporting's saved reports, contacts and the branding ──
  await page.evaluate(() => {
    window.__crCalls = [];
    window.FCTCustomReports = window.FCTCustomReports || {};
    const was = window.FCTCustomReports.recordsChanged;
    window.FCTCustomReports.recordsChanged = function (k) { window.__crCalls.push(k); return typeof was === 'function' ? was.apply(this, arguments) : undefined; };
  });
  const other = division === 'paving' ? 'turf' : 'paving';
  await post(page, { kind: 'custom-report', division, ids: ['7'] });
  await post(page, { kind: 'report-contact', division, ids: ['3'] });
  await post(page, { kind: 'branding', division: 'company', ids: [] });
  ok('a saved report, a saved contact (this division) and the branding (the company): Custom Reporting is told each',
    await until(() => page.evaluate(() => JSON.stringify(window.__crCalls.slice().sort()) === '["branding","custom-report","report-contact"]'), 2500),
    await page.evaluate(() => window.__crCalls));
  await page.evaluate(() => { window.__crCalls.length = 0; });
  await post(page, { kind: 'custom-report', division: other, ids: ['7'] });
  await post(page, { kind: 'report-contact', division: 'company', ids: ['3'] });
  await post(page, { kind: 'branding', division, ids: [] });
  await sleep(700);
  ok('  another division\'s report or contact, or branding filed under a division: ignored', await page.evaluate(() => window.__crCalls.length === 0),
    await page.evaluate(() => window.__crCalls));

  // ── A single-order POST answered deleted or moved ──
  await page.evaluate(() => {
    const p = getProj('p1');
    p.dailyRows = (p.dailyRows || []).concat([{ id: 'r-po99', date: '2026-12-02', po_num: 'PO-0099', material: 'Stone', supplier: 'Granite Ridge Supply',
      cost_code: 'Base', sub_code: 'Stone', units_purchased: '10', unit_cost: '5' }]);
  });
  W.postAnswer = { ok: true, deleted: true, poNumber: 'PO-0099', deletedBy: 'sam.t', deletedAt: '2026-12-02T10:00:00.000Z' };
  const fromDaily = await page.evaluate(async () => { const r = await createPOFromDaily('p1', 'PO-0099'); return r === undefined ? 'undefined' : r; });
  ok('createPOFromDaily answered "deleted": the order was sent', W.posts.some(o => o.po_number === 'PO-0099'), W.posts);
  ok('  it returns null and does not put the order on the list', fromDaily === null
    && !(await page.evaluate(() => purchaseOrders.some(o => o.po_number === 'PO-0099'))), fromDaily);
  const said = await banner(page);
  ok('  and the banner says "PO-0099 was deleted by sam.t."', /PO-0099 was deleted by sam\.t\./.test(said), said);
  await page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
  W.postAnswer = { ok: true, moved: true, division: 'kiewit', poNumber: 'PO-0099' };
  await page.evaluate(() => createPOFromDaily('p1', 'PO-0099'));
  const said2 = await banner(page);
  ok('answered "moved": not on the list, and "PO-0099 was moved to another division."', /PO-0099 was moved to another division\./.test(said2)
    && !(await page.evaluate(() => purchaseOrders.some(o => o.po_number === 'PO-0099'))), said2);
  await page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
  W.postAnswer = null;
  await page.evaluate(() => createPOFromDaily('p1', 'PO-0099'));
  ok('(control) an ordinary answer still puts the order on the list', await page.evaluate(() => purchaseOrders.some(o => o.po_number === 'PO-0099')));

  if (file === 'tracker.html') {
    W.postAnswer = { ok: true, deleted: true, poNumber: 'PO-0100', deletedBy: null };
    const made = await page.evaluate(async () => {
      const r = await fctCreatePurchaseOrder({ title: 'Edging', supplier: 'Granite Ridge Supply', project_id: 'p1', cost_code: 'Base', sub_code: 'Stone' });
      return { r: r === undefined ? 'undefined' : r, onList: purchaseOrders.some(o => o.title === 'Edging'), out: _poNumbersOut.size };
    });
    const said3 = await banner(page);
    ok('fctCreatePurchaseOrder (Create PO from selected) answered "deleted": null, nothing on the list, the number let go',
      made.r === null && !made.onList && made.out === 0, made);
    ok('  and the banner says "PO-0100 was deleted."', /PO-0100 was deleted\./.test(said3), said3);
    W.postAnswer = null;
  }
  // ── Build 6: a change to the lists recorded (no box in use: read now) ──
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  await sleep(300);
  const ln = W.listGets || 0;
  await post(page, { kind: 'lists', division: division === 'turf' ? 'paving' : 'turf', ids: ['suppliers'] });
  await sleep(700);
  ok('another division\'s lists message reads nothing', (W.listGets || 0) === ln, (W.listGets || 0) - ln);
  await post(page, { kind: 'lists', division, ids: ['suppliers'] });
  ok('a lists message of this division reads its lists again', await until(() => (W.listGets || 0) > ln), (W.listGets || 0) - ln);
  // ── Build 7: a change to the CRM recorded (Turf and Paving) ──
  if (division === 'turf' || division === 'paving') {
    const cn = W.crmGets || 0;
    await post(page, { kind: 'crm', division: division === 'turf' ? 'paving' : 'turf', ids: ['p1'] });
    await sleep(700);
    ok('another division\'s CRM message reads nothing', (W.crmGets || 0) === cn, (W.crmGets || 0) - cn);
    await post(page, { kind: 'crm', division, ids: ['p1'] });
    ok('a CRM message of this division reads its CRM again', await until(() => (W.crmGets || 0) > cn), (W.crmGets || 0) - cn);
  }
  // ── PR 4 G5: the bonus figures (read again only once Financials has read them) ──
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  let fg = W.finGets || 0;
  await post(page, { kind: 'fin-settings', division, ids: [] });
  await sleep(700);
  const unopened = (W.finGets || 0) - fg;
  await page.evaluate(() => analyticsSwitchTab('financials'));
  const opened = await until(() => page.evaluate(() => _finBonusFromServer === true), 6000) && (W.finGets || 0) > fg;
  await sleep(300);
  fg = W.finGets || 0;
  await post(page, { kind: 'fin-settings', division: other, ids: [] });
  await sleep(700);
  const elsewhere = (W.finGets || 0) - fg;
  await post(page, { kind: 'fin-settings', division, ids: [] });
  ok('a bonus-figures message of this division reads them again; another division\'s reads nothing, nor one before Financials read them',
    opened && await until(() => (W.finGets || 0) > fg + elsewhere) && elsewhere === 0 && unopened === 0, { opened, unopened, elsewhere, now: (W.finGets || 0) - fg });
  ok('no page errors', !errors.length, errors);
  await ctx.close();
}

async function turfSheetChecks(browser) {
  console.log('\n[tracker.html: the Procurement sheet and the supplier contacts]');
  const { page, ctx, W, errors } = await openPage(browser, 'tracker.html', 'turf', { storage: { fct_proc_project_turf: 'p1' } });
  await page.click('.tab-btn[data-tab="procurement"]');
  ok('(setup) the sheet and the contacts are read as the tab opens', await until(() => W.procGets > 0 && W.scGets > 0, 8000), { proc: W.procGets, sc: W.scGets });
  await sleep(600);
  let p = W.procGets;
  await post(page, { kind: 'procurement', division: 'turf', ids: ['pi-1'] });
  ok('a Procurement row message reads the sheet again now', await until(() => W.procGets > p, 2500), W.procGets - p);
  p = W.procGets;
  await post(page, { kind: 'procurement', division: 'paving', ids: ['pi-1'] });
  await sleep(700);
  ok('  another division\'s is ignored', W.procGets === p, W.procGets - p);
  const s = W.scGets;
  await post(page, { kind: 'supplier-contact', division: 'turf', ids: ['sc1'] });
  ok('a supplier-contact message reads the contacts again now', await until(() => W.scGets > s, 2500), W.scGets - s);
  const n = W.poGets.length;
  p = W.procGets;
  await post(page, { kind: 'po', division: 'turf', ids: ['o42'] });
  ok('an order message reads the orders and, with the sheet showing, the sheet', await until(() => W.poGets.length > n && W.procGets > p, 2500),
    { po: W.poGets.length - n, proc: W.procGets - p });
  ok('no page errors', !errors.length, errors);
  await ctx.close();
}

// A page loaded new while the browser still holds an older copy of a shared
// script, cached at the URL the page pinned it at before the hook was added:
// each copy is served here at that old URL without its hook. A page that
// lists a kind in FCT_RECORDS_LISTENS asks for the script at a URL that copy
// was never at (the pin moved with the hook), so the hook the kind needs is
// there, and a panel on the page is never offered a change it cannot show.
const OLD_COPIES = [
  // [the old URL, the file, the copy before the hook, the hook (in the page), the kinds that need it]
  ['/procurement.js', 'procurement.js', t => t.replace('    contactsChanged() {', '    contactsChangedNotYet() {'),
    'Boolean(window.FCTProcurement) && typeof FCTProcurement.contactsChanged === "function"', ['supplier-contact']],
  ['/equipment-cost.js', 'equipment-cost.js', t => t.replace('window.EquipCost = { panel, executive, invalidate,', 'window.EquipCost = { panel, executive,'),
    'Boolean(window.EquipCost) && typeof EquipCost.invalidate === "function"', ['equipment-hours']],
  ['/custom-reports.js?v=2', 'custom-reports.js', t => t.replace('    renderTab,\n    recordsChanged,\n', '    renderTab,\n'),
    'Boolean(window.FCTCustomReports) && typeof FCTCustomReports.recordsChanged === "function"', ['custom-report', 'report-contact', 'branding']],
];
const JOB_PAGES = [['tracker.html', 'turf'], ['paving.html', 'paving'], ['kiewit-pinetree.html', 'kiewit'], ['kiewit-mansio.html', 'mansio'],
  ['executive.html', 'executive'], ['quarry.html', 'quarry']];
async function cachedScripts(browser) {
  console.log('\n[an older copy of a shared script in the browser\'s cache]');
  const copies = OLD_COPIES.map(([url, file, strip, hook, kinds]) => {
    const now = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return { url, file, body: strip(now), hook, kinds, stripped: strip(now) !== now };
  });
  ok('(setup) each old copy lacks its hook', copies.every(c => c.stripped), copies.filter(c => !c.stripped).map(c => c.file));
  for (const [file, division] of JOB_PAGES) {
    const ctx = await browser.newContext({ viewport: { width: 1474, height: 900 } });
    const page = await ctx.newPage();
    const served = [];
    const user = { id: 7, username: 'ada', name: 'Ada', role: 'admin', companyCode: 'FCT', divisionRoles: { [division]: 'admin' }, allowedDivisions: [division] };
    await page.addInitScript(({ user, division }) => {
      localStorage.setItem('fct_token', 'x.y.z');
      localStorage.setItem('fct_user', JSON.stringify(user));
      localStorage.setItem('fct_division', division);
    }, { user, division });
    await page.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route(u => copies.some(c => u.pathname + u.search === c.url), route => {
      const u = new URL(route.request().url());
      const c = copies.find(x => u.pathname + u.search === x.url);
      served.push(c.url);
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: c.body });
    });
    await page.goto((await BASE) + '/' + file);
    await page.waitForLoadState('load').catch(() => {});
    await sleep(800);
    for (const c of copies) {
      const loads = await page.evaluate(f => [...document.scripts].some(x => (x.getAttribute('src') || '').split('?')[0] === f), c.file);
      if (!loads) continue;
      const listens = await page.evaluate(() => (Array.isArray(window.FCT_RECORDS_LISTENS) ? window.FCT_RECORDS_LISTENS : []));
      const needs = c.kinds.filter(k => listens.includes(k));
      const has = await page.evaluate(h => { try { return Boolean(eval(h)); } catch (_) { return false; } }, c.hook);
      ok(`${file}: lists ${needs.length ? needs.join(', ') : 'none of its kinds'}; ${c.file}'s hook is there (the old copy, at ${c.url}, not asked for)`,
        !needs.length || (has && !served.includes(c.url)), { has, served, needs });
    }
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    await pageChecks(browser, 'tracker.html', 'turf');
    await pageChecks(browser, 'paving.html', 'paving');
    await pageChecks(browser, 'kiewit-pinetree.html', 'kiewit');
    await turfSheetChecks(browser);
    await cachedScripts(browser);
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
