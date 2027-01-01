#!/usr/bin/env node
'use strict';
/**
 * The Purchase Orders page's order delete, in a real browser, against the
 * real /api/purchase-orders and /api/po-catalog handlers on a real Postgres —
 * the owner's call of 2026-12-30: central purchasing (a login that reaches a
 * division's orders only through its Purchasing role) no longer deletes them.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-delete-central-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright or Chromium is missing)
 *
 * At a desk (1280 wide, the order's ✕ at the end of its row) and on a phone
 * (390×844, the card's red "Delete"), one order in each list — Turf, Paving,
 * Kiewit Pinetree, Kiewit Mansio, Quarry and General:
 *
 *  - Purchasing level 3 and Purchasing admin: no ✕ on any division's order,
 *    the ✕ still on the General order (purchasing's own list);
 *  - Turf level 2 + Purchasing level 3: no ✕ on the Turf order either (its
 *    Turf level is 2), the ✕ on General;
 *  - Turf level 3 + Purchasing level 1: the ✕ on the Turf order only;
 *  - admin in every division (Purchasing level 3): the ✕ on every order;
 *  - where the ✕ is drawn it works: clicked, "OK", the order is gone from the
 *    page and from the server.
 *
 * A new division order central purchasing never got stored (its first save
 * keeps failing) keeps its delete, which takes it off the screen without a
 * request; once stored it has none, and one pressed while its first save is
 * still on the wire is kept when that save lands, said in a red toast.
 *
 * And a page left open from before (purchase-orders.html as it was at
 * 70005166, read from git, served with today's server), which still draws the
 * ✕ for central purchasing: clicked on a Turf order, the server refuses it,
 * the page says so plainly (red toast naming the order and who can delete
 * it, "Not deleted"), the order stays on screen and stored — no reload asked
 * for. Its ✕ on the General order still deletes.
 *
 * Checks marked (control) pass on 70005166 too.
 *
 * Company Z30BR. Every order id starts "z30b-" (purchase_orders.id is one key
 * across companies), and every row stored is deleted at the end. Invented
 * names only.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-delete-central-browser-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || URL_;
delete process.env.ANTHROPIC_API_KEY;
const pool = new Pool({ connectionString: URL_, max: 6 });
const makeSql = c => (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};
const jwt  = require('jsonwebtoken');
const auth = require(path.join(ROOT, 'api/lib/auth.js'));
const HANDLERS = {
  '/api/purchase-orders': require(path.join(ROOT, 'api/purchase-orders.js')),
  '/api/po-catalog':      require(path.join(ROOT, 'api/po-catalog.js')),
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

// The page as it was before the change, for the tab left open.
const BASE_SHA = '7000516660a626b7374c76be9b4726aa12e147b0';
let OLD_PAGE = null;
try { OLD_PAGE = execFileSync('git', ['-C', ROOT, 'show', `${BASE_SHA}:purchase-orders.html`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); }
catch { OLD_PAGE = null; }

const CO = 'Z30BR';
const P = 'z30b-';
const GENERAL = 'purchase_orders';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', GENERAL];
const LABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio', quarry: 'Quarry', purchase_orders: 'General' };
const ALL = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', quarry: 'admin', purchase_orders: 'level3' };

// [username, label, roles, divisions whose order shows the delete]
const LOGINS = [
  ['z30b.buy3', 'Purchasing L3',            { purchase_orders: 'level3' },                 [GENERAL]],
  ['z30b.buyA', 'Purchasing admin',         { purchase_orders: 'admin' },                  [GENERAL]],
  ['z30b.t2p3', 'Turf L2 + Purchasing L3',  { turf: 'level2', purchase_orders: 'level3' }, [GENERAL]],
  ['z30b.t3p1', 'Turf L3 + Purchasing L1',  { turf: 'level3', purchase_orders: 'level1' }, ['turf']],
  ['z30b.divA', 'admin in every division',  ALL,                                           DIVS],
];
const TOKENS = {};
const USERS = {};

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

async function callApi(method, url, body, as) {
  const u = new URL(url, 'http://x');
  const handler = HANDLERS[u.pathname];
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
  await handler({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as] } }, res);
  return res;
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Z30 Browser Co', '{turf,paving,kiewit,mansio,quarry,purchase_orders}')", [CO]);
  for (const [u, , roles] of LOGINS) {
    const row = { role: 'level1', division_roles: roles, divisions: null,
      allowed_divisions: DIVS, is_platform_admin: false };
    const access = auth.accessFromRow(row);
    const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4) RETURNING id",
      [u, CO, access.role, JSON.stringify(roles)]))[0].id;
    TOKENS[u] = jwt.sign({ userId: id, username: u, name: u, companyCode: CO, role: access.role, divisionRoles: roles }, process.env.JWT_SECRET);
    // What signing in leaves in the browser (fct_user).
    USERS[u] = Object.assign({ id, userId: id, username: u, name: u, companyCode: CO }, access);
  }
  const put = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [CO + ':' + k, JSON.stringify(v)]);
  await put('fct_projects_index', []);
  await put('fct_lists', { suppliers: [{ name: 'Test Supply Co' }], employees: [{ name: 'Robin Vale' }], equipment: [] });
}

let seq = 0;
/** One order in each list, stored through the real handler as the all-divisions admin. */
async function seedOrders() {
  const out = {};
  for (const d of DIVS) {
    const n = ++seq;
    const po = { id: `${P}${d.slice(0, 3)}-${n}`, po_number: 'PO-' + String(7000 + n), title: `${LABEL[d]} stone ${n}`,
      supplier: 'Test Supply Co', status: 'pending', date_created: '2026-12-0' + (1 + (n % 8)), project_id: '', cost_code: '', sub_code: '',
      notes: '', lines: [] };
    const r = await callApi('POST', `/api/purchase-orders?division=${d}`, { purchaseOrder: po }, 'z30b.divA');
    if (r.statusCode !== 200 || !r.body || !r.body.ok) throw new Error(`seed ${po.id}: ${r.statusCode} ${JSON.stringify(r.body)}`);
    out[d] = po;
  }
  return out;
}
const storedIn = async (d, id) => ((await callApi('GET', `/api/purchase-orders?division=${d}`, null, 'z30b.divA')).body.purchaseOrders || [])
  .some(p => p.id === id);

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const DESK  = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

/** purchase-orders.html as `user`, every order request answered by the real handler as that login. */
async function openPage(browser, user, ctxOpts, { old, expectOrders } = {}) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  // failPost: the order POST answers 503 (a first save that keeps failing);
  // holdPost: a promise the order POST waits on before it reaches the handler.
  const st = { errors: [], deletes: [], posts: [], failPost: false, holdPost: null };
  page.on('pageerror', e => st.errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ u }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_division', 'purchase_orders');
  }, { u: USERS[user] });
  if (old) {
    await page.route('**/purchase-orders.html*', route => route.fulfill({ status: 200, contentType: 'text/html', body: OLD_PAGE }));
  }
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/purchase-orders' && m === 'POST') {
      const id = body && body.purchaseOrder && body.purchaseOrder.id;
      if (st.failPost) { st.posts.push({ id, status: 503 }); return send(503, { error: 'The server is busy. Try again.' }); }
      if (st.holdPost) await st.holdPost;
    }
    if (HANDLERS[p]) {
      const r = await callApi(m, u.pathname + u.search, body, user);
      if (p === '/api/purchase-orders' && m === 'POST') st.posts.push({ id: body && body.purchaseOrder && body.purchaseOrder.id, status: r.statusCode });
      if (p === '/api/purchase-orders' && m === 'DELETE') st.deletes.push({ id: u.searchParams.get('id'), status: r.statusCode, body: r.body });
      return send(r.statusCode, r.body);
    }
    if (p === '/api/documents') return send(200, m === 'GET' ? { counts: {}, documents: [] } : {});
    return send(200, {});
  });
  await page.goto((await BASE) + '/purchase-orders.html');
  await page.waitForFunction(n => typeof purchaseOrders !== 'undefined' && purchaseOrders.length === n
    && document.querySelectorAll('#po-body tr.po-head').length === n
    && document.querySelectorAll('#po-cards .po-card').length === n, expectOrders, { timeout: 30000 });
  await sleep(500);
  return { ctx, page, st };
}

/** Each order's delete as drawn: the row's ✕ at a desk, the card's "Delete" on a phone — present and on screen. */
function deletesShown(page, phone) {
  return page.evaluate(phone => {
    const vis = el => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    const out = {};
    for (const po of purchaseOrders) {
      if (phone) {
        const card = document.querySelector(`#po-cards .po-card[data-po-row="${CSS.escape(po.id)}"]`);
        const b = card ? [...card.querySelectorAll('.card-actions button')].find(x => x.textContent.trim() === 'Delete') : null;
        out[po.id] = vis(b);
      } else {
        const row = document.querySelector(`#po-body tr.po-head[data-po-row="${CSS.escape(po.id)}"]`);
        out[po.id] = vis(row ? row.querySelector('.del-btn[title="Delete order"]') : null);
      }
    }
    return out;
  }, phone);
}
const deleteButton = (page, phone, id) => phone
  ? page.locator(`#po-cards .po-card[data-po-row="${id}"] .card-actions button`, { hasText: 'Delete' })
  : page.locator(`#po-body tr.po-head[data-po-row="${id}"] .del-btn[title="Delete order"]`);
const onScreen = (page, phone, id) => page.evaluate(({ phone, id }) => {
  const el = document.querySelector(phone ? `#po-cards .po-card[data-po-row="${CSS.escape(id)}"]` : `#po-body tr.po-head[data-po-row="${CSS.escape(id)}"]`);
  return Boolean(el) && purchaseOrders.some(p => p.id === id);
}, { phone, id });

// ── 1. Who sees the delete ──────────────────────────────────────────────────
async function whoSeesIt(browser) {
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n1. Who is offered the order delete — ${where}`);
    for (const [u, label, , shows] of LOGINS) {
      const orders = await seedOrders();
      const { ctx, page, st } = await openPage(browser, u, opts, { expectOrders: DIVS.length });
      const got = await deletesShown(page, phone);
      for (const d of DIVS) {
        const want = shows.includes(d);
        const changed = !want && ['z30b.buy3', 'z30b.buyA', 'z30b.t2p3'].includes(u);
        ok(`${changed ? '' : '(control) '}${label}, ${LABEL[d]} order: ${want ? 'the delete is there' : 'no delete'}`,
          got[orders[d].id] === want, { shown: got[orders[d].id] });
      }
      // Where it is drawn, it works: the first such order, clicked and confirmed.
      const d = shows[0];
      const id = orders[d].id;
      await deleteButton(page, phone, id).first().click();
      const gone = await until(async () => !(await onScreen(page, phone, id)), 8000);
      ok(`(control) ${label}: the delete on the ${LABEL[d]} order works — gone from the page and the server`,
        gone && !(await storedIn(d, id)), { gone, deletes: st.deletes });
      ok(`(control) ${label}: no script errors`, st.errors.length === 0, st.errors);
      await ctx.close();
      await clearOrders();
    }
  }
}
async function clearOrders() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':fct_purchase_orders:%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
}

// ── 2. A page left open from before ─────────────────────────────────────────
async function oldPage(browser) {
  if (!OLD_PAGE) {
    console.log(`\n2. (skipped: ${BASE_SHA.slice(0, 8)} is not in this clone, so the old page cannot be read)`);
    return;
  }
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n2. A Purchase Orders page open since before the change (${BASE_SHA.slice(0, 8)}), today's server — ${where}`);
    const orders = await seedOrders();
    const { ctx, page, st } = await openPage(browser, 'z30b.buy3', opts, { old: true, expectOrders: DIVS.length });
    const got = await deletesShown(page, phone);
    ok('(control) the old page still draws the delete on the Turf order for Purchasing L3', got[orders.turf.id] === true, got);
    const turf = orders.turf;
    await deleteButton(page, phone, turf.id).first().click();
    await until(async () => st.deletes.some(x => x.id === turf.id), 8000);
    const answer = st.deletes.find(x => x.id === turf.id);
    ok('the server refuses the delete (403)', answer && answer.status === 403, answer);
    const toast = await until(() => page.evaluate(() => {
      const el = document.getElementById('toast');
      return el && el.classList.contains('show') ? { text: el.textContent, err: el.classList.contains('err'), color: getComputedStyle(el).color } : null;
    }), 6000);
    ok('the page says so in a red toast naming the order, who can delete it, and that it is kept',
      toast && toast.err && toast.text.includes(`Could not delete ${turf.po_number}`)
        && toast.text.includes('Deleting a Turf Management order takes level 3 or admin in Turf Management.')
        && toast.text.includes('so it is kept'), toast);
    ok('  red, never purple', toast && (() => { const m = /rgba?\((\d+), (\d+), (\d+)/.exec(toast.color); return m && +m[1] > 180 && +m[2] < 120 && +m[3] < 120; })(), toast && toast.color);
    const indicator = await page.evaluate(() => {
      const el = document.getElementById('save-indicator');
      return el ? { cls: el.className, text: el.querySelector('.si-label').textContent } : null;
    });
    ok('  and its save indicator reads "Not deleted"', indicator && /error/.test(indicator.cls) && indicator.text === 'Not deleted', indicator);
    ok('the order stays on screen', await onScreen(page, phone, turf.id));
    ok('  and stored', await storedIn('turf', turf.id));
    // Still there after the page's own re-read of the lists (what its poll does).
    await page.evaluate(() => (typeof loadPurchaseOrders === 'function' ? loadPurchaseOrders().then(() => render()) : null)).catch(() => {});
    await sleep(800);
    ok('  and still on screen after the page reads the lists again', await onScreen(page, phone, turf.id));
    ok('(control) the old page\'s delete on the General order still deletes', await (async () => {
      const g = orders[GENERAL];
      await deleteButton(page, phone, g.id).first().click();
      const gone = await until(async () => !(await onScreen(page, phone, g.id)), 8000);
      return gone && !(await storedIn(GENERAL, g.id));
    })());
    ok('(control) no script errors', st.errors.length === 0, st.errors);
    await ctx.close();
    await clearOrders();
  }
}

// ── 3. A new order the server never stored ──────────────────────────────────
// Hiding central purchasing's ✕ on a division's order must not take away its
// way to drop a new order whose first save never landed: deletePO takes such
// an order off the screen without asking the server anything (nothing is
// deleted anywhere), and without it the order sat in the retry queue until a
// reload. A stored order keeps the new rule.
const newOrder = (page, division) => page.evaluate(d => {
  const po = newPO({ _division: d, title: 'Gravel for the yard' });
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  return po && po.id;
}, division);
const isUnsaved = (page, id) => page.evaluate(id => _unsaved.has(id), id);
const isStoredHere = (page, id) => page.evaluate(id => Boolean(_savedDivision[id]), id);
async function neverStored(browser) {
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n3. A new Turf order whose first save never landed, Purchasing L3 — ${where}`);
    const { ctx, page, st } = await openPage(browser, 'z30b.buy3', opts, { expectOrders: 0 });
    // a) The first save keeps failing.
    st.failPost = true;
    const id = await newOrder(page, 'turf');
    await until(async () => st.posts.some(x => x.id === id) && await isUnsaved(page, id), 8000);
    ok('(control) its first save failed and it waits in the retry queue', st.posts.some(x => x.id === id && x.status === 503) && await isUnsaved(page, id), st.posts);
    const shown = (await deletesShown(page, phone))[id];
    ok('the never-stored Turf order still has its delete, so it can be taken off the screen', shown === true, { shown });
    if (shown) await deleteButton(page, phone, id).first().click();
    const gone = await until(async () => !(await onScreen(page, phone, id)), 8000);
    ok('  pressed and "OK": it leaves the screen and the retry queue', gone && !(await isUnsaved(page, id)), { gone, unsaved: await isUnsaved(page, id) });
    ok('  with no DELETE sent (nothing was stored to delete)', shown === true && !st.deletes.some(x => x.id === id), st.deletes);
    ok('(control)   and nothing stored on the server', !(await storedIn('turf', id)));
    st.failPost = false;

    // b) The first save lands: the delete drawn for a never-stored order goes.
    const id2 = await newOrder(page, 'turf');
    await until(() => isStoredHere(page, id2), 8000);
    await sleep(300);
    ok('(control) once its first save lands, the Turf order has no delete (central purchasing deletes no stored division order)',
      (await isStoredHere(page, id2)) && (await deletesShown(page, phone))[id2] === false && await storedIn('turf', id2), await deletesShown(page, phone));

    // c) Pressed while its first save is still on the wire, which then lands:
    //    kept, said so, no DELETE.
    let release;
    st.holdPost = new Promise(r => { release = r; });
    const id3 = await newOrder(page, 'turf');
    await until(() => page.evaluate(id => Boolean(_saveChain[id]), id3), 8000);
    const shown3 = (await deletesShown(page, phone))[id3];
    ok('a new Turf order whose first save is still on the wire has its delete', shown3 === true, { shown3 });
    if (shown3) await deleteButton(page, phone, id3).first().click();
    await sleep(300);
    release();
    st.holdPost = null;
    await until(() => isStoredHere(page, id3), 8000);
    const toast = await until(() => page.evaluate(() => {
      const el = document.getElementById('toast');
      return el && el.classList.contains('show') && /saved meanwhile/.test(el.textContent) ? { text: el.textContent, err: el.classList.contains('err') } : null;
    }), 6000);
    ok('  pressed, then the save lands: kept, and the page says why in a red toast',
      Boolean(shown3) && toast && toast.err && toast.text.includes('was saved meanwhile, so it is kept')
        && toast.text.includes('takes level 3 or admin in Turf'), toast);
    ok('  no DELETE sent', Boolean(shown3) && !st.deletes.some(x => x.id === id3), st.deletes);
    ok('  on screen and stored', Boolean(shown3) && await onScreen(page, phone, id3) && await storedIn('turf', id3));
    await sleep(300);
    ok('  and its delete is gone now', Boolean(shown3) && (await deletesShown(page, phone))[id3] === false);
    ok('(control) no script errors', st.errors.length === 0, st.errors);
    await ctx.close();
    await clearOrders();
  }
}

(async () => {
  let browser = null;
  try {
    await setUp();
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    await whoSeesIt(browser);
    await oldPage(browser);
    await neverStored(browser);
  } catch (e) {
    failed++;
    console.log('  ✗ crashed: ' + (e && e.stack || e));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await cleanUp().catch(() => {});
    await pool.end().catch(() => {});
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
