#!/usr/bin/env node
'use strict';
/**
 * Dust Control money below level 3, in a real browser: dust.html opened as a
 * Dust level 2 and a Dust level 3 login, through the real handlers
 * (api/data/[key].js, api/dust-rows.js, api/dust-config.js,
 * api/dust-audit.js), real sign-in tokens and a real Postgres.
 *
 *   level 2   Product Cost rows show no pay rate, no labor dollars and no
 *             total with labor in it ("Not shown at your level"), and offer
 *             no rate box; the rows of a customer billed through
 *             Intercompany show no rate, price or total on Tracking, Other
 *             Billing and EES Other, and offer no box for them; rows of a
 *             customer that is not show theirs; Manage Lists shows no
 *             employee pay rate and no default rate of that customer; one
 *             line on the page says amounts are not shown at this level; the
 *             Product Margin, Customer, Financial and Home figures leave such
 *             a row out whole and say "Not shown at your level" for that
 *             customer's money, never $0.00, and so do Home's equipment
 *             cards for a truck that worked such a row; its name in Manage Lists is
 *             not offered for editing; no
 *             pay rate or hidden amount is anywhere in the page. An edit of a
 *             hidden row saves (200, never a 409), the stored rates stay, and
 *             the Intercompany entry is repriced by the server. The audit
 *             log shows "Not shown at your level" for the rates of a row
 *             billed through Intercompany.
 *   level 3   every figure and box as before; no such line.
 *   old tab   the page as it was before this change (git 69cc53f0's
 *             dust.html, or OLD_DUST_HTML), open at level 2 against these
 *             handlers, then with its login promoted to level 3: its edits
 *             of a billed row save, never a 409, the stored rates stay and
 *             the Intercompany entry is neither voided nor priced at $0.
 *
 * Invented data only (company DMONEYUI, "Example Customer A/B/C",
 * "Test Employee One/Two/Three").
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-dust-money-browser.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dust-money-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'DMONEYUI';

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
  data:      require(path.join(ROOT, 'api/data/[key].js')),
  dustRows:  require(path.join(ROOT, 'api/dust-rows.js')),
  dustCfg:   require(path.join(ROOT, 'api/dust-config.js')),
  dustAudit: require(path.join(ROOT, 'api/dust-audit.js')),
};
const ROUTES = { '/api/dust-rows': H.dustRows, '/api/dust-config': H.dustCfg, '/api/dust-audit': H.dustAudit };

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(150); } return false; }
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
// The handlers' own logging, out of the way. They run while the page does,
// so it is filtered for good rather than swapped out around each call.
const _log = console.log, _err = console.error;
console.warn = () => {};
console.error = (...a) => { if (typeof a[0] === 'string' && /^\s*✗/.test(a[0])) _err(...a); };
console.log = (...a) => { if (!(typeof a[0] === 'string' && /^\[/.test(a[0]))) _log(...a); };
const quiet = fn => fn();

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = { D_L2: { dust: 'level2' }, D_L3: { dust: 'level3' }, D_ADMIN: { dust: 'admin' } };
const U = {};
const DIVS = ['dust', 'intercompany', 'trucking'];
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const t of ['dust_control_entries', 'dust_settings', 'dust_equipment', 'dust_companies', 'dropdown_lists', 'dust_control_audit_log', 'record_tombstones']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dust Money UI', $2)`, [CO, DIVS]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'dmui.' + name.toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
      VALUES ($1, $2, 'x', 'level1', false, $3::jsonb) RETURNING id`, [username, CO, JSON.stringify(roles)]);
    const access = accessFromRow({ role: 'level1', division_roles: roles, is_platform_admin: false, allowed_divisions: DIVS });
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, ...access }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, username, token, user: { username, companyCode: CO, companyName: 'Dust Money UI', ...access } };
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
    quiet(() => Promise.resolve(handler(vreq, vres))).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return { status, body: out };
  });
}
const callHandler = (handler, method, query, body, who) => new Promise(resolve => {
  const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
  quiet(() => Promise.resolve(handler({ method, query, headers: { authorization: 'Bearer ' + U[who].token }, body }, res)))
    .catch(err => resolve({ status: 500, body: { error: err.message } }));
});

// ── Stored values ────────────────────────────────────────────────────────
const A = 'Example Customer A', B = 'Example Customer B', C = 'Example Customer C';
const E1 = 'Test Employee One', E2 = 'Test Employee Two', E3 = 'Test Employee Three';
const LISTS = {
  equipment: [
    { id: 'uq-1', name: 'Water Truck 100', unit_number: '100', vehicle_rate: 100 },
    { id: 'uq-2', name: 'Water Truck 50', unit_number: '50', vehicle_rate: 50 },
  ],
  employees: [E1, E2, E3], materials: ['Test Material'], states: ['XX'], mu: ['gal'],
  companies: [
    { id: 'uco-a', name: A, tier: '', v1_rate: 137, v2_rate: 53, ub_rate: 0.47, men: [], locations: [] },
    { id: 'uco-b', name: B, tier: '', v1_rate: 100, v2_rate: 50, ub_rate: null, men: [], locations: [] },
    { id: 'uco-c', name: C, tier: '', v1_rate: 120, v2_rate: 60, ub_rate: null, men: [], locations: [] },
  ],
  employee_rates: { [E1]: 25.75, [E2]: 30.25, [E3]: 35.5 },
  cost_codes: [],
};
const ROW = (id, company, v1, v2) => ({ id, date: '2026-12-01', start_time: '07:00', end_time: '17:00', company, company_man: '', location: '',
  state: '', vehicle1: 'Water Truck 100', v1_unit: '100', v1_rate: String(v1), vehicle2: 'Water Truck 50', v2_unit: '50', v2_rate: String(v2),
  gallons_ub: '100', inv_number: '', inv_sent: '', inv_received: '', inv_status: '', cm_approval: '', inv_location: '' });
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value;

async function seed() {
  const cfg = await callHandler(H.dustCfg, 'PUT', {}, { settings: { ub_rate: 0.25 }, lists: LISTS }, 'D_ADMIN');
  if (cfg.status !== 200) throw new Error('seed config ' + JSON.stringify(cfg));
  await putKey('fct_intercompany_companies', [
    { id: 'uic-a', name: A, divisions: ['dust'] }, { id: 'uic-c', name: C, divisions: ['dust'] },
  ]);
  await putKey('fct_intercompany_removed_entries', []);
  // r-a: 10 h at 137 + 53, 100 gal at A's 0.47 = 1947.
  await putKey('fct_intercompany_billing_entries', [{ id: 'uice-r-a', source: 'dust', source_id: 'u-r-a', company_id: 'uic-a', company_name: A,
    actual_date: '2026-12-01', actual_start: '07:00', actual_end: '17:00', total_hours: 10, total: 1947, company_man: '', location: '',
    vehicle1: 'Water Truck 100', v1_unit: '100', v1_rate: '137', v1_total: 1370, vehicle2: 'Water Truck 50', v2_unit: '50', v2_rate: '53', v2_total: 530,
    gallons_ub: '100', ub_total: 47, inv_number: '', inv_status: '', sent_at: '2026-12-01T18:00:00.000Z', sent_by: 'someone' }]);
  const rows = await callHandler(H.dustRows, 'PUT', {}, { dustRows: [ROW('u-r-a', A, 137, 53), ROW('u-r-b', B, 100, 50)], deletedIds: [] }, 'D_ADMIN');
  if (rows.status !== 200) throw new Error('seed rows ' + JSON.stringify(rows));
  await putKey('dust_other_billing_rows', [
    { id: 'u-ob-a', date: '2026-12-02', inv_number: '', driver: '', truck_number: '', trailer_number: '', customer: A, destination: '', state: '',
      material: 'Test Material', gallons_bags: '10', mu: 'gal', price_per_unit: '23.45', trucking_hrs: '2', trucking_rate: '67.89', comments: '' },
    { id: 'u-ob-b', date: '2026-12-02', inv_number: '', driver: '', truck_number: '', trailer_number: '', customer: B, destination: '', state: '',
      material: 'Test Material', gallons_bags: '10', mu: 'gal', price_per_unit: '20', trucking_hrs: '2', trucking_rate: '50', comments: '' },
  ]);
  await putKey('dust_ees_other_rows', [
    { id: 'u-ee-c', actual_date: '2026-12-03', actual_start: '08:00', actual_end: '12:00', actual_hours: 4, driver: '', unit: '', customer: C,
      location: '', name: C, job_number: '', billing: 'Billable', activity: 'Washing', rate: 61.5, comments: '' },
    { id: 'u-ee-b', actual_date: '2026-12-03', actual_start: '08:00', actual_end: '12:00', actual_hours: 4, driver: '', unit: '', customer: B,
      location: '', name: B, job_number: '', billing: 'Billable', activity: 'Washing', rate: 60, comments: '' },
  ]);
  await q(`INSERT INTO dust_control_audit_log (company_code, row_id, action, username, changes, snapshot, source)
           VALUES ($1, 'u-r-a', 'UPDATE', 'someone', $2::jsonb, NULL, 'tracking')`,
    [CO, JSON.stringify({ v1_rate: { from: '131', to: '137' } })]);
  await putKey('dust_product_cost_rows', [
    { id: 'u-pc-1', date: '2026-12-04', hours: '8', mix_type: '', cost_code: '', sub_code: '', employee: E1, rate: 25.75,
      material: 'Test Material', supplier: '', units: '2', unit_cost: '10' },
  ]);
}

// ── The page ─────────────────────────────────────────────────────────────
// The page before this change, for the old-tab case.
let OLD_HTML = null;
try {
  OLD_HTML = process.env.OLD_DUST_HTML ? fs.readFileSync(process.env.OLD_DUST_HTML)
    : require('child_process').execFileSync('git', ['-C', ROOT, 'show', '69cc53f033d4cb2be61e98ad0b00e4d0801c2b67:dust.html'], { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
} catch { OLD_HTML = null; }
const server = http.createServer((rq, res) => {
  if (rq.url.split('?')[0] === '/dust-old.html' && OLD_HTML) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(OLD_HTML); }
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
  res.writeHead(200, { 'Content-Type': type });
  res.end(fs.readFileSync(f));
});
let browser = null, BASE = '';
async function openDust(who, file = '/dust.html') {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], alerts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { alerts.push(d.type() + ': ' + d.message()); return d.dismiss().catch(() => {}); });
  await page.addInitScript(({ s }) => {
    localStorage.setItem('fct_token', s.token);
    localStorage.setItem('fct_user', JSON.stringify(s.user));
    localStorage.setItem('fct_division', 'dust');
    localStorage.setItem('fct_company_code', s.user.companyCode);
    try { sessionStorage.setItem('fct_mathis_nudge_dust', '1'); } catch (_) { /* fine */ }
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { s: U[who] });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const query = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    let h = ROUTES[p] || null;
    if (p.startsWith('/api/data/')) { h = H.data; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    if (h) {
      const e = { m, p, key: query.key || '', status: null };
      log.push(e);
      const out = await viaHandler(h, route, query, headers);
      e.status = out.status; e.body = out.body;
      return;
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
  });
  await page.goto(BASE + file);
  await page.waitForFunction(() => typeof rows !== 'undefined' && dustLoaded && dustConfigLoaded && rows.length === 2
    && typeof pcLoaded !== 'undefined' && pcLoaded && obLoaded && eeLoaded, null, { timeout: 60000 });
  await sleep(2500);   // the load's own syncs
  return { ctx, page, errors, log, alerts };
}
const tab = async (page, name) => { await page.click(`.tab-btn[data-tab="${name}"]`); await sleep(400); };
// The text of a table row, by the id of the row it draws.
const rowText = (page, tbody, list, id) => page.evaluate(({ tbody, list, id }) => {
  const arr = ({ rows: typeof rows !== 'undefined' ? rows : [], obRows: typeof obRows !== 'undefined' ? obRows : [],
    eeRows: typeof eeRows !== 'undefined' ? eeRows : [], pcRows: typeof pcRows !== 'undefined' ? pcRows : [] })[list];
  const i = arr.findIndex(r => r && r.id === id);
  const tr = document.querySelector(`#${tbody} tr[data-idx="${i}"]`);
  return tr ? { text: tr.innerText, inputs: [...tr.querySelectorAll('input[type="number"]')].map(x => x.value) } : null;
}, { tbody, list, id });

async function level(who, hidden) {
  console.log(`\n[dust.html as Dust ${who === 'D_L2' ? 'level 2' : 'level 3'}]`);
  await teardown(); await setup(); await seed();
  const o = await openDust(who);
  try {
    const { page } = o;
    const banner = await page.evaluate(() => { const el = document.getElementById('dustMoneyBanner'); return el ? { hidden: el.hidden, text: el.innerText } : null; });
    if (hidden) assert('one line says some amounts are not shown at this level', banner && !banner.hidden && /not shown at your level/i.test(banner.text), JSON.stringify(banner));
    else assert('no such line', !banner || banner.hidden, JSON.stringify(banner));

    await tab(page, 'tracking');
    const ra = await rowText(page, 'dustTbody', 'rows', 'u-r-a');
    const rb = await rowText(page, 'dustTbody', 'rows', 'u-r-b');
    if (hidden) {
      assert('Tracking: a row billed through Intercompany shows "Not shown at your level" and no rate box',
        ra && /Not shown at your level/.test(ra.text) && !ra.inputs.includes('137') && !ra.inputs.includes('53') && !/1,947|1,370|530\.00/.test(ra.text), JSON.stringify(ra));
    } else {
      assert('Tracking: the billed row\'s rates and total', ra && ra.inputs.some(v => Number(v) === 137) && /1,947/.test(ra.text), JSON.stringify(ra));
    }
    assert('Tracking: a row not billed so shows its rates and total',
      rb && rb.inputs.some(v => Number(v) === 100) && /1,525\.00/.test(rb.text) && !/Not shown/.test(rb.text), JSON.stringify(rb));

    await tab(page, 'product-cost');
    const pc = await rowText(page, 'pcTbody', 'pcRows', 'u-pc-1');
    const pcTot = await page.evaluate(() => document.getElementById('pc-tot-labor').innerText);
    if (hidden) {
      assert('Product Cost: no pay rate, no labor dollars, no rate box', pc && !pc.inputs.some(v => Number(v) === 25.75) && !/206\.00|226\.00/.test(pc.text)
        && /Not shown at your level/.test(pc.text) && /Not shown at your level/.test(pcTot), JSON.stringify(pc) + pcTot);
      assert('Product Cost: material still shown', /\$20\.00/.test(pc.text), JSON.stringify(pc));
    } else {
      assert('Product Cost: the pay rate and labor dollars', pc && pc.inputs.some(v => Number(v) === 25.75) && /206\.00/.test(pc.text), JSON.stringify(pc));
    }

    await tab(page, 'other-billing');
    const oa = await rowText(page, 'obTbody', 'obRows', 'u-ob-a');
    const ob = await rowText(page, 'obTbody', 'obRows', 'u-ob-b');
    if (hidden) {
      assert('Other Billing: a billed row\'s prices and total not shown', oa && /Not shown at your level/.test(oa.text)
        && !oa.inputs.some(v => Number(v) === 23.45 || Number(v) === 67.89) && !/370\.28/.test(oa.text), JSON.stringify(oa));
    } else {
      assert('Other Billing: the billed row\'s prices', oa && oa.inputs.some(v => Number(v) === 23.45) && /370\.28/.test(oa.text), JSON.stringify(oa));
    }
    assert('Other Billing: a row not billed so as before', ob && ob.inputs.some(v => Number(v) === 20) && /300\.00/.test(ob.text), JSON.stringify(ob));

    await tab(page, 'ees-other');
    const ec = await rowText(page, 'eeTbody', 'eeRows', 'u-ee-c');
    if (hidden) {
      assert('EES Other: a billed row\'s rate and total not shown', ec && /Not shown at your level/.test(ec.text) && !ec.inputs.some(v => Number(v) === 61.5) && !/246\.00/.test(ec.text), JSON.stringify(ec));
    } else {
      assert('EES Other: the billed row\'s rate and total', ec && ec.inputs.some(v => Number(v) === 61.5) && /246\.00/.test(ec.text), JSON.stringify(ec));
    }

    // Manage Lists
    await page.evaluate(() => openListsModal());
    await sleep(400);
    const lists = await page.evaluate(() => ({
      emp: document.getElementById('li-employees') ? document.getElementById('li-employees').innerText : '',
      empInputs: [...document.querySelectorAll('#li-employees input[type="number"]')].map(x => x.value),
      cos: [...document.querySelectorAll('.company-item')].map(el => ({ name: (el.querySelector('input[type="text"]') || {}).value,
        text: el.innerText, nums: [...el.querySelectorAll('.company-rates-row input[type="number"]')].map(x => x.value) })),
    }));
    const coA = lists.cos.find(c => c.name === A) || {};
    if (hidden) {
      assert('Manage Lists: no employee pay rate', lists.empInputs.length === 0 && !/25\.75|30\.25|35\.5/.test(lists.emp) && /Not shown at your level/.test(lists.emp), JSON.stringify(lists.emp));
      assert('Manage Lists: no default rate of a customer billed through Intercompany', coA.nums && coA.nums.length === 0 && /Not shown at your level/.test(coA.text || ''), JSON.stringify(coA));
    } else {
      assert('Manage Lists: employee pay rates', lists.empInputs.some(v => Number(v) === 25.75), JSON.stringify(lists.empInputs));
      assert('Manage Lists: the customer\'s default rates', coA.nums && coA.nums.some(v => Number(v) === 137), JSON.stringify(coA));
    }
    const nameLocked = await page.evaluate(name => {
      const el = [...document.querySelectorAll('.company-item')].map(x => x.querySelector('input[type="text"]')).find(i => i && i.value === name);
      return el ? el.readOnly : null;
    }, A);
    if (hidden) assert('Manage Lists: that customer\'s name is not offered for editing', nameLocked === true, String(nameLocked));
    else assert('Manage Lists: level 3 can rename it', nameLocked === false, String(nameLocked));
    await page.evaluate(() => closeListsModal());

    await tab(page, 'reports');
    await page.evaluate(() => loadAuditLog());
    await until(() => page.evaluate(() => /UPDATE|Updated|Edited|edit/i.test((document.getElementById('auditTbody') || {}).innerText || '')
      && !/Loading/.test((document.getElementById('auditTbody') || {}).innerText || '')), 8000);
    const audit = await page.evaluate(() => (document.getElementById('auditTbody') || {}).innerText || '');
    if (hidden) {
      assert('Audit log: a billed row\'s rates "Not shown at your level"', /Not shown at your level/.test(audit) && !/\b131\b|\b137\b/.test(audit), audit.slice(0, 400));
    } else {
      assert('Audit log: the rates as logged', /\b137\b/.test(audit) && !/Not shown/.test(audit), audit.slice(0, 400));
    }

    await page.evaluate(() => renderActualProfitMargin());
    const apm = await page.evaluate(() => (document.getElementById('apm-note') || {}).innerText || '');
    if (hidden) assert('Analytics: no actual profit margin without the labor and billed amounts in it', /Not shown at your level/.test(apm) && !/\$/.test(apm), apm);
    else assert('Analytics: the actual profit margin', /\$/.test(apm) && !/Not shown/.test(apm), apm);

    // Product Margin, Customer, Financial and Home. The rows are dated this
    // year for the Home figures while they are drawn, then put back.
    const panels = await page.evaluate(() => {
      const keep = { rows: rows.map(r => r.date), ob: obRows.map(r => r.date), ee: eeRows.map(r => r.actual_date) };
      const yr = String(new Date().getFullYear());
      rows.forEach(r => { r.date = yr + String(r.date).slice(4); });
      obRows.forEach(r => { r.date = yr + String(r.date).slice(4); });
      eeRows.forEach(r => { r.actual_date = yr + String(r.actual_date).slice(4); });
      try {
        _anYear = null;
        renderProfitMargin(); renderCustomerAnalytics(); renderFinancial(); renderHomeDashboard();
        const rowOf = (sel, name) => [...document.querySelectorAll(sel + ' tr')].map(tr => tr.innerText).find(t => t.includes(name)) || '';
        return {
          pm: (document.getElementById('pm-track-note') || {}).innerText || '',
          cust: rowOf('#an-detail-body', 'Example Customer A'),
          custB: rowOf('#an-detail-body', 'Example Customer B'),
          bar: (document.getElementById('an-bar-invoice') || {}).innerText || '',
          fin: rowOf('#fin-co-yr-body', 'Example Customer A'),
          home: rowOf('#home-content tbody', 'Example Customer A'),
        };
      } finally {
        rows.forEach((r, i) => { r.date = keep.rows[i]; });
        obRows.forEach((r, i) => { r.date = keep.ob[i]; });
        eeRows.forEach((r, i) => { r.actual_date = keep.ee[i]; });
      }
    });
    // Home's equipment cards, with two trucks of their own while they are
    // drawn (taken off after): one that worked only a row of the customer
    // billed through Intercompany, one only a row of a customer that is not.
    panels.equip = await page.evaluate(() => {
      const keep = rows.map(r => r.date);
      const yr = String(new Date().getFullYear());
      const extra = (id, company, truck) => ({ id, date: yr + '-12-01', start_time: '07:00', end_time: '17:00', company, company_man: '', location: '',
        state: '', vehicle1: truck, v1_unit: '', v1_rate: '120', vehicle2: '', v2_unit: '', v2_rate: '', gallons_ub: '' });
      rows.forEach(r => { r.date = yr + String(r.date).slice(4); });
      rows.push(extra('tmp-wt300', 'Example Customer A', 'Water Truck 300'), extra('tmp-wt200', 'Example Customer B', 'Water Truck 200'));
      try {
        renderHomeDashboard();
        return Object.fromEntries([...document.querySelectorAll('#home-content .dash-equip-card')]
          .map(c => [(c.querySelector('.dash-equip-name') || {}).textContent || '', ((c.querySelector('.dash-equip-rev') || {}).textContent || '').trim()]));
      } finally {
        for (let i = rows.length - 1; i >= 0; i--) if (/^tmp-wt/.test(rows[i].id)) rows.splice(i, 1);
        rows.forEach((r, i) => { r.date = keep[i]; });
        renderHomeDashboard();
      }
    });
    if (hidden) {
      assert('Product Margin: $/gal from the rows whose money is shown, gallons and revenue alike, and says the rest are left out',
        /\$15\.2500\/gal/.test(panels.pm) && /100 gal/.test(panels.pm) && /\$1,525\.00 invoiced/.test(panels.pm) && /1 job not shown at your level left out/.test(panels.pm), panels.pm);
      assert('Customer: that customer\'s money and tier "Not shown at your level", never $0.00',
        /Not shown at your level/.test(panels.cust) && !/\$0\.00/.test(panels.cust) && !/LOW|MODERATE|CRITICAL/i.test(panels.cust) && /\$1,525\.00/.test(panels.custB), JSON.stringify(panels));
      assert('Customer: no invoice bar for it', !/Example Customer A/.test(panels.bar) && /Example Customer B/.test(panels.bar), panels.bar);
      assert('Financial: its revenue "Not shown at your level", never $0.00', /Not shown at your level/.test(panels.fin) && !/\$0\.00/.test(panels.fin), panels.fin);
      assert('Home: its revenue "Not shown at your level", never $0.00', /Not shown at your level/.test(panels.home) && !/\$0\.00/.test(panels.home), panels.home);
      assert('Home, Equipment: a truck that worked a billed row shows "Not shown at your level", never $0.00 or the rest\'s sum; one that did not, its revenue',
        panels.equip['Water Truck 300'] === 'Not shown at your level' && panels.equip['Water Truck 100'] === 'Not shown at your level'
          && panels.equip['Water Truck 50'] === 'Not shown at your level' && panels.equip['Water Truck 200'] === '$1,200.00', JSON.stringify(panels.equip));
    } else {
      assert('Product Margin: every row', /\$17\.3600\/gal/.test(panels.pm) && /200 gal/.test(panels.pm) && !/not shown/i.test(panels.pm), panels.pm);
      assert('Customer, Financial, Home: that customer\'s money',
        /\$1,947\.00/.test(panels.cust) && /Example Customer A/.test(panels.bar) && /\$1,947\.00/.test(panels.fin) && /\$2,317\.28/.test(panels.home)
        && !/Not shown/.test(panels.cust + panels.fin + panels.home), JSON.stringify(panels));
      assert('Home, Equipment: each truck\'s revenue', panels.equip['Water Truck 300'] === '$1,200.00' && panels.equip['Water Truck 200'] === '$1,200.00'
        && /^\$/.test(panels.equip['Water Truck 100'] || '') && /^\$/.test(panels.equip['Water Truck 50'] || ''), JSON.stringify(panels.equip));
    }

    if (hidden) {
      const html = await page.content();
      assert('no pay rate or hidden amount anywhere in the page', !/25\.75|30\.25|35\.5\b|23\.45|67\.89|61\.5\b|value="137|1,947/.test(html),
        (html.match(/.{60}(25\.75|30\.25|23\.45|67\.89|61\.5|1,947).{60}/) || [''])[0]);
      const state = await page.evaluate(() => JSON.stringify({ rows, obRows, eeRows, pcRows, dustLists }));
      assert('nor in what the page holds', !/25\.75|30\.25|23\.45|67\.89|61\.5|"137/.test(state), state.slice(0, 300));

      // An edit of a hidden row: the save is taken and keeps the stored rates.
      await tab(page, 'tracking');
      await page.evaluate(() => { const i = rows.findIndex(r => r.id === 'u-r-a'); set(i, 'end_time', '15:00'); });
      const saved = await until(async () => ((await q(`SELECT end_time FROM dust_control_entries WHERE company_code = $1 AND id = 'u-r-a'`, [CO]))[0] || {}).end_time === '15:00');
      const r = (await q(`SELECT v1_rate, v2_rate FROM dust_control_entries WHERE company_code = $1 AND id = 'u-r-a'`, [CO]))[0];
      assert('an edit of a billed row saves', saved);
      assert('  its stored rates stay', r && Number(r.v1_rate) === 137 && Number(r.v2_rate) === 53, JSON.stringify(r));
      await until(async () => ((await getKey('fct_intercompany_billing_entries')) || []).some(e => e.id === 'uice-r-a' && e.total_hours === 8), 8000);
      const e = ((await getKey('fct_intercompany_billing_entries')) || []).find(x => x.id === 'uice-r-a') || {};
      assert('  its Intercompany entry repriced by the server (8 h)', e.total_hours === 8 && e.v1_total === 1096 && e.total === 1567 && e.v1_rate !== '' , JSON.stringify(e));
      await page.evaluate(() => { const i = pcRows.findIndex(r => r.id === 'u-pc-1'); pcSet(i, 'hours', '6'); });
      const pcSaved = await until(async () => (((await getKey('dust_product_cost_rows')) || [])[0] || {}).hours === '6');
      const pcNow = ((await getKey('dust_product_cost_rows')) || [])[0] || {};
      assert('a Product Cost edit saves, its pay rate as stored', pcSaved && pcNow.rate === 25.75 && !JSON.stringify(pcNow).includes('_money_hidden'), JSON.stringify(pcNow));
      await sleep(1500);
      const refused = o.log.filter(x => x.status >= 400);
      assert('none of the page\'s requests refused (no 409)', refused.length === 0, JSON.stringify(refused.map(x => [x.m, x.p, x.key, x.status, x.body])));
      const sentFlag = o.log.filter(x => x.m === 'PUT');
      assert('the page saved', sentFlag.length > 0, JSON.stringify(o.log.map(x => [x.m, x.p, x.key, x.status])));
    }
    assert('no page error', o.errors.length === 0, o.errors.join(' | '));
    assert('no alert', o.alerts.length === 0, o.alerts.join(' | '));
  } finally { await o.ctx.close(); }
}

async function oldTab() {
  console.log('\n[the page before this change, open at level 2, then promoted to level 3]');
  if (!OLD_HTML) { assert('the old page could be read from git', false); return; }
  await teardown(); await setup(); await seed();
  const o = await openDust('D_L2', '/dust-old.html');
  const stored = async () => (await q(`SELECT end_time, v1_rate, v2_rate FROM dust_control_entries WHERE company_code = $1 AND id = 'u-r-a'`, [CO]))[0] || {};
  const entry = async () => ((await getKey('fct_intercompany_billing_entries')) || []).find(x => x.source_id === 'u-r-a');
  try {
    const { page } = o;
    await page.evaluate(() => { const i = rows.findIndex(r => r.id === 'u-r-a'); set(i, 'end_time', '15:00'); });
    const saved = await until(async () => (await stored()).end_time === '15:00');
    await sleep(4000);   // its Intercompany sync
    let r = await stored(), e = await entry();
    assert('level 2: its edit of a billed row saves', saved);
    assert('  the stored rates stay', Number(r.v1_rate) === 137 && Number(r.v2_rate) === 53, JSON.stringify(r));
    assert('  its Intercompany entry stays, priced by the server (8 h)', e && e.total_hours === 8 && e.total === 1567 && Number(e.v1_rate) === 137, JSON.stringify(e));

    // Promoted while the tab is open: its copy still holds no rates.
    await q(`UPDATE users SET division_roles = $2::jsonb WHERE id = $1`, [U.D_L2.id, JSON.stringify({ dust: 'level3' })]);
    await page.evaluate(() => { const i = rows.findIndex(r => r.id === 'u-r-a'); set(i, 'end_time', '16:00'); });
    const saved2 = await until(async () => (await stored()).end_time === '16:00');
    await sleep(4000);
    r = await stored(); e = await entry();
    assert('promoted: its edit saves', saved2);
    assert('  the stored rates stay', Number(r.v1_rate) === 137 && Number(r.v2_rate) === 53, JSON.stringify(r));
    assert('  its Intercompany entry is not voided', e && !e.voided && Number(e.total) > 0, JSON.stringify(e));
    const refused = o.log.filter(x => x.status >= 400);
    assert('none of its requests refused (no 409)', refused.length === 0, JSON.stringify(refused.map(x => [x.m, x.p, x.key, x.status, x.body])));
    assert('no page error', o.errors.length === 0, o.errors.join(' | '));
  } finally { await o.ctx.close(); }
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await level('D_L2', true);
    await level('D_L3', false);
    await oldTab();
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    await browser.close().catch(() => {});
    server.close();
    try { await teardown(); } catch { /* ok */ }
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
