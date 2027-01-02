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
 * Moving a division's order into General takes the same level 3 or admin in
 * that division (the owner's call of 2027-01-01, review finding B1), so:
 *
 *  - the Division select (the desk row's, and the phone card's under "Edit
 *    details") offers "General — no division" on a division's order only to
 *    a login with level 3 or admin in that division itself — not to
 *    Purchasing level 3 or admin, nor Turf level 2 + Purchasing level 3 on a
 *    Turf order; Turf level 3 + Purchasing level 3 gets it on the Turf order
 *    only, admin in every division on every order. Moves between divisions,
 *    and out of General, are offered as before. A select drawn stale that
 *    still hands setDivision General is refused on the page, no request;
 *  - a page open since the PR (purchase-orders.html at 14e847d, from git),
 *    which still offers General: chosen, nothing is stored, and the page puts
 *    the order back in Turf with its stored number — no reload;
 *  - this page signed in as Turf level 3 but lowered to level 2 since: the
 *    server refuses the move (403), the page puts it back at once with the
 *    reason in a red toast, "Not moved", a title typed just before kept and
 *    saved to Turf, no retry loop.
 *
 * Moving a division's order into ANOTHER division takes the same level 3 or
 * admin in the division it leaves, for a login that reaches that division's
 * orders only through its Purchasing role (the owner's call of 2027-01-01,
 * review findings RB1/RB2); a login whose own role there changes orders
 * (level 2 and up) moves them as before. So:
 *
 *  - central purchasing (Purchasing level 2, level 3 or admin, Turf level 1 +
 *    Purchasing level 3, Paving level 3 + Purchasing level 3 on a Turf order)
 *    sees no other division on a division's order: the desk row and the phone
 *    card show the division as text, with "Moving this order to another
 *    division takes level 3 or admin in <division>."; a division's own level
 *    2 and up, and every login on a General order, get the select as before.
 *    A stale select handing setDivision another division is refused on the
 *    page, no request. A General order central purchasing moves into Turf
 *    says, once it lands, that moving it out of Turf, or deleting it, takes
 *    level 3 or admin in Turf, and is drawn with the division as text;
 *  - the page live since the move-to-General rule merged (purchase-orders.html
 *    at 76923dba, from git; PR 687), which still offers Paving on a Turf
 *    order: chosen, the server refuses it (403) and the page puts the order
 *    back in Turf at once with the reason, keeps a title typed just before
 *    (saved to Turf), and it stays so through the page's own re-read — no
 *    reload. Its red toast starts with its own words "Could not move PO-x to
 *    General: " before the reason, which names Paving (pinned, as the PR says);
 *    the page from before that rule (0a984e9b), still in tabs opened before
 *    it, is answered so it puts the order back too;
 *  - this page signed in as Turf level 2 + Purchasing level 3, its Turf role
 *    taken away since: the server refuses the move (403), the page puts it
 *    back with the reason, "Not moved", the typed title saved to Turf, no
 *    retry loop.
 *
 * Checks marked (control) pass on 70005166 too (sections 1–3), on 14e847d
 * (sections 4–7) and on 76923dba (sections 8–10).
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

// The page as the PR built it (before the move rule), for section 5.
const PR_SHA = '14e847d99bcaf70e752e09791fb03a944ef5542b';
let PR_PAGE = null;
try { PR_PAGE = execFileSync('git', ['-C', ROOT, 'show', `${PR_SHA}:purchase-orders.html`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); }
catch { PR_PAGE = null; }

// The page with the move-to-General rule (before the move-out rule; live on
// main since PR 687 merged), and the page from before that rule, for
// section 9.
const B1_SHA = '76923dba266edac4b4800dcdc860efb0293888e3';
const MAIN_SHA = '0a984e9bc5cd7f0ecf5655c070a5221de410a73f';
const gitPage = sha => { try { return execFileSync('git', ['-C', ROOT, 'show', `${sha}:purchase-orders.html`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); } catch { return null; } };
const B1_PAGE = gitPage(B1_SHA);
const MAIN_PAGE = gitPage(MAIN_SHA);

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
// Sections 4 and 6's own logins: [username, label, roles, -, roles it signed in with (when lowered since)].
const MOVE_LOGINS = [
  ['z30b.t3p3', 'Turf L3 + Purchasing L3',  { turf: 'level3', purchase_orders: 'level3' }, null],
  ['z30b.stale', 'Turf L2 + Purchasing L3 (signed in as Turf L3)', { turf: 'level2', purchase_orders: 'level3' }, null,
    { turf: 'level3', purchase_orders: 'level3' }],
];
// Sections 8 and 10's own logins.
const OUT_LOGINS = [
  ['z30b.buy2', 'Purchasing L2',             { purchase_orders: 'level2' },                   null],
  ['z30b.t1p3', 'Turf L1 + Purchasing L3',   { turf: 'level1', purchase_orders: 'level3' },   null],
  ['z30b.p3b3', 'Paving L3 + Purchasing L3', { paving: 'level3', purchase_orders: 'level3' }, null],
  ['z30b.stale2', 'Purchasing L3 (signed in as Turf L2 + Purchasing L3)', { purchase_orders: 'level3' }, null,
    { turf: 'level2', purchase_orders: 'level3' }],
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
  for (const [u, , roles, , signedIn] of LOGINS.concat(MOVE_LOGINS, OUT_LOGINS)) {
    const row = { role: 'level1', division_roles: roles, divisions: null,
      allowed_divisions: DIVS, is_platform_admin: false };
    const access = auth.accessFromRow(row);
    const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4) RETURNING id",
      [u, CO, access.role, JSON.stringify(roles)]))[0].id;
    TOKENS[u] = jwt.sign({ userId: id, username: u, name: u, companyCode: CO, role: access.role, divisionRoles: roles }, process.env.JWT_SECRET);
    // What signing in leaves in the browser (fct_user) — for a login whose
    // roles were lowered since it signed in, the roles it signed in with.
    const seen = signedIn ? auth.accessFromRow(Object.assign({}, row, { division_roles: signedIn })) : access;
    USERS[u] = Object.assign({ id, userId: id, username: u, name: u, companyCode: CO }, seen);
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
    const body = typeof old === 'string' ? old : OLD_PAGE;
    await page.route('**/purchase-orders.html*', route => route.fulfill({ status: 200, contentType: 'text/html', body }));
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
      if (p === '/api/purchase-orders' && m === 'POST') st.posts.push({ id: body && body.purchaseOrder && body.purchaseOrder.id, status: r.statusCode,
        division: u.searchParams.get('division'), from: u.searchParams.get('from'), marked: Boolean(body && body.putBackOnRefusal), answer: r.body });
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

// ── 4. Who is offered General in the Division select ───────────────────────
// Moving a division's order INTO General takes level 3 or admin in that
// division (the owner's call of 2027-01-01, review finding B1): the move
// takes it off the division's list, and its job cost rows with it, where
// central purchasing could then delete it as a General order. So the Division
// select offers "General — no division" on a division's order only to a login
// that holds level 3 or admin in that division itself (and may change General
// orders) — on the desk row and in the phone card's "Edit details" alike.
// Moves between divisions, and out of General, are offered as before.
const SRC = ['turf', 'paving', 'kiewit', 'mansio', 'quarry'];
const lvl = (roles, d) => roles[d] || 'no_access';
const upOK = l => ['level2', 'level3', 'admin'].includes(l);
const highOK = l => ['level3', 'admin'].includes(l);
/** The page offers General on a `d` order: already there, or the login changes General's orders and deletes d's. */
const offersGeneral = (roles, d) => d === GENERAL || (upOK(lvl(roles, GENERAL)) && highOK(lvl(roles, d)));
/** Each order's Division select as drawn — its options' values — on the desk row, or in the phone card's open editor. */
function divisionOptions(page, phone) {
  return page.evaluate(phone => {
    const out = {};
    for (const po of purchaseOrders) {
      const host = document.querySelector(phone ? `#po-cards .po-card[data-po-row="${CSS.escape(po.id)}"]` : `#po-body tr.po-head[data-po-row="${CSS.escape(po.id)}"]`);
      const sel = host ? host.querySelector('select[aria-label="Division"]') : null;
      const r = sel ? sel.getBoundingClientRect() : null;
      out[po.id] = sel && r.width > 0 && r.height > 0 ? [...sel.options].map(o => o.value) : null;
    }
    return out;
  }, phone);
}
/** Every phone card's "Edit details", opened (what tapping each does). */
async function openAllCards(page) {
  const ids = await page.evaluate(() => purchaseOrders.map(p => p.id));
  for (const id of ids) {
    const b = page.locator(`#po-cards .po-card[data-po-row="${id}"] .card-actions button`, { hasText: 'Edit details' });
    if (await b.count()) await b.first().click();
  }
  await sleep(200);
}
async function generalOffered(browser) {
  const who = [
    ['z30b.buy3', 'Purchasing L3', LOGINS[0][2]],
    ['z30b.buyA', 'Purchasing admin', LOGINS[1][2]],
    ['z30b.t2p3', 'Turf L2 + Purchasing L3', LOGINS[2][2]],
    ['z30b.t3p1', 'Turf L3 + Purchasing L1', LOGINS[3][2]],
    ['z30b.t3p3', 'Turf L3 + Purchasing L3', MOVE_LOGINS[0][2]],
    ['z30b.divA', 'admin in every division', ALL],
  ];
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n4. Who is offered "General — no division" in an order's Division select — ${where}`);
    for (const [u, label, roles] of who) {
      const orders = await seedOrders();
      const { ctx, page, st } = await openPage(browser, u, opts, { expectOrders: DIVS.length });
      if (phone) await openAllCards(page);
      const got = await divisionOptions(page, phone);
      for (const d of SRC) {
        const id = orders[d].id;
        const opt = got[id];
        if (!upOK(lvl(roles, d)) && !upOK(lvl(roles, GENERAL))) {
          ok(`(control) ${label}, ${LABEL[d]} order: its Division select is drawn (disabled, the order's own division only)`, Array.isArray(opt) && !opt.includes(GENERAL), opt);
          continue;
        }
        const want = offersGeneral(roles, d);
        const changed = !want && upOK(lvl(roles, GENERAL));
        // Where this login may move the order nowhere (central purchasing on a
        // division's order, section 8) there is no select at all: General is
        // not offered either.
        ok(`${changed ? '' : '(control) '}${label}, ${LABEL[d]} order: General ${want ? 'offered' : 'not offered'}`,
          want ? Array.isArray(opt) && opt.includes(GENERAL) : !(opt || []).includes(GENERAL), opt);
      }
      // A division's own logins between divisions, and out of General, as
      // before (central purchasing's Turf order is section 8's).
      if (upOK(lvl(roles, GENERAL)) && upOK(lvl(roles, 'turf'))) {
        const turf = got[orders.turf.id] || [];
        ok(`(control) ${label}: the Turf order's select still offers the other divisions`, ['paving', 'kiewit', 'mansio', 'quarry'].every(d => turf.includes(d)), turf);
      }
      if (upOK(lvl(roles, GENERAL))) {
        const gen = got[orders[GENERAL].id] || [];
        ok(`(control) ${label}: the General order's select offers General (where it is) and every division`, gen.includes(GENERAL) && SRC.every(d => gen.includes(d)), gen);
      }
      if (u === 'z30b.buy3') {
        // A select drawn before the rule reached the page (a stale render) can
        // still hand setDivision General: refused on the page, said, no request.
        const id = orders.turf.id;
        const before = st.posts.length;
        await page.evaluate(({ id, g }) => setDivision(id, g), { id, g: GENERAL });
        await sleep(600);
        const onPage = await page.evaluate(id => { const p = purchaseOrders.find(x => x.id === id); return p && { d: p._division, n: p.po_number }; }, id);
        const toast = await page.evaluate(() => { const el = document.getElementById('toast'); return el && el.classList.contains('show') ? { text: el.textContent, err: el.classList.contains('err') } : null; });
        ok(`${label}: setDivision(Turf order, General) from a stale select: the order stays in Turf with its number, no request, a red toast says who moves it`,
          onPage && onPage.d === 'turf' && onPage.n === orders.turf.po_number && st.posts.length === before
            && toast && toast.err && toast.text.includes('to General takes level 3 or admin in Turf Management') && await storedIn('turf', id) && !(await storedIn(GENERAL, id)),
          { onPage, posts: st.posts.slice(before), toast });
      }
      if (u === 'z30b.t3p3') {
        // Where General is offered it works: the Turf order, moved (the level
        // 3 in Turf itself), lands in General.
        const id = orders.turf.id;
        const sel = phone ? page.locator(`#po-cards .po-card[data-po-row="${id}"] select[aria-label="Division"]`)
          : page.locator(`#po-body tr.po-head[data-po-row="${id}"] select[aria-label="Division"]`);
        await sel.first().selectOption(GENERAL);
        const landed = await until(async () => storedIn(GENERAL, id), 8000);
        ok(`(control) ${label}: General chosen on the Turf order moves it (stored in General, not Turf)`, landed && !(await storedIn('turf', id)), st.posts.slice(-2));
      }
      ok(`(control) ${label}: no script errors`, st.errors.length === 0, st.errors);
      await ctx.close();
      await clearOrders();
    }
  }
}

/** The page's toast as shown now, or null. */
const toastNow = page => page.evaluate(() => {
  const el = document.getElementById('toast');
  return el && el.classList.contains('show') ? { text: el.textContent, err: el.classList.contains('err') } : null;
});
const orderOnPage = (page, id) => page.evaluate(id => {
  const all = purchaseOrders.filter(x => x.id === id);
  const p = all[0];
  return p ? { division: p._division, num: p.po_number, title: p.title, copies: all.length, unsaved: _unsaved.has(id), savedAt: _savedDivision[id] || null } : null;
}, id);
/** The order drawn as a Turf order with its stored number: the desk row's Division select on Turf, or the phone card showing that number. */
const drawnInTurf = (page, phone, id, num) => page.evaluate(({ id, phone, num }) => {
  const host = document.querySelector(phone ? `#po-cards .po-card[data-po-row="${CSS.escape(id)}"]` : `#po-body tr.po-head[data-po-row="${CSS.escape(id)}"]`);
  if (!host) return false;
  if (phone) { const n = host.querySelector('.num'); return Boolean(n) && n.textContent.trim() === num; }
  const s = host.querySelector('select[aria-label="Division"]');
  return Boolean(s) && s.value === 'turf';
}, { id, phone, num });
/** Every text the save indicator shows from now on. */
const watchIndicator = page => page.evaluate(() => {
  window.__indicator = [];
  const label = document.querySelector('#save-indicator .si-label');
  new MutationObserver(() => window.__indicator.push(label.textContent)).observe(label, { childList: true, characterData: true, subtree: true });
});
const storedOrder = async (d, id) => ((await callApi('GET', `/api/purchase-orders?division=${d}`, null, 'z30b.divA')).body.purchaseOrders || []).find(p => p.id === id) || null;

// ── 5. A page open since the PR (14e847d), before the move rule ─────────────
// It still offers General on a Turf order to central purchasing. Chosen, the
// server stores nothing and answers as it does for an order that lives in
// another list ("moved" to Turf Management, the only answer that page puts an
// order back on): the page lets its General copy go and reads the lists
// again, which shows the order back in Turf with its stored number. Nothing
// is lost, no reload. (That page shows no server text on an answer that puts
// an order back, so its red toast names where the order is — "… was moved to
// Turf Management." — not why; the page since this change says why.)
async function prPage(browser) {
  if (!PR_PAGE) {
    console.log(`\n5. (skipped: ${PR_SHA.slice(0, 8)} is not in this clone, so the PR's page cannot be read)`);
    return;
  }
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n5. A Purchase Orders page open since ${PR_SHA.slice(0, 8)} (it still offers General), today's server, Purchasing L3 — ${where}`);
    const orders = await seedOrders();
    const { ctx, page, st } = await openPage(browser, 'z30b.buy3', opts, { old: PR_PAGE, expectOrders: DIVS.length });
    await page.evaluate(() => { window.__notReloaded = true; });
    if (phone) await openAllCards(page);
    const turf = orders.turf;
    const opt = (await divisionOptions(page, phone))[turf.id];
    ok('(control) that page offers General on the Turf order', Array.isArray(opt) && opt.includes(GENERAL), opt);
    const sel = phone ? page.locator(`#po-cards .po-card[data-po-row="${turf.id}"] select[aria-label="Division"]`)
      : page.locator(`#po-body tr.po-head[data-po-row="${turf.id}"] select[aria-label="Division"]`);
    // A title typed, then General chosen at once: that page sends it with the move.
    const host = phone ? `#po-cards .po-card[data-po-row="${turf.id}"]` : `#po-body tr.po-head[data-po-row="${turf.id}"]`;
    const typed = 'Crusher run, typed on the old page before the move';
    const box = phone ? page.locator(`${host} .field`, { hasText: 'Description' }).locator('input') : page.locator(`${host} input[placeholder="Material / description"]`);
    await box.first().fill(typed);
    if (Array.isArray(opt) && opt.includes(GENERAL)) await sel.first().selectOption(GENERAL);
    await until(async () => st.posts.some(x => x.id === turf.id && x.from === 'turf'), 8000);
    const post = st.posts.find(x => x.id === turf.id && x.from === 'turf');
    ok('its move (POST from Turf into General) is refused: nothing stored in General, answered as living in Turf (moved, refused, with the reason)',
      post && post.status === 200 && post.answer && post.answer.moved === true && post.answer.refused === true && post.answer.division === 'turf'
        && /takes level 3 or admin in Turf Management/.test(post.answer.detail || ''), post);
    const back = await until(async () => { const o = await orderOnPage(page, turf.id); return o && o.division === 'turf' && o.num === turf.po_number ? o : null; }, 8000);
    ok('the page puts the order back: in Turf, with its stored number, one copy, nothing owed', back && back.copies === 1 && !back.unsaved && back.savedAt === 'turf', back || await orderOnPage(page, turf.id));
    ok('  drawn as a Turf order on screen, with its stored number', await drawnInTurf(page, phone, turf.id, turf.po_number));
    const t = await toastNow(page);
    ok('  a red toast says where it is ("… was moved to Turf Management.")', t && t.err && t.text.includes('was moved to Turf Management'), t);
    const stTurf = await storedOrder('turf', turf.id);
    ok('  stored as it was: in Turf, same number, not in General', stTurf && stTurf.po_number === turf.po_number && !(await storedIn(GENERAL, turf.id)), stTurf);
    // That page let the typed title go with its copy: it is kept in the reject
    // log (one "moved" row, as the order gate keeps one), so it can be put back.
    const rj = await q('SELECT scope, division, answer, username, payload FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = $2', [CO, turf.id]);
    ok('  the title typed before the move is kept in the reject log: one "moved" row for the Turf change log, by the login, with the title',
      rj.length === 1 && rj[0].answer === 'moved' && rj[0].scope === GENERAL && rj[0].division === 'turf' && rj[0].username === 'z30b.buy3'
        && rj[0].payload && rj[0].payload.title === typed, rj);
    ok('  the stored order keeps its own title (the typed one is not stored)', stTurf && stTurf.title === turf.title, stTurf && stTurf.title);
    await page.evaluate(() => (typeof _pollNow === 'function' ? _pollNow() : null)).catch(() => {});
    await sleep(800);
    const after = await orderOnPage(page, turf.id);
    ok('  still in Turf after the page reads the lists again, no second move sent, and no reload', after && after.division === 'turf'
      && st.posts.filter(x => x.id === turf.id && x.from === 'turf').length === 1 && await page.evaluate(() => window.__notReloaded === true),
      { after, posts: st.posts.filter(x => x.id === turf.id) });
    ok('(control) no script errors', st.errors.length === 0, st.errors);
    await ctx.close();
    await clearOrders();
  }
}

// ── 6. This page with a level lowered since sign-in ─────────────────────────
// Signed in as Turf level 3 (so the page offers General on a Turf order),
// lowered to Turf level 2 since: the server refuses the move (403, with the
// reason and the order as stored), and the page puts the order back in Turf
// at once, says why in a red toast, reads "Not moved", and keeps a title
// typed just before the move — saved to Turf. No retry loop.
async function stalePage(browser) {
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n6. This page, signed in as Turf L3 + Purchasing L3, Turf lowered to L2 since — ${where}`);
    const orders = await seedOrders();
    const { ctx, page, st } = await openPage(browser, 'z30b.stale', opts, { expectOrders: DIVS.length });
    await page.evaluate(() => { window.__notReloaded = true; });
    if (phone) await openAllCards(page);
    const turf = orders.turf;
    const opt = (await divisionOptions(page, phone))[turf.id];
    ok('(control) the page offers General on the Turf order (it still holds Turf L3)', Array.isArray(opt) && opt.includes(GENERAL), opt);
    const host = phone ? `#po-cards .po-card[data-po-row="${turf.id}"]` : `#po-body tr.po-head[data-po-row="${turf.id}"]`;
    // A title typed, then General chosen at once (inside the title's debounce).
    const title = 'Washed sand, typed before the move';
    await watchIndicator(page);
    const box = phone ? page.locator(`${host} .field`, { hasText: 'Description' }).locator('input') : page.locator(`${host} input[placeholder="Material / description"]`);
    await box.first().fill(title);
    await page.locator(`${host} select[aria-label="Division"]`).first().selectOption(GENERAL);
    await until(async () => st.posts.some(x => x.id === turf.id && x.from === 'turf'), 8000);
    const post = st.posts.find(x => x.id === turf.id && x.from === 'turf');
    ok('its move is marked for a put-back and refused (403) with the reason and the order as stored in Turf',
      post && post.marked && post.status === 403 && post.answer && post.answer.moveRefused && post.answer.moveRefused.division === 'turf'
        && post.answer.moveRefused.purchaseOrder && post.answer.moveRefused.purchaseOrder.po_number === turf.po_number
        && post.answer.detail === 'Moving a Turf Management order to General takes level 3 or admin in Turf Management. Your level can change the order but not move it to General.', post);
    const t = await until(() => page.evaluate(() => {
      const el = document.getElementById('toast');
      return el && el.classList.contains('show') && /Could not move/.test(el.textContent) ? { text: el.textContent, err: el.classList.contains('err') } : null;
    }), 6000);
    ok('the page says why in a red toast, naming the order by its stored number',
      t && t.err && t.text.startsWith(`Could not move ${turf.po_number} to General: Moving a Turf Management order to General takes level 3 or admin in Turf Management.`), t);
    // "to General", not "out of Turf Management": the same row still moves it to another division.
    ok('  and the toast says it cannot be moved to General, not that it cannot leave Turf Management',
      t && t.text.endsWith('can change the order but not move it to General.') && !/out of Turf Management/.test(t.text), t);
    const shown = await page.evaluate(() => window.__indicator.slice());
    ok('  and its save indicator reads "Not moved"', shown.includes('Not moved'), shown);
    const back = await until(async () => { const o = await orderOnPage(page, turf.id); return o && o.division === 'turf' && o.num === turf.po_number ? o : null; }, 6000);
    ok('the order is back in Turf on the page at once, with its stored number, one copy', back && back.copies === 1 && back.savedAt === 'turf', back || await orderOnPage(page, turf.id));
    ok('  drawn as a Turf order on screen, with its stored number', await drawnInTurf(page, phone, turf.id, turf.po_number));
    const saved = await until(async () => { const o = await storedOrder('turf', turf.id); return o && o.title === title ? o : null; }, 8000);
    ok('the title typed before the move is kept and saved to Turf', saved && saved.po_number === turf.po_number && (saved.project_id || '') === '' && !(await storedIn(GENERAL, turf.id)), saved || await storedOrder('turf', turf.id));
    await until(async () => !(await orderOnPage(page, turf.id)).unsaved, 6000);
    await page.evaluate(() => (typeof _pollNow === 'function' ? _pollNow() : null)).catch(() => {});
    await sleep(900);
    const moves = st.posts.filter(x => x.id === turf.id && x.from);
    const now = await orderOnPage(page, turf.id);
    ok('  nothing owed afterwards, and no retry loop: one move sent, still in Turf after the page reads the lists again, no reload',
      now && !now.unsaved && now.division === 'turf' && moves.length === 1 && await page.evaluate(() => window.__notReloaded === true),
      { now, moves: moves.map(x => [x.division, x.from, x.status]) });
    ok('(control) no script errors', st.errors.length === 0, st.errors);
    await ctx.close();
    await clearOrders();
  }
}

// ── 7. A General order moved into a division: who is told they cannot move it back ─
// Turf level 2 + Purchasing level 3 may move a General order into Turf (out of
// General is open), but not back to General, nor delete it there. Once the
// move lands, the page says so, with who can. Level 3 or admin in Turf, and
// moves between divisions, get no such note (controls). Central purchasing,
// which may not move it out of Turf at all since the move-out rule, is told
// that instead (section 8).
const moveNote = page => page.evaluate(() => {
  const el = document.getElementById('toast');
  return el && el.classList.contains('show') && /Moving it back to General/.test(el.textContent) ? { text: el.textContent, err: el.classList.contains('err') } : null;
});
async function movedIn(browser) {
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n7. A General order moved into Turf Management on this page — ${where}`);
    for (const [u, label, told] of [['z30b.t2p3', 'Turf L2 + Purchasing L3', true], ['z30b.t3p3', 'Turf L3 + Purchasing L3', false]]) {
      const orders = await seedOrders();
      const { ctx, page, st } = await openPage(browser, u, opts, { expectOrders: DIVS.length });
      if (phone) await openAllCards(page);
      const gen = orders[GENERAL];
      const sel = id => (phone ? page.locator(`#po-cards .po-card[data-po-row="${id}"] select[aria-label="Division"]`)
        : page.locator(`#po-body tr.po-head[data-po-row="${id}"] select[aria-label="Division"]`)).first();
      await sel(gen.id).selectOption('turf');
      const landed = await until(async () => (await storedIn('turf', gen.id)) && !(await orderOnPage(page, gen.id)).unsaved, 8000);
      ok(`(control) ${label}: Turf chosen on the General order moves it (stored in Turf)`, landed && !(await storedIn(GENERAL, gen.id)), st.posts.slice(-2));
      const num = (await orderOnPage(page, gen.id) || {}).num;
      const note = await until(() => moveNote(page), 3000);
      if (told) {
        ok(`${label}: once it lands, a toast says moving it back to General, or deleting it, takes level 3 or admin in Turf Management`,
          note && !note.err && note.text === `${num} moved to Turf Management. Moving it back to General, or deleting it, takes level 3 or admin in Turf Management.`, note || await toastNow(page));
        await sleep(3500);
        ok('  and it stays up long enough to read (still shown after 3.5 s)', Boolean(await moveNote(page)), await toastNow(page));
      } else {
        ok(`(control) ${label}: no such note (level 3 in Turf moves it back and deletes it)`, !note, note);
      }
      if (u === 'z30b.t2p3') {
        // Between divisions (its own Turf level): no note about General.
        const turf = orders.turf;
        await sel(turf.id).selectOption('paving');
        const moved = await until(async () => (await storedIn('paving', turf.id)) && !(await orderOnPage(page, turf.id)).unsaved, 8000);
        const n2 = await until(() => page.evaluate(() => {
          const el = document.getElementById('toast');
          return el && el.classList.contains('show') && /Moving it back to General/.test(el.textContent) && /Paving/.test(el.textContent) ? el.textContent : null;
        }), 2000);
        ok(`(control) ${label}: a Turf order moved to Paving lands with no such note`, moved && !n2, { moved, n2 });
        // Paving it reaches only through Purchasing: once there, moving it on
        // (or deleting it) takes level 3 or admin in Paving, and the page says so.
        const num = (await orderOnPage(page, turf.id) || {}).num;
        const want = `${num} moved to Paving. Moving it out of Paving, or deleting it, takes level 3 or admin in Paving.`;
        const n3 = await until(async () => { const x = await toastNow(page); return x && x.text === want ? x : null; }, 3000);
        ok(`${label}: and it is told moving it out of Paving, or deleting it, takes level 3 or admin in Paving`, moved && n3 && !n3.err, n3 || await toastNow(page));
      }
      ok(`(control) ${label}: no script errors`, st.errors.length === 0, st.errors);
      await ctx.close();
      await clearOrders();
    }
  }
}

// ── 8. Central purchasing sees no other division on a division's order ─────
// Moving a division's order into ANOTHER division takes level 3 or admin in
// that division for a login that reaches its orders only through Purchasing
// (the owner's call of 2027-01-01, review findings RB1/RB2): such a login
// holding level 3 elsewhere could move the order there and delete it. So the
// desk row and the phone card show the division as text, with who moves it,
// where this login may move the order nowhere; a division's own level 2 and
// up, and every login on a General order, get the select as before.
/** May move an order out of `d`: out of General, as before; out of a division, with its own role there at level 2 and up. */
const movesOut = (roles, d) => d === GENERAL || upOK(lvl(roles, d));
/** May change `d`'s orders at all: its own role there, or Purchasing's, at level 2 and up (Purchasing reaches every list here). */
const changes = (roles, d) => upOK(lvl(roles, d)) || upOK(lvl(roles, GENERAL));
const FIXED_NOTE = d => `Moving this order to another division takes level 3 or admin in ${LABEL[d]}.`;
/** Each order's Division as drawn: the select's options (and whether it is disabled), or the text and its note. */
function divisionCell(page, phone) {
  return page.evaluate(phone => {
    const vis = el => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const out = {};
    for (const po of purchaseOrders) {
      const host = document.querySelector(phone ? `#po-cards .po-card[data-po-row="${CSS.escape(po.id)}"]` : `#po-body tr.po-head[data-po-row="${CSS.escape(po.id)}"]`);
      const sel = host ? host.querySelector('select[aria-label="Division"]') : null;
      const fixed = host ? host.querySelector('.div-fixed') : null;
      const note = host ? host.querySelector('.div-fixed-note') : null;
      const nr = note ? note.getBoundingClientRect() : null;
      out[po.id] = {
        options: vis(sel) ? [...sel.options].map(o => o.value) : null,
        disabled: sel ? sel.disabled : null,
        text: vis(fixed) ? fixed.textContent.trim() : null,
        note: vis(note) ? note.textContent.trim() : null,
        // On screen and not cut off: inside the page's width, every line shown.
        noteFits: nr ? nr.left >= 0 && nr.right <= window.innerWidth + 1 && note.scrollWidth <= note.clientWidth + 1 : null,
      };
    }
    return out;
  }, phone);
}
const divSelect = (page, phone, id) => (phone ? page.locator(`#po-cards .po-card[data-po-row="${id}"] select[aria-label="Division"]`)
  : page.locator(`#po-body tr.po-head[data-po-row="${id}"] select[aria-label="Division"]`)).first();
async function noOtherDivisions(browser) {
  const who = [
    ['z30b.buy3', 'Purchasing L3', LOGINS[0][2]],
    ['z30b.buyA', 'Purchasing admin', LOGINS[1][2]],
    ['z30b.buy2', 'Purchasing L2', OUT_LOGINS[0][2]],
    ['z30b.t1p3', 'Turf L1 + Purchasing L3', OUT_LOGINS[1][2]],
    ['z30b.p3b3', 'Paving L3 + Purchasing L3', OUT_LOGINS[2][2]],
    ['z30b.t2p3', 'Turf L2 + Purchasing L3', LOGINS[2][2]],
    ['z30b.t3p3', 'Turf L3 + Purchasing L3', MOVE_LOGINS[0][2]],
    ['z30b.divA', 'admin in every division', ALL],
  ];
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n8. Who is offered other divisions in an order's Division — ${where}`);
    for (const [u, label, roles] of who) {
      const orders = await seedOrders();
      const { ctx, page, st } = await openPage(browser, u, opts, { expectOrders: DIVS.length });
      if (phone) await openAllCards(page);
      const got = await divisionCell(page, phone);
      for (const d of SRC) {
        const cell = got[orders[d].id] || {};
        const others = SRC.filter(t => t !== d && changes(roles, t));
        if (!changes(roles, d)) {
          ok(`(control) ${label}, ${LABEL[d]} order: its Division select is drawn disabled, as before`, Array.isArray(cell.options) && cell.disabled === true, cell);
        } else if (movesOut(roles, d)) {
          ok(`(control) ${label}, ${LABEL[d]} order: its Division select offers the other divisions it adds orders to (${others.map(t => LABEL[t]).join(', ')})`,
            Array.isArray(cell.options) && others.every(t => cell.options.includes(t)), cell);
        } else {
          ok(`${label}, ${LABEL[d]} order: no Division select — the division as text ("${LABEL[d]}") and "${FIXED_NOTE(d)}"`,
            cell.options === null && cell.text === LABEL[d] && cell.note === FIXED_NOTE(d), cell);
          if (d === 'turf') ok('  the note is on screen and not cut off', cell.noteFits === true, cell);
        }
      }
      const gen = got[orders[GENERAL].id] || {};
      if (changes(roles, GENERAL)) {
        ok(`(control) ${label}: the General order's select offers every division it adds orders to`,
          Array.isArray(gen.options) && SRC.filter(t => changes(roles, t)).every(t => gen.options.includes(t)), gen);
      }
      if (u === 'z30b.buy3') {
        // A select drawn before the order was stored in a division can still
        // hand setDivision another division: refused on the page, said, no request.
        const id = orders.turf.id;
        const before = st.posts.length;
        await page.evaluate(id => setDivision(id, 'paving'), id);
        await sleep(600);
        const onPage = await orderOnPage(page, id);
        const t = await toastNow(page);
        ok(`${label}: setDivision(Turf order, Paving) from a stale select: the order stays in Turf with its number, no request, a red toast says who moves it`,
          onPage && onPage.division === 'turf' && onPage.num === orders.turf.po_number && st.posts.length === before
            && t && t.err && t.text === `Moving ${orders.turf.po_number} to Paving takes level 3 or admin in Turf Management.`
            && await storedIn('turf', id) && !(await storedIn('paving', id)),
          { onPage, posts: st.posts.slice(before), t });
        // Out of General is open: the General order moved into Turf lands, and
        // then it is told it cannot move it out of Turf (nor delete it) and
        // the order is drawn with its division as text.
        const g = orders[GENERAL];
        await divSelect(page, phone, g.id).selectOption('turf');
        const landed = await until(async () => (await storedIn('turf', g.id)) && !(await orderOnPage(page, g.id)).unsaved, 8000);
        ok(`(control) ${label}: Turf chosen on the General order moves it (stored in Turf)`, landed && !(await storedIn(GENERAL, g.id)), st.posts.slice(-2));
        const num = (await orderOnPage(page, g.id) || {}).num;
        const want = `${num} moved to Turf Management. Moving it out of Turf Management, or deleting it, takes level 3 or admin in Turf Management.`;
        const note = await until(async () => { const x = await toastNow(page); return x && x.text === want ? x : null; }, 3000);
        ok(`${label}: once it lands, a toast says moving it out of Turf Management, or deleting it, takes level 3 or admin in Turf Management`,
          note && !note.err, note || await toastNow(page));
        await sleep(3500);
        const still = await toastNow(page);
        ok('  and it stays up long enough to read (still shown after 3.5 s)', Boolean(note) && still && still.text === want, still);
        await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
        const drawn = await until(async () => { const c = (await divisionCell(page, phone))[g.id]; return c && c.text ? c : null; }, 4000);
        ok('  and the order is drawn with its division as text now (no select offering other divisions or General)',
          drawn && drawn.options === null && drawn.text === 'Turf Management' && drawn.note === FIXED_NOTE('turf'), drawn || (await divisionCell(page, phone))[g.id]);
      }
      if (u === 'z30b.t3p3') {
        // A division's own level 3 still moves its order to another division.
        const id = orders.turf.id;
        await divSelect(page, phone, id).selectOption('paving');
        const landed = await until(async () => (await storedIn('paving', id)) && !(await orderOnPage(page, id)).unsaved, 8000);
        ok(`(control) ${label}: Paving chosen on the Turf order moves it (stored in Paving, not Turf)`, landed && !(await storedIn('turf', id)), st.posts.slice(-2));
      }
      ok(`(control) ${label}: no script errors`, st.errors.length === 0, st.errors);
      await ctx.close();
      await clearOrders();
    }
  }
}

// ── 9. Pages open since before the move-out rule, today's server ───────────
// a) The page at 76923dba (the move-to-General rule, not this one; live on
//    main since PR 687 merged) still offers Paving on a Turf order to central
//    purchasing. Its saves are
//    marked for a put-back, so the server refuses the move with the reason
//    and the order as stored in Turf (403), and that page puts the order back
//    there at once and saves what else it owed (a title typed just before) —
//    surviving its own re-read of the lists. No reload.
// b) The page from before the move-to-General rule (0a984e9b, still in tabs
//    opened before PR 687 merged) sends no mark: it is answered as for an
//    order living in Turf ("moved", the one answer it puts an order back on),
//    nothing is stored, and what it sent is kept in the reject log.
async function olderPagesOut(browser) {
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    if (!B1_PAGE) { console.log(`\n9a. (skipped: ${B1_SHA.slice(0, 8)} is not in this clone)`); }
    else {
      console.log(`\n9a. The Purchase Orders page live since the move-to-General rule (${B1_SHA.slice(0, 8)}; it still offers Paving on a Turf order), today's server, Purchasing L3 — ${where}`);
      const orders = await seedOrders();
      const { ctx, page, st } = await openPage(browser, 'z30b.buy3', opts, { old: B1_PAGE, expectOrders: DIVS.length });
      await page.evaluate(() => { window.__notReloaded = true; });
      if (phone) await openAllCards(page);
      const turf = orders.turf;
      const opt = (await divisionOptions(page, phone))[turf.id];
      ok('(control) that page offers Paving on the Turf order', Array.isArray(opt) && opt.includes('paving'), opt);
      const host = phone ? `#po-cards .po-card[data-po-row="${turf.id}"]` : `#po-body tr.po-head[data-po-row="${turf.id}"]`;
      const typed = 'Fill sand, typed on that page before the move';
      await watchIndicator(page);
      const box = phone ? page.locator(`${host} .field`, { hasText: 'Description' }).locator('input') : page.locator(`${host} input[placeholder="Material / description"]`);
      await box.first().fill(typed);
      if (Array.isArray(opt) && opt.includes('paving')) await divSelect(page, phone, turf.id).selectOption('paving');
      await until(async () => st.posts.some(x => x.id === turf.id && x.from === 'turf'), 8000);
      const post = st.posts.find(x => x.id === turf.id && x.from === 'turf');
      ok('its move (POST from Turf into Paving, marked for a put-back) is refused (403) with the reason and the order as stored in Turf',
        post && post.marked && post.status === 403 && post.answer && post.answer.moveRefused && post.answer.moveRefused.division === 'turf'
          && post.answer.moveRefused.purchaseOrder && post.answer.moveRefused.purchaseOrder.po_number === turf.po_number
          && post.answer.detail === 'Moving a Turf Management order to Paving takes level 3 or admin in Turf Management. Your Purchasing level can change the order but not move it out of Turf Management.', post);
      const t = await until(() => page.evaluate(() => {
        const el = document.getElementById('toast');
        return el && el.classList.contains('show') && /Could not move/.test(el.textContent) ? { text: el.textContent, err: el.classList.contains('err') } : null;
      }), 6000);
      // That page's words before the reason are its own ("… to General: "),
      // built before this rule; the reason after them names Paving.
      ok('that page says why in a red toast: the order by its stored number, and the reason (level 3 or admin in Turf Management)',
        t && t.err && t.text.startsWith(`Could not move ${turf.po_number} to `)
          && t.text.includes('Moving a Turf Management order to Paving takes level 3 or admin in Turf Management.'), t);
      // The PR text quotes this toast for tabs open from before: that page's
      // own "to General: " and then the server's reason, whole.
      ok('  (as the PR text says) its words: "Could not move <number> to General: " and then the whole reason',
        t && t.text.trim() === `Could not move ${turf.po_number} to General: Moving a Turf Management order to Paving takes level 3 or admin in Turf Management. Your Purchasing level can change the order but not move it out of Turf Management.`, t);
      const shown = await page.evaluate(() => window.__indicator.slice());
      ok('  and its save indicator reads "Not moved"', shown.includes('Not moved'), shown);
      const back = await until(async () => { const o = await orderOnPage(page, turf.id); return o && o.division === 'turf' && o.num === turf.po_number ? o : null; }, 6000);
      ok('the order is back in Turf on that page at once, with its stored number, one copy', back && back.copies === 1 && back.savedAt === 'turf', back || await orderOnPage(page, turf.id));
      ok('  drawn as a Turf order on screen, with its stored number', await drawnInTurf(page, phone, turf.id, turf.po_number));
      const saved = await until(async () => { const o = await storedOrder('turf', turf.id); return o && o.title === typed ? o : null; }, 8000);
      ok('the title typed before the move is kept and saved to Turf; nothing stored in Paving', saved && saved.po_number === turf.po_number && !(await storedIn('paving', turf.id)),
        saved || await storedOrder('turf', turf.id));
      await until(async () => !(await orderOnPage(page, turf.id)).unsaved, 6000);
      await page.evaluate(() => (typeof _pollNow === 'function' ? _pollNow() : null)).catch(() => {});
      await sleep(900);
      const moves = st.posts.filter(x => x.id === turf.id && x.from);
      const now = await orderOnPage(page, turf.id);
      ok('  still in Turf after that page reads the lists again: nothing owed, one move sent, no reload',
        now && !now.unsaved && now.division === 'turf' && now.num === turf.po_number && moves.length === 1 && await drawnInTurf(page, phone, turf.id, turf.po_number)
          && await page.evaluate(() => window.__notReloaded === true),
        { now, moves: moves.map(x => [x.division, x.from, x.status]) });
      ok('(control) no script errors', st.errors.length === 0, st.errors);
      await ctx.close();
      await clearOrders();
    }
    if (!MAIN_PAGE) { console.log(`\n9b. (skipped: ${MAIN_SHA.slice(0, 8)} is not in this clone)`); continue; }
    console.log(`\n9b. The Purchase Orders page from before the move-to-General rule (${MAIN_SHA.slice(0, 8)}), today's server, Purchasing L3, Paving chosen on a Turf order — ${where}`);
    const orders = await seedOrders();
    const { ctx, page, st } = await openPage(browser, 'z30b.buy3', opts, { old: MAIN_PAGE, expectOrders: DIVS.length });
    await page.evaluate(() => { window.__notReloaded = true; });
    if (phone) await openAllCards(page);
    const turf = orders.turf;
    const opt = (await divisionOptions(page, phone))[turf.id];
    ok('(control) that page offers Paving on the Turf order', Array.isArray(opt) && opt.includes('paving'), opt);
    const host = phone ? `#po-cards .po-card[data-po-row="${turf.id}"]` : `#po-body tr.po-head[data-po-row="${turf.id}"]`;
    const typed = 'Bank run gravel, typed on the older page before the move';
    const box = phone ? page.locator(`${host} .field`, { hasText: 'Description' }).locator('input') : page.locator(`${host} input[placeholder="Material / description"]`);
    await box.first().fill(typed);
    if (Array.isArray(opt) && opt.includes('paving')) await divSelect(page, phone, turf.id).selectOption('paving');
    await until(async () => st.posts.some(x => x.id === turf.id && x.from === 'turf'), 8000);
    const post = st.posts.find(x => x.id === turf.id && x.from === 'turf');
    ok('its move (not marked) is refused: nothing stored in Paving, answered as living in Turf (moved, refused, with the reason)',
      post && !post.marked && post.status === 200 && post.answer && post.answer.moved === true && post.answer.refused === true && post.answer.division === 'turf'
        && /takes level 3 or admin in Turf Management/.test(post.answer.detail || '') && !(await storedIn('paving', turf.id)), post);
    const back = await until(async () => { const o = await orderOnPage(page, turf.id); return o && o.division === 'turf' && o.num === turf.po_number ? o : null; }, 8000);
    ok('the page puts the order back: in Turf, with its stored number, one copy, nothing owed', back && back.copies === 1 && !back.unsaved && back.savedAt === 'turf', back || await orderOnPage(page, turf.id));
    ok('  drawn as a Turf order on screen, with its stored number', await drawnInTurf(page, phone, turf.id, turf.po_number));
    const t = await toastNow(page);
    ok('  a red toast says where it is ("… was moved to Turf Management.")', t && t.err && t.text.includes('was moved to Turf Management'), t);
    const rj = await q('SELECT scope, division, answer, username, payload FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = $2', [CO, turf.id]);
    ok('  the title typed before the move is kept in the reject log: one "moved" row, under Paving, for the Turf change log, by the login, with the title',
      rj.length === 1 && rj[0].answer === 'moved' && rj[0].scope === 'paving' && rj[0].division === 'turf' && rj[0].username === 'z30b.buy3'
        && rj[0].payload && rj[0].payload.title === typed, rj);
    const stTurf = await storedOrder('turf', turf.id);
    ok('  stored as it was: in Turf, same number and title', stTurf && stTurf.po_number === turf.po_number && stTurf.title === turf.title, stTurf);
    await page.evaluate(() => (typeof _pollNow === 'function' ? _pollNow() : null)).catch(() => {});
    await sleep(800);
    const after = await orderOnPage(page, turf.id);
    ok('  still in Turf after the page reads the lists again, no second move sent, and no reload', after && after.division === 'turf'
      && st.posts.filter(x => x.id === turf.id && x.from === 'turf').length === 1 && await page.evaluate(() => window.__notReloaded === true),
      { after, posts: st.posts.filter(x => x.id === turf.id).map(x => [x.division, x.from, x.status]) });
    ok('(control) no script errors', st.errors.length === 0, st.errors);
    await ctx.close();
    await clearOrders();
  }
}

// ── 10. This page with the Turf role taken away since sign-in ──────────────
// Signed in as Turf level 2 + Purchasing level 3 (so the page offers Paving
// on a Turf order), its Turf role taken away since: it now reaches Turf only
// through Purchasing, so the server refuses the move (403, with the reason
// and the order as stored), and the page puts the order back in Turf at once,
// says why in a red toast, reads "Not moved", and keeps a title typed just
// before the move — saved to Turf. No retry loop.
async function staleOut(browser) {
  for (const [where, opts, phone] of [['desk 1280', DESK, false], ['phone 390×844', PHONE, true]]) {
    console.log(`\n10. This page, signed in as Turf L2 + Purchasing L3, its Turf role taken away since — ${where}`);
    const orders = await seedOrders();
    const { ctx, page, st } = await openPage(browser, 'z30b.stale2', opts, { expectOrders: DIVS.length });
    await page.evaluate(() => { window.__notReloaded = true; });
    if (phone) await openAllCards(page);
    const turf = orders.turf;
    const opt = (await divisionOptions(page, phone))[turf.id];
    ok('(control) the page offers Paving on the Turf order (it still holds Turf L2)', Array.isArray(opt) && opt.includes('paving'), opt);
    const host = phone ? `#po-cards .po-card[data-po-row="${turf.id}"]` : `#po-body tr.po-head[data-po-row="${turf.id}"]`;
    const title = 'Stone dust, typed before the move';
    await watchIndicator(page);
    const box = phone ? page.locator(`${host} .field`, { hasText: 'Description' }).locator('input') : page.locator(`${host} input[placeholder="Material / description"]`);
    await box.first().fill(title);
    if (Array.isArray(opt) && opt.includes('paving')) await divSelect(page, phone, turf.id).selectOption('paving');
    await until(async () => st.posts.some(x => x.id === turf.id && x.from === 'turf'), 8000);
    const post = st.posts.find(x => x.id === turf.id && x.from === 'turf');
    const REASON = 'Moving a Turf Management order to Paving takes level 3 or admin in Turf Management. Your Purchasing level can change the order but not move it out of Turf Management.';
    ok('its move is marked for a put-back and refused (403) with the reason, where the move was for, and the order as stored in Turf',
      post && post.marked && post.status === 403 && post.answer && post.answer.moveRefused && post.answer.moveRefused.division === 'turf'
        && post.answer.moveRefused.to === 'paving' && post.answer.moveRefused.purchaseOrder && post.answer.moveRefused.purchaseOrder.po_number === turf.po_number
        && post.answer.detail === REASON, post);
    const t = await until(() => page.evaluate(() => {
      const el = document.getElementById('toast');
      return el && el.classList.contains('show') && /Could not move/.test(el.textContent) ? { text: el.textContent, err: el.classList.contains('err') } : null;
    }), 6000);
    ok('the page says why in a red toast, naming the order by its stored number and where the move was for',
      t && t.err && t.text === `Could not move ${turf.po_number} to Paving: ${REASON}`, t);
    const shown = await page.evaluate(() => window.__indicator.slice());
    ok('  and its save indicator reads "Not moved"', shown.includes('Not moved'), shown);
    const back = await until(async () => { const o = await orderOnPage(page, turf.id); return o && o.division === 'turf' && o.num === turf.po_number ? o : null; }, 6000);
    ok('the order is back in Turf on the page at once, with its stored number, one copy', back && back.copies === 1 && back.savedAt === 'turf', back || await orderOnPage(page, turf.id));
    ok('  drawn as a Turf order on screen, with its stored number', await drawnInTurf(page, phone, turf.id, turf.po_number));
    const saved = await until(async () => { const o = await storedOrder('turf', turf.id); return o && o.title === title ? o : null; }, 8000);
    ok('the title typed before the move is kept and saved to Turf; nothing stored in Paving', saved && saved.po_number === turf.po_number && !(await storedIn('paving', turf.id)),
      saved || await storedOrder('turf', turf.id));
    await until(async () => !(await orderOnPage(page, turf.id)).unsaved, 6000);
    await page.evaluate(() => (typeof _pollNow === 'function' ? _pollNow() : null)).catch(() => {});
    await sleep(900);
    const moves = st.posts.filter(x => x.id === turf.id && x.from);
    const now = await orderOnPage(page, turf.id);
    ok('  nothing owed afterwards, and no retry loop: one move sent, still in Turf after the page reads the lists again, no reload',
      now && !now.unsaved && now.division === 'turf' && moves.length === 1 && await page.evaluate(() => window.__notReloaded === true),
      { now, moves: moves.map(x => [x.division, x.from, x.status]) });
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
    await generalOffered(browser);
    await prPage(browser);
    await stalePage(browser);
    await movedIn(browser);
    await noOtherDivisions(browser);
    await olderPagesOut(browser);
    await staleOut(browser);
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
