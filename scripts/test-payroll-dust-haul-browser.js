#!/usr/bin/env node
'use strict';
/**
 * Haul prices in payroll's approve window below Payroll level 3, in a real
 * browser: payroll.html opened as a Payroll level 1 approver and a Payroll
 * level 3 one, through the real handlers (api/timesheet-entries.js,
 * api/truck-division.js), real sign-in tokens and a real Postgres.
 *
 *   level 1   approving a trucking day, re-editing a posted dust day (one
 *             UB haul, one material haul) and the bulk approve card: every
 *             price box reads "Not shown at your level" — no haul fee, no
 *             vehicle rate, no material price or trucking rate, no customer
 *             rate anywhere in the window — and the save sends no price and
 *             says moneyHidden; the server prices the hauls (the customer's
 *             haul rate on a fresh day, the posted figures on a re-edit).
 *             The bulk card's intro no longer asks for a haul fee (or a quarry rate).
 *   level 3   every figure in its box, as before, and the bulk card's intro
 *             as before.
 *   old page  the page as it was before this change (git 956b1778's
 *             payroll.html, or OLD_PAYROLL_HTML) at level 1 against these
 *             handlers: its boxes come up blank and whatever it sends is
 *             priced by the server — the posted figures stay, a fresh haul
 *             takes its customer's rate, never blank or $0.
 *
 * Invented data only (company DHPAYUI, "Example Hauler A", "Example
 * Customer A/B", "Water Truck Alpha", "Escort Truck Beta").
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-payroll-dust-haul-browser.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'payroll-haul-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'DHPAYUI';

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
  ts:    require(path.join(ROOT, 'api/timesheet-entries.js')),
  truck: require(path.join(ROOT, 'api/truck-division.js')),
};
const ROUTES = { '/api/timesheet-entries': H.ts, '/api/truck-division': H.truck };

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);
const _log = console.log, _err = console.error;
console.warn = () => {};
console.error = (...a) => { if (typeof a[0] === 'string' && /^\s*✗/.test(a[0])) _err(...a); };
console.log = (...a) => { if (!(typeof a[0] === 'string' && /^\[/.test(a[0]))) _log(...a); };

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = { PR1: { payroll: 'level1' }, PR3: { payroll: 'level3' }, DEMO: { payroll: 'level3' }, WORKER: { timesheet: 'level1' } };
const DIVS = ['payroll', 'timesheet', 'trucking', 'dust'];
const U = {};
async function teardown() {
  try { await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  for (const t of ['dust_control_entries', 'truck_division_entries', 'dropdown_lists']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  }
  try { await q(`DELETE FROM dust_equipment WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  try { await q(`DELETE FROM dust_companies WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  try { await q(`DELETE FROM timesheet_audit_log WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Haul Pay UI', $2)`, [CO, DIVS]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = name === 'WORKER' ? 'driverone' : 'dhpui.' + name.toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
      VALUES ($1, $2, 'x', 'level1', false, $3::jsonb) RETURNING id`, [username, CO, J(roles)]);
    const access = accessFromRow({ role: 'level1', division_roles: roles, is_platform_admin: false, allowed_divisions: DIVS });
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, ...access }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, username, token, user: { id: row.id, username, companyCode: CO, companyName: 'Haul Pay UI', role: 'level1', ...access } };
  }
}
function viaHandler(handler, route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      send(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return { status, body: out };
  });
}
const callHandler = (handler, method, query, body, who) => new Promise(resolve => {
  const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
  Promise.resolve(handler({ method, query, headers: { authorization: 'Bearer ' + U[who].token }, body }, res))
    .catch(err => resolve({ status: 500, body: { error: err.message } }));
});

// ── Stored values (prices no other figure here shares) ──────────────────
const HA = 'Example Hauler A', CA = 'Example Customer A', CB = 'Example Customer B';
const V1 = 'Water Truck Alpha', V2 = 'Escort Truck Beta';
const SECRET = ['111.11', '133.33', '144.44', '137.15', '53.45', '126.35', '101.11', '51.11',
  '141.25', '57.75', '2.35', '93.5', '127.5', '150.15'];
async function seed() {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())`,
    [CO + ':fct_truck_division_lists', J({ drivers: ['Driver One'], customers: [HA], units: [{ name: 'Unit 9', number: '9' }],
      rates: { [HA]: '111.11', [CA]: '133.33', [CB]: '144.44' } })]);
  await q(`INSERT INTO dust_companies (id, company_code, name, v1_rate, v2_rate, sort_order) VALUES
           ('dhpui-co-a', $1, $2, 137.15, 53.45, 0), ('dhpui-co-b', $1, $3, 126.35, NULL, 1)`, [CO, CA, CB]);
  await q(`INSERT INTO dust_equipment (id, company_code, name, unit_number, vehicle_rate, sort_order) VALUES
           ('dhpui-e1', $1, $2, 'U-A', 101.11, 0), ('dhpui-e2', $1, $3, 'U-B', 51.11, 1)`, [CO, V1, V2]);
}
let dayN = 0;
async function entry(division, label, jobId) {
  dayN++;
  const date = `2026-07-${String(dayN).padStart(2, '0')}`;
  const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division,
      job_id, job_label, computed_hours, start_time, end_time, submitted_at, truck_unit)
    VALUES ($1, $2, 'driverone', 'daily', $3, 'submitted', $4, $5, $6, 10, '06:00', '16:00', NOW(), $7) RETURNING id`,
    [CO, U.WORKER.id, date, division, jobId || label, label, division === 'dust' ? V1 : 'Unit 9']);
  return String(e.id);
}
const blobOf = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value;
const legOf = id => (/-row$/.test(String(id)) ? 1 : Number(String(id).split('-').pop()));
const truckRows = async id => ((await blobOf('fct_truck_division')) || []).filter(r => String(r.id).startsWith(`tst-${id}-`)).sort((a, b) => legOf(a.id) - legOf(b.id));
const obRows = async id => ((await blobOf('dust_other_billing_rows')) || []).filter(r => String(r.id).startsWith(`tso-${id}-`)).sort((a, b) => legOf(a.id) - legOf(b.id));
const dustRows = async id => (await q(`SELECT * FROM dust_control_entries WHERE company_code = $1 AND id LIKE $2`, [CO, `tsd-${id}-%`])).sort((a, b) => legOf(a.id) - legOf(b.id));
const num = v => (v == null || v === '' ? '' : Number(v));
// A dust day posted by level 3: UB at 141.25 + 57.75 for A, material for B
// at 2.35 and 93.5/h, its truck row at 127.5.
async function postedDustDay() {
  const id = await entry('dust', CA, 'dhpui-co-a');
  const r = await callHandler(H.ts, 'POST', { action: 'approve', id }, {
    trucking: { division: '', unit: V1, rows: [{ start_time: '06:00', end_time: '11:00' }, { company: CB, start_time: '11:00', end_time: '16:00', haul_fee: '127.5' }] },
    dust: { rows: [
      { dest: 'dust', company_man: '', location: '', state: '', start_time: '06:00', end_time: '11:00', gallons_ub: 4000, vehicle1: V1, v1_rate: '141.25', vehicle2: V2, v2_rate: '57.75' },
      { dest: 'ob', company: CB, location: '', state: '', start_time: '11:00', end_time: '16:00', vehicle1: V1, trailer_number: '', material: 'Test Material', gallons_bags: 10, mu: 'gal', price_per_unit: '2.35', trucking_rate: '93.5' },
    ] },
  }, 'PR3');
  if (r.status !== 200) throw new Error('seed dust day ' + J(r));
  return id;
}
async function postedTruckDay() {
  const id = await entry('trucking', HA);
  const r = await callHandler(H.ts, 'POST', { action: 'approve', id }, {
    trucking: { division: '', unit: 'Unit 9', haul_fee: '150.15', rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: '150.15' }] } }, 'PR3');
  if (r.status !== 200) throw new Error('seed truck day ' + J(r));
  return id;
}
const postedFigures = async id => {
  const d = await dustRows(id), o = await obRows(id), t = await truckRows(id);
  return J([num(d[0] && d[0].v1_rate), num(d[0] && d[0].v2_rate), num(o[0] && o[0].price_per_unit), num(o[0] && o[0].trucking_rate), num(t[0] && t[0].haul_fee)]);
};
const POSTED = J([141.25, 57.75, 2.35, 93.5, 127.5]);

// ── The page ─────────────────────────────────────────────────────────────
let OLD_HTML = null;
try {
  OLD_HTML = process.env.OLD_PAYROLL_HTML ? fs.readFileSync(process.env.OLD_PAYROLL_HTML)
    : require('child_process').execFileSync('git', ['-C', ROOT, 'show', '956b177859ad28035169230ea0eec1cdb3e12ced:payroll.html'], { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
} catch { OLD_HTML = null; }
const server = http.createServer((rq, res) => {
  if (rq.url.split('?')[0] === '/payroll-old.html' && OLD_HTML) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(OLD_HTML); }
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
  res.writeHead(200, { 'Content-Type': type });
  res.end(fs.readFileSync(f));
});
let browser = null, BASE = '';
async function openPayroll(who, file = '/payroll.html') {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ s }) => {
    localStorage.setItem('fct_token', s.token);
    localStorage.setItem('fct_user', JSON.stringify(s.user));
    localStorage.setItem('fct_company_code', s.user.companyCode);
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { s: U[who] });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    const h = ROUTES[p];
    if (h) {
      const e = { m: rq.method(), p, query, sent: rq.postData() ? JSON.parse(rq.postData()) : null };
      log.push(e);
      const out = await viaHandler(h, route, query, Object.assign({}, rq.headers()));
      e.status = out.status; e.body = out.body;
      return;
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
  });
  await page.goto(BASE + file);
  await page.waitForFunction(() => typeof openTruckingModal === 'function' && typeof allEntries !== 'undefined', null, { timeout: 60000 });
  await sleep(1500);
  return { ctx, page, errors, log };
}
// The entry as the list hands it to the page.
const entryOf = (page, id) => page.evaluate(async id => {
  const r = await fetch('/api/timesheet-entries?status=submitted_approved&scope=all&from=2026-07-01&to=2026-07-31', { headers: authHeaders() });
  const j = await r.json();
  return (j.entries || []).find(e => String(e.id) === String(id)) || null;
}, id);
async function openModal(page, id, mode) {
  const e = await entryOf(page, id);
  if (!e) throw new Error('entry not listed ' + id);
  await page.evaluate(({ e, mode }) => { openTruckingModal(e, mode); }, { e, mode });
  await page.waitForFunction(() => {
    const b = document.getElementById('truckingBackdrop');
    return b && getComputedStyle(b).display !== 'none' && typeof rowLoad !== 'undefined' && rowLoad !== 'pending'
      && typeof truckLists !== 'undefined' && truckLists;
  }, null, { timeout: 20000 });
  await sleep(800);
}
const modalHtml = page => page.evaluate(() => document.getElementById('truckingFields').innerHTML + document.getElementById('truckingNote').innerHTML);
const modalText = page => page.evaluate(() => document.getElementById('truckingFields').innerText);
const priceInputs = page => page.evaluate(() => [...document.querySelectorAll('#truckingFields input')]
  .filter(i => /(_haulFee|_v1Rate|_v2Rate|_pricePerUnit|_truckingRate)$|^tk_haulFee$/.test(i.id)).map(i => [i.id, i.value]));
async function save(page, log) {
  const before = log.length;
  await page.evaluate(() => { truckingSave(); });
  await page.waitForFunction(() => /success|error/.test(document.getElementById('truckingMsg').className), null, { timeout: 20000 })
    .catch(async err => { throw new Error(err.message + ' — ' + J(await page.evaluate(() => [document.getElementById('truckingMsg').className, document.getElementById('truckingMsg').textContent, rowLoad])) + ' ' + J(log.slice(before).map(e => [e.m, e.query.action, e.status]))); });
  const sent = log.slice(before).find(e => e.m === 'POST' && /approve|resplit/.test(e.query.action || ''));
  const msg = await page.evaluate(() => document.getElementById('truckingMsg').textContent);
  // A save that went through closes the window a moment later.
  if (sent && sent.status === 200) await page.waitForFunction(() => !truckingEntry, null, { timeout: 10000 }).catch(() => {});
  return { sent, msg };
}
const PRICE_KEYS = ['haul_fee', 'v1_rate', 'v2_rate', 'price_per_unit', 'trucking_rate', 'trucking_rate_shown'];
const sendsPrice = body => {
  const walk = v => (Array.isArray(v) ? v.some(walk) : (v && typeof v === 'object')
    ? Object.keys(v).some(k => PRICE_KEYS.includes(k) || walk(v[k])) : false);
  return walk(body);
};

async function main() {
  await setup();
  await seed();
  const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  BASE = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });

  // ── Payroll level 1 ────────────────────────────────────────────────────
  console.log('\nPayroll level 1: the approve window shows no price and sends none');
  {
    const { ctx, page, errors, log } = await openPayroll('PR1');
    const fresh = await entry('trucking', HA);
    await openModal(page, fresh, 'approve');
    const html = await modalHtml(page), text = await modalText(page);
    const inputs = await priceInputs(page);
    assert('approving a trucking day: the haul fee reads "Not shown at your level", no fee box, no customer rate anywhere',
      /Not shown at your level/.test(text) && inputs.length === 0 && SECRET.every(s => !html.includes(s)), `${J(inputs)} ${text.slice(0, 400)}`);
    const { sent, msg } = await save(page, log);
    const t = await truckRows(fresh);
    assert('  its save sends no price and says moneyHidden; the row is priced at the customer\'s rate (111.11)',
      sent && sent.sent && sent.sent.moneyHidden === true && !sendsPrice(sent.sent) && sent.status === 200
      && t.length === 1 && num(t[0].haul_fee) === 111.11, `${msg} ${J(sent && sent.sent)} ${J(t)}`);

    const dId = await postedDustDay();
    await openModal(page, dId, 'resplit');
    const html2 = await modalHtml(page), text2 = await modalText(page);
    const inputs2 = await priceInputs(page);
    const hiddenN = (text2.match(/Not shown at your level/g) || []).length;
    assert('re-editing a posted dust day: the vehicle rates, the material price and trucking rate and the haul fee each read "Not shown at your level", no price box, no price anywhere',
      hiddenN >= 4 && inputs2.length === 0 && SECRET.every(s => !html2.includes(s)), `${hiddenN} ${J(inputs2)} ${SECRET.filter(s => html2.includes(s))}`);
    const { sent: sent2, msg: msg2 } = await save(page, log);
    const asRead = sent2 && sent2.sent ? sent2.sent.dust.rows.map(r => r.posted_as && [r.posted_as.start, r.posted_as.end].join('-')) : [];
    assert('  its save sends no price, says moneyHidden and which posted haul each haul is, as read (its window and customer); every posted figure stays',
      sent2 && sent2.sent && sent2.sent.moneyHidden === true && !sendsPrice(sent2.sent)
      && J(sent2.sent.dust.rows.map(r => r.posted_leg)) === '[1,2]'
      && sent2.sent.dust.rows.every(r => r.posted_as && typeof r.posted_as.company === 'string' && r.posted_as.company !== '')
      && asRead.every(x => /^\d\d:\d\d-\d\d:\d\d$/.test(x)) && sent2.status === 200
      && (await postedFigures(dId)) === POSTED, `${msg2} ${J(sent2 && sent2.sent)} ${await postedFigures(dId)}`);

    // The bulk approve card.
    const b1 = await entry('trucking', HA);
    const bulk = await page.evaluate(async id => {
      const r = await fetch('/api/timesheet-entries?status=submitted_approved&scope=all&from=2026-07-01&to=2026-07-31', { headers: authHeaders() });
      const e = ((await r.json()).entries || []).find(x => String(x.id) === String(id));
      await openBulkApprove([e], 'test');
      await new Promise(res => setTimeout(res, 800));
      const g = bulkGroups.find(x => x.type === 'trucking');
      return { html: document.getElementById('bulkGroupsWrap').innerHTML, text: document.getElementById('bulkGroupsWrap').innerText, body: g ? buildBulkBody(g, e) : null,
        intro: document.querySelector('#bulkBackdrop .bulk-intro').innerText };
    }, b1);
    assert('the bulk approve card: the haul fee reads "Not shown at your level", no rate in it; its body sends no fee and says moneyHidden',
      /Not shown at your level/.test(bulk.text) && SECRET.every(s => !bulk.html.includes(s)) && bulk.body && bulk.body.moneyHidden === true && !sendsPrice(bulk.body),
      `${J(bulk.body)} ${bulk.text.slice(0, 300)}`);
    assert('  its intro asks for the cost code / sub code once per project, not for a haul fee or a quarry rate',
      /Set the cost code \/ sub code once per project/.test(bulk.intro) && !/haul fee|quarry rate/i.test(bulk.intro), bulk.intro);
    assert('  no page errors', errors.length === 0, J(errors));
    await ctx.close();
  }

  // ── Payroll level 3 ────────────────────────────────────────────────────
  console.log('\nPayroll level 3: every figure in its box, as before');
  {
    const { ctx, page, errors } = await openPayroll('PR3');
    const tId = await postedTruckDay();
    await openModal(page, tId, 'resplit');
    const inputs = await priceInputs(page);
    const text = await modalText(page);
    assert('re-editing a trucking day: the haul fee box holds 150.15, nothing says "Not shown"',
      inputs.some(([, v]) => Number(v) === 150.15) && !/Not shown at your level/.test(text), J(inputs));
    const dId = await postedDustDay();
    await openModal(page, dId, 'resplit');
    const inputs2 = await priceInputs(page);
    const vals = inputs2.map(([, v]) => Number(v));
    assert('re-editing a dust day: 141.25, 57.75, 2.35, 93.5 and 127.5 in their boxes',
      [141.25, 57.75, 2.35, 93.5, 127.5].every(x => vals.includes(x)), J(inputs2));
    const fresh = await entry('trucking', HA);
    await openModal(page, fresh, 'approve');
    const inputs3 = await priceInputs(page);
    assert('approving a fresh trucking day: the fee box pre-filled with the customer\'s rate (111.11)', inputs3.some(([, v]) => Number(v) === 111.11), J(inputs3));
    await page.evaluate(() => closeTrucking());
    const b3 = await entry('trucking', HA);
    const bulk3 = await page.evaluate(async id => {
      const r = await fetch('/api/timesheet-entries?status=submitted_approved&scope=all&from=2026-07-01&to=2026-07-31', { headers: authHeaders() });
      const e = ((await r.json()).entries || []).find(x => String(x.id) === String(id));
      await openBulkApprove([e], 'test');
      await new Promise(res => setTimeout(res, 800));
      const fee = document.querySelector('#bulkGroupsWrap input[oninput*="haul_fee"]');
      const out = { intro: document.querySelector('#bulkBackdrop .bulk-intro').innerText, fee: fee ? fee.value : null };
      closeBulk(true);
      return out;
    }, b3);
    assert('the bulk approve card: the haul fee box holds the customer\'s rate (111.11), and its intro still asks for the cost code / sub code (or haul fee, rate) once per project',
      Number(bulk3.fee) === 111.11 && /Set the cost code \/ sub code \(or haul fee, rate\) once per project/.test(bulk3.intro), J(bulk3));
    assert('  no page errors', errors.length === 0, J(errors));
    await ctx.close();
  }

  // ── A level 3 page left open, its login lowered ───────────────────────
  console.log('\nA Payroll level 3 page left open, the login lowered to level 1 since');
  {
    const { ctx, page, errors, log } = await openPayroll('DEMO');
    const t0 = await entry('trucking', HA);
    await openModal(page, t0, 'approve');
    const pre = await priceInputs(page);
    assert('(guard) at level 3 the fresh approve\'s fee box is pre-filled with the customer\'s rate (111.11)', pre.some(([, v]) => Number(v) === 111.11), J(pre));
    await page.evaluate(() => closeTrucking());
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ payroll: 'level1' }), U.DEMO.id]);
    const b1 = await entry('trucking', HA);
    const bulk = await page.evaluate(async id => {
      const r = await fetch('/api/timesheet-entries?status=submitted_approved&scope=all&from=2026-07-01&to=2026-07-31', { headers: authHeaders() });
      const e = ((await r.json()).entries || []).find(x => String(x.id) === String(id));
      await openBulkApprove([e], 'test');
      await new Promise(res => setTimeout(res, 800));
      const g = bulkGroups.find(x => x.type === 'trucking');
      return { html: document.getElementById('bulkGroupsWrap').innerHTML, text: document.getElementById('bulkGroupsWrap').innerText, body: g ? buildBulkBody(g, e) : null,
        intro: document.querySelector('#bulkBackdrop .bulk-intro').innerText };
    }, b1);
    assert('the bulk approve card opened after: no customer rate in it, "Not shown at your level", its body sends no fee and says moneyHidden',
      SECRET.every(x => !bulk.html.includes(x)) && /Not shown at your level/.test(bulk.text) && bulk.body && bulk.body.moneyHidden === true && !sendsPrice(bulk.body),
      `${SECRET.filter(x => bulk.html.includes(x))} ${J(bulk.body)} ${bulk.text.slice(0, 300)}`);
    assert('  its intro, redrawn when the answer came, no longer asks for a haul fee or a quarry rate',
      /Set the cost code \/ sub code once per project/.test(bulk.intro) && !/haul fee|quarry rate/i.test(bulk.intro), bulk.intro);
    await page.evaluate(() => { try { closeBulkApprove(); } catch (_) { /* no such */ } });
    const t2 = await entry('trucking', HA);
    await openModal(page, t2, 'approve');
    await sleep(600);
    const html = await modalHtml(page), text = await modalText(page), inputs = await priceInputs(page);
    assert('a fresh approve opened after: no rate in the window, no fee box, "Not shown at your level"',
      SECRET.every(x => !html.includes(x)) && inputs.length === 0 && /Not shown at your level/.test(text), `${J(inputs)} ${SECRET.filter(x => html.includes(x))}`);
    const { sent, msg } = await save(page, log);
    const t = await truckRows(t2);
    assert('  its save says moneyHidden and sends no price; the row is priced at the customer\'s rate (111.11)',
      sent && sent.sent && sent.sent.moneyHidden === true && !sendsPrice(sent.sent) && sent.status === 200 && t.length === 1 && num(t[0].haul_fee) === 111.11,
      `${msg} ${J(sent && sent.sent)} ${J(t)}`);
    assert('  no page errors', errors.length === 0, J(errors));
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J(PEOPLE.DEMO), U.DEMO.id]);
    await ctx.close();
  }

  // ── A page opened before this change, at level 1 ──────────────────────
  console.log('\nThe page before this change, open at level 1');
  if (!OLD_HTML) {
    console.log('  (no old page to serve — set OLD_PAYROLL_HTML)');
  } else {
    const { ctx, page, log } = await openPayroll('PR1', '/payroll-old.html');
    const dId = await postedDustDay();
    await openModal(page, dId, 'resplit');
    const html = await modalHtml(page);
    assert('it is sent no price (its boxes come up without them)', SECRET.every(s => !html.includes(s)), SECRET.filter(s => html.includes(s)));
    const { sent } = await save(page, log);
    assert('  its save goes through and every posted figure stays (nothing saved blank or at $0)',
      sent && sent.status === 200 && (await postedFigures(dId)) === POSTED, `${J(sent && sent.sent)} ${await postedFigures(dId)}`);
    const fresh = await entry('trucking', HA);
    await openModal(page, fresh, 'approve');
    const { sent: s2 } = await save(page, log);
    const t = await truckRows(fresh);
    assert('  a fresh trucking day it approves bills its customer\'s rate (111.11)',
      s2 && s2.status === 200 && t.length === 1 && num(t[0].haul_fee) === 111.11, `${J(s2 && s2.sent)} ${J(t)}`);
    await ctx.close();
  }
}

main()
  .catch(err => { failed++; _err('  ✗ threw:', err && err.stack); })
  .finally(async () => {
    try { if (browser) await browser.close(); } catch { /* ok */ }
    try { server.close(); } catch { /* ok */ }
    try { await teardown(); } catch { /* ok */ }
    await pool.end();
    _log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
