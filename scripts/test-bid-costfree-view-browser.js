#!/usr/bin/env node
'use strict';
/**
 * Turf level 2's Bid Items: the bid without its money, in a real browser,
 * saving through the real handlers (/api/data and /api/bid-items), the real
 * sign-in (a real token, the users row read on every request) and a real
 * Postgres.
 *
 *   - Level 2 opens Bid Items: twelve cells to every row, head and totals
 *     included; no dollar figure in the view's text or title attributes but
 *     the Contract Value; no Unit Cost box; no PDF, XLSX, Email, Copy Bid or
 *     Procore import; the off-bid badge counts cost codes without a figure;
 *     the ✕ only on a line with no price, and a cost code's ✕ only where none
 *     of its lines has one.
 *   - Level 2 edits from the copy it read while a level 3 prices: the level 2
 *     changes a quantity, a start date and Plan / Day, adds a change order and
 *     a line, and removes a line with no price; in between, a level 3 changes
 *     another line's price and adds a priced line. Every one of them is
 *     stored: the level 3's prices and line, the level 2's edits.
 *   - Level 2, at a desk and on a 390 x 844 phone, types a quantity, waits for
 *     its save's answer (the line priced by a level 3 since), then clicks the
 *     next line's quantity and types 777: the 777 is stored, the cursor stays
 *     in that box, and the line priced since is drawn locked once the cursor
 *     leaves the boxes.
 *   - From the console at level 2, the Copy Bid and Procore import dialogs, a
 *     price typed through updateBidItem and the removal of a priced line
 *     change nothing.
 *   - A page opened at level 3 whose login is then moved down to level 2
 *     types a price: refused, with the Reload banner, and the price stays.
 *   - (control) Level 3 sees the whole view and prices a line.
 *
 * Daily rows are answered here (one booked off the bid, for the badge); the
 * job, its bid and its lines are the server's, which sends level 2 no price
 * (each line marked priced where it has one: api/lib/money-redact.js).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-bid-costfree-view-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'bid-costfree-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'BIDCOSTFREE';

const pool = new Pool({ connectionString: URL_, max: 8 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const orig = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const { accessFromRow } = require(path.join(ROOT, 'api/lib/auth.js'));
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  bid:  require(path.join(ROOT, 'api/bid-items.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(150); } return false; }
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const norm = s => String(s || '').replace(/,/g, '');
const dollars = s => [...norm(s).matchAll(/\$\s?(-?\d+(?:\.\d+)?)/g)].map(m => m[1]);
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

// ── People ─────────────────────────────────────────────────────────────────
const PEOPLE = { T_L2: 'level2', T_L3: 'level3', T_DOWN: 'level3' };
const U = {};
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const t of ['bid_items', 'purchase_orders', 'procurement_items', 'daily_tracking']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not there: nothing of ours */ }
  }
  try { await q(`DELETE FROM projects WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Bid Cost Free', $2)`, [CO, ['turf']]);
  for (const [name, level] of Object.entries(PEOPLE)) {
    const roles = { turf: level };
    const username = name.toLowerCase().replace(/_/g, '.') + '.bcf';
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
      VALUES ($1, $2, 'x', $3, false, $4::jsonb) RETURNING id`, [username, CO, level, JSON.stringify(roles)]);
    const access = accessFromRow({ role: level, division_roles: roles, is_platform_admin: false, allowed_divisions: ['turf'] });
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, ...access }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token, user: { username, companyCode: CO, companyName: 'Bid Cost Free', ...access } };
  }
}

// ── The job: two priced lines under one cost code, one unpriced under another ──
const JOB = 'bcf1';
const A = 'bcf-a', B = 'bcf-b', UNPRICED = 'bcf-u';
const CONTRACT = '250000';
const PRICE_A = '5.17', PRICE_B = '9.43', PRICE_B_L3 = '11.59', PRICE_C_L3 = '3.29';
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value;
const stored = async () => (await getKey('fct_project_' + JOB)) || {};
const line = async id => ((await stored()).bidItems || []).find(b => b.id === id) || null;
async function seedJob() {
  await putKey('fct_projects_index', { ids: [JOB], _ts: Date.now() - 60000 });
  await putKey('fct_project_' + JOB, {
    id: JOB, 'project-name': 'Birch Run Fields', 'job-number': 'BCF-7', status: 'In Progress', 'contract-amount': CONTRACT,
    'start-date': day(60), 'end-date': day(-90),
    bidItems: [
      { id: A, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: PRICE_A, change_orders: [] },
      { id: B, cost_code: 'Turf', sub_code: 'Infill', unit: 'TN', quantity: '200', unit_cost: PRICE_B, change_orders: [] },
      { id: UNPRICED, cost_code: 'Prep', sub_code: 'Layout', unit: 'LS', quantity: '1', unit_cost: '', change_orders: [] },
    ],
  });
  await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'Birch Run Fields') ON CONFLICT (id) DO NOTHING`, [JOB, CO]);
}
// One row on a bid line, one on a code the bid does not have (the badge).
const ROWS = [
  { id: 'r1', _projectId: JOB, date: day(5), field_type: 'Labor', employee: 'Casey Field', cost_code: 'Turf', sub_code: 'Install',
    labor_hours: '8', rate: '41.37', quantity: '100' },
  { id: 'r2', _projectId: JOB, date: day(4), field_type: 'Labor', employee: 'Casey Field', cost_code: 'Fence', sub_code: 'Posts',
    labor_hours: '6', rate: '41.37', quantity: '0' },
];

// ── Pages ──────────────────────────────────────────────────────────────────
const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
  res.writeHead(200, { 'Content-Type': type });
  res.end(fs.readFileSync(f));
});
function viaHandler(handler, route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  const out = {};
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader(k, v) { out[k] = String(v); }, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      send(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(({ status, body: o }) => {
    route.fulfill({ status, contentType: 'application/json', headers: out, body: JSON.stringify(o) }).catch(() => {});
    return { status, body: o, sent: body };
  });
}

let browser = null, BASE = '';
async function openPage(who, viewport) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 1600, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], alerts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => {
    if (d.type() === 'confirm') return d.accept().catch(() => {});
    alerts.push(d.type() + ': ' + d.message());
    return d.dismiss().catch(() => {});
  });
  await page.addInitScript(({ s }) => {
    localStorage.setItem('fct_token', s.token);
    localStorage.setItem('fct_user', JSON.stringify(s.user));
    localStorage.setItem('fct_division', 'turf');
    localStorage.setItem('fct_company_code', s.user.companyCode);
    try { ['turf', 'personal'].forEach(x => sessionStorage.setItem('fct_mathis_nudge_' + x, '1')); } catch (_) { /* fine */ }
    // The polls stay out of the way: each page keeps the copy it read.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 10000 ? 0 : every(fn, ms, ...rest));
  }, { s: U[who] });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const query = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    let h = null;
    if (p === '/api/bid-items') h = H.bid;
    if (p.startsWith('/api/data/')) { h = H.data; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    if (h) {
      const e = { m, p, key: query.key || '', status: null };
      log.push(e);
      const out = await viaHandler(h, route, query, headers);
      e.status = out.status; e.body = out.body; e.sent = out.sent;
      return;
    }
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: JSON.parse(JSON.stringify(ROWS)), hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json({ deadlines: [] });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(BASE + '/tracker.html');
  await page.waitForFunction(id => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && projectsList.some(p => p.id === id && (p.dailyRows || []).length), JOB, { timeout: 45000 });
  await sleep(1500);   // the load's own reads and saves
  return { ctx, page, errors, log, alerts };
}
const bidSaves = log => log.filter(e => e.m === 'PUT' && e.p === '/api/bid-items' && e.status != null);
// A save sent on a version the job has moved on from (G1b): answered 409
// Conflict, nothing written; the page reads the job and sends it again.
const isConflict = e => e.status === 409 && !!e.body && e.body.error === 'Conflict';
const jobSaves = log => log.filter(e => e.m === 'PUT' && e.key === 'fct_project_' + JOB && e.status != null);
async function openBid(page) {
  const info = '.tab-btn[data-tab="info"]';
  if (await page.locator(info).count() && await page.locator(info).first().isVisible()) { await page.click(info); await sleep(600); }
  const btn = `#proj-root button[onclick*="openBidView('${JOB}')"]`;
  const offered = await page.locator(btn).count() > 0 && await page.locator(btn).first().isVisible();
  if (offered) await page.click(btn);
  else await page.evaluate(id => openBidView(id), JOB);
  await page.waitForSelector(`#bid-fullscreen #btbody-${JOB} tr`, { timeout: 15000 });
  await sleep(500);
  return offered;
}
const rowSel = id => `#btbody-${JOB} tr.bid-group-child:has(input[onchange*="'${id}'"])`;
// Every row's width in columns, colspans counted.
const widths = page => page.evaluate(() => {
  const fs = document.getElementById('bid-fullscreen');
  const w = tr => [...tr.children].reduce((s, c) => s + (parseInt(c.getAttribute('colspan'), 10) || 1), 0);
  return [...fs.querySelectorAll('thead tr, tbody tr, tfoot tr')].filter(tr => tr.offsetParent !== null || tr.closest('thead')).map(w);
});
const textAndTitles = page => page.evaluate(() => {
  const fs = document.getElementById('bid-fullscreen');
  return fs.innerText + '\n' + [...fs.querySelectorAll('[title]')].map(n => n.getAttribute('title')).join('\n')
    + '\n' + [...fs.querySelectorAll('input')].map(i => i.value).join('\n');
});
async function setField(page, sel, value) {
  await page.fill(sel, value);
  await page.dispatchEvent(sel, 'change');
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const open = [];
  try {
    await setup();
    await seedJob();

    // ── 1. Level 2 opens Bid Items ──────────────────────────────────────────
    console.log('\n[tracker.html as Turf level 2 — the Bid Items view]');
    const l2 = await openPage('T_L2'); open.push(l2);
    const offered = await openBid(l2.page);
    assert('the job card offers Bid Items → at level 2', offered);
    const w2 = await widths(l2.page);
    assert('twelve columns in the head, every row and the totals (no phantom column)', w2.length >= 6 && w2.every(x => x === 12), JSON.stringify(w2));
    const t2 = await textAndTitles(l2.page);
    const contract = String(Number(CONTRACT));
    const stray = dollars(t2).filter(a => String(Number(a)) !== contract);
    assert('no dollar figure in the view\'s text, titles or boxes but the Contract Value', stray.length === 0 && dollars(t2).length >= 1, JSON.stringify(dollars(t2)));
    assert('  and none of the prices, as figures either', ![PRICE_A, PRICE_B, '5170', '1886', '41.37'].some(x => norm(t2).includes(x)));
    assert('the summary bar shows the Contract Value and Project Complete only', await l2.page.evaluate(() => {
      const bar = document.getElementById('bid-fs-sqft-bar');
      const labels = [...bar.querySelectorAll('span')].map(s => s.textContent.trim()).filter(t => /^[A-Z][A-Z /]+$/.test(t));
      return JSON.stringify(labels) === JSON.stringify(['CONTRACT VALUE', 'PROJECT COMPLETE']) || JSON.stringify(labels) === JSON.stringify(['Contract Value', 'Project Complete']);
    }) || await l2.page.evaluate(() => {
      const t = document.getElementById('bid-fs-sqft-bar').innerText;
      return /Contract Value/i.test(t) && /Project Complete/i.test(t) && !/Bid Budget|Actual Cost|Projected|Margin|Profit|Cost \/ SF/i.test(t);
    }));
    assert('no Unit Cost box', await l2.page.locator(`#bid-fullscreen input[oninput*="'unit_cost'"]`).count() === 0);
    assert('no PDF, XLSX, Email, Copy Bid or Procore import', await l2.page.evaluate(() =>
      ['bid-fs-pdf', 'bid-fs-xlsx', 'bid-fs-email', 'bid-fs-copy', 'bid-fs-procore'].every(id => !document.getElementById(id))));
    const badge = await l2.page.evaluate(() => { const b = document.getElementById('bid-fs-offbid');
      return { text: b.textContent, title: b.getAttribute('title') || '', shown: getComputedStyle(b).display !== 'none' }; });
    assert('the off-bid badge reads "off-bid: 1 cost code", with no figure', badge.shown && /off-bid: 1 cost code$/.test(badge.text)
      && !/\$/.test(badge.text + badge.title) && /Fence \/ Posts/.test(badge.title), JSON.stringify(badge));
    const dels = await l2.page.evaluate(ids => ids.map(id => {
      const tr = [...document.querySelectorAll('#bid-fullscreen tbody tr.bid-group-child')].find(r => r.querySelector(`[onchange*="'${id}'"],[oninput*="'${id}'"]`));
      return tr ? !!tr.querySelector('.bid-del button') : null;
    }), [A, B, UNPRICED]);
    assert('the ✕ on the unpriced line only', JSON.stringify(dels) === '[false,false,true]', JSON.stringify(dels));
    const grp = await l2.page.evaluate(() => [...document.querySelectorAll('#bid-fullscreen tbody tr.bid-group-hdr')]
      .map(tr => { const t = tr.textContent + ' ' + [...tr.querySelectorAll('input')].map(i => i.value).join(' ');
        return [/\bTurf\b/.test(t) ? 'Turf' : /\bPrep\b/.test(t) ? 'Prep' : '?', !!tr.querySelector('[onclick*="removeBidGroup"]')]; }));
    assert('the cost code ✕ only where no line has a price', JSON.stringify(grp) === '[["Turf",false],["Prep",true]]', JSON.stringify(grp));
    // What a price is for (its cost code, sub code and unit) is not offered
    // on a priced line: the server keeps those as stored below level 3.
    const codes = await l2.page.evaluate(ids => ids.map(id => {
      const tr = [...document.querySelectorAll('#bid-fullscreen tbody tr.bid-group-child')].find(r => r.querySelector(`[onchange*="'${id}'"],[oninput*="'${id}'"]`));
      if (!tr) return null;
      return { sub: !!tr.querySelector('.cb-input'), unit: !!tr.querySelector('select[onchange*="\'unit\'"]'),
        text: tr.cells[1].textContent.trim() + '|' + tr.cells[2].textContent.trim(), tip: tr.cells[1].getAttribute('title') || '' };
    }), [A, B, UNPRICED]);
    assert('no sub code box or unit list on a priced line, and both on the unpriced one',
      codes.map(c => c && [c.sub, c.unit].join()).join(' ') === 'false,false false,false true,true', JSON.stringify(codes));
    assert('  the priced lines show their sub code and unit as text, and say why', codes[0] && codes[0].text.startsWith('Install') && codes[0].text.endsWith('|SF')
      && codes[1] && codes[1].text.startsWith('Infill') && codes[1].text.endsWith('|TN')
      && codes.slice(0, 2).every(c => /has a price, so only level 3 or admin/.test(c.tip) && !/\$/.test(c.tip)), JSON.stringify(codes));
    const grpCode = await l2.page.evaluate(() => [...document.querySelectorAll('#bid-fullscreen tbody tr.bid-group-hdr')]
      .map(tr => !!tr.querySelector('input.bid-grp-input')));
    assert('the cost code box only where no line has a price', JSON.stringify(grpCode) === '[false,true]', JSON.stringify(grpCode));

    // ── 2. Level 2 edits from the copy it read; a level 3 prices in between ──
    console.log('\n[level 2 edits while level 3 prices]');
    await setField(l2.page, `${rowSel(A)} input[oninput*="'quantity'"]`, '1234');
    assert('level 2: the quantity is saved', await until(async () => String((await line(A) || {}).quantity) === '1234'));
    // The level 3 reads the job now, so its own whole save carries the level 2's quantity.
    const l3 = await openPage('T_L3'); open.push(l3);
    await openBid(l3.page);
    const w3 = await widths(l3.page);
    assert('(control) level 3: nineteen columns, the Unit Cost box, the exports',
      w3.every(x => x === 19) && await l3.page.locator(`#bid-fullscreen input[oninput*="'unit_cost'"]`).count() >= 3
        && await l3.page.evaluate(() => ['bid-fs-pdf', 'bid-fs-xlsx', 'bid-fs-copy'].every(id => !!document.getElementById(id))), JSON.stringify(w3));
    const ucB = `#btbody-${JOB} tr.bid-group-child:has(input[oninput*="'${B}'"]) input[oninput*="'unit_cost'"]`;
    await l3.page.fill(ucB, PRICE_B_L3);
    assert('(control) level 3 prices a line', await until(async () => String((await line(B) || {}).unit_cost) === PRICE_B_L3), JSON.stringify(await line(B)));
    const before = new Set(((await stored()).bidItems || []).map(b => b.id));
    await l3.page.click('#bid-fs-add');
    let C = null;
    await until(async () => { C = ((await stored()).bidItems || []).map(b => b.id).find(id => !before.has(id)) || null; return !!C; });
    assert('level 3 adds a line', !!C);
    if (C) {
      await l3.page.fill(`#btbody-${JOB} tr.bid-group-child:has(input[oninput*="'${C}'"]) input[oninput*="'unit_cost'"]`, PRICE_C_L3);
      assert('  and prices it', await until(async () => String((await line(C) || {}).unit_cost) === PRICE_C_L3), JSON.stringify(await line(C)));
    }
    await l3.page.evaluate(() => closeBidView());
    await sleep(800);

    // The level 2's copy is still the one it read: B with no price (it was
    // sent none, api/lib/money-redact.js), marked priced, and no line C.
    assert('level 2\'s copy is the one it read (B marked priced, no price, no new line)', await l2.page.evaluate(([id, b, c]) => {
      const p = getProj(id); const lb = p.bidItems.find(x => x.id === b);
      return lb && lb.unit_cost === undefined && lb.priced === true && !p.bidItems.some(x => x.id === c);
    }, [JOB, B, C]));
    const bidBefore = bidSaves(l2.log).length;
    await setField(l2.page, `${rowSel(A)} input[onchange*="'start_date'"]`, day(30));
    assert('level 2: the start date is saved', await until(async () => (await line(A) || {}).start_date === day(30)), JSON.stringify(await line(A)));
    await setField(l2.page, `#btbody-${JOB} input[data-bid-plan="${A}"]`, '45');
    assert('level 2: Plan / Day is saved', await until(async () => Number((await line(A) || {}).planned_rate) === 45), JSON.stringify(await line(A)));
    const l2Bid = bidSaves(l2.log).slice(bidBefore);
    // The two edits to one line may go as one save (the page waits a moment for more).
    // Each goes on the version level 2 read or saved last (G1b): the first
    // after the level 3's changes may meet one Conflict, read the job, and go
    // again with the edit put on it — a Conflict is no refusal.
    const l2Landed = l2Bid.filter(e => !isConflict(e));
    assert('  each line save said costFree and was answered 200 with the stored price kept',
      l2Landed.length >= 1 && l2Bid.length - l2Landed.length <= 1 && (l2Bid.length === l2Landed.length || isConflict(l2Bid[0]))
        && l2Bid.every(e => e.sent.costFree === true) && l2Landed.every(e => e.status === 200 && e.body && e.body.pricesKept === true),
      JSON.stringify(l2Bid.map(e => [e.status, e.sent.costFree, e.body])));
    // A change order, through its dialog.
    const jobBefore = jobSaves(l2.log).length;
    await l2.page.click(`${rowSel(A)} button[onclick*="showCOModal"]`);
    await l2.page.waitForSelector('#co-modal', { timeout: 5000 });
    await l2.page.fill(`#co-qty-${A}`, '25');
    await l2.page.fill(`#co-note-${A}`, 'Added end zone');
    await l2.page.click('#co-modal button[onclick*="_addCO"]');
    await l2.page.evaluate(() => { const m = document.getElementById('co-modal'); if (m) m.remove(); });
    assert('level 2: the change order is saved', await until(async () => ((await line(A) || {}).change_orders || []).some(c => Number(c.qty_delta) === 25)),
      JSON.stringify(await line(A)));
    // A line added, and the unpriced line removed.
    const ids2 = new Set(((await stored()).bidItems || []).map(b => b.id));
    await l2.page.click('#bid-fs-add');
    let D = null;
    await until(async () => { D = ((await stored()).bidItems || []).map(b => b.id).find(id => !ids2.has(id)) || null; return !!D; });
    assert('level 2: the added line is saved', !!D);
    await l2.page.click(`#btbody-${JOB} tr.bid-group-child:has(input[onchange*="'${UNPRICED}'"]) .bid-del button`);
    assert('level 2: the unpriced line is removed', await until(async () => !(await line(UNPRICED))));
    await sleep(800);
    const l2Job = jobSaves(l2.log).slice(jobBefore);
    assert('  its whole-job saves said costFree and were answered 200', l2Job.length >= 1 && l2Job.every(e => e.status === 200 && e.sent.costFree === true),
      JSON.stringify(l2Job.map(e => [e.status, e.sent.costFree, e.body])));

    const s = await stored();
    const get = id => (s.bidItems || []).find(b => b.id === id) || {};
    assert('stored: the level 3\'s price on B', String(get(B).unit_cost) === PRICE_B_L3, JSON.stringify(get(B)));
    assert('stored: the level 3\'s line, with its price', C && String(get(C).unit_cost) === PRICE_C_L3, JSON.stringify(C && get(C)));
    assert('stored: A\'s price as it was', String(get(A).unit_cost) === PRICE_A, JSON.stringify(get(A)));
    assert('stored: the level 2\'s quantity, start date, Plan / Day and change order on A',
      String(get(A).quantity) === '1234' && get(A).start_date === day(30) && Number(get(A).planned_rate) === 45
        && (get(A).change_orders || []).length === 1, JSON.stringify(get(A)));
    assert('stored: the level 2\'s new line, with no price', D && get(D).id === D && !(Number(get(D).unit_cost) > 0), JSON.stringify(D && get(D)));
    assert('stored: the unpriced line is gone', !(s.bidItems || []).some(b => b.id === UNPRICED));
    assert('level 2: no page error', l2.errors.length === 0, l2.errors.slice(0, 3).join(' | '));
    // Below level 3 the server sends no Inventory or Scale of Economy entries
    // (what a job costs): the page's reads of them are refused, and nothing
    // else is.
    const level3OnlyRead = e => e.m === 'GET' && e.status === 403
      && /^fct_(?:paving_|kiewit_|mansio_)?(?:inventory|scale_manual)$/.test(e.key);
    assert('level 2: nothing refused', ![...l2.log].some(e => e.status >= 400 && !level3OnlyRead(e) && !isConflict(e)),
      JSON.stringify(l2.log.filter(e => e.status >= 400 && !level3OnlyRead(e) && !isConflict(e)).map(e => [e.m, e.p, e.key, e.status, e.body])));
    assert('level 2: the answers handed the page no price: A still has none, marked priced', await l2.page.evaluate(([id, a]) => {
      const l = getProj(id).bidItems.find(x => x.id === a); return !!l && l.unit_cost === undefined && l.priced === true;
    }, [JOB, A]));

    // ── 3. From the console at level 2 ──────────────────────────────────────
    console.log('\n[level 2, from the console]');
    const snap = JSON.stringify(await stored());
    const sentBefore = l2.log.length;
    l2.alerts.length = 0;
    await l2.page.evaluate(([id, a]) => {
      showBidCopy(id); showProcoreImport(id); showBidPDFOptions(id, 'pdf');
      updateBidItem(id, a, 'unit_cost', '99.99');
      updateBidItem(id, a, 'sub_code', 'Moved');
      updateBidItem(id, a, 'cost_code', 'Moved');
      updateBidItem(id, a, 'unit', 'LF');
      removeBidItem(id, a);
      removeBidGroup(id, 'Turf');
      updateBidGroupCode(id, 'Turf', 'Moved');
    }, [JOB, A]);
    await sleep(1500);
    assert('no dialog opened', await l2.page.evaluate(() => !document.getElementById('bcp-modal') && !document.getElementById('pc-modal')
      && getComputedStyle(document.getElementById('bid-pdf-modal')).display === 'none'));
    assert('nothing was sent', l2.log.length === sentBefore, JSON.stringify(l2.log.slice(sentBefore).map(e => [e.m, e.p, e.key])));
    assert('nothing stored changed', JSON.stringify(await stored()) === snap);
    assert('the page kept its line, marked priced, and took no price', await l2.page.evaluate(([id, a]) => {
      const l = getProj(id).bidItems.find(x => x.id === a); return !!l && l.priced === true && l.unit_cost === undefined;
    }, [JOB, A]));
    assert('  and said why it kept the priced line', l2.alerts.some(a => /has a price, so only level 3 or admin can remove it/.test(a)), l2.alerts.join(' | '));
    assert('the page kept the priced line\'s codes and unit, and its section\'s code', await l2.page.evaluate(([id, a]) => {
      const p = getProj(id), l = p.bidItems.find(x => x.id === a);
      return !!l && l.cost_code === 'Turf' && l.sub_code === 'Install' && l.unit === 'SF' && !p.bidItems.some(x => x.cost_code === 'Moved');
    }, [JOB, A]));
    assert('  and said why it kept the section\'s code', l2.alerts.some(a => /has a priced line, so only level 3 or admin can change its cost code/.test(a)), l2.alerts.join(' | '));
    await l2.page.evaluate(() => closeBidView());

    // ── 4. A level 3 page whose login is moved down to level 2 ──────────────
    console.log('\n[a level 3 page, its login moved down to level 2]');
    const dn = await openPage('T_DOWN'); open.push(dn);
    await openBid(dn.page);
    assert('the page opened with the Unit Cost box (level 3)', await dn.page.locator(`#bid-fullscreen input[oninput*="'unit_cost'"]`).count() >= 1);
    await q(`UPDATE users SET role = 'level2', division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify({ turf: 'level2' }), U.T_DOWN.id]);
    const dnBefore = bidSaves(dn.log).length;
    await dn.page.fill(`#btbody-${JOB} tr.bid-group-child:has(input[oninput*="'${A}'"]) input[oninput*="'unit_cost'"]`, '77.77');
    await until(() => bidSaves(dn.log).length > dnBefore, 8000);
    await sleep(600);
    const refused = bidSaves(dn.log).slice(dnBefore);
    assert('the price is refused (409 Reload)', refused.length >= 1 && refused.every(e => e.status === 409 && e.body && e.body.error === 'Reload'),
      JSON.stringify(refused.map(e => [e.status, e.body])));
    // The save banner, or the job saves' message list where a refused job
    // save is said (G1b).
    const banner = await dn.page.evaluate(() => {
      const lines = [...document.querySelectorAll('#job-notices .job-notice .job-notice-msg')].map(el => el.textContent);
      if (lines.length) return { shown: true, msg: lines.join(' | ') };
      return { shown: getComputedStyle(document.getElementById('save-error-banner')).display !== 'none', msg: document.getElementById('save-error-msg').textContent };
    });
    assert('  with the Reload banner, which does not say the edit was kept', banner.shown && /Reload the page/.test(banner.msg) && !/kept locally/.test(banner.msg),
      JSON.stringify(banner));
    assert('  and the stored price is unchanged', String((await line(A) || {}).unit_cost) === PRICE_A, JSON.stringify(await line(A)));

    // ── 5. Typing on into the next box while a save is answered ─────────────
    // The answer to a line's save says what the server holds that the page is
    // not sent (whether the line is priced; each line's weight). Taking it
    // must not draw the table anew under the box being typed in.
    for (const vp of [{ name: 'a desk', width: 1600, height: 1000 }, { name: 'a 390 x 844 phone', width: 390, height: 844 }]) {
      console.log(`\n[level 2 on ${vp.name}: the next box typed in as the last one's save is answered]`);
      await seedJob();
      const t = await openPage('T_L2', { width: vp.width, height: vp.height }); open.push(t);
      await openBid(t.page);
      // A level 3 prices the unpriced line since this page read it, and
      // re-prices B ten times over: the answer to the level 2's save of that
      // line says it is priced now and, from the build that answers with
      // weights, what each line weighs with those prices in.
      const cur = await stored();
      cur.bidItems.find(b => b.id === UNPRICED).unit_cost = '12.5';
      cur.bidItems.find(b => b.id === B).unit_cost = '94.3';
      await putKey('fct_project_' + JOB, cur);
      const qtyBox = id => `${rowSel(id)} input[oninput*="'quantity'"]`;
      // Each cost code's header percent, as drawn and as the page's lines now give it.
      const headers = () => t.page.evaluate(id => {
        const p = getProj(id);
        return [...document.querySelectorAll(`#btbody-${id} tr.bid-group-hdr`)].map(tr => {
          const cc = (tr.querySelector('input.bid-grp-input') || {}).value || (tr.querySelector('strong') || {}).textContent;
          const g = bidGroupPct(p.bidItems.filter(b => (b.cost_code || '') === cc), id);
          const val = tr.querySelector('.bid-grp-pct .bid-grp-pct-val');
          return { cc, drawn: val ? val.textContent : null, now: g ? `${Math.max(0, Math.min(100, g.pct)).toFixed(1)}% complete` : null };
        });
      }, JOB);
      const turfBefore = ((await headers()).find(h => h.cc === 'Turf') || {}).drawn;
      const saves0 = bidSaves(t.log).length;
      await t.page.click(qtyBox(UNPRICED), { clickCount: 3 });
      await t.page.keyboard.type('3');
      // On the version this page read (G1b): the level 3's prices since meet
      // it with one Conflict, and it goes again on the job as read.
      const answered = await until(() => bidSaves(t.log).slice(saves0).some(e => !isConflict(e)), 8000);
      const tries = bidSaves(t.log).slice(saves0);
      const first = tries.find(e => !isConflict(e));
      assert('(control) the line\'s save is answered (200), the line priced, while the cursor is still in its box', answered && first.status === 200
        && tries.indexOf(first) <= 1 && tries.slice(0, tries.indexOf(first)).every(isConflict)
        && first.body && first.body.priced === true && await t.page.evaluate(() => document.activeElement && document.activeElement.tagName === 'INPUT'),
        JSON.stringify(first && [first.status, first.body]));
      await sleep(300);
      if (first && first.body && first.body.weights) {
        // From the build that answers with weights: each cost code's percent drawn again with them, the cursor still in its box.
        const h = await headers();
        assert('  each cost code\'s percent drawn again with the weights it brought, the cursor still in its box (Turf off its first figure)',
          h.length === 2 && h.every(x => x.drawn === x.now) && h.find(x => x.cc === 'Turf').drawn !== turfBefore
          && await t.page.evaluate(() => document.activeElement && document.activeElement.tagName === 'INPUT'), JSON.stringify([turfBefore, h]));
      }
      const aBox = await t.page.$(qtyBox(A));
      await t.page.click(qtyBox(A), { clickCount: 3 });
      await t.page.keyboard.type('777');
      assert('the next line\'s quantity, typed after the answer came, is stored (777)', await until(async () => String((await line(A) || {}).quantity) === '777', 8000),
        JSON.stringify(await line(A)));
      assert('  the cursor is still in that box, the one clicked, holding 777', await t.page.evaluate(box => document.activeElement === box && box.isConnected && box.value === '777', aBox),
        await t.page.evaluate(() => { const e = document.activeElement; return e ? `${e.tagName} ${e.getAttribute('oninput') || ''} ${e.value || ''}` : 'none'; }));
      assert('  the first line stored with its 3 and the level 3\'s price (12.5)', String((await line(UNPRICED) || {}).quantity) === '3'
        && String((await line(UNPRICED) || {}).unit_cost) === '12.5', JSON.stringify(await line(UNPRICED)));
      assert('  (control) while the cursor is in a box, the line priced since still has its ✕', await t.page.locator(`${rowSel(UNPRICED)} .bid-del button`).count() === 1);
      await t.page.evaluate(() => document.activeElement && document.activeElement.blur());
      assert('once the cursor leaves the boxes, the line priced since is drawn locked (no ✕)',
        await until(async () => (await t.page.locator(`${rowSel(UNPRICED)} .bid-del button`).count()) === 0, 5000));
      assert('no page error', t.errors.length === 0, t.errors.slice(0, 3).join(' | '));
      await t.ctx.close();
    }
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    for (const o of open) await o.ctx.close().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await sleep(300);
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
