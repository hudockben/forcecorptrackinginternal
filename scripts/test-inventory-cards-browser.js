#!/usr/bin/env node
'use strict';
/**
 * The Infill Inventory tab's Running Inventory cards, its Totals row and an
 * open Monthly & Annual Breakdown follow a change as it is made, in place
 * (SFX-10, f670 PR 4), in a real browser: windows of the Turf page
 * (tracker.html), each in its own browser context, over the real data (the
 * inventory list and its ops), daily-row, trucking and purchase-order
 * handlers, the real sign-in (levels read from users at every request) and a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-inventory-cards-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      INV_CARDS_ONLY=C1,C4 runs only those sections)
 *
 * Before: the cards and the Totals row were worked out only when the whole
 * tab was drawn, so a typed change or a pick (other than the job) left them
 * showing the old figures until the tab was next drawn (the minute's read
 * draws nothing when only the server's stamps differ).
 *
 * The minute's timers (setInterval of a minute or more) are held. Typing is
 * the keyboard's, picks are the selects' own. The tab's full draws are counted
 * (renderInventoryTab wrapped after the first).
 *
 * R: a regression, failing on 32d2e24b and passing with _invSummaryRefresh.
 *   C1  R  level 3 and admin: typed bags move the cards and the Totals at
 *           once, before the pause and the save; the same box keeps the
 *           cursor and what was typed, the same Totals row, the table's
 *           sideways scroll; no draw of the tab and nothing sent while typing;
 *           then hours, a rubber type pick and an employee pick, each at once
 *   C2  R  a pick that adds a rubber type card, so the card row wraps, with
 *           the page scrolled down to the row: the picker stays where it was
 *           on screen (the browser's scroll anchoring holds the view)
 *   C3  R  the Monthly & Annual Breakdown, open, follows a typed change
 *   C4  R  a change refused (the login lowered to level 2): the Totals follow
 *           the typing, then go back with the box (a refresh from the
 *           listeners alone would leave the refused figure)
 *   C5  R  a filter on: the Totals count the rows on screen only; a row your
 *           change moves out of the filter stays on screen, and counted,
 *           until the next draw
 *   C6  R  an entry deleted on another screen while you type in it: its card
 *           figures go at once; the tab is drawn once the cursor leaves
 *   C7     (guard) below level 3: no cards and no entries, the refresh draws
 *           nothing there
 *   C8  R  the Totals as drawn to the cent: three entries whose labour adds
 *           up to half a cent ($514.735). A change typed moves the Totals at
 *           once; typed back, and a keystroke that changes nothing, they say
 *           what the draw says ($514.73), the same after the answer and after
 *           the tab is drawn again (added up in another order than the
 *           draw's, the same figures can round to $514.74)
 *
 * Invented, round data only: company TSTINVC, jobs "Sample Field Job A"/"B",
 * "Test Foreman One", "Sample Supplier A", inventory INV-0007 and INV-0008
 * (and INV-0009 … for the card row that wraps; INV-0021 … INV-0023, with
 * made-up rates, for the cent).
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

process.env.JWT_SECRET = 'inventory-cards-browser-secret';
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
  po:       require(path.join(ROOT, 'api/purchase-orders.js')),
};
const ONLY = (process.env.INV_CARDS_ONLY || '').split(',').map(x => x.trim()).filter(Boolean);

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

const CO = 'TSTINVC';
const D = 'turf';
const INV_KEY = 'fct_inventory';

// ── Who signs in ─────────────────────────────────────────────────────────
// [username, users.role, the division's level, the division]
const PEOPLE = {
  l2:    ['invc.l2',    'level2', 'level2', 'turf'],
  l3:    ['invc.l3',    'level3', 'level3', 'turf'],
  l3b:   ['invc.l3b',   'level3', 'level3', 'turf'],
  admin: ['invc.admin', 'admin',  'admin',  'turf'],
};
const USERS = {};
const setLevel = (who, level) => q('UPDATE users SET division_roles = $1::jsonb WHERE company_code = $2 AND username = $3',
  [JSON.stringify({ [PEOPLE[who][3]]: level }), CO, PEOPLE[who][0]]);

const TABLES = ['daily_tracking', 'trucking_entries', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts', 'inventory_items',
  'po_deliveries', 'purchase_orders'];
async function clear() {
  for (const t of TABLES) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
}
async function wipe() {
  await clear();
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')`,
  [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => ((await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]))[0] || {}).value;
const stored = async id => ((await getKey(INV_KEY)) || []).find(e => e && e.id === id) || null;

const TYPES = ['SBR', 'EPDM', 'TPE', 'Cork', 'Coated SBR'];
const LISTS = {
  employees: [{ name: 'Test Foreman One', job_class: 'Laborer', non_prevailing_rate: 30, prevailing_rate: 45 }],
  equipment: [{ name: 'Sample Loader 1', unit_cost: 95 }],
  suppliers: [{ name: 'Sample Supplier A' }],
  job_classes: ['Laborer'],
  infill_types: TYPES,
  _crm_lists_seeded: true,
};
// INV-0007 (on Job A: a withdrawal of 4 bags) and INV-0008 (no job: 4 bags produced, 8 hours at $20).
const INV = (id, n, extra) => Object.assign({ id, inv_number: 'INV-' + String(n).padStart(4, '0'), project_id: '', inv_row_id: null, date: '2026-12-10',
  employee: 'Test Foreman One', job_class: 'Laborer', rate: '20', hours: '8', rubber_type: 'SBR', bags_produced: '4', total_poundage: '8000',
  equipment: 'Turf Machine', equip_unit_cost: '', equip_hours: '', material: '', supplier: '', po_num: '', units_purchased: '', unit_cost: '10' }, extra);
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Company A', '{turf,paving}')`, [CO]);
  for (const [k, [username, role, level, div]] of Object.entries(PEOPLE)) {
    const roles = { [div]: level };
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4) RETURNING id`,
      [username, CO, role, JSON.stringify(roles)]))[0].id;
    const claims = { userId: id, username, name: 'Test ' + k.toUpperCase(), companyCode: CO, role, divisionRoles: roles };
    USERS[k] = { userId: id, div, token: jwt.sign(claims, process.env.JWT_SECRET),
      page: Object.assign({ id, allowedDivisions: [div], isPlatformAdmin: false }, claims) };
  }
}
async function seed(entries) {
  await clear();
  for (const [id, name, num] of [['job-a', 'Sample Field Job A', '9001'], ['job-b', 'Sample Field Job B', '9002']]) {
    await putKey('fct_project_' + id, { id, 'project-name': name, name, 'job-number': num, status: 'In Progress', bidItems: [] });
  }
  await putKey('fct_projects_index', { ids: ['job-a', 'job-b'], _ts: 1000 });
  await putKey('fct_lists', LISTS);
  await putKey(INV_KEY, entries || [INV('n1', 7, { project_id: 'job-a', inv_row_id: 'ik1' }), INV('n2', 8, {})]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, rate, labor_hours, equipment,
             equip_unit_cost, equip_hours, material, units_purchased, unit_cost, material_cost, quantity, created_at, updated_at)
           VALUES ('ik1', 'job-a', $1, $2, '2026-12-10', 'Test Foreman One', 'Laborer', 20, 8, 'Turf Machine', 0, 0, 'SBR Rubber Infill',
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
async function openWindow(who, { viewport = { width: 1400, height: 900 } } = {}) {
  const ctx = await browser.newContext({ locale: 'en-US', viewport });
  const page = await ctx.newPage();
  const errors = [];
  const ctl = { reqs: [], out: 0 };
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
    window.__draws = 0;
  }, { t: u.token, user: u.page, div: u.div });
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname, m = req.method();
    ctl.reqs.push({ m, url: p + url.search });
    ctl.out++;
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
      ctl.out--; return;
    }
    const out = await runHandler(handler, req, query);
    await route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
    ctl.out--;
  });
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 40000 });
  await page.waitForFunction(() => typeof projectsList === 'undefined' || typeof _drHistoryIn !== 'function' || projectsList.every(p => _drHistoryIn(p)),
    null, { timeout: 40000 });
  const win = { who, ctx, page, errors, ctl };
  await settle(win, 400);
  await page.waitForFunction(() => typeof _inventoryLoaded !== 'undefined' && _inventoryLoaded, null, { timeout: 20000 });
  await page.evaluate(() => document.querySelector('.tab-btn[data-tab="inventory"]').click());
  await page.waitForFunction(() => document.querySelectorAll('#inventory-root [data-inv-field="hours"]').length > 0, null, { timeout: 15000 });
  // The tab's full draws from here on (renderInventoryTab is a global function).
  await page.evaluate(() => {
    const orig = window.renderInventoryTab;
    window.renderInventoryTab = function () { window.__draws++; return orig.apply(this, arguments); };
  });
  await settle(win, 300);
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  return win;
}
async function settle(win, extra = 150, ms = 15000) {
  await until(async () => win.ctl.out === 0 && await win.page.evaluate(() => (typeof _invOpsOwed !== 'function' || !_invOpsOwed())
    && !Object.keys(typeof _drSavePending !== 'undefined' ? _drSavePending || {} : {}).length
    && !Object.keys(typeof _drRowWrites !== 'undefined' ? _drRowWrites : {}).length).catch(() => false), ms);
  await sleep(extra);
}
const writes = (win, from = 0) => win.ctl.reqs.slice(from).filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url);
const sel = (id, field) => `#inventory-root [data-inv-id="${id}"][data-inv-field="${field}"]`;
const boxValue = (win, id, field) => win.page.evaluate(s => { const el = document.querySelector(s); return el ? el.value : null; }, sel(id, field));
async function type(win, id, field, text) {
  const b = win.page.locator(sel(id, field));
  await b.click();
  if (await b.getAttribute('type') === 'date') { await b.fill(String(text)); return; }
  await b.fill('');
  await b.type(String(text), { delay: 60 });
}
const leave = win => win.page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
const pick = (win, id, field, value) => win.page.selectOption(sel(id, field), String(value));
// What the tab shows: each card (type, in stock, produced, used, lbs) and the Totals row's cells.
const view = win => win.page.evaluate(() => {
  const root = document.getElementById('inventory-root');
  const label = [...root.querySelectorAll('div')].find(d => d.textContent.trim() === 'Running Inventory by Rubber Type');
  const box = label ? label.nextElementSibling : null;
  const cards = box ? [...box.children].map(c => c.innerText.replace(/\s+/g, ' ').trim()) : [];
  const big = [...root.querySelectorAll('table')].find(t => /2600px/.test(t.getAttribute('style') || ''));
  const tot = big ? big.querySelector('thead tr') : null;
  const cells = tot ? [...tot.children].map(c => c.textContent.trim()).filter(Boolean) : [];
  const rows = big ? big.querySelectorAll('tbody [data-inv-field="hours"]').length : 0;
  const a = document.activeElement;
  return { cards, totals: cells.join(' | '), rows, draws: window.__draws, focus: a && a.dataset ? (a.dataset.invId || '') + '.' + (a.dataset.invField || '') : '' };
});
const card = (v, type) => v.cards.find(c => c.startsWith(type + ' ')) || '';
// Marks the box with the cursor, the Totals row and the table box, and scrolls the table sideways.
const mark = (win, scrollLeft = 700) => win.page.evaluate(sl => {
  const a = document.activeElement; if (a) a.__kept = 'kept';
  const big = [...document.querySelectorAll('#inventory-root table')].find(t => /2600px/.test(t.getAttribute('style') || ''));
  const tr = big && big.querySelector('thead tr'); if (tr) tr.__kept = 'kept';
  const box = big && big.parentElement; if (box) { box.scrollLeft = sl; box.__kept = 'kept'; }
  return box ? box.scrollLeft : -1;
}, scrollLeft);
const kept = win => win.page.evaluate(() => {
  const a = document.activeElement;
  const big = [...document.querySelectorAll('#inventory-root table')].find(t => /2600px/.test(t.getAttribute('style') || ''));
  const tr = big && big.querySelector('thead tr'), box = big && big.parentElement;
  return { box: Boolean(a && a.__kept === 'kept'), value: a ? a.value : null, totalsRow: Boolean(tr && tr.__kept === 'kept'),
    table: Boolean(box && box.__kept === 'kept'), scrollLeft: box ? box.scrollLeft : -1 };
});
async function section(title, fn, entries) {
  if (ONLY.length && !ONLY.includes(title.split(' ')[0])) return;
  console.log(`\n── ${title}`);
  const wins = [];
  try { await seed(entries); await fn(wins); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err).toString().slice(0, 1500)); }
  for (const w of wins) await w.ctx.close().catch(() => {});
}
const open = async (wins, who, opts) => { const w = await openWindow(who, opts); wins.push(w); return w; };

async function run() {
  await setUp();

  for (const who of ['l3', 'admin']) {
    await section(`C1 R (${who}): typed bags, hours and picks move the cards and the Totals at once; the cursor, the row and the scroll stay`, async wins => {
      const A = await open(wins, who);
      const v0 = await view(A);
      ok('(as loaded: one SBR card, 4 produced and 4 used; Totals 16 h, $320, 4 bags, 8,000 lbs)', v0.cards.length === 1 && /4 produced/.test(card(v0, 'SBR'))
        && /4 used/.test(card(v0, 'SBR')) && v0.totals === 'Totals | 16 | $320.00 | 4 | 8,000 | — | — | — | $320.00', v0);
      await A.page.locator(sel('n2', 'bags_produced')).click();
      const sl = await mark(A);
      const n = A.ctl.reqs.length;
      await A.page.keyboard.press('End');
      await A.page.keyboard.press('Backspace');
      await A.page.keyboard.type('30', { delay: 60 });
      const v1 = await view(A), k1 = await kept(A);
      ok('typed 30 in INV-0008\'s bags (before the pause): the SBR card says 26 in stock, 30 produced, 60,000 lbs at once',
        card(v1, 'SBR').startsWith('SBR 26 bags in stock') && /30 produced/.test(card(v1, 'SBR')) && /60,000 lbs total/.test(card(v1, 'SBR')), v1.cards);
      ok('  the Totals row says 30 bags and 60,000 lbs at once', v1.totals === 'Totals | 16 | $320.00 | 30 | 60,000 | — | — | — | $320.00', v1.totals);
      ok('  no draw of the tab: the same box keeps the cursor and "30", the same Totals row, the table keeps its sideways scroll',
        v1.draws === v0.draws && k1.box && k1.value === '30' && k1.totalsRow && k1.table && k1.scrollLeft === sl, [v1.draws, v0.draws, k1]);
      ok('  nothing sent while typing (the refresh sends nothing)', writes(A, n).length === 0, writes(A, n));
      await sleep(1200); await settle(A);
      ok('  stored after the pause: bags 30, poundage 60000', (await stored('n2')).bags_produced === '30' && (await stored('n2')).total_poundage === '60000',
        await stored('n2'));
      const v1b = await view(A);
      ok('  the answer leaves the figures as they were (30 bags counted once)', v1b.totals === v1.totals && card(v1b, 'SBR') === card(v1, 'SBR'), [v1b.totals, v1b.cards]);
      await type(A, 'n1', 'hours', '10');
      const v2 = await view(A);
      ok('INV-0007\'s hours 8 → 10: the Totals say 18 h, $360 at once', v2.totals.startsWith('Totals | 18 | $360.00 |') && v2.totals.endsWith('| $360.00'), v2.totals);
      await leave(A); await sleep(400); await settle(A);
      await pick(A, 'n2', 'rubber_type', 'EPDM');
      const v3 = await view(A);
      ok('a rubber type pick (INV-0008 to EPDM): an EPDM card with 30 produced, the SBR card left with 4 used, at once, no draw',
        card(v3, 'EPDM').startsWith('EPDM 30 bags in stock') && card(v3, 'SBR').startsWith('SBR -4 bags in stock') && /0 produced/.test(card(v3, 'SBR'))
        && v3.draws === v2.draws, [v3.cards, v3.draws, v2.draws]);
      await settle(A);
      await pick(A, 'n1', 'employee', 'Test Foreman One');
      const v4 = await view(A);
      ok('an employee pick (its rate, 30, filled in): the Totals EE $ say $460 at once (30 × 10 + 20 × 8), no draw',
        v4.totals.startsWith('Totals | 18 | $460.00 |') && v4.totals.endsWith('| $460.00') && v4.draws === v2.draws, [v4.totals, v4.draws]);
      await settle(A);
      ok('  stored: INV-0008 EPDM, INV-0007 rate 30', (await stored('n2')).rubber_type === 'EPDM' && String((await stored('n1')).rate) === '30',
        [await stored('n1'), await stored('n2')]);
      ok('no page error', A.errors.length === 0, A.errors);
    });
  }

  // Four rubber types make four cards, the most a 900 px window's card row holds; INV-0008 shares SBR with others, so a fifth
  // type picked on it adds a card that wraps to a second line. Twelve more entries make the page long enough to scroll to the row.
  const WRAP = [INV('n1', 7, { project_id: 'job-a', inv_row_id: 'ik1' }), INV('n2', 8, {}),
    INV('n3', 9, { rubber_type: 'EPDM' }), INV('n4', 10, { rubber_type: 'TPE' }), INV('n5', 11, { rubber_type: 'Cork' })];
  for (let i = 0; i < 12; i++) WRAP.push(INV('m' + i, 12 + i, {}));
  await section('C2 R: a pick that adds a card, so the card row wraps, the page scrolled down to the row: the picker stays where it was on screen', async wins => {
    const A = await open(wins, 'l3', { viewport: { width: 900, height: 500 } });
    const before = await A.page.evaluate(s => {
      const el = document.querySelector(s);
      el.focus();
      const cards = document.getElementById('inventory-root').querySelector('[data-inv-id]') ? [...document.querySelectorAll('#inventory-root div')]
        .find(d => d.textContent.trim() === 'Running Inventory by Rubber Type').nextElementSibling : null;
      const cardsBottom = cards.getBoundingClientRect().bottom + window.scrollY;
      const elTop = el.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(cardsBottom + 40, elTop - 260));
      return { scrollY: window.scrollY, cardsBottom, cardsHeight: cards.getBoundingClientRect().height, top: el.getBoundingClientRect().top,
        tall: document.documentElement.scrollHeight, inner: window.innerHeight, nCards: cards.children.length,
        oneLine: new Set([...cards.children].map(c => c.offsetTop)).size === 1 };
    }, sel('n2', 'rubber_type'));
    ok('(the page scrolled down to INV-0008\'s row, the cards above the window; four cards in one line)', before.scrollY > before.cardsBottom
      && before.top > 0 && before.top < before.inner && before.nCards === 4 && before.oneLine, before);
    await pick(A, 'n2', 'rubber_type', 'Coated SBR');
    await A.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const after = await A.page.evaluate(s => {
      const el = document.querySelector(s);
      const cards = [...document.querySelectorAll('#inventory-root div')].find(d => d.textContent.trim() === 'Running Inventory by Rubber Type').nextElementSibling;
      return { scrollY: window.scrollY, top: el.getBoundingClientRect().top, cardsHeight: cards.getBoundingClientRect().height, nCards: cards.children.length,
        focus: document.activeElement === el, value: el.value, draws: window.__draws };
    }, sel('n2', 'rubber_type'));
    console.log(`      (window scrolled ${before.scrollY} → ${after.scrollY}; the picker's top ${Math.round(before.top)} → ${Math.round(after.top)} px; the cards ${Math.round(before.cardsHeight)} → ${Math.round(after.cardsHeight)} px tall)`);
    ok('the pick adds a fifth card at once, which wraps to a second line (the card row taller)', after.nCards === 5 && after.cardsHeight > before.cardsHeight + 20,
      [before.cardsHeight, after]);
    ok('  the picker stays where it was on screen (within 2 px), still holding the cursor and "Coated SBR", no draw of the tab',
      Math.abs(after.top - before.top) <= 2 && after.focus && after.value === 'Coated SBR' && after.draws === 0, { before, after });
    await settle(A);
    ok('no page error', A.errors.length === 0, A.errors);
  }, WRAP);

  await section('C3 R: the Monthly & Annual Breakdown, open, follows a typed change', async wins => {
    const A = await open(wins, 'l3');
    await A.page.evaluate(() => { _invBreakdownOpen = true; _invYear = 2026; renderInventoryTab(); });
    await settle(A, 200);
    const bd = () => A.page.evaluate(() => {
      const t = [...document.querySelectorAll('#inventory-root table')].find(x => /^\s*December/.test(x.innerText));
      return t ? t.innerText.replace(/\s+/g, ' ').slice(0, 300) : '(no December table)';
    });
    const b0 = await bd();
    ok('(as drawn: December shows SBR 1 entry, 8 h, $160, 4 bags, 8,000 lbs)', /SBR 1 8 \$160\.00 1 4 8,000/.test(b0), b0.slice(0, 200));
    const d0 = (await view(A)).draws;
    await type(A, 'n2', 'bags_produced', '30');
    const b1 = await bd();
    ok('typed 30 in INV-0008\'s bags: December shows SBR 30 bags, 60,000 lbs at once, no draw of the tab',
      /SBR 1 8 \$160\.00 1 30 60,000/.test(b1) && (await view(A)).draws === d0, b1.slice(0, 200));
    await leave(A); await settle(A);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('C4 R: a change refused (the login lowered to level 2): the Totals follow the typing, then go back with the box', async wins => {
    const A = await open(wins, 'l3');
    await setLevel('l3', 'level2');
    try {
      await type(A, 'n1', 'rate', '50');
      const v1 = await view(A);
      ok('while typed: the Totals EE $ say $560 (50 × 8 + 20 × 8)', v1.totals.startsWith('Totals | 16 | $560.00 |'), v1.totals);
      await sleep(1500); await settle(A);
      const v2 = await view(A);
      ok('refused: the box back at 20, the Totals back at $320 (the cursor still in the box)', await boxValue(A, 'n1', 'rate') === '20'
        && v2.totals === 'Totals | 16 | $320.00 | 4 | 8,000 | — | — | — | $320.00' && v2.focus === 'n1.rate', [await boxValue(A, 'n1', 'rate'), v2]);
      ok('  stored rate still 20', String((await stored('n1')).rate) === '20');
    } finally {
      await setLevel('l3', 'level3');
    }
    await leave(A); await settle(A);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('C5 R: a filter on: the Totals count the rows on screen; a row moved out of the filter stays, and is counted, until the next draw', async wins => {
    const A = await open(wins, 'l3');
    // Only INV-0007 on screen (its job's rows).
    await A.page.evaluate(() => { invFilters = { project_id: new Set(['Sample Field Job A']) }; renderInventoryTab(); });
    await settle(A, 200);
    const v0 = await view(A);
    ok('(one row on screen: the Totals are INV-0007\'s alone, 8 h and $160)', v0.rows === 1 && v0.totals.startsWith('Totals | 8 | $160.00 |'), v0);
    await type(A, 'n1', 'hours', '10');
    const v1 = await view(A);
    ok('INV-0007\'s hours to 10: the Totals say 10 h and $200 at once (the row on screen; not 18 h, the rows off it too)',
      v1.totals.startsWith('Totals | 10 | $200.00 |') && v1.rows === 1, v1.totals);
    ok('  the cards count every entry, filtered or not (SBR: 4 produced, 4 used)', /4 produced/.test(card(v1, 'SBR')) && /4 used/.test(card(v1, 'SBR')), v1.cards);
    await leave(A); await settle(A);
    // Both rows on screen (their date), then INV-0008 dated out of the filter.
    await A.page.evaluate(() => { invFilters = { date: new Set(['2026-12-10']) }; renderInventoryTab(); });
    await settle(A, 200);
    await type(A, 'n2', 'date', '2026-12-11');
    await sleep(200);
    await type(A, 'n2', 'hours', '9');
    const v2 = await view(A);
    ok('INV-0008 dated out of the filter, then its hours to 9: both rows still on screen, both counted (19 h at once)',
      v2.rows === 2 && v2.totals.startsWith('Totals | 19 |'), [v2.rows, v2.totals]);
    await leave(A); await settle(A);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('C6 R: an entry deleted on another screen while you type in it: its figures leave the cards and the Totals at once; the tab drawn once the cursor leaves', async wins => {
    const A = await open(wins, 'l3');
    const r = await other.remove('n2');
    ok('(another login removes INV-0008)', r.statusCode === 200, r.body);
    await type(A, 'n2', 'hours', '9');
    await sleep(1500); await settle(A);
    const v1 = await view(A);
    ok('your change answered "deleted on another screen": the SBR card says 0 produced at once, the cursor still in the box',
      /0 produced/.test(card(v1, 'SBR')) && v1.focus === 'n2.hours', [v1.cards, v1.focus]);
    ok('  the Totals count INV-0007 alone (8 h, $160), though the row waits on screen for the cursor', v1.totals.startsWith('Totals | 8 | $160.00 |') && v1.rows === 2,
      [v1.totals, v1.rows]);
    const d1 = v1.draws;
    await leave(A); await sleep(700); await settle(A);
    const v2 = await view(A);
    ok('  the cursor gone: the tab drawn, INV-0008\'s row off it', v2.draws > d1 && v2.rows === 1, [v2.draws, d1, v2.rows]);
    ok('no page error', A.errors.length === 0, A.errors);
  });

  await section('C7 (guard): below level 3: no cards and no entries; the refresh draws nothing there', async wins => {
    const ctx = await browser.newContext({ locale: 'en-US' });
    const page = await ctx.newPage();
    wins.push({ ctx });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const u = USERS.l2;
    await page.addInitScript(({ t, user }) => {
      localStorage.setItem('fct_token', t); localStorage.setItem('fct_user', JSON.stringify(user)); localStorage.setItem('fct_division', 'turf');
    }, { t: u.token, user: u.page });
    await page.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.goto((await BASE) + '/tracker.html');
    await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 40000 }).catch(() => {});
    await sleep(800);
    const res = await page.evaluate(() => {
      const had = typeof _invSummaryRefresh === 'function';
      const prev = activeTab;
      if (had) { activeTab = 'inventory'; _invSummaryRefresh(); activeTab = prev; }
      const shown = (() => { const b = document.querySelector('.tab-btn[data-tab="inventory"]'); return Boolean(b && b.offsetParent !== null); })();
      return { had, shown, cards: Boolean(document.getElementById('inv-summary')), totals: Boolean(document.getElementById('inv-totals')),
        root: (document.getElementById('inventory-root') || {}).innerHTML || '', entries: (typeof inventoryEntries === 'undefined' ? [] : inventoryEntries).length };
    });
    ok('a level 2 page: no Infill Inventory tab, no entries, no cards and no Totals drawn, even when the refresh is called', !res.shown && res.entries === 0
      && !res.cards && !res.totals && res.root === '', res);
    ok('no page error', errors.length === 0, errors);
  });

  // Labour $23.47 × 8 h + $23.47 × 10 h + $36.91 × 2.5 h = $514.735: newest first (the draw's order) the sum rounds to $514.73,
  // oldest first to $514.74. No bags, no equipment, no material, so the Job $ cell is the labour too.
  const CENT = [INV('c1', 21, { rate: '23.47', hours: '8', bags_produced: '', total_poundage: '', unit_cost: '' }),
    INV('c2', 22, { rate: '23.47', hours: '10', bags_produced: '', total_poundage: '', unit_cost: '' }),
    INV('c3', 23, { rate: '36.91', hours: '2.5', bags_produced: '', total_poundage: '', unit_cost: '' })];
  await section('C8 R: the Totals as drawn to the cent: typed back, or a keystroke that changes nothing, they say what the draw says', async wins => {
    const A = await open(wins, 'l3');
    const drawn = 'Totals | 20.5 | $514.73 | — | — | — | — | — | $514.73';
    const v0 = await view(A);
    ok('(as drawn: 20.5 h, $514.73)', v0.totals === drawn && v0.rows === 3, v0);
    await A.page.locator(sel('c3', 'hours')).click();
    await A.page.keyboard.press('End');
    await A.page.keyboard.press('Backspace');
    await A.page.keyboard.press('Backspace');
    const v1 = await view(A);
    ok('INV-0023\'s hours 2.5 → 2: the Totals say 20 h, $496.28 at once', v1.totals === 'Totals | 20 | $496.28 | — | — | — | — | — | $496.28', v1.totals);
    await A.page.keyboard.type('.5', { delay: 60 });
    const v2 = await view(A);
    ok('  typed back to 2.5: the Totals say $514.73 again, as drawn (not $514.74)', v2.totals === drawn && await boxValue(A, 'c3', 'hours') === '2.5',
      [v2.totals, drawn]);
    await A.page.locator(sel('c1', 'hours')).click();
    await A.page.keyboard.press('End');
    await A.page.keyboard.press('Backspace');
    await A.page.keyboard.type('8', { delay: 60 });
    const v3 = await view(A);
    ok('a keystroke that changes nothing (INV-0021\'s 8 typed again): the Totals as drawn, no draw of the tab', v3.totals === drawn && v3.draws === v0.draws,
      [v3.totals, v3.draws, v0.draws]);
    await leave(A); await sleep(1200); await settle(A);
    const v4 = await view(A);
    ok('  after the answer: still as drawn', v4.totals === drawn, v4.totals);
    await A.page.evaluate(() => document.querySelector('.tab-btn[data-tab="home"]').click());
    await sleep(300);
    await A.page.evaluate(() => document.querySelector('.tab-btn[data-tab="inventory"]').click());
    await A.page.waitForFunction(() => document.querySelectorAll('#inventory-root [data-inv-field="hours"]').length > 0, null, { timeout: 15000 });
    await settle(A, 300);
    const v5 = await view(A);
    ok('  the tab drawn again: $514.73, the same', v5.totals === drawn && v5.draws > v0.draws, [v5.totals, v5.draws]);
    ok('  stored: the hours as they were (8, 10, 2.5)', String((await stored('c1')).hours) === '8' && String((await stored('c2')).hours) === '10' && String((await stored('c3')).hours) === '2.5',
      [await stored('c1'), await stored('c3')]);
    ok('no page error', A.errors.length === 0, A.errors);
  }, CENT);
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
