#!/usr/bin/env node
'use strict';
/**
 * The profit margin a browser cached from the old shared dust records, in a
 * real browser: dust.html opened through the real handlers
 * (api/data/[key].js, api/dust-rows.js, api/dust-config.js), a real sign-in
 * token and a real Postgres.
 *
 *   held none   the company holds no margin of its own and this browser
 *               cached the old shared records' margin. The page puts it back
 *               (its rescue of an unsaved edit), the server leaves it out
 *               and says marginLeftOut, and the page forgets it: the cache is
 *               gone, the calculator is blank, nothing is sent again, and a
 *               reload stays blank.
 *   saved one   the company saved a margin of its own: it is never touched —
 *               the calculator shows it, the cache keeps it, and an edit of it
 *               saves as before.
 *   typed one   a margin this browser typed and never saved (not the old
 *               one) is stored, and the cache keeps it.
 *   old page    dust.html from before this change keeps working: it puts
 *               the cached margin back on each load, and nothing is stored.
 *
 * Without api/lib/own-records.js (the change that leaves the old margin out)
 * this harness answers for it: a save carrying the old margin reaches the real
 * handler without it, and the answer says marginLeftOut, as that change makes
 * the real one say. With it, the real handlers answer on their own.
 *
 * Invented data only (company DMARGUI, round made-up margin figures).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-dust-margin-cache-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dust-margin-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'DMARGUI';
const HAS_OWN_RECORDS = fs.existsSync(path.join(ROOT, 'api/lib/own-records.js'));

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
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  dustRows: require(path.join(ROOT, 'api/dust-rows.js')),
  dustCfg:  require(path.join(ROOT, 'api/dust-config.js')),
};
const ROUTES = { '/api/dust-rows': H.dustRows, '/api/dust-config': H.dustCfg };

let passed = 0, failed = 0;
const _log = console.log, _err = console.error;
function assert(label, cond, detail) {
  if (cond) { passed++; _log(`  ✓ ${label}`); }
  else { failed++; _err(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
console.warn = () => {};
console.error = () => {};
console.log = (...a) => { if (!(typeof a[0] === 'string' && /^\[/.test(a[0]))) _log(...a); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);

// The old shared records' margin, as a browser kept it, and a margin a
// company saved itself. Round, made-up figures.
const PM_OLD = { base_gal: 10, base_rate: 1.5, soap_gal: 1, soap_rate: 2, water_gal: 5, water_rate: 0.1, mix_parts: 3, charge_basis: 'invoice', charge: null };
const PM_OWN = { base_gal: 20, base_rate: 2.5, soap_gal: 2, soap_rate: 3, water_gal: 6, water_rate: 0.2, mix_parts: 4, charge_basis: 'invoice', charge: null };
const NUMS = ['base_gal', 'base_rate', 'soap_gal', 'soap_rate', 'water_gal', 'water_rate', 'mix_parts', 'charge'];
const sameNums = (a, b) => NUMS.every(k => ((a || {})[k] == null ? null : Number(a[k])) === ((b || {})[k] == null ? null : Number(b[k])));
const PM_KEY = 'fct_dust_pm:' + CO;

let U = null;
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
  const DIVS = ['dust'];
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dust Margin UI', $2)`, [CO, DIVS]);
  const roles = { dust: 'admin' };
  const username = 'dmargui.admin';
  const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
    VALUES ($1, $2, 'x', 'level1', false, $3::jsonb) RETURNING id`, [username, CO, J(roles)]);
  const access = accessFromRow({ role: 'level1', division_roles: roles, is_platform_admin: false, allowed_divisions: DIVS });
  const token = jwt.sign({ userId: row.id, username, companyCode: CO, ...access }, process.env.JWT_SECRET, { expiresIn: '1h' });
  U = { id: row.id, username, token, user: { username, companyCode: CO, companyName: 'Dust Margin UI', ...access } };
}
const callHandler = (handler, method, query, body) => new Promise(resolve => {
  const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
  Promise.resolve(handler({ method, query, headers: { authorization: 'Bearer ' + U.token }, body }, res))
    .catch(err => resolve({ status: 500, body: { error: err.message } }));
});
const LISTS = { equipment: [{ id: 'dmu-e1', name: 'Water Truck Alpha', unit_number: 'U-A', vehicle_rate: 100 }], employees: [],
  companies: [{ id: 'dmu-c1', name: 'Example Customer A', tier: '', v1_rate: 100, v2_rate: 50, ub_rate: null, men: [], locations: [] }],
  materials: [], states: [], mu: [], employee_rates: {}, cost_codes: [] };
const ownMargin = async () => {
  const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':dust_settings']);
  return r.length ? r[0].value.profit_margin : undefined;
};

function viaHandler(handler, route, query, headers, bodyOverride) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  if (bodyOverride) body = bodyOverride(body);
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      send(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
}

// dust.html as it was before this change, for a page left open since.
const BASE_REV = '956b177859ad28035169230ea0eec1cdb3e12ced';
let OLD_DUST = null;
try { OLD_DUST = require('child_process').execFileSync('git', ['show', BASE_REV + ':dust.html'], { cwd: ROOT, maxBuffer: 64 << 20 }); }
catch { OLD_DUST = process.env.OLD_DUST_HTML ? fs.readFileSync(process.env.OLD_DUST_HTML) : null; }
const server = http.createServer((rq, res) => {
  if (rq.url.split('?')[0] === '/dust-old.html' && OLD_DUST) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(OLD_DUST);
  }
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
  res.writeHead(200, { 'Content-Type': type });
  res.end(fs.readFileSync(f));
});
let browser = null, BASE = '';

// A browser context whose storage starts with `cache` under the margin key
// (set once: a reload keeps whatever the page left there).
// `holdFirstMargin`: the answer to the first save carrying a margin reaches
// the page that many ms late (the server has taken it by then).
async function openContext(cache, { holdFirstMargin = 0 } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const log = [];
  let held = false;
  await ctx.addInitScript(({ s, key, cache }) => {
    localStorage.setItem('fct_token', s.token);
    localStorage.setItem('fct_user', JSON.stringify(s.user));
    localStorage.setItem('fct_division', 'dust');
    localStorage.setItem('fct_company_code', s.user.companyCode);
    if (!localStorage.getItem('__seeded')) {
      localStorage.setItem('__seeded', '1');
      if (cache) localStorage.setItem(key, JSON.stringify(cache));
    }
    try { sessionStorage.setItem('fct_mathis_nudge_dust', '1'); } catch (_) { /* fine */ }
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { s: U, key: PM_KEY, cache });
  await ctx.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const query = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    let h = ROUTES[p] || null;
    if (p.startsWith('/api/data/')) { h = H.data; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    if (!h) return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
    let sent = null;
    try { sent = rq.postData() ? JSON.parse(rq.postData()) : null; } catch { sent = null; }
    // Standing in for api/lib/own-records.js where it is not here: the old
    // margin, sent by this company (which holds none), is left out.
    const leaveOut = !HAS_OWN_RECORDS && p === '/api/dust-config' && m === 'PUT' && sent && sent.settings
      && sent.settings.profit_margin && sameNums(sent.settings.profit_margin, PM_OLD) && (await ownMargin()) == null;
    const out = await viaHandler(h, route, query, headers, leaveOut ? b => {
      const settings = Object.assign({}, b.settings); delete settings.profit_margin; return Object.assign({}, b, { settings });
    } : null);
    if (leaveOut && out.status === 200 && out.body) out.body.marginLeftOut = true;
    log.push({ m, p, sent, status: out.status, body: out.body });
    if (holdFirstMargin && !held && p === '/api/dust-config' && m === 'PUT' && sent && sent.settings && 'profit_margin' in sent.settings) {
      held = true;
      await sleep(holdFirstMargin);
    }
    route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
  });
  return { ctx, log };
}
async function openDust(ctx, file = '/dust.html') {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.goto(BASE + file);
  await page.waitForFunction(() => typeof dustConfigLoaded !== 'undefined' && dustConfigLoaded && typeof dustLoaded !== 'undefined' && dustLoaded,
    null, { timeout: 60000 });
  await sleep(3000);   // the load's own saves (a rescued margin goes after 0.9 s)
  return { page, errors };
}
const pmInputs = page => page.evaluate(() => ['base-gal', 'base-rate', 'soap-gal', 'soap-rate', 'water-gal', 'water-rate', 'mix-parts']
  .map(id => (document.getElementById('pm-' + id) || {}).value));
const cacheOf = page => page.evaluate(key => localStorage.getItem(key), PM_KEY);
const marginPuts = log => log.filter(e => e.p === '/api/dust-config' && e.m === 'PUT' && e.sent && e.sent.settings && 'profit_margin' in e.sent.settings);

async function main() {
  await setup();
  const seeded = await callHandler(H.dustCfg, 'PUT', {}, { settings: { ub_rate: 0.25 }, lists: LISTS });
  if (seeded.status !== 200) throw new Error('seed config ' + J(seeded));
  const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  BASE = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });

  // With the old records change here, the old margin is the bare record's.
  let bare = null;
  if (HAS_OWN_RECORDS) {
    bare = await q(`SELECT value FROM app_data WHERE key = 'dust_settings'`);
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ('dust_settings', $1::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [J({ profit_margin: PM_OLD })]);
  }
  try {
    console.log('\nThe company holds no margin; this browser cached the old shared one');
    {
      const { ctx, log } = await openContext({ pm: PM_OLD, synced: PM_OLD });
      const { page, errors } = await openDust(ctx);
      const puts = marginPuts(log);
      const inputs = await pmInputs(page);
      const cache = await cacheOf(page);
      assert('the page put it back once, and the server left it out (marginLeftOut)',
        puts.length === 1 && puts[0].status === 200 && puts[0].body && puts[0].body.marginLeftOut === true, J(puts.map(e => [e.status, e.body])));
      assert('  the cached copy is gone from this browser', cache === null, cache);
      assert('  the calculator is blank', inputs.every(v => v === ''), J(inputs));
      assert('  the company still holds no margin', (await ownMargin()) == null, J(await ownMargin()));
      await sleep(1500);
      assert('  nothing more is sent', marginPuts(log).length === 1, marginPuts(log).length);
      await page.reload();
      await page.waitForFunction(() => typeof dustConfigLoaded !== 'undefined' && dustConfigLoaded, null, { timeout: 60000 });
      await sleep(2500);
      assert('after a reload: still blank, still no cached copy, nothing sent',
        (await pmInputs(page)).every(v => v === '') && (await cacheOf(page)) === null && marginPuts(log).length === 1,
        `${J(await pmInputs(page))} ${await cacheOf(page)} ${marginPuts(log).length}`);
      assert('  no page errors', errors.length === 0, J(errors));
      await ctx.close();
    }

    console.log('\nThe same, a margin typed while the page\'s put-back is still unanswered');
    {
      const { ctx, log } = await openContext({ pm: PM_OLD, synced: PM_OLD }, { holdFirstMargin: 4500 });
      const { page, errors } = await openDust(ctx);
      // The put-back went about 0.9 s after the load; its answer is held.
      await page.evaluate(() => { document.getElementById('pm-base-rate').value = '1.75'; pmOnInput(); });
      await sleep(6000);
      const puts = marginPuts(log);
      const cache = JSON.parse((await cacheOf(page)) || 'null');
      const own = await ownMargin();
      assert('the put-back is answered marginLeftOut; the margin typed since is kept: on screen, in the cache, and stored',
        puts.length >= 2 && puts[0].body && puts[0].body.marginLeftOut === true && (await pmInputs(page))[1] === '1.75'
        && cache && Number(cache.pm.base_rate) === 1.75 && own && Number(own.base_rate) === 1.75,
        `${J(puts.map(e => [e.status, e.body && e.body.marginLeftOut, e.sent.settings.profit_margin && e.sent.settings.profit_margin.base_rate]))} ${J(await pmInputs(page))} ${J(cache)} ${J(own)}`);
      assert('  no page errors', errors.length === 0, J(errors));
      await ctx.close();
      // Back to a company with no margin of its own, for the cases below.
      await callHandler(H.dustCfg, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25, profit_margin: null } });
      await q(`UPDATE app_data SET value = value - 'profit_margin' WHERE key = $1`, [CO + ':dust_settings']);
    }

    console.log('\nA page opened before this change, the same browser cache');
    if (!OLD_DUST) assert('the page before this change can be read (git show or OLD_DUST_HTML)', false);
    else {
      const { ctx, log } = await openContext({ pm: PM_OLD, synced: PM_OLD });
      const { page, errors } = await openDust(ctx, '/dust-old.html');
      const first = marginPuts(log).length;
      await page.reload();
      await page.waitForFunction(() => typeof dustConfigLoaded !== 'undefined' && dustConfigLoaded, null, { timeout: 60000 });
      await sleep(2500);
      assert('it keeps working: it puts the margin back on each load, and nothing is stored',
        first === 1 && marginPuts(log).length === 2 && marginPuts(log).every(e => e.status === 200) && (await ownMargin()) == null,
        `${first} ${marginPuts(log).length} ${J(await ownMargin())}`);
      assert('  no page errors', errors.length === 0, J(errors));
      await ctx.close();
    }

    console.log('\nA margin typed in this browser and never saved (not the old one)');
    {
      const PM_TYPED = Object.assign({}, PM_OLD, { base_rate: 1.25 });
      const { ctx, log } = await openContext({ pm: PM_TYPED, synced: PM_OLD });
      const { page, errors } = await openDust(ctx);
      const puts = marginPuts(log);
      const cache = JSON.parse((await cacheOf(page)) || 'null');
      const inputs = await pmInputs(page);
      assert('it is stored, no marginLeftOut, the cache and the calculator keep it',
        puts.length === 1 && puts[0].status === 200 && !puts[0].body.marginLeftOut && sameNums(await ownMargin(), PM_TYPED)
        && cache && sameNums(cache.pm, PM_TYPED) && inputs[1] === '1.25', `${J(puts.map(e => e.body))} ${J(await ownMargin())} ${J(cache)} ${J(inputs)}`);
      assert('  no page errors', errors.length === 0, J(errors));
      await ctx.close();
    }

    console.log('\nThe company saved a margin of its own');
    {
      const r = await callHandler(H.dustCfg, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25, profit_margin: PM_OWN } });
      if (r.status !== 200) throw new Error('seed own margin ' + J(r));
      const { ctx, log } = await openContext({ pm: PM_OWN, synced: PM_OWN });
      const { page, errors } = await openDust(ctx);
      const inputs = await pmInputs(page);
      const cache = JSON.parse((await cacheOf(page)) || 'null');
      assert('the calculator shows it and the cache keeps it',
        J(inputs) === J(['20', '2.5', '2', '3', '6', '0.2', '4']) && cache && sameNums(cache.pm, PM_OWN), `${J(inputs)} ${J(cache)}`);
      // Typed into the box (the Analytics panel it sits in need not be open).
      await page.evaluate(() => { document.getElementById('pm-base-rate').value = '2.75'; pmOnInput(); });
      await sleep(2500);
      const after = await ownMargin();
      const puts = marginPuts(log);
      const cache2 = JSON.parse((await cacheOf(page)) || 'null');
      assert('  an edit of it saves as before (stored, no marginLeftOut, the cache follows)',
        puts.length >= 1 && puts.every(e => e.status === 200 && !e.body.marginLeftOut) && after && Number(after.base_rate) === 2.75
        && cache2 && Number(cache2.pm.base_rate) === 2.75 && (await pmInputs(page))[1] === '2.75', `${J(after)} ${J(cache2)} ${J(puts.map(e => e.body))}`);
      assert('  no page errors', errors.length === 0, J(errors));
      await ctx.close();
    }
  } finally {
    if (HAS_OWN_RECORDS) {
      if (bare && bare.length) await q(`UPDATE app_data SET value = $1::jsonb WHERE key = 'dust_settings'`, [J(bare[0].value)]);
      else await q(`DELETE FROM app_data WHERE key = 'dust_settings'`);
    }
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
