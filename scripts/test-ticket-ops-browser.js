#!/usr/bin/env node
'use strict';
/**
 * The Trucking tab saves one ticket at a time (PR 6 G5, build 10), in a real
 * browser: two windows of each job page, each in its own browser context,
 * over the real trucking, daily-row, data and bid-item handlers, the real
 * sign-in (levels read from users at every request) and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-ticket-ops-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      TICKET_OPS_PAGES=turf,paving runs only those pages; TICKET_OPS_ONLY=T3,B4
 *      only those sections)
 *
 * The minute's timers (setInterval of a minute or more) are held: a "tick"
 * runs the page's _pollAll as its timer would (the trucking list's read
 * among them). Typing is the keyboard's, picks are the pickers' own change
 * events, the ✕ and + New Entry are clicked.
 *
 * Spec section 3, G5's T list (R: a regression, failing on the build 9 pages
 * and passing on build 10), on Turf, Paving, Kiewit Pinetree and Kiewit
 * Mansio:
 *   T1  R  two windows change two tickets at once: both stored, and each
 *           window shows the other's change at its next minute
 *   T2     one ticket, two fields from two windows: both kept; the same
 *           field: the later save wins
 *   T3  R  typing "123" in a ticket's loads: one `set` after the pause, no
 *           daily-row write, no whole list (counted at the route)
 *   T4     a job change: the job alone; the page shows the server's new row
 *           id and empty codes, the row on Job B in Daily Tracking; a status
 *           change shows the server's who and when; a truck picked at level 2
 *           shows the server's price; level 1 is offered no + New Entry and
 *           its edit lands; Turf and Paving sales: no rate box, the edit lands,
 *           no request carries a rate, the stored rate unchanged
 *   T5  R  the minute's read while an op is out keeps the typed value; the
 *           leave prompt asks while it is out, and not once it is answered
 *   T6     the POST answered 405: the edit saved by the whole list and the
 *           row's PUT; a job change by today's DELETE and POST
 *   B4  R  (P-BR-P-4) the minute's read after the window's own edit draws
 *           nothing: the wide table keeps its sideways scroll; a real change
 *           is drawn, the scroll kept
 *   B7  R  (P-BR-P-7) a ticket deleted in the other window: a whole save
 *           carrying it (the PUT's deleted: [ids]) and a change of it (the
 *           endpoint's Gone) each leave the page with a plain line, never
 *           silently; Turf's inventory the same (level 3)
 *   AR  R  + New Entry and the ✕: one op each, the server's number shown,
 *           the cost row on Job A and off it, no row write from the page
 *   LO  R  (SFX-6) a level 1 window's whole save carrying a new ticket (it
 *           has no + New Entry; a hand-made or older path) keeps its other
 *           change, the new ticket not added and the window told with a plain
 *           line; a window holding a leftover (read before leftovers were
 *           hidden) cannot write it back by its whole save, told the same,
 *           and a fresh window never shows one
 * The Infill Inventory reviews' findings the Trucking tab shared (G5b, R:
 * failing on dc2b4d39's build 11 pages and passing after):
 *   TK6 R  a change refused while the cursor is still in its box: the box
 *           shows what was saved at once, and leaving it sends nothing again
 *           (one set, one refusal; the line true)
 *   TK8 R  + New Entry, a job pick and the ✕ keep the wide table's sideways
 *           scroll
 * The G5b reviews' (R: failing on cadb9ab0's pages and passing after):
 *   TK6P R  a pick refused with the cursor still in the tab (a truck or job
 *           picked with Tab, the status from the keyboard): the picker shows
 *           what was saved at once, as the line says; one set, one refusal
 *           (the picker's commit as the cursor left it sent it again)
 * The G5c reviews' (R: failing on 7502216b's pages, or, for a gap the earlier
 * checks left, on the wrong fix the fix's before-and-after record names):
 *   TKG1 R  a job change refused (no access) with Tab: the job picker shows
 *           the saved job (its name and data-cb-value), the sub code its code
 *   TKG2 R  a sub code picked with Tab, refused: the picker shows the saved code
 *   TKG3 R  a job change to a job archived since the page loaded, refused:
 *           leaving the tab keeps the ticket's codes on the server
 *   TKG4 R  (R1) that job picked with Tab while its sub code list opens with
 *           the cursor in it: refused, the open list offers the saved job's
 *           codes again; Escape, Tab or a pick from it write none of the
 *           refused job's codes
 *   TKG5 R  a driver picked with Tab, refused: the driver picker shows the
 *           saved driver at once
 *   TKG6 R  a status change refused with the cursor on its select: the who and
 *           when show the saved change at once
 *   TKG7 R  a driver being typed as another set's answer brings another
 *           person's driver: the typing is kept (set in place only on a
 *           refusal); the pick then goes
 * T7 (Kiewit Mansio built from Kiewit's page, build 10) and the block's
 * identity are scripts/test-ticket-ops-identity.js; the requests' shapes at
 * each level, the feed block's interplay and the lost answer are
 * scripts/test-ticket-ops-page.js.
 *
 * Invented, round data only: company TSTOPSB, jobs "Haul Job A"/"Haul Job B",
 * "Test Driver One" (and Two and Three in TKG5, TKG7), trucks "Tri-Axle 12"
 * ($95) and "Tri-Axle 7" ($88), tickets TR-0001 and TR-0002, inventory
 * INV-0007 and INV-0008.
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

process.env.JWT_SECRET = 'ticket-ops-browser-secret';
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
const H = {
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
};

const PAGES = {
  turf:   { file: 'tracker.html',         div: 'turf',   pre: 'fct_',        sales: true,  inv: true },
  paving: { file: 'paving.html',          div: 'paving', pre: 'fct_paving_', sales: true,  inv: false },
  kiewit: { file: 'kiewit-pinetree.html', div: 'kiewit', pre: 'fct_kiewit_', sales: false, inv: false },
  mansio: { file: 'kiewit-mansio.html',   div: 'mansio', pre: 'fct_mansio_', sales: false, inv: false },
};
const WANT = (process.env.TICKET_OPS_PAGES || 'turf,paving,kiewit,mansio').split(',').map(s => s.trim()).filter(s => PAGES[s]);
const ONLY = (process.env.TICKET_OPS_ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
let PG = PAGES.turf;

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  const label = `[${PG.div}] ${l}`;
  if (c) { passed++; console.log('  ✓ ' + label); }
  else   { failed++; console.log('  ✗ ' + label + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(60); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const CO = 'TSTOPSB';
const JOB = 'job-a', JOB2 = 'job-b';
const GONE_SET = n => `Ticket ${n} was deleted on another screen, so your change to it was not kept.`;
const GONE_LIST = n => `Ticket ${n} was deleted on another screen, so any change to it here was not kept.`;
const GONE_INV = n => `Inventory entry ${n} was deleted on another screen, so any change to it here was not kept.`;

// ── Who signs in ─────────────────────────────────────────────────────────
const PEOPLE = { l1: ['opsb.l1', 'level1'], l2: ['opsb.l2', 'level2'], l2b: ['opsb.l2b', 'level2'], l3: ['opsb.l3', 'level3'],
  l3b: ['opsb.l3b', 'level3'], sales: ['opsb.sales', 'sales'] };
const USERS = {};

async function wipe() {
  for (const t of ['daily_tracking', 'trucking_entries', 'trucking_entries_cleared', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts',
    'inventory_items', 'po_deliveries', 'purchase_orders']) {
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
const TRUCK_KEY = () => `fct_trucking:${PG.div}`;
const stored = async id => ((await getKey(TRUCK_KEY())) || []).find(t => t && t.id === id) || null;
const rowById = async id => (await q(`SELECT row_id, project_id, cost_code, sub_code, equipment, equip_unit_cost::float8 AS rate,
  equip_hours::float8 AS hours, quantity::float8 AS quantity FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0] || null;

const LISTS = {
  equipment: [{ name: 'Tri-Axle 12', unit_cost: 95 }, { name: 'Tri-Axle 7', unit_cost: 88 }],
  employees: [{ name: 'Test Driver One', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' }],
  suppliers: [], _crm_lists_seeded: true,
};
const TR = (id, n, extra = {}) => Object.assign({ id, tr_number: 'TR-000' + n, driver: 'Test Driver One', truck_type: 'Tri-Axle 7', project_id: '',
  date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '100', hours: '8', status: 'pending', notes: '', cost_code: '', sub_code: '' }, extra);
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', $2)`, [CO, `{${PG.div}}`]);
  for (const [k, [username, level]] of Object.entries(PEOPLE)) {
    if (level === 'sales' && !PG.sales) continue;
    const roles = { [PG.div]: level };
    const role = level === 'sales' ? 'level1' : level;
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4) RETURNING id`,
      [username, CO, role, JSON.stringify(roles)]))[0].id;
    const claims = { userId: id, username, name: 'Test ' + k.toUpperCase(), companyCode: CO, role, divisionRoles: roles };
    USERS[k] = { token: jwt.sign(claims, process.env.JWT_SECRET),
      page: Object.assign({ id, allowedDivisions: [PG.div], isPlatformAdmin: false }, claims) };
  }
}
async function seed() {
  for (const t of ['daily_tracking', 'trucking_entries', 'trucking_entries_cleared', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts',
    'inventory_items']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const [id, name, num] of [[JOB, 'Haul Job A', '9001'], [JOB2, 'Haul Job B', '9002']]) {
    await putKey(PG.pre + 'project_' + id, { id, 'project-name': name, name, 'job-number': num, status: 'In Progress', 'contract-amount': '50000',
      bidItems: [{ id: 'b1', cost_code: 'Haul', sub_code: 'Stone', unit: 'TN', quantity: '100', unit_cost: '5', change_orders: [] }] });
  }
  await putKey(PG.pre + 'projects_index', { ids: [JOB, JOB2], _ts: 1000 });
  await putKey(PG.pre + 'lists', LISTS);
  await putKey(TRUCK_KEY(), [TR('t1', 1, { project_id: JOB, tr_row_id: 'lk1', cost_code: 'Haul', sub_code: 'Stone' }), TR('t2', 2, { rate: '88' })]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, job_class, cost_code, sub_code,
             rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, quantity, created_at, updated_at)
           VALUES ('lk1', $1, $2, $3, '2026-12-10', 'Trucking', 'Test Driver One', 'Trucking', 'Haul', 'Stone', 0, 0, 'Tri-Axle 7', 100, 8, 'Stone', 3,
                   NOW() - interval '1 hour', NOW() - interval '1 hour')`, [JOB, CO, PG.div]);
  if (PG.inv) {
    await putKey(PG.pre + 'inventory', [{ id: 'n1', inv_number: 'INV-0007', date: '2026-12-10', type: 'SBR', bags_produced: '4' },
      { id: 'n2', inv_number: 'INV-0008', date: '2026-12-11', type: 'SBR', bags_produced: '5' }]);
  }
}

// Another person's writes, straight to the handlers.
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
let ridN = 0;
async function callAs(who, handler, method, query, body) {
  const res = fakeRes();
  await handler({ method, query, body: body || {}, headers: { authorization: 'Bearer ' + USERS[who].token, 'x-fct-page-rev': '10',
    referer: 'https://app.example.test/' + PG.file } }, res);
  return res;
}
const other = {
  set: (id, fields) => callAs('l3b', H.trucking, 'POST', { division: PG.div }, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'set', id, fields }),
  remove: id => callAs('l3b', H.trucking, 'POST', { division: PG.div }, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'remove', id }),
  invRemove: id => callAs('l3b', H.data, 'POST', { key: PG.pre + 'inventory' }, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'remove', id }),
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
async function openWindow(who) {
  const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1000, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  const ctl = { reqs: [], resps: [], rules: [], out: 0 };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ t, user, div }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', div);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    window.__slow = [];
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? (window.__slow.push({ fn, ms }), 0) : every(fn, ms, ...rest));
  }, { t: USERS[who].token, user: USERS[who].page, div: PG.div });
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
      ctl.resps.push({ m, url: full, status: rule.status, body: rule.body });
      await route.fulfill({ status: rule.status, contentType: 'application/json', body: JSON.stringify(rule.body) }).catch(() => {});
      return done();
    }
    if (rule && rule.mode === 'abort') { ctl.resps.push({ m, url: full, status: 0 }); await route.abort('failed').catch(() => {}); return done(); }
    const q2 = Object.fromEntries(url.searchParams);
    let handler = null, query = q2;
    if (p.startsWith('/api/data/')) { handler = H.data; query = { ...q2, key: decodeURIComponent(p.slice('/api/data/'.length)) }; }
    else if (p === '/api/daily-rows') handler = H.rows;
    else if (p === '/api/trucking') handler = H.trucking;
    else if (p === '/api/bid-items') handler = H.bid;
    if (!handler) {
      const b = p === '/api/purchase-orders' ? (m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true })
        : p === '/api/deadlines' ? (m === 'GET' ? { deadlines: [] } : { ok: true }) : p === '/api/job-overtime' ? { jobs: {} }
        : p === '/api/projects' ? (m === 'GET' ? { projects: [] } : { ok: true }) : {};
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
      return done();
    }
    const out = await runHandler(handler, req, query);
    ctl.resps.push({ m, url: full, status: out.status, body: out.body });
    await route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
    done();
  });
  await page.goto((await BASE) + '/' + PG.file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && typeof getProj === 'function' && getProj('job-a'), null, { timeout: 40000 });
  // Every job's Daily Tracking history read (the load's background read): a row for a job still waiting for it is held aside until then.
  await page.waitForFunction(() => projectsList.every(p => _drHistoryIn(p)), null, { timeout: 40000 });
  const win = { who, ctx, page, errors, ctl };
  await settle(win, 400);
  await page.evaluate(() => document.querySelector('.tab-btn[data-tab="trucking"]').click());
  await page.waitForFunction(() => document.querySelectorAll('#trucking-root [data-tr-field="hours"]').length > 0, null, { timeout: 15000 });
  await settle(win, 300);
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  return win;
}
function rule(win, m, re, mode, extra = {}) {
  const r = Object.assign({ m, re, n: 1, mode }, extra);
  r.wait = new Promise(res => { r.go = res; });
  r.came = new Promise(res => { r.arrived = res; });
  win.ctl.rules.push(r);
  return r;
}
async function settle(win, extra = 150, ms = 15000) {
  await until(async () => win.ctl.out === 0 && await win.page.evaluate(() => (typeof _trOpsOwed !== 'function' || !_trOpsOwed())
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
const TRS = '/api/trucking';
const posts = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m === 'POST' && r.url.startsWith(TRS));
const listPuts = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m === 'PUT' && r.url.startsWith(TRS));
const rowWrites = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m !== 'GET' && r.url.startsWith('/api/daily-rows'));
const fieldsOf = r => JSON.stringify(r && r.body && r.body.fields);
const box = (win, id, field) => win.page.locator(`#trucking-root [data-tr-id="${id}"][data-tr-field="${field}"]`);
const boxValue = (win, id, field) => win.page.evaluate(([i, f]) => { const el = [...document.querySelectorAll(`#trucking-root [data-tr-field="${f}"]`)].find(x => x.dataset.trId === i); return el ? el.value : null; }, [id, field]);
// A person clicks a box and types, a key at a time; the cursor stays there.
async function type(win, id, field, text) {
  const b = box(win, id, field);
  await b.click();
  await b.fill('');
  await b.type(String(text), { delay: 60 });
}
const leave = win => win.page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
// A picker's choice, as its combobox commits it (its value in data-cb-value).
async function pick(win, id, field, label, value) {
  await win.page.evaluate(({ id, field, label, value }) => {
    const el = [...document.querySelectorAll(`#trucking-root [data-tr-field="${field}"]`)].find(x => x.dataset.trId === id);
    el.value = label;
    if (value !== undefined) el.dataset.cbValue = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, { id, field, label, value });
}
const local = (win, id) => win.page.evaluate(i => JSON.parse(JSON.stringify((truckingEntries || []).find(t => t.id === i) || null)), id);
const notices = win => win.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(el => ((el.querySelector('.job-notice-msg') || el).textContent || '').trim()));
const leavePrompt = win => win.page.evaluate(() => { const ev = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; });
const onJob = (win, rid, job) => win.page.evaluate(([j, r]) => Boolean(((getProj(j) || {}).dailyRows || []).find(x => String(x.id) === String(r))), [job, String(rid)]);
const rowsOf = (win, job) => win.page.evaluate(j => ((getProj(j) || {}).dailyRows || []).map(x => String(x.id)), job);
async function section(title, fn) {
  if (ONLY.length && !ONLY.includes(title.split(' ')[0])) return;
  console.log(`\n── ${PG.div}: ${title}`);
  const wins = [];
  try { await seed(); await fn(wins); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err).toString().slice(0, 1500)); }
  for (const w of wins) await w.ctx.close().catch(() => {});
}
const open = async (wins, who) => { const w = await openWindow(who); wins.push(w); return w; };

async function runPage() {
  await setUp();

  await section('T3 R: typing "123" in a ticket\'s loads: one set after the pause, no daily-row write, no whole list', async wins => {
    const A = await open(wins, 'l2');
    const n = A.ctl.reqs.length;
    await type(A, 't1', 'loads', '123');
    await sleep(250);
    const typing = A.ctl.reqs.slice(n).filter(r => r.m !== 'GET');
    ok('nothing is sent while typing', typing.length === 0, typing.map(r => r.m + ' ' + r.url));
    await sleep(1000); await settle(A);
    const ps = posts(A, n);
    ok('one op after the pause: a set of {loads: "123"} with a request id', ps.length === 1 && ps[0].body.op === 'set' && fieldsOf(ps[0]) === '{"loads":"123"}'
      && /^tab\./.test(ps[0].body.rid || ''), ps.map(r => r.body));
    ok('  no daily-row write, no whole list', rowWrites(A, n).length === 0 && listPuts(A, n).length === 0,
      A.ctl.reqs.slice(n).filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url));
    ok('  stored: the ticket\'s loads 123, its row\'s quantity 123', (await stored('t1')).loads === '123' && (await rowById('lk1')).quantity === 123,
      [await stored('t1'), await rowById('lk1')]);
    const pr = await A.page.evaluate(() => { const r = ((getProj('job-a') || {}).dailyRows || []).find(x => String(x.id) === 'lk1'); return r ? r.quantity : null; });
    ok('  the window\'s Daily Tracking row shows 123', parseFloat(pr) === 123, pr);
    ok('  the box keeps what was typed', await boxValue(A, 't1', 'loads') === '123');
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('T1 R: two windows change two tickets at once: both stored, each shown in the other', async wins => {
    const A = await open(wins, 'l2'), B = await open(wins, 'l2b');
    await type(A, 't1', 'notes', 'from A');
    await type(B, 't2', 'hours', '5');
    await leave(A); await leave(B);
    await sleep(300); await settle(A); await settle(B);
    const t1 = await stored('t1'), t2 = await stored('t2');
    ok('both stored: ticket 1\'s notes from A, ticket 2\'s hours from B', t1.notes === 'from A' && t2.hours === '5', [t1, t2]);
    await tick(A); await tick(B); await settle(A); await settle(B);
    ok('  each window shows the other\'s change at its next minute', await boxValue(A, 't2', 'hours') === '5' && await boxValue(B, 't1', 'notes') === 'from A',
      [await boxValue(A, 't2', 'hours'), await boxValue(B, 't1', 'notes')]);
    ok('no page error', !A.errors.length && !B.errors.length, A.errors.concat(B.errors));
  });

  await section('T2: one ticket, two fields from two windows: both kept; the same field: the later save wins', async wins => {
    const A = await open(wins, 'l2'), B = await open(wins, 'l2b');
    await type(A, 't1', 'material_hauled', 'Gravel');
    await type(B, 't1', 'hours', '9');
    await leave(A); await leave(B);
    await sleep(300); await settle(A); await settle(B);
    const t1 = await stored('t1');
    ok('both kept', t1.material_hauled === 'Gravel' && t1.hours === '9', t1);
    ok('  the row took the hours', (await rowById('lk1')).hours === 9, await rowById('lk1'));
    await type(A, 't2', 'loads', '7'); await leave(A); await sleep(300); await settle(A);
    await type(B, 't2', 'loads', '8'); await leave(B); await sleep(300); await settle(B);
    ok('the same field: the later save wins', (await stored('t2')).loads === '8', await stored('t2'));
    await tick(A); await settle(A);
    ok('  and the first window shows it at its next minute', await boxValue(A, 't2', 'loads') === '8', await boxValue(A, 't2', 'loads'));
  });

  await section('T4: a job change, a status change, a truck picked at level 2', async wins => {
    const A = await open(wins, 'l2');
    let n = A.ctl.reqs.length;
    await pick(A, 't1', 'project_id', 'Haul Job B', JOB2);
    await sleep(300); await settle(A);
    let ps = posts(A, n);
    ok('a job change: one set of the job alone', ps.length === 1 && fieldsOf(ps[0]) === `{"project_id":"${JOB2}"}`, ps.map(r => r.body));
    ok('  no daily-row write from the page', rowWrites(A, n).length === 0, rowWrites(A, n).map(r => r.m + ' ' + r.url));
    const s1 = await stored('t1'), l1 = await local(A, 't1');
    ok('  stored: a new row id made by the server, codes empty, the old row gone', /^tr-/.test(String(s1.tr_row_id)) && s1.cost_code === '' && s1.sub_code === ''
      && !(await rowById('lk1')), [s1, await rowById('lk1')]);
    ok('  the window: the same row id, codes empty, the sub code box empty', l1.tr_row_id === s1.tr_row_id && l1.cost_code === '' && l1.sub_code === ''
      && await boxValue(A, 't1', 'sub_code_sel') === '', [l1, await boxValue(A, 't1', 'sub_code_sel')]);
    ok('  Daily Tracking: the old row off Job A, the new row on Job B', !(await onJob(A, 'lk1', JOB)) && await onJob(A, s1.tr_row_id, JOB2),
      { a: await rowsOf(A, JOB), b: await rowsOf(A, JOB2), row: s1.tr_row_id });
    n = A.ctl.reqs.length;
    await A.page.evaluate(() => { const el = [...document.querySelectorAll('#trucking-root select[data-tr-field="status"]')].find(x => x.dataset.trId === 't2');
      el.value = 'approved'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await sleep(300); await settle(A);
    ps = posts(A, n);
    ok('a status change: one set of the status alone', ps.length === 1 && fieldsOf(ps[0]) === '{"status":"approved"}', ps.map(r => r.body));
    const s2 = await stored('t2');
    const meta = await A.page.evaluate(() => (document.getElementById('tr-status-meta-t2') || {}).textContent || '');
    ok('  the window shows the server\'s who and when', s2.status_changed_by && meta.indexOf(s2.status_changed_by) === 0
      && (await local(A, 't2')).status_changed_at === s2.status_changed_at, [s2, meta]);
    n = A.ctl.reqs.length;
    await pick(A, 't2', 'truck_type', 'Tri-Axle 12');
    await sleep(300); await settle(A);
    ps = posts(A, n);
    ok('a truck picked at level 2: one set of the type alone', ps.length === 1 && fieldsOf(ps[0]) === '{"truck_type":"Tri-Axle 12"}', ps.map(r => r.body));
    ok('  the server\'s price (95) shown in the rate box, the total with it', await boxValue(A, 't2', 'rate') === '95'
      && /760\.00/.test(await A.page.evaluate(() => (document.getElementById('tr-tot-t2') || {}).textContent || '')), [await boxValue(A, 't2', 'rate'), await stored('t2')]);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('T4 levels: level 1' + (PG.sales ? ' and sales' : ''), async wins => {
    const L1 = await open(wins, 'l1');
    ok('level 1 is offered no + New Entry and no ✕', await L1.page.evaluate(() => ![...document.querySelectorAll('#trucking-root button')].some(b => /New Entry/.test(b.textContent))
      && !document.querySelector('#trucking-root .del-btn')));
    let n = L1.ctl.reqs.length;
    await type(L1, 't1', 'hours', '4'); await leave(L1);
    await sleep(300); await settle(L1);
    ok('  its hours edit: one set, stored on the ticket and its row', posts(L1, n).length === 1 && fieldsOf(posts(L1, n)[0]) === '{"hours":"4"}'
      && (await stored('t1')).hours === '4' && (await rowById('lk1')).hours === 4, [posts(L1, n).map(r => r.body), await stored('t1')]);
    ok('  no whole list, no row write', listPuts(L1, n).length === 0 && rowWrites(L1, n).length === 0);
    if (!PG.sales) return;
    const S = await open(wins, 'sales');
    ok('sales: no rate box, no total', await S.page.evaluate(() => !document.querySelector('#trucking-root [data-tr-field="rate"]') && !document.getElementById('tr-tot-t2')));
    n = S.ctl.reqs.length;
    await type(S, 't2', 'hours', '6'); await leave(S);
    await sleep(300); await settle(S);
    const ps = posts(S, n);
    ok('  an hours edit: one set of the hours', ps.length === 1 && fieldsOf(ps[0]) === '{"hours":"6"}', S.ctl.reqs.slice(n).filter(r => r.m !== 'GET').map(r => [r.m, r.url, r.body]));
    ok('  no request carries a rate', S.ctl.reqs.every(r => !r.body || !/"rate(_was)?"\s*:/.test(JSON.stringify(r.body))), S.ctl.reqs.filter(r => r.body).map(r => r.body));
    const s2 = await stored('t2');
    ok('  stored: the hours, the rate unchanged', s2.hours === '6' && s2.rate === '88', s2);
    ok('  the window holds no rate', !('rate' in (await local(S, 't2'))), await local(S, 't2'));
    ok('no page error', !L1.errors.length && !S.errors.length, L1.errors.concat(S.errors));
  });

  await section('T5 R: the minute\'s read while an op is out keeps the typed value; the leave prompt', async wins => {
    const A = await open(wins, 'l2');
    const r = rule(A, 'POST', /^\/api\/trucking/, 'hold');
    const hp = rule(A, 'PUT', /^\/api\/trucking/, 'hold');
    await type(A, 't2', 'hours', '11'); await leave(A);
    await Promise.race([r.came, hp.came, sleep(5000)]);
    await other.set('t2', { material_hauled: 'Sand' });
    await tick(A);
    await sleep(300);
    ok('the minute\'s read while the change is out keeps the typed 11 (box and ticket)', await boxValue(A, 't2', 'hours') === '11' && (await local(A, 't2')).hours === '11',
      [await boxValue(A, 't2', 'hours'), await local(A, 't2')]);
    ok('  the leave prompt asks while it is out', await leavePrompt(A) === true);
    r.go(); hp.go();
    await sleep(300); await settle(A);
    const s2 = await stored('t2');
    ok('once answered: stored beside the other person\'s change', s2.hours === '11' && s2.material_hauled === 'Sand', s2);
    ok('  no prompt once answered', await leavePrompt(A) === false);
    await tick(A); await settle(A);
    ok('  the next minute shows both', await boxValue(A, 't2', 'hours') === '11' && await boxValue(A, 't2', 'material_hauled') === 'Sand');
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('T6: the POST answered 405: today\'s whole list and row writes', async wins => {
    const A = await open(wins, 'l2');
    rule(A, 'POST', /^\/api\/trucking/, 'fake', { n: 50, status: 405, body: { error: 'Method not allowed' } });
    let n = A.ctl.reqs.length;
    await type(A, 't1', 'loads', '77'); await leave(A);
    await sleep(1200); await settle(A);
    ok('the edit saved by the whole list PUT and the row\'s PUT', listPuts(A, n).length >= 1 && rowWrites(A, n).some(r => r.m === 'PUT' && /id=lk1/.test(r.url)),
      A.ctl.reqs.slice(n).filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url));
    ok('  stored 77, the row 77', (await stored('t1')).loads === '77' && (await rowById('lk1')).quantity === 77, [await stored('t1'), await rowById('lk1')]);
    n = A.ctl.reqs.length;
    await pick(A, 't1', 'project_id', 'Haul Job B', JOB2);
    await sleep(500); await settle(A);
    const w = A.ctl.reqs.slice(n).filter(r => r.m !== 'GET');
    ok('then a job change: today\'s DELETE of the old row, POST of the new one and the whole list, no op',
      !posts(A, n).length && w.some(r => r.m === 'DELETE' && /id=lk1/.test(r.url)) && w.some(r => r.m === 'POST' && r.url.startsWith('/api/daily-rows'))
      && w.some(r => r.m === 'PUT' && r.url.startsWith(TRS)), w.map(r => r.m + ' ' + r.url));
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('B4 R: P-BR-P-4: the minute\'s read after the window\'s own edit keeps the wide table where it was scrolled', async wins => {
    const A = await open(wins, 'l2');
    await type(A, 't1', 'hours', '6'); await leave(A);
    await sleep(1200); await settle(A);
    const scrollTo = x => A.page.evaluate(v => { const d = document.querySelector('#trucking-root div[style*="overflow-x:auto"]'); d.scrollLeft = v; return d.scrollLeft; }, x);
    const scrolled = () => A.page.evaluate(() => document.querySelector('#trucking-root div[style*="overflow-x:auto"]').scrollLeft);
    await A.page.evaluate(() => { window.__draws = 0; const r = window.renderTruckingTab; window.renderTruckingTab = function () { window.__draws++; return r.apply(this, arguments); }; });
    const at = await scrollTo(300);
    ok('(the table is wider than the window: scrolled sideways to 300)', at === 300, at);
    await tick(A); await settle(A);
    const draws = await A.page.evaluate(() => window.__draws);
    ok('the minute\'s read after its own edit draws nothing; the table stays scrolled', draws === 0 && await scrolled() === 300, { draws, scrollLeft: await scrolled() });
    ok('  the window holds the server\'s stamps (its next read matches)', (await local(A, 't1'))._l === (await stored('t1'))._l, [await local(A, 't1'), await stored('t1')]);
    await other.set('t2', { notes: 'from elsewhere' });
    await scrollTo(300);
    await tick(A); await settle(A);
    ok('a real change is drawn', await A.page.evaluate(() => window.__draws) > 0 && await boxValue(A, 't2', 'notes') === 'from elsewhere', await boxValue(A, 't2', 'notes'));
    ok('  keeping the sideways scroll', await scrolled() === 300, await scrolled());
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('B7 R: P-BR-P-7: a ticket deleted in the other window leaves this one with a plain line', async wins => {
    const A = await open(wins, 'l3'), B = await open(wins, 'l3b');
    await B.page.evaluate(() => deleteTR('t1'));
    await sleep(300); await settle(B);
    ok('(ticket 1 deleted in window B)', !(await stored('t1')));
    let n = A.ctl.reqs.length;
    // The whole list's save (Cost Tracking's sub code delete; every edit on build 9), carrying an edit of ticket 1.
    await A.page.evaluate(() => { const t = truckingEntries.find(x => x.id === 't1'); t.notes = 'kept here'; saveTruckingEntries(); });
    await sleep(500); await settle(A);
    const put = A.ctl.resps.slice(0).find(r => r.m === 'PUT' && r.url.startsWith(TRS));
    ok('(its whole save answered deleted: ["t1"])', put && put.status === 200 && JSON.stringify(put.body.deleted) === '["t1"]', put && put.body);
    ok('the window says so: "' + GONE_LIST('TR-0001') + '"', (await notices(A)).some(t => t.includes(GONE_LIST('TR-0001'))), await notices(A));
    ok('  ticket 1 off its list and its table; still deleted', !(await local(A, 't1')) && await box(A, 't1', 'hours').count() === 0 && !(await stored('t1')));
    await B.page.evaluate(() => deleteTR('t2'));
    await sleep(300); await settle(B);
    await type(A, 't2', 'notes', 'too late'); await leave(A);
    await sleep(1200); await settle(A);
    ok('a change of a ticket deleted in window B: "' + GONE_SET('TR-0002') + '"', (await notices(A)).some(t => t.includes(GONE_SET('TR-0002'))), await notices(A));
    ok('  ticket 2 off its list and its table; still deleted', !(await local(A, 't2')) && await box(A, 't2', 'hours').count() === 0 && !(await stored('t2')));
    if (PG.inv) {
      await A.page.waitForFunction(() => typeof _inventoryLoaded !== 'undefined' && _inventoryLoaded && inventoryEntries.length === 2, null, { timeout: 15000 }).catch(() => {});
      const rm = await other.invRemove('n1');
      ok('(inventory entry INV-0007 deleted elsewhere)', rm.statusCode === 200, rm.body);
      n = A.ctl.reqs.length;
      await A.page.evaluate(() => { const e = inventoryEntries.find(x => x.id === 'n1'); e.bags_produced = '9'; saveInventoryEntries(); });
      await sleep(500); await settle(A);
      ok('its inventory\'s whole save carrying an edit of it: "' + GONE_INV('INV-0007') + '"', (await notices(A)).some(t => t.includes(GONE_INV('INV-0007'))), await notices(A));
      ok('  INV-0007 off its list, INV-0008 kept', await A.page.evaluate(() => inventoryEntries.map(e => e.id).join(' ')) === 'n2');
    }
    ok('no page error', !A.errors.length && !B.errors.length, A.errors.concat(B.errors));
  });

  await section('LO R: SFX-6: a level 1 whole save adds no ticket; a window holding a leftover cannot write it back', async wins => {
    const L1 = await open(wins, 'l1');
    let n = L1.ctl.reqs.length;
    // Its whole list's save (Cost Tracking's sub code delete; every edit on build 9) carrying an hours edit and a ticket it made by hand.
    await L1.page.evaluate(() => {
      truckingEntries.find(x => x.id === 't2').hours = '7';
      truckingEntries.push({ id: 'l1-new', tr_number: 'TR-0099', driver: 'Test Driver One', truck_type: 'Tri-Axle 7', project_id: '', date: '2026-12-11',
        material_hauled: 'Stone', loads: '1', hours: '2', status: 'pending', notes: '', cost_code: '', sub_code: '' });
      saveTruckingEntries();
    });
    await sleep(500); await settle(L1);
    const put = L1.ctl.resps.slice(0).find(r => r.m === 'PUT' && r.url.startsWith(TRS));
    ok('a level 1 window\'s whole save with a new ticket: 200, the new one answered deleted', put && put.status === 200
      && JSON.stringify(put.body.deleted) === '["l1-new"]', put && put.body);
    ok('  its hours edit kept; the new ticket not stored, nor in the second copy', (await stored('t2')).hours === '7' && !(await stored('l1-new'))
      && !(await q('SELECT 1 FROM trucking_entries WHERE company_code = $1 AND id = $2', [CO, 'l1-new'])).length, await stored('t2'));
    ok('  the window says so with a plain line and drops it', (await notices(L1)).some(t => t.includes(GONE_LIST('TR-0099'))) && !(await local(L1, 'l1-new')),
      await notices(L1));
    // A leftover: a row of the second copy the stored list no longer holds (an old emptying save left it). A window that
    // read it before leftovers were hidden still holds it, and its whole save carries it.
    await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date, loads, rate, hours, status)
             VALUES ('lo-1', $1, $2, 'TR-0050', 'Test Driver One', 'Tri-Axle 7', '', '2026-12-09', 2, 100, 3, 'pending')`, [CO, PG.div]);
    const A = await open(wins, 'l2');
    ok('a fresh window never shows the leftover', !(await local(A, 'lo-1')) && await box(A, 'lo-1', 'hours').count() === 0);
    n = A.ctl.reqs.length;
    await A.page.evaluate(() => {
      truckingEntries.push({ id: 'lo-1', tr_number: 'TR-0050', driver: 'Test Driver One', truck_type: 'Tri-Axle 7', project_id: '', date: '2026-12-09',
        material_hauled: '', loads: '2.00', rate: '100.0000', hours: '5', status: 'pending', notes: '', cost_code: '', sub_code: '' });
      saveTruckingEntries();
    });
    await sleep(500); await settle(A);
    const put2 = A.ctl.resps.slice(0).find(r => r.m === 'PUT' && r.url.startsWith(TRS));
    ok('a window holding it saves its whole list: 200, the leftover answered deleted, not put back', put2 && put2.status === 200
      && JSON.stringify(put2.body.deleted) === '["lo-1"]' && !(await stored('lo-1')), put2 && put2.body);
    ok('  the window says so and drops it; the save set it aside (kept whole, no longer in the second copy)',
      (await notices(A)).some(t => t.includes(GONE_LIST('TR-0050'))) && !(await local(A, 'lo-1'))
      && !(await q('SELECT 1 FROM trucking_entries WHERE company_code = $1 AND id = $2', [CO, 'lo-1'])).length
      && (await q('SELECT 1 FROM trucking_entries_cleared WHERE company_code = $1 AND id = $2', [CO, 'lo-1'])).length === 1, await notices(A));
    await q('DELETE FROM trucking_entries_cleared WHERE company_code = $1', [CO]);
    ok('no page error', !L1.errors.length && !A.errors.length, L1.errors.concat(A.errors));
  });

  await section('AR R: + New Entry and the ✕: one op each, the cost row on and off Job A', async wins => {
    const A = await open(wins, 'l2');
    let n = A.ctl.reqs.length;
    await A.page.click('#trucking-root button:has-text("New Entry")');
    await sleep(300); await settle(A);
    let ps = posts(A, n);
    const id = await A.page.evaluate(() => truckingEntries[truckingEntries.length - 1].id);
    ok('+ New Entry: one add, no whole list', ps.length === 1 && ps[0].body.op === 'add' && ps[0].body.id === id && listPuts(A, n).length === 0,
      A.ctl.reqs.slice(n).filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url));
    const sNew = await stored(id);
    ok('  stored with the server\'s number, which the window shows', sNew && (await local(A, id)).tr_number === sNew.tr_number
      && (await A.page.textContent('#trucking-root')).includes(sNew.tr_number), [sNew, await local(A, id)]);
    await pick(A, id, 'project_id', 'Haul Job A', JOB);
    await sleep(300); await settle(A);
    const withRow = await stored(id);
    ok('  given Job A: its row made by the server, on the window\'s Job A', withRow.tr_row_id && Boolean(await rowById(withRow.tr_row_id)) && await onJob(A, withRow.tr_row_id, JOB),
      { a: await rowsOf(A, JOB), row: withRow.tr_row_id, stored: Boolean(await rowById(withRow.tr_row_id)) });
    n = A.ctl.reqs.length;
    await A.page.click(`#trucking-root .del-btn[data-tr-id="${id}"]`);
    await A.page.waitForSelector('.del-confirm .dc-yes', { timeout: 5000 });
    await A.page.click('.del-confirm .dc-yes');
    await sleep(300); await settle(A);
    ps = posts(A, n);
    ok('the ✕: one remove, no row write, no whole list', ps.length === 1 && ps[0].body.op === 'remove' && rowWrites(A, n).length === 0 && listPuts(A, n).length === 0,
      A.ctl.reqs.slice(n).filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url));
    ok('  gone on the server with its row; off the window\'s list and Job A', !(await stored(id)) && !(await rowById(withRow.tr_row_id))
      && !(await local(A, id)) && !(await onJob(A, withRow.tr_row_id, JOB)));
    ok('no page error', A.errors.length === 0, A.errors);
  });

  // ── The Infill Inventory reviews' findings, on the Trucking tab (G5b) ────
  await section('TK6 R: a change refused while the cursor is still in its box: the box shows what was saved at once; leaving it sends nothing again', async wins => {
    const A = await open(wins, 'l2');
    const refused = () => A.ctl.resps.filter(r => r.m === 'POST' && r.url.startsWith(TRS) && r.status === 403);
    await q(`UPDATE users SET division_roles = '{}'::jsonb WHERE company_code = $1 AND username = $2`, [CO, PEOPLE.l2[0]]);
    try {
      const n = A.ctl.reqs.length;
      await type(A, 't2', 'hours', '13');
      await until(async () => refused().length > 0, 8000);
      await sleep(400);
      const focused = await A.page.evaluate(() => { const el = document.activeElement; return el && el.dataset ? [el.dataset.trId, el.dataset.trField, el.value] : null; });
      ok('(refused: 403; stored hours 8)', refused().length === 1 && (await stored('t2')).hours === '8', [refused().map(r => r.body), await stored('t2')]);
      ok('the box, the cursor still in it, shows 8 again', JSON.stringify(focused) === '["t2","hours","8"]', focused);
      ok('  the line: not saved, back to what was last saved', (await notices(A)).some(t => /Your change to ticket TR-0002 was not saved: .* It is back to what was last saved\./.test(t)),
        await notices(A));
      await leave(A);
      await sleep(1200); await settle(A);
      const ps = posts(A, n);
      ok('  the box left: nothing sent again (one set, one refusal)', ps.length === 1 && refused().length === 1, ps.map(r => r.body));
      ok('  the box and the ticket show 8', await boxValue(A, 't2', 'hours') === '8' && (await local(A, 't2')).hours === '8',
        [await boxValue(A, 't2', 'hours'), await local(A, 't2')]);
      ok('no page error', A.errors.length === 0, A.errors);
    } finally {
      await q(`UPDATE users SET division_roles = $3::jsonb WHERE company_code = $1 AND username = $2`, [CO, PEOPLE.l2[0], JSON.stringify({ [PG.div]: 'level2' })]);
    }
  });

  await section('TK6P R: a pick refused while the cursor stays in the tab (a truck or job picked with Tab, the status from the keyboard): the picker shows what was saved at once; nothing sent again', async wins => {
    const A = await open(wins, 'l2');
    const refused = () => A.ctl.resps.filter(r => r.m === 'POST' && r.url.startsWith(TRS) && r.status === 403);
    const inTab = () => A.page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest('#trucking-root')));
    const jobBox = () => A.page.evaluate(() => { const el = [...document.querySelectorAll('#trucking-root [data-tr-field="project_id"]')].find(x => x.dataset.trId === 't2'); return el ? [el.value, el.dataset.cbValue || ''] : null; });
    await q(`UPDATE users SET division_roles = '{}'::jsonb WHERE company_code = $1 AND username = $2`, [CO, PEOPLE.l2[0]]);
    try {
      // The truck: typed in its picker, Tab takes the one it shows and moves on.
      let n = A.ctl.reqs.length, r0 = refused().length;
      const t = box(A, 't2', 'truck_type');
      await t.click(); await t.fill(''); await t.type('12', { delay: 40 });
      await sleep(200);
      await A.page.keyboard.press('Tab');
      await until(async () => refused().length > r0, 8000);
      await sleep(400);
      ok('the truck picked with Tab, refused: the picker, the cursor still in the tab, shows Tri-Axle 7 again', await inTab() && await boxValue(A, 't2', 'truck_type') === 'Tri-Axle 7'
        && (await local(A, 't2')).truck_type === 'Tri-Axle 7', [await inTab(), await boxValue(A, 't2', 'truck_type')]);
      ok('  the line: not saved, back to what was last saved', (await notices(A)).some(x => /Your change to ticket TR-0002 was not saved: .* It is back to what was last saved\./.test(x)), await notices(A));
      await leave(A); await sleep(1200); await settle(A);
      ok('  one set, one refusal; stored Tri-Axle 7', posts(A, n).length === 1 && refused().length === r0 + 1 && (await stored('t2')).truck_type === 'Tri-Axle 7',
        posts(A, n).map(r => [fieldsOf(r), r.status]));
      // The job: the same, its value in data-cb-value.
      n = A.ctl.reqs.length; r0 = refused().length;
      const j = box(A, 't2', 'project_id');
      await j.click(); await j.fill(''); await j.type('Haul Job B', { delay: 30 });
      await sleep(200);
      await A.page.keyboard.press('Tab');
      await until(async () => refused().length > r0, 8000);
      await sleep(400);
      ok('the job picked with Tab, refused: the picker, the cursor still in the tab, shows no job again', await inTab() && JSON.stringify(await jobBox()) === '["",""]'
        && !(await local(A, 't2')).project_id, [await inTab(), await jobBox()]);
      await leave(A); await sleep(1200); await settle(A);
      ok('  one set, one refusal; stored with no job', posts(A, n).length === 1 && refused().length === r0 + 1 && !(await stored('t2')).project_id,
        posts(A, n).map(r => [fieldsOf(r), r.status]));
      // The status: the select changed from the keyboard, the cursor staying on it.
      n = A.ctl.reqs.length; r0 = refused().length;
      const st = A.page.locator('#trucking-root select[data-tr-id="t2"][data-tr-field="status"]');
      await st.focus();
      await A.page.keyboard.press('ArrowDown');
      await until(async () => refused().length > r0, 8000);
      await sleep(400);
      const sv = await st.evaluate(el => [el.value, document.activeElement === el]);
      ok('the status changed from the keyboard, refused: the select, the cursor still on it, shows pending again', JSON.stringify(sv) === '["pending",true]', sv);
      await leave(A); await sleep(1200); await settle(A);
      ok('  one set, one refusal; stored pending', posts(A, n).length === 1 && refused().length === r0 + 1 && (await stored('t2')).status === 'pending',
        posts(A, n).map(r => [fieldsOf(r), r.status]));
      ok('no page error', A.errors.length === 0, A.errors);
    } finally {
      await q(`UPDATE users SET division_roles = $3::jsonb WHERE company_code = $1 AND username = $2`, [CO, PEOPLE.l2[0], JSON.stringify({ [PG.div]: 'level2' })]);
    }
  });

  // ── The G5c reviews' (R: failing on 7502216b's pages, or on the wrong fix fix-before-after names) ──
  const gJob = (id, name, num, bids, more = {}) => putKey(PG.pre + 'project_' + id, Object.assign({ id, 'project-name': name, name, 'job-number': num, status: 'In Progress',
    'contract-amount': '50000', bidItems: bids }, more));
  const gBid = (id, sub) => ({ id, cost_code: 'Haul', sub_code: sub, unit: 'TN', quantity: '100', unit_cost: '5', change_orders: [] });
  const gBoxes = A => A.page.evaluate(() => {
    const j = [...document.querySelectorAll('#trucking-root [data-tr-field="project_id"]')].find(x => x.dataset.trId === 't1');
    const s = document.querySelector('#tr-subcode-cell-t1 .cb-input');
    return { job: j ? [j.value, j.dataset.cbValue || ''] : null, sub: s ? [s.value, s.dataset.cbValue || ''] : null,
      inTab: Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest('#trucking-root')),
      inSub: Boolean(s && document.activeElement === s) };
  });
  // The open sub code list's choices (null: not open).
  const gSubList = A => A.page.evaluate(() => {
    const i = document.querySelector('#tr-subcode-cell-t1 .cb-input');
    const m = i && i.nextElementSibling;
    return m && !m.hidden && m.style.display !== 'none' ? [...m.querySelectorAll('.cb-opt')].map(o => o.dataset.cbVal || o.dataset.val || '') : null;
  });
  const gPickTab = async (A, loc, text) => { await loc.click(); await loc.fill(''); await loc.type(text, { delay: 30 }); await sleep(200); await A.page.keyboard.press('Tab'); };
  const noAccess = () => q(`UPDATE users SET division_roles = '{}'::jsonb WHERE company_code = $1 AND username = $2`, [CO, PEOPLE.l2[0]]);
  const access = () => q(`UPDATE users SET division_roles = $3::jsonb WHERE company_code = $1 AND username = $2`, [CO, PEOPLE.l2[0], JSON.stringify({ [PG.div]: 'level2' })]);
  const refusedOf = A => A.ctl.resps.filter(r => r.m === 'POST' && r.url.startsWith(TRS) && r.status >= 400);

  await section('TKG1 G5c: no access: t1 moved from Haul Job A to Haul Job B with Tab, refused: the job picker shows Haul Job A (job-a) and the sub code its code at once; nothing sent again', async wins => {
    await gJob(JOB, 'Haul Job A', '9001', [gBid('b1', 'Stone'), gBid('b2', 'Gravel')]);
    const A = await open(wins, 'l2');
    const before = await gBoxes(A);
    await noAccess();
    try {
      const n = A.ctl.reqs.length, r0 = refusedOf(A).length;
      await gPickTab(A, box(A, 't1', 'project_id'), 'Haul Job B');
      await until(async () => refusedOf(A).length > r0, 8000);
      await sleep(400);
      const b = await gBoxes(A);
      ok('refused: the job picker, the cursor still in the tab, shows Haul Job A (job-a)', b.inTab && JSON.stringify(b.job) === '["Haul Job A","job-a"]', [b, before]);
      ok('  the sub code picker shows its code again', JSON.stringify(b.sub) === JSON.stringify(before.sub) && Boolean(before.sub && before.sub[1]), [b.sub, before.sub]);
      await leave(A); await sleep(1200); await settle(A);
      const t1 = await stored('t1');
      ok('  one set, one refusal; stored on Haul Job A with Haul / Stone', posts(A, n).length === 1 && refusedOf(A).length === r0 + 1 && t1.project_id === JOB && t1.sub_code === 'Stone',
        [posts(A, n).map(r => [fieldsOf(r), r.status]), t1]);
    } finally { await access(); }
  });

  await section('TKG2 G5c: no access: a sub code picked with Tab, refused: the sub code picker shows the saved code at once; nothing sent again', async wins => {
    await gJob(JOB, 'Haul Job A', '9001', [gBid('b1', 'Stone'), gBid('b2', 'Gravel')]);
    const A = await open(wins, 'l2');
    const before = await gBoxes(A);
    await noAccess();
    try {
      const n = A.ctl.reqs.length, r0 = refusedOf(A).length;
      await gPickTab(A, A.page.locator('#tr-subcode-cell-t1 .cb-input'), 'Gravel');
      await until(async () => refusedOf(A).length > r0, 8000);
      await sleep(400);
      const b = await gBoxes(A);
      ok('refused: the sub code picker, the cursor still in the tab, shows the saved code', b.inTab && JSON.stringify(b.sub) === JSON.stringify(before.sub), [b, before]);
      await leave(A); await sleep(1200); await settle(A);
      const t1 = await stored('t1');
      ok('  one set, one refusal; stored Haul / Stone', posts(A, n).length === 1 && refusedOf(A).length === r0 + 1 && t1.sub_code === 'Stone', [posts(A, n).map(r => [fieldsOf(r), r.status]), t1]);
    } finally { await access(); }
  });

  await section('TKG3 G5c: level 2 with access: t1 moved to Haul Job B, archived since the page loaded, with Tab: refused; leaving the tab keeps t1\'s sub code on the server', async wins => {
    await gJob(JOB, 'Haul Job A', '9001', [gBid('b1', 'Stone'), gBid('b2', 'Gravel')]);
    const A = await open(wins, 'l2');
    await gJob(JOB2, 'Haul Job B', '9002', [gBid('b1', 'Stone'), gBid('b2', 'Gravel')], { archived: true });
    const n = A.ctl.reqs.length, r0 = refusedOf(A).length;
    await gPickTab(A, box(A, 't1', 'project_id'), 'Haul Job B');
    await until(async () => refusedOf(A).length > r0, 8000);
    await sleep(400);
    const b = await gBoxes(A);
    ok('(refused: the job change to an archived job)', refusedOf(A).length === r0 + 1, refusedOf(A).map(r => [r.status, r.body]));
    ok('  the sub code picker shows Haul / Stone again, the cursor still in the tab', b.inTab && Boolean(b.sub && b.sub[1] === 'Haul||Stone'), b);
    await leave(A); await sleep(1200); await settle(A);
    const t1 = await stored('t1');
    ok('  leaving the tab: nothing more sent; t1 stored on Haul Job A with Haul / Stone', posts(A, n).length === 1 && t1.project_id === JOB && t1.cost_code === 'Haul' && t1.sub_code === 'Stone',
      [posts(A, n).map(r => [fieldsOf(r), r.status]), t1]);
  });

  await section('TKG4 G5c R1: a job picked with Tab (refused: archived since the page loaded) while its sub code list is open with the cursor in it: the list offers Job A\'s codes again; Escape, Tab or a pick then write none of Job B\'s', async wins => {
    for (const then of ['Escape', 'Tab', 'a pick from the list']) {
      if (then !== 'Escape') await seed();
      await gJob(JOB, 'Haul Job A', '9001', [gBid('b1', 'Stone')]);
      await gJob(JOB2, 'Haul Job B', '9002', [gBid('b3', 'Fill')]);
      const A = await open(wins, 'l2');
      await gJob(JOB2, 'Haul Job B', '9002', [gBid('b3', 'Fill')], { archived: true });
      const h = rule(A, 'POST', /^\/api\/trucking/, 'hold');
      const n = A.ctl.reqs.length, r0 = refusedOf(A).length;
      await gPickTab(A, box(A, 't1', 'project_id'), 'Haul Job B');
      await Promise.race([h.came, sleep(5000)]);
      await sleep(300);
      const open0 = await gSubList(A), b0 = await gBoxes(A);
      ok(`${then}: (the job change out; the cursor in the sub code picker, its list offering Job B's codes)`, b0.inSub && Boolean(open0 && open0.includes('Haul||Fill')), [b0, open0]);
      h.go();
      await until(async () => refusedOf(A).length > r0, 8000);
      await sleep(400);
      const open1 = await gSubList(A), b1 = await gBoxes(A);
      ok(`  ${then}: refused: the open list offers Job A's codes (Haul / Stone), none of Job B's; the box shows Haul / Stone`, b1.inSub && Boolean(open1) && open1.includes('Haul||Stone') && !open1.includes('Haul||Fill')
        && b1.sub && b1.sub[1] === 'Haul||Stone', [b1, open1]);
      if (then === 'Escape') await A.page.keyboard.press('Escape');
      else if (then === 'Tab') await A.page.keyboard.press('Tab');
      else {
        const opt = A.page.locator('#tr-subcode-cell-t1 .cb-menu .cb-opt').first();
        await opt.click({ timeout: 3000 }).catch(e => console.log('    (the click: ' + e.message.slice(0, 120) + ')'));
      }
      await sleep(300);
      await leave(A); await sleep(1500); await settle(A);
      const t1 = await stored('t1'), r = await rowById('lk1');
      const b2 = await gBoxes(A);
      ok(`  ${then}: one set (the refused job); t1 and lk1 keep Haul / Stone on Haul Job A; the box shows them`, posts(A, n).length === 1 && t1.project_id === JOB && t1.cost_code === 'Haul' && t1.sub_code === 'Stone'
        && r && r.sub_code === 'Stone' && b2.sub && b2.sub[1] === 'Haul||Stone', [posts(A, n).map(x => [fieldsOf(x)]), t1, r && r.sub_code, b2.sub]);
      ok(`  ${then}: no page error`, A.errors.length === 0, A.errors);
    }
  });

  await section('TKG5 G5c: no access: a driver picked with Tab, refused: the driver picker, the cursor still in the tab, shows the saved driver at once; nothing sent again', async wins => {
    await putKey(PG.pre + 'lists', Object.assign({}, LISTS, { employees: LISTS.employees.concat([{ name: 'Test Driver Two', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' }]) }));
    const A = await open(wins, 'l2');
    await noAccess();
    try {
      const n = A.ctl.reqs.length, r0 = refusedOf(A).length;
      await gPickTab(A, box(A, 't2', 'driver'), 'Test Driver Two');
      await until(async () => refusedOf(A).length > r0, 8000);
      await sleep(400);
      const inTab = await A.page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest('#trucking-root')));
      ok('refused: the driver picker, the cursor still in the tab, shows Test Driver One again', inTab && await boxValue(A, 't2', 'driver') === 'Test Driver One' && (await local(A, 't2')).driver === 'Test Driver One',
        [inTab, await boxValue(A, 't2', 'driver'), posts(A, n).map(r => fieldsOf(r))]);
      await leave(A); await sleep(1200); await settle(A);
      ok('  one set, one refusal; stored Test Driver One', posts(A, n).length === 1 && refusedOf(A).length === r0 + 1 && (await stored('t2')).driver === 'Test Driver One',
        posts(A, n).map(r => [fieldsOf(r), r.status]));
      ok('  no page error', A.errors.length === 0, A.errors);
    } finally { await access(); }
  });

  await section('TKG6 G5c: a status change refused with the cursor on its select: the status\'s who and when show the saved change at once, and after leaving', async wins => {
    // t2 approved earlier by someone else: its who and when differ from a change made now.
    await putKey(TRUCK_KEY(), [TR('t1', 1, { project_id: JOB, tr_row_id: 'lk1', cost_code: 'Haul', sub_code: 'Stone' }),
      TR('t2', 2, { rate: '88', status: 'approved', status_changed_at: '2026-12-01T15:00:00.000Z', status_changed_by: 'Test Office' })]);
    const A = await open(wins, 'l2');
    const meta = () => A.page.evaluate(() => (document.getElementById('tr-status-meta-t2') || {}).textContent || '');
    const st = A.page.locator('#trucking-root select[data-tr-id="t2"][data-tr-field="status"]');
    const m1 = await meta();
    ok('(t2 shows its saved who and when: Test Office, Dec 1, 2026)', /^Test Office · Dec 1, 2026/.test(m1), m1);
    await noAccess();
    try {
      const n = A.ctl.reqs.length, r0 = refusedOf(A).length;
      await st.focus(); await A.page.keyboard.press('ArrowDown');
      await until(async () => refusedOf(A).length > r0, 8000);
      await sleep(400);
      const m2 = await meta(), v2 = await st.evaluate(el => [el.value, document.activeElement === el]);
      ok('refused: the select, the cursor still on it, shows approved, and the who and when the saved change at once', v2[0] === 'approved' && v2[1] && m2 === m1, { m1, m2, v2 });
      await leave(A); await sleep(1200); await settle(A);
      const s2 = await stored('t2');
      ok('  after leaving: the same; one set, one refusal; stored approved by Test Office', await meta() === m1 && posts(A, n).length === 1 && refusedOf(A).length === r0 + 1
        && s2.status === 'approved' && s2.status_changed_by === 'Test Office', [await meta(), posts(A, n).map(r => fieldsOf(r)), s2]);
      ok('  no page error', A.errors.length === 0, A.errors);
    } finally { await access(); }
  });

  await section('TKG7 G5c: a driver being picked as an answer brings another person\'s driver: the typing is kept (pickers are set in place only on a refusal); the pick then goes', async wins => {
    const more = n => ({ name: 'Test Driver ' + n, non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' });
    await putKey(PG.pre + 'lists', Object.assign({}, LISTS, { employees: LISTS.employees.concat([more('Two'), more('Three')]) }));
    const A = await open(wins, 'l2');
    const h = rule(A, 'POST', /^\/api\/trucking/, 'hold');
    const n = A.ctl.reqs.length;
    await type(A, 't1', 'notes', 'Gate code 5');
    const drv = box(A, 't1', 'driver');
    await drv.click();
    await Promise.race([h.came, sleep(5000)]);
    // Meanwhile another person makes t1's driver Test Driver Two.
    const list = await getKey(TRUCK_KEY());
    list.find(t => t && t.id === 't1').driver = 'Test Driver Two';
    await putKey(TRUCK_KEY(), list);
    await drv.fill(''); await drv.type('Test Driver Th', { delay: 40 });
    h.go();
    await until(async () => A.ctl.resps.some(r => r.m === 'POST' && r.url.startsWith(TRS) && r.status === 200), 8000);
    await sleep(500);
    const v = await drv.evaluate(el => [el.value, document.activeElement === el]);
    ok('the notes set answered with Test Driver Two: the driver picker, the cursor in it, keeps the typing (Test Driver Th)', v[0] === 'Test Driver Th' && v[1], [v, (await local(A, 't1')).driver]);
    await A.page.keyboard.press('Tab');
    await sleep(800); await leave(A); await sleep(800); await settle(A);
    const t1 = await stored('t1');
    ok('  the pick goes: two sets (the notes, the driver); stored Test Driver Three with the notes; the box shows it', posts(A, n).length === 2 && t1.driver === 'Test Driver Three' && t1.notes === 'Gate code 5'
      && await boxValue(A, 't1', 'driver') === 'Test Driver Three', [posts(A, n).map(r => fieldsOf(r)), t1.driver, t1.notes, await boxValue(A, 't1', 'driver')]);
    ok('  no page error', A.errors.length === 0, A.errors);
  });

  await section('TK8 R: + New Entry, a job pick and the ✕ keep the wide table\'s sideways scroll', async wins => {
    const A = await open(wins, 'l2');
    const scrollTo = x => A.page.evaluate(v => { const d = document.querySelector('#trucking-root div[style*="overflow-x:auto"]'); d.scrollLeft = v; return d.scrollLeft; }, x);
    const scrolled = () => A.page.evaluate(() => document.querySelector('#trucking-root div[style*="overflow-x:auto"]').scrollLeft);
    // Pressed in the page (a click by the test would scroll the button into view first).
    const press = sel => A.page.evaluate(s => { const b = document.querySelector(s); if (b) b.click(); return Boolean(b); }, sel);
    const steps = [
      ['+ New Entry', () => A.page.evaluate(() => { const b = [...document.querySelectorAll('#trucking-root button')].find(x => /New Entry/.test(x.textContent)); b.click(); })],
      ['a job pick', () => pick(A, 't2', 'project_id', 'Haul Job B', JOB2)],
      ['the ✕', async () => {
        await press('#trucking-root .del-btn[data-tr-id="t2"]');
        await A.page.waitForSelector('.del-confirm .dc-yes', { timeout: 5000 });
        await press('.del-confirm .dc-yes');
      }],
    ];
    for (const [what, step] of steps) {
      const at = await scrollTo(300);
      await step();
      await sleep(400); await settle(A);
      ok(`${what}: the table still scrolled sideways (300)`, at === 300 && await scrolled() === 300, { at, scrollLeft: await scrolled() });
    }
    ok('  (the ✕ was made: ticket 2 deleted)', !(await stored('t2')));
    ok('no page error', A.errors.length === 0, A.errors);
  });
}

(async () => {
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    for (const k of WANT) {
      PG = PAGES[k];
      console.log(`\n════ ${PG.file} (${PG.div}) ════`);
      await runPage();
    }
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
