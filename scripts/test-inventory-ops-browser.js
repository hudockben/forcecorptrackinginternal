#!/usr/bin/env node
'use strict';
/**
 * The Infill Inventory tab saves one entry at a time (PR 6 G7, build 11), in
 * a real browser: windows of the Turf page (tracker.html), each in its own
 * browser context, over the real data (the inventory list and its ops),
 * daily-row, trucking and purchase-order handlers, the real sign-in (levels
 * read from users at every request) and a real Postgres; Paving's page for
 * its sales login.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-inventory-ops-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      INV_OPS_ONLY=I3,I7 runs only those sections)
 *
 * The minute's timers (setInterval of a minute or more) are held: a "tick"
 * runs the page's _pollAll as its timer would (the inventory's read among
 * them). Typing is the keyboard's, picks are the selects' own, + New Entry,
 * the copy button and the ✕ are clicked. Every request is counted at the
 * route.
 *
 * Spec section 3, G7's T list (R: a regression, failing on the build 10 page,
 * 337f039e, and passing on build 11):
 *   I1  R  typing "12" in an entry's bags, at level 3 and at admin: nothing
 *           while typing, one `set` after the pause (bags and poundage), no
 *           daily-row write, no whole list; stored on the entry and its row
 *   I2  R  two windows (level 3 and admin) change two entries at once: both
 *           stored, each shown in the other at its next minute; one entry,
 *           two fields: both kept; the same field: the later save wins
 *   I3  R  a job picked: one set of the job alone; the server's new row on
 *           Job B in Daily Tracking (drawn there), the old one off Job A, no
 *           reload and no row write of the page's own
 *   I4  R  + New Entry, the copy button and the ✕: one add, ONE add, one
 *           remove; the server's numbers shown; no whole list, no row write
 *   I5  R  each cell: every box typed and every pick sends one set of that
 *           field (with what a pick fills in), stored on the entry
 *   I6  R  the minute's read and a records message (BroadcastChannel
 *           'fct-records', kind 'inventory') while an op is out keep the
 *           typed value; the leave prompt asks while it is out, not after
 *   I7  R  the page left (pagehide) with a field typed behind an op that is
 *           out: sent as keepalive; both stored
 *   I8  R  an entry deleted in another window, changed here: the endpoint's
 *           Gone in a plain line; a whole save carrying one (the PUT's
 *           deleted: [ids], P-BR-P-7) the same, as before
 *   I9  R  the login lowered to level 2 since the page loaded: the change
 *           refused in the server's words, the box back to what was saved
 *  I10  R  the POST answered 404 "Not a list" (an older server): the edit
 *           saved by today's whole list and the row's PUT; a job change by
 *           today's DELETE and POST; no op after the first
 *  I11     (guard) an entry whose row names a PO #: the order's delivery, as
 *           the page holds it after its next minute, follows the job pick,
 *           a bags change, a job change and the ✕ — one at most, never two
 *  I12     (guard) below level 3 — level 1, level 2 and Turf sales on
 *           tracker.html, Paving sales on paving.html: no Infill Inventory
 *           tab, no read of the inventory, no op, after a minute and a
 *           records message
 * The block's identity is scripts/test-inventory-ops-identity.js; the lost
 * answer, the owed Daily Tracking save, the 405 and the requests compared
 * with today's are scripts/test-inventory-ops-page.js.
 *
 * Invented, round data only: company TSTINVB, jobs "Test Job A"/"Test Job B",
 * "Test Driver One", "Test Supplier", inventory INV-0007 and INV-0008, order
 * PO-0001.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'inventory-ops-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = () => (strings, ...values) => {
  if (typeof strings === 'string') return pool.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return pool.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: makeSql };
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const poSync = require(path.join(ROOT, 'api/lib/po-sync.js'));
const H = {
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  po:       require(path.join(ROOT, 'api/purchase-orders.js')),
};
const SQL = makeSql();
const ONLY = (process.env.INV_OPS_ONLY || '').split(',').map(x => x.trim()).filter(Boolean);

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(60); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const CO = 'TSTINVB';
const D = 'turf';
const INV_KEY = 'fct_inventory';
const GONE_SET = n => `Inventory entry ${n} was deleted on another screen, so your change to it was not kept.`;
const GONE_LIST = n => `Inventory entry ${n} was deleted on another screen, so any change to it here was not kept.`;
const LEVEL_WORDS = 'Inventory is level 3 and admin only, so this was not saved.';

// ── Who signs in ─────────────────────────────────────────────────────────
// [username, users.role, the division's level, the division]
const PEOPLE = {
  l1:     ['invb.l1',     'level1', 'level1', 'turf'],
  l2:     ['invb.l2',     'level2', 'level2', 'turf'],
  l3:     ['invb.l3',     'level3', 'level3', 'turf'],
  l3b:    ['invb.l3b',    'level3', 'level3', 'turf'],
  admin:  ['invb.admin',  'admin',  'admin',  'turf'],
  sales:  ['invb.sales',  'level1', 'sales',  'turf'],
  psales: ['invb.psales', 'level1', 'sales',  'paving'],
};
const USERS = {};
const setLevel = (who, level) => q('UPDATE users SET division_roles = $1::jsonb WHERE company_code = $2 AND username = $3',
  [JSON.stringify({ [PEOPLE[who][3]]: level }), CO, PEOPLE[who][0]]);

async function wipe() {
  for (const t of ['daily_tracking', 'trucking_entries', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts', 'inventory_items',
    'po_deliveries', 'purchase_orders']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')`,
  [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => ((await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]))[0] || {}).value;
const stored = async id => ((await getKey(INV_KEY)) || []).find(e => e && e.id === id) || null;
const rowById = async id => (await q(`SELECT row_id, project_id, employee, job_class, rate::float8 AS rate, labor_hours::float8 AS hours,
  equipment, material, supplier, po_num, units_purchased::float8 AS units, unit_cost::float8 AS uc, quantity::float8 AS quantity
  FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0] || null;

const LISTS = {
  employees: [{ name: 'Test Driver One', job_class: 'Trucking', non_prevailing_rate: 30, prevailing_rate: 45 }],
  equipment: [{ name: 'Tri-Axle 12', unit_cost: 95 }],
  suppliers: [{ name: 'Test Supplier' }],
  job_classes: ['Trucking', 'Laborer'],
  infill_types: ['SBR', 'EPDM'],
  _crm_lists_seeded: true,
};
const INV = (id, n, extra) => Object.assign({ id, inv_number: 'INV-000' + n, project_id: '', inv_row_id: null, date: '2026-12-10',
  employee: 'Test Driver One', job_class: 'Trucking', rate: '20', hours: '8', rubber_type: 'SBR', bags_produced: '4', total_poundage: '8000',
  equipment: 'Turf Machine', equip_unit_cost: '', equip_hours: '', material: '', supplier: '', po_num: '', units_purchased: '', unit_cost: '10' }, extra);
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', '{turf,paving}')`, [CO]);
  for (const [k, [username, role, level, div]] of Object.entries(PEOPLE)) {
    const roles = { [div]: level };
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4) RETURNING id`,
      [username, CO, role, JSON.stringify(roles)]))[0].id;
    const claims = { userId: id, username, name: 'Test ' + k.toUpperCase(), companyCode: CO, role, divisionRoles: roles };
    USERS[k] = { userId: id, div, token: jwt.sign(claims, process.env.JWT_SECRET),
      page: Object.assign({ id, allowedDivisions: [div], isPlatformAdmin: false }, claims) };
  }
}
async function seed() {
  for (const t of ['daily_tracking', 'trucking_entries', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts', 'inventory_items',
    'po_deliveries', 'purchase_orders']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const pre of ['fct_', 'fct_paving_']) {
    for (const [id, name, num] of [['job-a', 'Test Job A', '9001'], ['job-b', 'Test Job B', '9002']]) {
      await putKey(pre + 'project_' + id, { id, 'project-name': name, name, 'job-number': num, status: 'In Progress', bidItems: [] });
    }
    await putKey(pre + 'projects_index', { ids: ['job-a', 'job-b'], _ts: 1000 });
    await putKey(pre + 'lists', LISTS);
  }
  await putKey(INV_KEY, [INV('n1', 7, { project_id: 'job-a', inv_row_id: 'ik1' }), INV('n2', 8, {})]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, rate, labor_hours, equipment,
             equip_unit_cost, equip_hours, material, units_purchased, unit_cost, material_cost, quantity, created_at, updated_at)
           VALUES ('ik1', 'job-a', $1, $2, '2026-12-10', 'Test Driver One', 'Trucking', 20, 8, 'Turf Machine', 0, 0, 'SBR Rubber Infill',
                   4, 10, 0, 4, NOW() - interval '1 hour', NOW() - interval '1 hour')`, [CO, D]);
}

// Another person's writes, straight to the handlers.
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
let ridN = 0;
async function callAs(who, handler, method, query, body) {
  const res = fakeRes();
  await handler({ method, query, body: body || {}, headers: { authorization: 'Bearer ' + USERS[who].token, 'x-fct-page-rev': '11',
    referer: 'https://app.example.test/tracker.html' } }, res);
  return res;
}
const other = {
  set: (id, fields) => callAs('l3b', H.data, 'POST', { key: INV_KEY }, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'set', id, fields }),
  remove: id => callAs('l3b', H.data, 'POST', { key: INV_KEY }, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'remove', id }),
};

// ── The windows ──────────────────────────────────────────────────────────
function runHandler(handler, req, query) {
  let body = {};
  try { body = req.postData() ? JSON.parse(req.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: req.method(), query, headers: req.headers(), body };
    const vres = { statusCode: 200, setHeader() {},
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
}
let browser = null;
// rules: { m, re, mode: 'hold' (before the server) | 'fake' (status, body) | 'abort' }
async function openWindow(who, { file = 'tracker.html', inventory = true } = {}) {
  const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  const ctl = { reqs: [], resps: [], rules: [], out: 0 };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  const u = USERS[who];
  await page.addInitScript(({ t, user, div }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', div);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    window.__slow = [];
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? (window.__slow.push({ fn, ms }), 0) : every(fn, ms, ...rest));
    // What the page sends as keepalive (a page being left), as it sends it.
    window.__ka = [];
    const f0 = window.fetch;
    window.fetch = function (url, init) {
      if (init && init.keepalive) window.__ka.push({ url: String(url), body: init.body ? String(init.body) : '' });
      return f0.apply(this, arguments);
    };
  }, { t: u.token, user: u.page, div: u.div });
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname, m = req.method();
    const full = p + url.search;
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const rec = { m, url: full, body };
    ctl.reqs.push(rec);
    ctl.out++;
    const done = () => { ctl.out--; };
    const rule = ctl.rules.find(x => x.n > 0 && x.m === m && x.re.test(full));
    if (rule) rule.n--;
    if (rule && rule.mode === 'hold') { rule.arrived(); await rule.wait; }
    if (rule && rule.mode === 'fake') {
      rule.arrived();
      ctl.resps.push({ m, url: full, status: rule.status, body: rule.body });
      await route.fulfill({ status: rule.status, contentType: 'application/json', body: JSON.stringify(rule.body) }).catch(() => {});
      return done();
    }
    if (rule && rule.mode === 'abort') { rule.arrived(); ctl.resps.push({ m, url: full, status: 0 }); await route.abort('failed').catch(() => {}); return done(); }
    const q2 = Object.fromEntries(url.searchParams);
    let handler = null, query = q2;
    if (p.startsWith('/api/data/')) { handler = H.data; query = { ...q2, key: decodeURIComponent(p.slice('/api/data/'.length)) }; }
    else if (p === '/api/daily-rows') handler = H.rows;
    else if (p === '/api/trucking') handler = H.trucking;
    else if (p === '/api/purchase-orders') handler = H.po;
    if (!handler) {
      const b = p === '/api/deadlines' ? (m === 'GET' ? { deadlines: [] } : { ok: true }) : p === '/api/job-overtime' ? { jobs: {} }
        : p === '/api/projects' ? (m === 'GET' ? { projects: [] } : { ok: true }) : {};
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
      return done();
    }
    const out = await runHandler(handler, req, query);
    ctl.resps.push({ m, url: full, status: out.status, body: out.body });
    await route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
    done();
  });
  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 40000 });
  await page.waitForFunction(() => typeof projectsList === 'undefined' || typeof _drHistoryIn !== 'function' || projectsList.every(p => _drHistoryIn(p)),
    null, { timeout: 40000 });
  const win = { who, ctx, page, errors, ctl };
  await settle(win, 400);
  if (inventory) {
    await page.waitForFunction(() => typeof _inventoryLoaded !== 'undefined' && _inventoryLoaded, null, { timeout: 20000 });
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="inventory"]').click());
    await page.waitForFunction(() => document.querySelectorAll('#inventory-root [data-inv-field="hours"]').length > 0, null, { timeout: 15000 });
    await settle(win, 300);
  }
  await page.evaluate(() => { window.__mark = 'not reloaded'; if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  return win;
}
function rule(win, m, re, mode, extra = {}) {
  const r = Object.assign({ m, re, n: 1, mode }, extra);
  r.wait = new Promise(res => { r.go = res; });
  r.came = new Promise(res => { r.arrived = res; });
  win.ctl.rules.push(r);
  return r;
}
// A held request's arrival, as a check: false after 6 s (a page that never sends it).
async function came(r, what) {
  const yes = await Promise.race([r.came.then(() => true), sleep(6000).then(() => false)]);
  ok(what, yes);
  return yes;
}
async function settle(win, extra = 150, ms = 15000) {
  await until(async () => win.ctl.out === 0 && await win.page.evaluate(() => (typeof _invOpsOwed !== 'function' || !_invOpsOwed())
    && !Object.keys(typeof _drSavePending !== 'undefined' ? _drSavePending || {} : {}).length
    && !Object.keys(typeof _drRowWrites !== 'undefined' ? _drRowWrites : {}).length).catch(() => false), ms);
  await sleep(extra);
}
// The minute's poll, as its timer runs it.
const tick = win => win.page.evaluate(async () => {
  const t = (window.__slow || []).filter(x => x.fn && x.fn.name === '_pollAll');
  for (const x of t) await x.fn();
  return t.length;
});
const OPS = `/api/data/${INV_KEY}`;
const posts = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m === 'POST' && r.url.startsWith(OPS));
const listPuts = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m === 'PUT' && r.url.startsWith(OPS));
const rowWrites = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m !== 'GET' && r.url.startsWith('/api/daily-rows'));
const writes = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url);
// Any request that names the inventory (its key in the path, or among a batch read's keys).
const invRequests = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => /inventory/.test(r.url) || /inventory/.test(JSON.stringify(r.body || '')));
const fieldsOf = r => JSON.stringify(r && r.body && r.body.fields);
const sel = (id, field) => `#inventory-root [data-inv-id="${id}"][data-inv-field="${field}"]`;
const boxValue = (win, id, field) => win.page.evaluate(s => { const el = document.querySelector(s); return el ? el.value : null; }, sel(id, field));
// A person clicks a box and types, a key at a time; the cursor stays there.
async function type(win, id, field, text) {
  const b = win.page.locator(sel(id, field));
  await b.click();
  if (await b.getAttribute('type') === 'date') { await b.fill(String(text)); return; }
  await b.fill('');
  await b.type(String(text), { delay: 60 });
}
const leave = win => win.page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
const pick = (win, id, field, value) => win.page.selectOption(sel(id, field), String(value));
const local = (win, id) => win.page.evaluate(i => JSON.parse(JSON.stringify((inventoryEntries || []).find(e => e && e.id === i) || null)), id);
const notices = win => win.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(el => ((el.querySelector('.job-notice-msg') || el).textContent || '').trim()));
const leavePrompt = win => win.page.evaluate(() => { const ev = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; });
const onJob = (win, rid, job) => win.page.evaluate(([j, r]) => Boolean(((getProj(j) || {}).dailyRows || []).find(x => String(x.id) === String(r))), [job, String(rid)]);
const rowsOf = (win, job) => win.page.evaluate(j => ((getProj(j) || {}).dailyRows || []).map(x => String(x.id)), job);
const say = (win, kind) => win.page.evaluate(k => new BroadcastChannel('fct-records').postMessage({ kind: k, division: 'turf', ids: [] }), kind);
const pageLines = (win, oid) => win.page.evaluate(o => {
  const po = (typeof purchaseOrders !== 'undefined' ? purchaseOrders : []).find(x => x && x.id === o);
  return po ? (po.lines || []).map(l => ({ row: l.po_row_id == null ? null : String(l.po_row_id), qty: Number(l.qty) })) : null;
}, oid);
const serverLines = async oid => { const { list } = await poSync.readPOBlob(SQL, `${CO}:fct_purchase_orders:${D}`);
  const po = list.find(p => p && p.id === oid); return po ? (po.lines || []).map(l => ({ row: l.po_row_id == null ? null : String(l.po_row_id), qty: Number(l.qty) })) : null; };
async function section(title, fn) {
  if (ONLY.length && !ONLY.includes(title.split(' ')[0])) return;
  console.log(`\n── ${title}`);
  const wins = [];
  try { await seed(); await fn(wins); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err).toString().slice(0, 1500)); }
  for (const w of wins) await w.ctx.close().catch(() => {});
}
const open = async (wins, who, opts) => { const w = await openWindow(who, opts); wins.push(w); return w; };

async function run() {
  await setUp();

  for (const who of ['l3', 'admin']) {
    await section(`I1 R (${who}): typing "12" in an entry's bags: one set after the pause, no daily-row write, no whole list`, async wins => {
      const A = await open(wins, who);
      const n = A.ctl.reqs.length;
      await type(A, 'n1', 'bags_produced', '12');
      await sleep(250);
      ok('nothing is sent while typing', writes(A, n).length === 0, writes(A, n));
      await sleep(1000); await settle(A);
      const ps = posts(A, n);
      ok('one op after the pause: a set of the bags and the poundage worked out from them, with a request id', ps.length === 1 && ps[0].body.op === 'set'
        && ps[0].body.id === 'n1' && fieldsOf(ps[0]) === '{"bags_produced":"12","total_poundage":"24000"}' && /^tab\./.test(ps[0].body.rid || ''), ps.map(r => r.body));
      ok('  no daily-row write, no whole list (counted at the route)', rowWrites(A, n).length === 0 && listPuts(A, n).length === 0 && writes(A, n).length === 1,
        writes(A, n));
      const e = await stored('n1'), r = await rowById('ik1');
      ok('  stored: bags 12, poundage 24000; its row\'s units and quantity 12', e.bags_produced === '12' && e.total_poundage === '24000'
        && r.units === 12 && r.quantity === 12, [e, r]);
      const pr = await A.page.evaluate(() => { const x = ((getProj('job-a') || {}).dailyRows || []).find(y => String(y.id) === 'ik1'); return x ? x.quantity : null; });
      ok('  the window\'s Daily Tracking row shows 12', parseFloat(pr) === 12, pr);
      ok('  the box keeps what was typed; the poundage cell shows 24,000', await boxValue(A, 'n1', 'bags_produced') === '12'
        && /24,000/.test(await A.page.evaluate(() => (document.getElementById('inv-lbs-n1') || {}).textContent || '')));
      ok('no page error', A.errors.length === 0, A.errors);
    });
  }

  await section('I2 R: two windows (level 3 and admin): two entries at once, both stored, each shown in the other; one entry, two fields', async wins => {
    const A = await open(wins, 'l3'), B = await open(wins, 'admin');
    await type(A, 'n1', 'hours', '6');
    await type(B, 'n2', 'material', 'Bags from B');
    await leave(A); await leave(B);
    await sleep(300); await settle(A); await settle(B);
    const n1 = await stored('n1'), n2 = await stored('n2');
    ok('both stored: INV-0007\'s hours from A, INV-0008\'s material from B', n1.hours === '6' && n2.material === 'Bags from B', [n1, n2]);
    await tick(A); await tick(B); await settle(A); await settle(B);
    ok('  each window shows the other\'s change at its next minute', await boxValue(A, 'n2', 'material') === 'Bags from B' && await boxValue(B, 'n1', 'hours') === '6',
      [await boxValue(A, 'n2', 'material'), await boxValue(B, 'n1', 'hours')]);
    await type(A, 'n2', 'rate', '33');
    await type(B, 'n2', 'hours', '3');
    await leave(A); await leave(B);
    await sleep(300); await settle(A); await settle(B);
    const t2 = await stored('n2');
    ok('one entry, two fields from two windows: both kept', t2.rate === '33' && t2.hours === '3' && t2.material === 'Bags from B', t2);
    await type(A, 'n1', 'equip_hours', '4'); await leave(A); await sleep(300); await settle(A);
    await type(B, 'n1', 'equip_hours', '5'); await leave(B); await sleep(300); await settle(B);
    ok('the same field: the later save wins', (await stored('n1')).equip_hours === '5' && (await stored('n1')).hours === '6', await stored('n1'));
    await tick(A); await settle(A);
    ok('  and the first window shows it at its next minute', await boxValue(A, 'n1', 'equip_hours') === '5', await boxValue(A, 'n1', 'equip_hours'));
    ok('no page error', !A.errors.length && !B.errors.length, A.errors.concat(B.errors));
  });

  await section('I3 R: a job picked: the job alone; the server\'s new row on Job B in Daily Tracking, the old one off Job A, no reload', async wins => {
    const A = await open(wins, 'l3');
    ok('(the window holds INV-0007\'s row on Job A)', await onJob(A, 'ik1', 'job-a'), await rowsOf(A, 'job-a'));
    const n = A.ctl.reqs.length;
    await pick(A, 'n1', 'project_id', 'job-b');
    await sleep(300); await settle(A);
    const ps = posts(A, n);
    ok('one set of the job alone', ps.length === 1 && fieldsOf(ps[0]) === '{"project_id":"job-b"}', ps.map(r => r.body));
    ok('  no daily-row write from the page, no whole list', rowWrites(A, n).length === 0 && listPuts(A, n).length === 0, writes(A, n));
    const s = await stored('n1');
    ok('  stored on Job B with a new row made by the server; the old row gone', s.project_id === 'job-b' && /^inv-/.test(String(s.inv_row_id || ''))
      && !(await rowById('ik1')) && (await rowById(s.inv_row_id) || {}).project_id === 'job-b', [s, await rowById('ik1')]);
    const l = await local(A, 'n1');
    ok('  the window\'s entry: Job B and the server\'s row id', l.project_id === 'job-b' && String(l.inv_row_id) === String(s.inv_row_id), l);
    ok('  Daily Tracking: the old row off Job A, the new row on Job B', !(await onJob(A, 'ik1', 'job-a')) && await onJob(A, s.inv_row_id, 'job-b'),
      { a: await rowsOf(A, 'job-a'), b: await rowsOf(A, 'job-b') });
    ok('  without a reload', await A.page.evaluate(() => window.__mark) === 'not reloaded');
    await A.page.evaluate(() => openDailyView('job-b'));
    await sleep(500);
    const drawn = await A.page.evaluate(id => {
      const rows = (getProj('job-b') || {}).dailyRows || [];
      return [...document.querySelectorAll('[data-tab="daily"][data-proj="job-b"][data-f="date"]')].map(el => { const r = rows[Number(el.dataset.i)]; return r ? String(r.id) : null; });
    });
    ok('  drawn in Job B\'s Daily Tracking', drawn.includes(String(s.inv_row_id)), drawn);
    await tick(A); await settle(A);
    ok('  the next minute leaves it so', !(await onJob(A, 'ik1', 'job-a')) && await onJob(A, s.inv_row_id, 'job-b'));
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I4 R: + New Entry, the copy button and the ✕: one add, ONE add, one remove', async wins => {
    const A = await open(wins, 'admin');
    let n = A.ctl.reqs.length;
    await A.page.click('#inventory-root button.btn-green');
    await sleep(300); await settle(A);
    let ps = posts(A, n);
    const id = ps[0] && ps[0].body.id;
    ok('+ New Entry: one add, no whole list, no row write', ps.length === 1 && ps[0].body.op === 'add' && listPuts(A, n).length === 0 && rowWrites(A, n).length === 0,
      writes(A, n));
    ok('  stored with the server\'s number (INV-0009), which the window shows', (await stored(id) || {}).inv_number === 'INV-0009'
      && (await local(A, id) || {}).inv_number === 'INV-0009' && (await A.page.textContent('#inventory-root')).includes('INV-0009'), [await stored(id), await local(A, id)]);
    n = A.ctl.reqs.length;
    await A.page.click(`#inventory-root button.copy-row-btn[onclick="copyINV('n2')"]`);
    await sleep(300); await settle(A);
    ps = posts(A, n);
    ok('the copy: ONE add of the source\'s fields, no stamps; no whole list, no row write', ps.length === 1 && ps[0].body.op === 'add'
      && ps[0].body.entry.employee === 'Test Driver One' && ps[0].body.entry.bags_produced === '4'
      && !Object.keys(ps[0].body.entry).some(k => k.charAt(0) === '_') && listPuts(A, n).length === 0 && rowWrites(A, n).length === 0,
      [ps.map(r => r.body), writes(A, n)]);
    ok('  stored with the next number (INV-0010), which the window shows', ps[0] && (await stored(ps[0].body.id) || {}).inv_number === 'INV-0010'
      && (await A.page.textContent('#inventory-root')).includes('INV-0010'));
    n = A.ctl.reqs.length;
    await A.page.click('#inventory-root .del-btn[data-inv-id="n1"]');
    await A.page.waitForSelector('.del-confirm .dc-yes', { timeout: 3000 }).catch(() => {});
    if (await A.page.$('.del-confirm .dc-yes')) await A.page.click('.del-confirm .dc-yes');
    await sleep(300); await settle(A);
    ps = posts(A, n);
    ok('the ✕: one remove, no row write, no whole list', ps.length === 1 && ps[0].body.op === 'remove' && ps[0].body.id === 'n1'
      && rowWrites(A, n).length === 0 && listPuts(A, n).length === 0, writes(A, n));
    ok('  gone on the server with its row; off the window\'s list and Job A', !(await stored('n1')) && !(await rowById('ik1'))
      && !(await local(A, 'n1')) && !(await onJob(A, 'ik1', 'job-a')));
    await tick(A); await settle(A);
    ok('  the next minute brings neither back', !(await local(A, 'n1')) && !(await onJob(A, 'ik1', 'job-a')));
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I5 R: each cell: one set of that field (with what a pick fills in), stored', async wins => {
    // INV-0008 with no employee and another job class, so that the employee's pick and what it fills in are changes.
    const list = await getKey(INV_KEY);
    Object.assign(list[1], { employee: '', job_class: 'Laborer' });
    await putKey(INV_KEY, list);
    const A = await open(wins, 'l3');
    const CELLS = [
      ['date', '2026-12-12', 'box', { date: '2026-12-12' }],
      ['rate', '25', 'box', { rate: '25' }],
      ['hours', '6', 'box', { hours: '6' }],
      ['bags_produced', '5', 'box', { bags_produced: '5', total_poundage: '10000' }],
      ['equip_unit_cost', '15', 'box', { equip_unit_cost: '15' }],
      ['equip_hours', '3', 'box', { equip_hours: '3' }],
      ['material', 'Test Bags', 'box', { material: 'Test Bags' }],
      ['po_num', 'PO-0042', 'box', { po_num: 'PO-0042' }],
      ['units_purchased', '7', 'box', { units_purchased: '7' }],
      ['unit_cost', '12', 'box', { unit_cost: '12' }],
      ['employee', 'Test Driver One', 'pick', { employee: 'Test Driver One', job_class: 'Trucking', rate: '30' }],
      ['job_class', 'Laborer', 'pick', { job_class: 'Laborer' }],
      ['rubber_type', 'EPDM', 'pick', { rubber_type: 'EPDM' }],
      ['equipment', 'Tri-Axle 12', 'pick', { equipment: 'Tri-Axle 12', equip_unit_cost: '95' }],
      ['supplier', 'Test Supplier', 'pick', { supplier: 'Test Supplier' }],
    ];
    for (const [field, value, how, want] of CELLS) {
      const n = A.ctl.reqs.length;
      if (how === 'box') { await type(A, 'n2', field, value); await leave(A); }
      else await pick(A, 'n2', field, value);
      await sleep(250); await settle(A);
      const ps = posts(A, n);
      const s = await stored('n2');
      ok(`${field}: one set of ${JSON.stringify(want)}; no whole list; stored`, ps.length === 1 && fieldsOf(ps[0]) === JSON.stringify(want)
        && listPuts(A, n).length === 0 && Object.keys(want).every(k => s[k] === want[k]), [ps.map(r => r.body.fields), writes(A, n)]);
    }
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I6 R: the minute\'s read and a records message while an op is out keep the typed value; the leave prompt', async wins => {
    const A = await open(wins, 'l3');
    const r = rule(A, 'POST', /^\/api\/data\/fct_inventory/, 'hold');
    const hp = rule(A, 'PUT', /^\/api\/data\/fct_inventory/, 'hold');
    await type(A, 'n1', 'hours', '11'); await leave(A);
    await came({ came: Promise.race([r.came, hp.came]) }, '(the change sent, held before the server)');
    await other.set('n1', { material: 'Other side' });
    await tick(A);
    await sleep(300);
    ok('the minute\'s read while the change is out keeps the typed 11 (box and entry), taking the other change', await boxValue(A, 'n1', 'hours') === '11'
      && (await local(A, 'n1')).hours === '11' && (await local(A, 'n1')).material === 'Other side', [await boxValue(A, 'n1', 'hours'), await local(A, 'n1')]);
    await other.set('n2', { material: 'Said by a message' });
    const n = A.ctl.reqs.length;
    await say(A, 'inventory');
    await sleep(800);
    ok('a records message of the inventory kind reads the list at once', A.ctl.reqs.slice(n).some(x => x.m === 'GET' && x.url.startsWith(OPS)),
      A.ctl.reqs.slice(n).map(x => x.m + ' ' + x.url));
    ok('  keeping the typed 11, and showing the other change', await boxValue(A, 'n1', 'hours') === '11' && await boxValue(A, 'n2', 'material') === 'Said by a message',
      [await boxValue(A, 'n1', 'hours'), await boxValue(A, 'n2', 'material')]);
    ok('  the leave prompt asks while it is out', await leavePrompt(A) === true);
    r.go(); hp.go();
    await sleep(300); await settle(A);
    const s = await stored('n1');
    ok('once answered: stored beside the other person\'s change', s.hours === '11' && s.material === 'Other side', s);
    ok('  no prompt once answered', await leavePrompt(A) === false);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I7 R: the page left with a field typed behind an op that is out: sent as keepalive', async wins => {
    const A = await open(wins, 'l3');
    const r = rule(A, 'POST', /^\/api\/data\/fct_inventory/, 'hold');
    await type(A, 'n1', 'hours', '3'); await leave(A);
    await came(r, '(the hours sent as an op, held before the server)');
    await type(A, 'n1', 'material', 'Left typed');
    ok('the leave prompt asks', await leavePrompt(A) === true);
    await A.page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await sleep(500);
    const ka = await A.page.evaluate(() => window.__ka);
    ok('the material typed goes as the page is left, as keepalive', ka.some(k => k.url.includes('/data/fct_inventory') && /"material":"Left typed"/.test(k.body)), ka);
    r.go();
    await sleep(500); await settle(A);
    const s = await stored('n1');
    ok('  stored: the hours and the material', s.hours === '3' && s.material === 'Left typed', s);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I8 R: an entry deleted in another window: a change of it, and a whole save carrying it, each end in a plain line', async wins => {
    const A = await open(wins, 'l3');
    const rm = await other.remove('n2');
    ok('(INV-0008 deleted elsewhere)', rm.statusCode === 200, rm.body);
    await type(A, 'n2', 'hours', '2'); await leave(A);
    await sleep(1200); await settle(A);
    ok('a change of it: "' + GONE_SET('INV-0008') + '"', (await notices(A)).some(t => t.includes(GONE_SET('INV-0008'))), await notices(A));
    ok('  INV-0008 off the window\'s list and table; still deleted', !(await local(A, 'n2')) && !(await A.page.$(sel('n2', 'hours'))) && !(await stored('n2')));
    const rm1 = await other.remove('n1');
    ok('(INV-0007 deleted elsewhere)', rm1.statusCode === 200, rm1.body);
    await A.page.evaluate(() => { const e = inventoryEntries.find(x => x.id === 'n1'); e.bags_produced = '9'; saveInventoryEntries(); });
    await sleep(500); await settle(A);
    ok('a whole save carrying an edit of it (guard, P-BR-P-7): "' + GONE_LIST('INV-0007') + '"', (await notices(A)).some(t => t.includes(GONE_LIST('INV-0007'))),
      await notices(A));
    ok('  INV-0007 off the window\'s list', !(await local(A, 'n1')));
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I9 R: the login lowered to level 2 since the page loaded: refused in the server\'s words, the box back', async wins => {
    const A = await open(wins, 'l3');
    await setLevel('l3', 'level2');
    try {
      await type(A, 'n1', 'hours', '13'); await leave(A);
      await sleep(1200); await settle(A); await sleep(300);
      ok('(stored hours still 8)', (await stored('n1')).hours === '8', await stored('n1'));
      ok('the box and the entry back to 8', await boxValue(A, 'n1', 'hours') === '8' && (await local(A, 'n1')).hours === '8',
        [await boxValue(A, 'n1', 'hours'), await local(A, 'n1')]);
      const want = `Your change to inventory entry INV-0007 was not saved: ${LEVEL_WORDS} It is back to what was last saved.`;
      ok(`  the line: "${want}"`, (await notices(A)).some(t => t.includes(want)), await notices(A));
    } finally {
      await setLevel('l3', 'level3');
    }
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I10 R: the POST answered 404 "Not a list": today\'s whole list and row writes', async wins => {
    const A = await open(wins, 'l3');
    const f = rule(A, 'POST', /^\/api\/data\/fct_inventory/, 'fake', { n: 50, status: 404, body: { error: 'Not a list', detail: 'This key does not hold a list of entries.' } });
    let n = A.ctl.reqs.length;
    await type(A, 'n1', 'hours', '7'); await leave(A);
    await sleep(1500); await settle(A);
    ok('(the change sent as an op, answered 404)', posts(A, n).length === 1 && A.ctl.resps.some(x => x.m === 'POST' && x.status === 404), writes(A, n));
    ok('the edit saved by the whole list PUT and the row\'s PUT', listPuts(A, n).length >= 1 && rowWrites(A, n).some(x => x.m === 'PUT' && /id=ik1/.test(x.url)),
      writes(A, n));
    ok('  stored 7, the row 7', (await stored('n1')).hours === '7' && (await rowById('ik1')).hours === 7, [await stored('n1'), await rowById('ik1')]);
    n = A.ctl.reqs.length;
    await pick(A, 'n1', 'project_id', 'job-b');
    await sleep(800); await settle(A);
    const w = writes(A, n);
    ok('then a job change: today\'s DELETE of the old row, POST of the new one and the whole list, no op',
      !posts(A, n).length && w.some(x => /^DELETE \/api\/daily-rows/.test(x) && /id=ik1/.test(x)) && w.some(x => /^POST \/api\/daily-rows/.test(x))
      && w.some(x => x.startsWith('PUT ' + OPS)), w);
    const s = await stored('n1');
    ok('  stored on Job B with the page\'s new row; the old row gone', s.project_id === 'job-b' && Boolean(await rowById(s.inv_row_id)) && !(await rowById('ik1')), s);
    ok('  (no more ops after the first)', f.n === 49, f.n);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I11 (guard): an entry whose row names a PO #: the order\'s delivery follows, one at most', async wins => {
    const po = { id: 'po-1', po_number: 'PO-0001', project_id: 'job-a', cost_code: 'Materials', sub_code: 'Infill', title: 'Test Infill',
      supplier: 'Test Supplier', status: 'ordered', date_created: '2026-12-01', lines: [] };
    const made = await poSync.upsertPO(SQL, { companyCode: CO, division: D, po, username: PEOPLE.l3[0], userId: USERS.l3.userId, via: 'po-save' })
      .catch(err => ({ ok: false, err: String(err) }));
    ok('(the order PO-0001 on Job A)', made && made.ok, made);
    const list = await getKey(INV_KEY);
    Object.assign(list[1], { po_num: 'PO-0001', supplier: 'Test Supplier', units_purchased: '5' });
    await putKey(INV_KEY, list);
    const A = await open(wins, 'l3');
    const step = async (what, act, want) => {
      await act();
      await sleep(400); await settle(A);
      await tick(A); await settle(A);
      const e = await stored('n2');
      const sl = await serverLines('po-1'), pl = await pageLines(A, 'po-1');
      const shape = ls => JSON.stringify((ls || []).map(l => [l.row === (e && e.inv_row_id != null ? String(e.inv_row_id) : '~') ? 'row' : l.row, l.qty]));
      ok(`${what}: ${want.length ? `one delivery of ${want[0][1]}, on the entry's row` : 'no delivery'} — the order and the window's copy`,
        shape(sl) === JSON.stringify(want) && shape(pl) === JSON.stringify(want), { server: sl, page: pl, row: e && e.inv_row_id });
    };
    await step('given Job A (its row made)', () => pick(A, 'n2', 'project_id', 'job-a'), [['row', 4]]);
    await step('bags to 7', async () => { await type(A, 'n2', 'bags_produced', '7'); await leave(A); }, [['row', 7]]);
    await step('moved to Job B (not the order\'s job)', () => pick(A, 'n2', 'project_id', 'job-b'), []);
    await step('back on Job A', () => pick(A, 'n2', 'project_id', 'job-a'), [['row', 7]]);
    await step('the ✕', async () => {
      await A.page.click('#inventory-root .del-btn[data-inv-id="n2"]');
      await A.page.waitForSelector('.del-confirm .dc-yes', { timeout: 3000 }).catch(() => {});
      if (await A.page.$('.del-confirm .dc-yes')) await A.page.click('.del-confirm .dc-yes');
    }, []);
    ok('no 409 on any of the window\'s writes', !A.ctl.resps.some(x => x.status === 409), A.ctl.resps.filter(x => x.status >= 400).map(x => [x.m, x.url, x.status]));
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('I12 (guard): below level 3: no Infill Inventory tab, no read of the inventory, no op', async wins => {
    for (const who of ['l1', 'l2', 'sales']) {
      const W = await open(wins, who, { inventory: false });
      const shown = await W.page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="inventory"]'); return Boolean(b && b.offsetParent !== null); });
      ok(`${who} on tracker.html: the Infill Inventory tab is not shown`, !shown);
      await tick(W); await settle(W);
      await say(W, 'inventory'); await sleep(500); await settle(W);
      ok(`  nothing read or sent of the inventory (the load, the minute's read, a records message)`, invRequests(W).length === 0, invRequests(W).map(r => r.m + ' ' + r.url));
      ok(`  the page holds none`, await W.page.evaluate(() => (typeof inventoryEntries === 'undefined' ? [] : inventoryEntries).length) === 0);
      ok('  no page error', W.errors.length === 0, W.errors);
    }
    const P = await open(wins, 'psales', { file: 'paving.html', inventory: false });
    ok('Paving sales on paving.html: no Infill Inventory tab', !(await P.page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="inventory"]'); return Boolean(b && b.offsetParent !== null); })));
    await tick(P); await settle(P);
    ok('  nothing read or sent of an inventory', invRequests(P).length === 0, invRequests(P).map(r => r.m + ' ' + r.url));
    ok('  no page error', P.errors.length === 0, P.errors);
    ok('the inventory stored unchanged', ((await getKey(INV_KEY)) || []).length === 2 && (await stored('n1')).hours === '8');
  });
}

(async () => {
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await run();
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await browser.close().catch(() => {});
    await wipe().catch(() => {});
    await pool.end().catch(() => {});
    server.close();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
