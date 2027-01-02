#!/usr/bin/env node
'use strict';
/**
 * Deleting a purchase order on the job pages takes level 3 or admin in that
 * division (the owner's answer: hide the ✕ below level 3, the page matching
 * the server), on the page AND on the server.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-po-delete-x-browser.js
 *      (the browser parts skip cleanly when playwright is not installed; the
 *      server parts skip without PG_TEST_URL; PW_CHROMIUM picks the browser)
 *
 * The Purchase Orders tab's ✕ does not use DELETE. After "Yes" it runs
 * deletePO, which drops the order from the tab's list and saves the whole
 * list (savePurchaseOrders: PUT with deletedOrderIds). That save used to
 * take an order off the list for any login that may change orders (level 2
 * and up), so hiding the ✕ from level 2 did nothing for a tab still open on
 * the build before, and nothing for a request made by hand. The save now
 * keeps every stored order that a login below level 3 in the division leaves
 * out or names as deleted (api/purchase-orders.js, mayRemoveOrders), and
 * sends it back to the tab, which draws it again. Central purchasing's level
 * does not count on the job page (as for "+ New PO"), nor, since 2026-12-30,
 * on the Purchase Orders page (DELETE, poCapabilities canDeleteOrder).
 *
 *   A. In Chromium over a stubbed API, tracker.html, paving.html,
 *      kiewit-pinetree.html and kiewit-mansio.html, each at level 1, level 2,
 *      level 3, admin and (Turf, Paving, Kiewit) sales, plus central
 *      purchasing beside a job role (Turf L2 + Purchasing L3, Turf L1 +
 *      Purchasing L3, Paving L2 + Purchasing L3, Kiewit L2 + Purchasing
 *      admin), a login whose level differs by division, and accounts with no
 *      role map: the ✕ is on each order's row exactly when the save's rule
 *      (level 3 or admin in that division) lets the login delete; level 2
 *      keeps "+ New PO".
 *   B. The ✕'s own path, end to end: the same logins on the same pages, the
 *      page's purchase-order requests answered by the real handler over a
 *      real Postgres as that login. For every login that may change orders,
 *      deletePO runs on the tab — what the ✕ runs after "Yes", on this build
 *      and on the one before it, where level 2 had the ✕ (a tab left open).
 *      Where the ✕ is drawn it is clicked, then "Yes". The order is gone from
 *      the server exactly where the tab draws the ✕. Where it is not, the
 *      save answers 200, names the order in keptOrders, the order is still
 *      stored, and the tab draws it again.
 *   C. Requests made by hand, below level 3: a forced save (?force=1),
 *      a save from before the protocol (no editedLineFields) that leaves an
 *      order out, and level 1 / sales sending what the ✕ sends: no order is
 *      deleted. Level 3 still deletes with the same requests. DELETE (the
 *      Purchase Orders page and Mathis's delete card) follows the same rule
 *      since the owner's call of 2026-12-30: central purchasing's level 3
 *      no longer deletes a division's order, and level 2 is still refused.
 *   D. The ✕'s row deletes beside that save (SFX-8). deletePO also deletes
 *      the cost row of each delivery raised on the order (DELETE
 *      /api/daily-rows?id=), sent with the save. The order was kept and the
 *      rows went: the job was short its deliveries' cost. On each job page,
 *      the purchase-order AND daily-row requests answered by the real
 *      handlers: at level 2 (the old tab) the order stays, its deliveries'
 *      rows are on the job with their cost and no tombstone, each delivery
 *      still names its row, and the open tab shows the rows again with its
 *      next read of the rows (the feed), no reload — as sent, with the row
 *      deletes landing first, and with the save landing first. At level 3
 *      the order and its rows go, and stay gone. And when the same tab moves
 *      the order to another job seconds later, the old job keeps none of its
 *      rows: the new job has one per delivery, and the order names those.
 *
 * Invented names only.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const Module = require('module');
const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAGE = {
  'tracker.html':         { division: 'turf',   lists: 'fct_lists',        index: 'fct_projects_index',        project: 'fct_project_' },
  'paving.html':          { division: 'paving', lists: 'fct_paving_lists', index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
  'kiewit-pinetree.html': { division: 'kiewit', lists: 'fct_kiewit_lists', index: 'fct_kiewit_projects_index', project: 'fct_kiewit_project_' },
  'kiewit-mansio.html':   { division: 'mansio', lists: 'fct_mansio_lists', index: 'fct_mansio_projects_index', project: 'fct_mansio_project_' },
};
// [label, page, role map (null: an account with no role map), users.role, users.divisions]
const CASES = [];
for (const [file, cfg] of Object.entries(PAGE)) {
  const levels = cfg.division === 'mansio' ? ['level1', 'level2', 'level3', 'admin'] : ['level1', 'level2', 'level3', 'admin', 'sales'];
  for (const lvl of levels) CASES.push([`${cfg.division} ${lvl}`, file, { [cfg.division]: lvl }]);
}
CASES.push(
  ['Turf L2 + Purchasing L3',   'tracker.html',         { turf: 'level2', purchase_orders: 'level3' }],
  ['Turf L1 + Purchasing L3',   'tracker.html',         { turf: 'level1', purchase_orders: 'level3' }],
  ['Paving L2 + Purchasing L3', 'paving.html',          { paving: 'level2', purchase_orders: 'level3' }],
  ['Kiewit L2 + Purchasing admin', 'kiewit-pinetree.html', { kiewit: 'level2', purchase_orders: 'admin' }],
  ['Turf L3/Paving L2/Kiewit L1 on Turf',   'tracker.html',         { turf: 'level3', paving: 'level2', kiewit: 'level1' }],
  ['Turf L3/Paving L2/Kiewit L1 on Paving', 'paving.html',          { turf: 'level3', paving: 'level2', kiewit: 'level1' }],
  ['Turf L2/Paving L3 on Paving',           'paving.html',          { turf: 'level2', paving: 'level3' }],
  ['no role map, level 2 (Paving)',          'paving.html',          null, 'level2', ['paving']],
  ['no role map, level 3 (Paving)',          'paving.html',          null, 'level3', ['paving']],
);
const isPurchasing = roles => Boolean(roles && roles.purchase_orders);

// The user a page reads (fct_user), as signing in gives it (accessFromRow).
let auth;
function signedIn(roles, baseRole, divisions) {
  const row = { role: baseRole || 'level1', division_roles: roles, divisions: divisions || null,
    allowed_divisions: ['turf', 'paving', 'kiewit', 'mansio', 'purchase_orders'], is_platform_admin: false };
  return auth.accessFromRow(row);
}
// The save's rule for taking an order off the list (and the ✕'s): the
// division's own level 3 or admin.
const mayRemove = (p, d) => auth.hasDivisionAccess(p, d) && auth.capabilities(p, d).canManage === true;
const mayChange = (p, d) => auth.hasDivisionAccess(p, d) && auth.capabilities(p, d).canUpload === true;

{
  const neonPath = require.resolve('@neondatabase/serverless');
  if (!process.env.PG_TEST_URL) {
    require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true,
      exports: { neon: () => () => Promise.reject(new Error('no database without PG_TEST_URL')) } };
  }
}

const PO = id => ({ id, po_number: 'PO-' + id.replace(/[^0-9a-z]/gi, '').slice(-6).toUpperCase(), title: 'Order ' + id,
  supplier: 'Test Supply Co', project_id: '', status: 'pending', date_created: '2026-12-01', lines: [] });

function staticServer() {
  const server = http.createServer((req, res) => {
    const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
    res.end(fs.readFileSync(f));
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, base: 'http://127.0.0.1:' + server.address().port })));
}

// One page, its routes: purchase orders from `po` (a stub list, or the real
// handler as this login), everything else stubbed.
async function openPage(browser, base, file, user, po) {
  const cfg = PAGE[file];
  const page = await browser.newPage({ viewport: { width: 1474, height: 889 } });
  const errors = [];
  const puts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
  }, { user, division: cfg.division });
  const LISTS = { equipment: [], employees: [], suppliers: [{ name: 'Test Supply Co' }] };
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname;
    const m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/purchase-orders') {
      if (m === 'PUT') {
        let body = null;
        try { body = JSON.parse(req.postData() || 'null'); } catch { body = null; }
        const r = await po.put(u, body);
        puts.push({ body, status: r.status, answer: r.body });
        return json(r.body, r.status);
      }
      if (m === 'GET') { const r = await po.get(u); return json(r.body, r.status); }
      return json({ ok: true });
    }
    if (p === '/api/daily-rows') return m === 'GET' ? json({ rows: [], hasMore: false, asOf: new Date().toISOString() }) : json({ ok: true });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      if (keys.includes(cfg.project + 'p1')) values[cfg.project + 'p1'] = { id: 'p1', 'project-name': 'Sample Field Job A', 'job-number': '1', bidItems: [], status: 'In Progress' };
      if (keys.includes(cfg.lists)) values[cfg.lists] = LISTS;
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) return json({ value: ['p1'] });
    if (p === '/api/data/' + cfg.lists && m === 'GET') return json({ value: LISTS });
    if (p.startsWith('/api/data/')) return m === 'GET' ? json({ value: null }) : json({ ok: true });
    return json({});
  });
  await page.goto(base + '/' + file);
  await page.waitForFunction(() => typeof purchaseOrders !== 'undefined' && typeof renderPOTab === 'function'
    && typeof projectsList !== 'undefined' && projectsList.length === 1, null, { timeout: 30000 });
  return { page, errors, puts };
}
async function showPOTab(page, n) {
  await page.waitForFunction(n => Array.isArray(purchaseOrders) && purchaseOrders.length === n, n, { timeout: 15000 }).catch(() => {});
  await page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="po"]'); if (b) b.click(); });
  await page.waitForFunction(n => document.querySelectorAll('[data-po-docs]').length === n, n, { timeout: 10000 }).catch(() => {});
  await sleep(150);
  return page.evaluate(() => ({
    tab: (() => { const b = document.querySelector('.tab-btn[data-tab="po"]'); return !!b && getComputedStyle(b).display !== 'none'; })(),
    rows: document.querySelectorAll('[data-po-docs]').length,
    x: [...document.querySelectorAll('.del-btn[data-tab="po"][data-po-id]')].map(b => b.dataset.poId),
    newPO: [...document.querySelectorAll('button')].some(b => /^\+ New PO$/.test(b.textContent.trim()) && b.offsetParent !== null),
  }));
}

// ── A. the ✕ by login, stubbed API ─────────────────────────────────────────
async function partA(browser, base) {
  for (const [label, file, roles, baseRole, divisions] of CASES) {
    const cfg = PAGE[file];
    const user = Object.assign({ userId: 7, username: 'testuser7', companyCode: 'FCT' }, signedIn(roles, baseRole, divisions));
    const want = mayRemove(user, cfg.division);
    const stub = {
      get: async () => ({ status: 200, body: { purchaseOrders: [PO('a'), PO('b')] } }),
      put: async () => ({ status: 200, body: { ok: true } }),
    };
    let r;
    try { r = await openPage(browser, base, file, user, stub); }
    catch (e) { ok(`[A] ${file} as ${label}: the page opened`, false, e.message); continue; }
    try {
      const st = await showPOTab(r.page, 2);
      const extra = isPurchasing(roles) ? ` (Purchasing's level: ${auth.poCapabilities(user, cfg.division).canManage ? 'deletes on the Purchase Orders page' : 'none'})` : '';
      ok(`[A] ${file} as ${label}: both orders, and the ✕ ${want ? 'on each' : 'on none'}${extra}`,
        st.tab && st.rows === 2 && st.x.length === (want ? 2 : 0), { ...st, want });
      if (mayChange(user, cfg.division) && !want) ok('      it still changes orders: "+ New PO" is there', st.newPO, st);
      ok('      no page errors', r.errors.length === 0, r.errors.slice(0, 3));
    } catch (e) {
      ok(`[A] ${file} as ${label}: the walk-through finished`, false, e.message);
    }
    await r.page.close();
  }
}

// ── B and C. the real handler over Postgres ────────────────────────────────
async function withServer(fn) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.PG_TEST_URL, max: 4 });
  const makeSql = c => async (strings, ...values) => {
    if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
    let text = ''; strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return c.query(text, values).then(r => r.rows);
  };
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
    return origLoad.apply(this, arguments);
  };
  process.env.DATABASE_URL = 'postgresql://stub/neondb';
  const jwt = require('jsonwebtoken');
  const handler = require(path.join(ROOT, 'api/purchase-orders.js'));
  const HANDLERS = { '/api/purchase-orders': handler, '/api/daily-rows': require(path.join(ROOT, 'api/daily-rows.js')) };
  const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
  const CO = 'FXPODELX';
  const T = {};
  const fakeRes = () => ({ statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } });
  const call = async (method, url, body, as) => {
    const u = new URL(url, 'http://x');
    const res = fakeRes();
    // A copy: the handler must not share objects with the page's request.
    await HANDLERS[u.pathname]({ method, query: Object.fromEntries(u.searchParams), body: body ? JSON.parse(JSON.stringify(body)) : {},
      headers: { authorization: 'Bearer ' + T[as], 'x-fct-page-rev': '11', 'user-agent': 'test' } }, res);
    return { status: res.statusCode, body: res.body };
  };
  const cleanup = async () => {
    await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
    await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]).catch(() => {});
    for (const t of ['po_deliveries', 'daily_tracking', 'record_tombstones', 'record_tombstone_rejects']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = $1', [CO]);
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  };
  const mkUser = async (u, roles, baseRole, divisions) => {
    // users_role_check: the sign-in role is never a sales value.
    const base = baseRole || ((roles && roles.turf && roles.turf !== 'sales' && roles.turf !== 'no_access') ? roles.turf : 'level1');
    const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles, divisions) VALUES ($1,$2,'x',$3,$4,$5) RETURNING id",
      [u, CO, base, roles ? JSON.stringify(roles) : null, divisions || null]))[0].id;
    T[u] = jwt.sign({ userId: id, username: u, companyCode: CO, role: base, ...(roles ? { divisionRoles: roles } : {}) }, process.env.JWT_SECRET);
  };
  try {
    await cleanup();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company FX', '{turf,paving,kiewit,mansio,purchase_orders}')", [CO]);
    await mkUser('fx.admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', purchase_orders: 'admin' });
    const ids = async division => {
      const r = await call('GET', `/api/purchase-orders?division=${division}`, null, 'fx.admin');
      return { ids: ((r.body && r.body.purchaseOrders) || []).map(p => p.id), at: r.body && r.body.updatedAt };
    };
    // The division's list exactly as given (the admin's forced save).
    const seed = async (division, list) => {
      const r = await call('PUT', `/api/purchase-orders?division=${division}&force=1`, { purchaseOrders: list.map(PO),
        editedFields: {}, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [] }, 'fx.admin');
      const now = await ids(division);
      if (r.status !== 200 || now.ids.length !== list.length) throw new Error('could not seed ' + division + ': ' + JSON.stringify([r, now]));
      return now;
    };
    await fn({ call, seed, ids, mkUser, T, q, CO });
  } finally {
    await cleanup().catch(() => {});
    Module._load = origLoad;
    await pool.end();
  }
}

async function partB(browser, base, S) {
  let n = 0;
  for (const [label, file, roles, baseRole, divisions] of CASES) {
    const cfg = PAGE[file];
    const d = cfg.division;
    const uname = `fx.case${++n}`;
    await S.mkUser(uname, roles, baseRole, divisions);
    const user = Object.assign({ userId: 7, username: uname, companyCode: 'FXPODELX' }, signedIn(roles, baseRole, divisions));
    if (!mayChange(user, d)) continue;   // its tab changes nothing (C covers its requests)
    const A = `c${n}-a`, B = `c${n}-b`;
    await S.seed(d, [A, B]);
    const want = mayRemove(user, d);
    const real = {
      get: u => S.call('GET', u.pathname + u.search, null, uname),
      put: (u, body) => S.call('PUT', u.pathname + u.search, body, uname),
    };
    let r;
    try { r = await openPage(browser, base, file, user, real); }
    catch (e) { ok(`[B] ${file} as ${label}: the page opened`, false, e.message); continue; }
    try {
      const st = await showPOTab(r.page, 2);
      const drawn = st.x.includes(A);
      if (drawn) {
        // The ✕, then "Yes".
        await r.page.click(`.del-btn[data-tab="po"][data-po-id="${A}"]`);
        await r.page.click('.dc-yes');
      } else {
        // What the ✕ runs after "Yes" — the tab on the build before this one
        // drew it for level 2.
        await r.page.evaluate(id => deletePO(id), A);
      }
      await r.page.waitForFunction(() => !_poSaving && !_poDeletedOrders.size, null, { timeout: 15000 }).catch(() => {});
      await sleep(300);
      const sent = r.puts.find(x => x.body && Array.isArray(x.body.deletedOrderIds) && x.body.deletedOrderIds.includes(A));
      const stored = await S.ids(d);
      const gone = !stored.ids.includes(A);
      const onTab = await r.page.evaluate(id => ({
        held: purchaseOrders.some(p => p && p.id === id),
        drawn: !!document.querySelector(`[data-po-docs="${id}"]`),
      }), A);
      ok(`[B] ${file} as ${label}: ${drawn ? 'the ✕ and "Yes"' : 'the ✕\'s deletePO (an older tab)'} sends the list less the order, naming it in deletedOrderIds`,
        !!sent && Array.isArray(sent.body.purchaseOrders) && !sent.body.purchaseOrders.some(p => p.id === A), sent ? { status: sent.status, answer: sent.answer } : r.puts.map(x => x.status));
      ok(`      the server takes the delete exactly where the tab draws the ✕ (${drawn ? 'drawn' : 'not drawn'}, ${gone ? 'deleted' : 'kept'})`,
        gone === drawn && drawn === want, { drawn, gone, want });
      if (!want) {
        const kept = sent && sent.answer && Array.isArray(sent.answer.keptOrders) ? sent.answer.keptOrders.map(o => o.id) : [];
        ok('      the save answers 200 and names the order in keptOrders; the other order is untouched',
          sent && sent.status === 200 && kept.includes(A) && stored.ids.includes(B), { status: sent && sent.status, kept, stored: stored.ids });
        ok('      and the tab draws the order again', onTab.held && onTab.drawn, onTab);
      } else {
        ok('      and it stays off the tab', !onTab.held && !onTab.drawn, onTab);
      }
      ok('      no page errors', r.errors.length === 0, r.errors.slice(0, 3));
    } catch (e) {
      ok(`[B] ${file} as ${label}: the walk-through finished`, false, e.message);
    }
    await r.page.close();
  }
}

async function partC(S) {
  const NEW = list => ({ purchaseOrders: list, editedFields: {}, editedLineFields: {}, deletedLineIds: {} });
  const cases = [
    ['turf L2',   'turf',   { turf: 'level2' }, false],
    ['paving L2', 'paving', { paving: 'level2' }, false],
    ['kiewit L2', 'kiewit', { kiewit: 'level2' }, false],
    ['turf L3',   'turf',   { turf: 'level3' }, true],
    ['Turf L2 + Purchasing L3', 'turf', { turf: 'level2', purchase_orders: 'level3' }, false],
  ];
  let n = 0;
  for (const [label, d, roles, may] of cases) {
    const u = `fx.c.${++n}`;
    await S.mkUser(u, roles);
    // A forced save (stored as sent, for a login that may delete) of one of
    // the three orders.
    let s = await S.seed(d, [`h${n}-a`, `h${n}-b`, `h${n}-c`]);
    let r = await S.call('PUT', `/api/purchase-orders?division=${d}&force=1`, { ...NEW([PO(`h${n}-c`)]), baseUpdatedAt: s.at,
      deletedOrderIds: [`h${n}-a`, `h${n}-b`] }, u);
    let now = await S.ids(d);
    ok(`[C] ${label}: a forced save of one order out of three ${may ? 'deletes the other two' : 'deletes none'}`,
      r.status === 200 && (may ? now.ids.join() === `h${n}-c` : now.ids.length === 3), { status: r.status, body: r.body, now: now.ids });
    // A save from before the protocol (no editedLineFields), with the version it read, leaving one out.
    s = await S.seed(d, [`p${n}-a`, `p${n}-b`]);
    r = await S.call('PUT', `/api/purchase-orders?division=${d}`, { purchaseOrders: [PO(`p${n}-b`)], baseUpdatedAt: s.at }, u);
    now = await S.ids(d);
    ok(`[C] ${label}: a pre-protocol save leaving an order out ${may ? 'deletes it' : 'keeps it'}`,
      r.status === 200 && now.ids.includes(`p${n}-a`) === !may && now.ids.includes(`p${n}-b`), { status: r.status, now: now.ids });
    if (!may) ok('      and its answer counts it as merged (an older tab re-reads the list)', r.body && r.body.merged > 0, r.body);
    // What the ✕ sends, by hand.
    s = await S.seed(d, [`x${n}-a`, `x${n}-b`]);
    r = await S.call('PUT', `/api/purchase-orders?division=${d}`, { ...NEW([PO(`x${n}-b`)]), baseUpdatedAt: s.at, deletedOrderIds: [`x${n}-a`] }, u);
    now = await S.ids(d);
    ok(`[C] ${label}: the ✕'s save by hand ${may ? 'deletes the order' : 'keeps it'}`,
      r.status === 200 && now.ids.includes(`x${n}-a`) === !may, { status: r.status, now: now.ids, kept: r.body && r.body.keptOrders });
    if (!may) {
      ok('      and sends it back in orders, for the tab to draw again',
        Array.isArray(r.body.orders) && r.body.orders.some(p => p.id === `x${n}-a`), r.body && r.body.orders && r.body.orders.map(p => p.id));
    }
    // An edit beside the refused delete still lands.
    if (!may) {
      s = await S.seed(d, [`e${n}-a`, `e${n}-b`]);
      const edited = { ...PO(`e${n}-b`), title: 'Retitled order' };
      r = await S.call('PUT', `/api/purchase-orders?division=${d}`, { ...NEW([edited]), editedFields: { [`e${n}-b`]: ['title'] },
        baseUpdatedAt: s.at, deletedOrderIds: [`e${n}-a`] }, u);
      const list = await S.call('GET', `/api/purchase-orders?division=${d}`, null, 'fx.admin');
      const b = (list.body.purchaseOrders || []).find(p => p.id === `e${n}-b`);
      ok('      an edit made in the same save is kept', r.status === 200 && b && b.title === 'Retitled order'
        && (list.body.purchaseOrders || []).some(p => p.id === `e${n}-a`), { status: r.status, b });
    }
    // DELETE, one order (the Purchase Orders page): level 3 or admin in the
    // division itself, never through Purchasing (the owner's call, 2026-12-30).
    s = await S.seed(d, [`d${n}-a`]);
    r = await S.call('DELETE', `/api/purchase-orders?division=${d}&id=d${n}-a`, null, u);
    now = await S.ids(d);
    const delMay = mayRemove(signedIn(roles), d);
    ok(`[C] ${label}: DELETE of one order ${delMay ? 'answers 200 and deletes it' : 'is refused (403) and deletes nothing'}`,
      delMay ? (r.status === 200 && !now.ids.includes(`d${n}-a`)) : (r.status === 403 && now.ids.includes(`d${n}-a`)), { status: r.status, now: now.ids });
  }
  // Level 1 and sales: the ✕'s save is refused whole.
  for (const [label, d, roles] of [['turf L1', 'turf', { turf: 'level1' }], ['turf sales', 'turf', { turf: 'sales' }], ['paving sales', 'paving', { paving: 'sales' }]]) {
    const u = `fx.c.${++n}`;
    await S.mkUser(u, roles);
    const s = await S.seed(d, [`v${n}-a`, `v${n}-b`]);
    const r = await S.call('PUT', `/api/purchase-orders?division=${d}`, { ...NEW([PO(`v${n}-b`)]), baseUpdatedAt: s.at, deletedOrderIds: [`v${n}-a`] }, u);
    const now = await S.ids(d);
    ok(`[C] ${label}: the ✕'s save is refused (403) and deletes nothing`, r.status === 403 && now.ids.includes(`v${n}-a`), { status: r.status, now: now.ids });
  }
}

// ── D. the ✕'s row deletes beside the save: the cost rows stay ─────────────
async function partD(browser, base, S) {
  const poSync = require(path.join(ROOT, 'api/lib/po-sync.js'));
  const DAY = '2026-12-27';
  const cases = [
    ['tracker.html', 'level2', 'as sent'],
    ['tracker.html', 'level2', 'the row deletes first'],
    ['tracker.html', 'level2', 'the save first'],
    ['paving.html', 'level2', 'as sent'],
    ['kiewit-pinetree.html', 'level2', 'as sent'],
    ['kiewit-mansio.html', 'level2', 'as sent'],
    ['tracker.html', 'level3', 'as sent'],
    ['tracker.html', 'level2', 'then moved to another job'],
  ];
  let n = 0;
  for (const [file, lvl, order] of cases) {
    const cfg = PAGE[file];
    const d = cfg.division;
    const k = `dx${++n}`;
    const uname = `fx.d${n}`;
    const label = `${file} at ${lvl}, ${order}`;
    const L2 = lvl === 'level2';
    // Then, within seconds, the same tab moves the order to another job.
    const move = order === 'then moved to another job';
    await S.mkUser(uname, { [d]: lvl });
    const user = Object.assign({ userId: 7, username: uname, companyCode: S.CO }, signedIn({ [d]: lvl }));
    // The job, its two orders (the kept one with two deliveries raised on
    // it), and their cost rows.
    await S.q('DELETE FROM daily_tracking WHERE company_code = $1', [S.CO]);
    await S.q('DELETE FROM record_tombstones WHERE company_code = $1', [S.CO]);
    const ln = (id, qty, row) => ({ id, invoice_num: '', date: DAY, qty: String(qty), unit_cost: '10', tax: '', tax_pct: '', employee: '', po_row_id: row });
    const KEPT = `${k}-po9`;
    const list = [
      { id: `${k}-po7`, po_number: `PO-${n}07`, title: 'Geofabric', supplier: 'Test Supply Co', status: 'pending', notes: '', date_created: '2026-12-20',
        project_id: 'p1', cost_code: '02-100', sub_code: '0420', lines: [ln(`${k}-l71`, 5, `${k}-r71`)] },
      { id: KEPT, po_number: `PO-${n}09`, title: 'Infill', supplier: 'Test Supply Co', status: 'pending', notes: '', date_created: '2026-12-22',
        project_id: 'p1', cost_code: '03-200', sub_code: '0610', lines: [ln(`${k}-l91`, 3, `${k}-r91`), ln(`${k}-l92`, 4, `${k}-r92`)] },
    ];
    const PROJECT = { id: 'p1', 'project-name': 'Sample Field Job A', 'job-number': '1', status: 'In Progress',
      bidItems: [{ id: 'b1', cost_code: '02-100', sub_code: '0420' }, { id: 'b2', cost_code: '03-200', sub_code: '0610' }] };
    const up = 'INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()';
    await S.q(up, [poSync.blobKeyFor(S.CO, d), JSON.stringify(list)]);
    await S.q(up, [`${S.CO}:${cfg.project}p1`, JSON.stringify(PROJECT)]);
    const PROJECT2 = { id: 'p2', 'project-name': 'Sample Field Job B', 'job-number': '2', status: 'In Progress',
      bidItems: [{ id: 'b3', cost_code: '03-300', sub_code: '0700' }] };
    if (move) await S.q(up, [`${S.CO}:${cfg.project}p2`, JSON.stringify(PROJECT2)]);
    // Written two days ago, as such rows are: only a new version of one
    // reaches the tab's next read of the rows.
    for (const [row, qty, po, cc, sc] of [[`${k}-r71`, 5, `PO-${n}07`, '02-100', '0420'], [`${k}-r91`, 3, `PO-${n}09`, '03-200', '0610'], [`${k}-r92`, 4, `PO-${n}09`, '03-200', '0610']]) {
      await S.q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, cost_code, sub_code, material, supplier, po_num,
                   units_purchased, unit_cost, material_cost, quantity, created_at, updated_at)
                 VALUES ($1, $2, $3, 'p1', $4, 'Material', $5, $6, 'stone', 'Test Supply Co', $7, $8, 10, $9, $8, NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days')`,
        [row, S.CO, d, DAY, cc, sc, po, qty, qty * 10]);
    }

    // The page, its purchase-order and daily-row requests answered by the
    // real handlers as this login; `ctl` holds one back to order them.
    const page = await browser.newPage({ viewport: { width: 1474, height: 889 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', dlg => dlg.dismiss().catch(() => {}));
    await page.addInitScript(({ user, division }) => {
      localStorage.setItem('fct_token', 'x.y.z');
      localStorage.setItem('fct_user', JSON.stringify(user));
      localStorage.setItem('fct_division', division);
    }, { user, division: d });
    const LISTS = { equipment: [], employees: [{ name: 'Test Foreman One' }], suppliers: [{ name: 'Test Supply Co' }] };
    const ctl = { holdPut: 0, holdDel: false, putDone: 0, delsDone: 0, armed: false, putAfterDels: false };
    let putLanded = null;
    const putLandedP = new Promise(r => { putLanded = r; });
    await page.route('**/api/**', async route => {
      const req = route.request();
      const u = new URL(req.url());
      const p = u.pathname;
      const m = req.method();
      const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
      if (p === '/api/purchase-orders' || p === '/api/daily-rows') {
        let body = null;
        try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
        const isPut = ctl.armed && m === 'PUT' && p === '/api/purchase-orders';
        const isDel = ctl.armed && m === 'DELETE' && p === '/api/daily-rows';
        if (isPut && ctl.holdPut) await sleep(ctl.holdPut);
        if (isPut && ctl.putAfterDels) { for (let i = 0; i < 100 && ctl.delsDone < 2; i++) await sleep(50); await sleep(50); }
        if (isDel && ctl.holdDel) { await putLandedP; await sleep(50); }
        const r = await S.call(m, p + u.search, body, uname);
        if (isPut) { ctl.putDone++; putLanded(); }
        if (isDel) ctl.delsDone++;
        return json(r.body, r.status);
      }
      if (p === '/api/data/_batch') {
        const keys = (u.searchParams.get('keys') || '').split(',');
        const values = {};
        if (keys.includes(cfg.project + 'p1')) values[cfg.project + 'p1'] = PROJECT;
        if (move && keys.includes(cfg.project + 'p2')) values[cfg.project + 'p2'] = PROJECT2;
        if (keys.includes(cfg.lists)) values[cfg.lists] = LISTS;
        return json({ values });
      }
      if (p === '/api/data/' + cfg.index) return json({ value: move ? ['p1', 'p2'] : ['p1'] });
      if (p === '/api/data/' + cfg.lists && m === 'GET') return json({ value: LISTS });
      if (p === '/api/data/' + cfg.project + 'p1' && m === 'GET') return json({ value: PROJECT });
      if (move && p === '/api/data/' + cfg.project + 'p2' && m === 'GET') return json({ value: PROJECT2 });
      if (p.startsWith('/api/data/')) return m === 'GET' ? json({ value: null }) : json({ ok: true });
      return json({});
    });
    try {
      await page.goto(base + '/' + file);
      await page.waitForFunction(n => typeof projectsList !== 'undefined' && projectsList.length === n
        && ((projectsList.find(x => x && x.id === 'p1') || {}).dailyRows || []).length === 3 && typeof purchaseOrders !== 'undefined' && purchaseOrders.length === 2,
      move ? 2 : 1, { timeout: 30000 });
      await sleep(600);
      await page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="po"]'); if (b) b.click(); });
      await sleep(200);
      if (order === 'the row deletes first') ctl.holdPut = 700;
      if (order === 'the save first') ctl.holdDel = true;
      ctl.armed = true;
      // What the ✕ runs after "Yes" (an old tab drew it at level 2).
      await page.evaluate(id => deletePO(id), KEPT);
      for (let i = 0; i < 100 && !(ctl.putDone >= 1 && ctl.delsDone >= 2); i++) await sleep(100);
      await page.waitForFunction(() => !_poSaving && !_poDeletedOrders.size, null, { timeout: 10000 }).catch(() => {});
      await sleep(300);
      const stored = await S.ids(d);
      const rows = await S.q('SELECT row_id, material_cost::float AS cost FROM daily_tracking WHERE company_code = $1 ORDER BY row_id', [S.CO]);
      const tombs = await S.q("SELECT record_id FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' ORDER BY record_id", [S.CO]);
      const blob = (await S.q('SELECT value FROM app_data WHERE key = $1', [poSync.blobKeyFor(S.CO, d)]))[0].value;
      const kept = blob.find(p => p && p.id === KEPT);
      const links = kept ? kept.lines.map(l => `${l.id}:${l.po_row_id || '-'}`).join() : 'no order';
      ok(`[D] ${label}: the save and both row deletes were sent and answered`, ctl.putDone >= 1 && ctl.delsDone === 2, ctl);
      if (L2) {
        ok('      the order stays', stored.ids.includes(KEPT), stored.ids);
        ok('      its deliveries\' cost rows are on the job with their cost', rows.map(r => `${r.row_id}=${r.cost}`).join() === `${k}-r71=50,${k}-r91=30,${k}-r92=40`, rows);
        ok('      with no tombstone', tombs.length === 0, tombs);
        ok('      and each delivery still names its row', links === `${k}-l91:${k}-r91,${k}-l92:${k}-r92`, links);
      } else {
        ok('      level 3: the order is deleted', !stored.ids.includes(KEPT), stored.ids);
        ok('      and its deliveries\' rows with it, tombstoned', rows.map(r => r.row_id).join() === `${k}-r71`
          && tombs.map(t => t.record_id).join() === `${k}-r91,${k}-r92`, { rows, tombs });
      }
      // The tab's next read of the rows (the minute's poll), no reload.
      await page.evaluate(() => _pollDailyRows());
      const want = L2 ? `${k}-r71,${k}-r91,${k}-r92` : `${k}-r71`;
      const wantOrder = L2 ? `${k}-l91:${k}-r91,${k}-l92:${k}-r92` : 'none';
      await page.waitForFunction(([w, o, id]) => {
        const p = purchaseOrders.find(x => x && x.id === id);
        return getProj('p1').dailyRows.map(r => String(r.id)).sort().join() === w
          && (p ? p.lines.map(l => `${l.id}:${l.po_row_id || '-'}`).join() : 'none') === o;
      }, [want, wantOrder, KEPT], { timeout: 8000 }).catch(() => {});
      const onTab = await page.evaluate(id => ({
        rows: getProj('p1').dailyRows.map(r => String(r.id)).sort().join(),
        order: (() => { const p = purchaseOrders.find(x => x && x.id === id); return p ? p.lines.map(l => `${l.id}:${l.po_row_id || '-'}`).join() : 'none'; })(),
      }), KEPT);
      if (L2) {
        ok('      the open tab shows the rows again with its next read, no reload', onTab.rows === want, onTab);
        ok('      and draws the order with each delivery on its row', onTab.order === wantOrder, onTab);
        if (move) {
          // Seconds later the same tab moves the order to Sample Field Job B
          // (its job picker): it deletes each delivery's row on the old job,
          // raises one on the new job and saves. A row delete kept for the
          // refused ✕ left the old rows on Job A with nothing naming them,
          // the order's cost on both jobs. The row deletes land first here (a
          // slow save), the order the two requests are most at risk in.
          Object.assign(ctl, { putDone: 0, delsDone: 0, putAfterDels: true });
          await page.evaluate(id => {
            const el = document.createElement('input');
            el.dataset.poId = id;
            el.dataset.poField = 'project_id';
            el.dataset.cbValue = 'p2';
            document.getElementById('po-root').appendChild(el);
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.remove();
          }, KEPT);
          const settled = async () => {
            const all = await S.q('SELECT row_id, project_id, material_cost::float AS cost FROM daily_tracking WHERE company_code = $1 ORDER BY project_id, row_id', [S.CO]);
            const b = (await S.q('SELECT value FROM app_data WHERE key = $1', [poSync.blobKeyFor(S.CO, d)]))[0].value;
            const o = b.find(p => p && p.id === KEPT);
            return { all, order: o };
          };
          let st = await settled();
          for (let i = 0; i < 100; i++) {
            const onB = st.all.filter(r => r.project_id === 'p2').map(r => String(r.row_id));
            if (ctl.putDone >= 1 && ctl.delsDone >= 2 && st.order && st.order.project_id === 'p2' && onB.length === 2
              && st.order.lines.every(l => onB.includes(String(l.po_row_id)))) break;
            await sleep(100);
            st = await settled();
          }
          await page.waitForFunction(() => !_poSaving && !_poAfterSave.length, null, { timeout: 10000 }).catch(() => {});
          await sleep(800);
          st = await settled();
          ok('      moved to another job seconds later: the move\'s row deletes landed, then its save', ctl.delsDone === 2 && ctl.putDone >= 1, ctl);
          const onA = st.all.filter(r => r.project_id === 'p1').map(r => String(r.row_id)).join();
          const onB = st.all.filter(r => r.project_id === 'p2').map(r => String(r.row_id));
          const gone = await S.q("SELECT record_id FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' ORDER BY record_id", [S.CO]);
          ok('      moved to another job seconds later: the old job keeps none of the order\'s rows', onA === `${k}-r71`, st.all);
          ok('      the new job has a row for each delivery, the order names them, the old rows are tombstoned',
            st.order && st.order.project_id === 'p2' && onB.length === 2 && st.order.lines.every(l => onB.includes(String(l.po_row_id)))
              && gone.map(t => t.record_id).join() === `${k}-r91,${k}-r92`,
            { order: st.order && st.order.lines.map(l => `${l.id}:${l.po_row_id || '-'}`), onB, gone });
          await page.evaluate(() => _pollDailyRows());
          await page.waitForFunction(w => (getProj('p1').dailyRows || []).map(r => String(r.id)).sort().join() === w, `${k}-r71`, { timeout: 8000 }).catch(() => {});
          const tabA = await page.evaluate(() => getProj('p1').dailyRows.map(r => String(r.id)).sort().join());
          ok('      and the tab shows only the other order\'s row on the old job', tabA === `${k}-r71`, tabA);
        }
      } else {
        ok('      level 3: the tab shows neither row after its next read', onTab.rows === want && onTab.order === 'none', onTab);
      }
      ok('      no page errors', errors.length === 0, errors.slice(0, 3));
    } catch (e) {
      ok(`[D] ${label}: the walk-through finished`, false, e.message);
    }
    await page.close();
  }
}

(async () => {
  auth = require(path.join(ROOT, 'api/lib/auth.js'));
  let chromium = null;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping the browser parts'); }
  let browser = null;
  if (chromium) {
    try { browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] }); }
    catch (e) { console.log('chromium not available — skipping the browser parts: ' + e.message); }
  }
  const st = browser ? await staticServer() : null;
  if (browser) { console.log('\n[A. the ✕ by login]'); await partA(browser, st.base); }
  if (process.env.PG_TEST_URL) {
    await withServer(async S => {
      if (browser) { console.log('\n[B. the ✕\'s own path, real handler, real Postgres]'); await partB(browser, st.base, S); }
      console.log('\n[C. requests made by hand]');
      await partC(S);
      if (browser) { console.log('\n[D. the ✕\'s row deletes beside the save: the cost rows stay]'); await partD(browser, st.base, S); }
    });
  } else {
    console.log('\nPG_TEST_URL not set — skipping parts B and C');
  }
  if (browser) await browser.close();
  if (st) st.server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
