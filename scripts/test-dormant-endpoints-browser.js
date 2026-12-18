#!/usr/bin/env node
'use strict';
/**
 * The old table endpoints, in a real browser: the pages that read them still
 * get what they use, now that a machine's rate is kept from the logins that
 * open them and every write is a company admin's. Each page runs its own
 * code against the real handlers, the real sign-in (a real token, the users
 * row read on every request) and a real Postgres.
 *
 *   timesheet.html   a field hand's equipment picker (equipmentNamesLoad,
 *                    equipNamesFor): every machine, bucketed by division
 *   payroll.html     the split modal's equipment (loadEquipmentForSplit)
 *   coding.html      a coder's picker (equipLoad, equipNamesFor)
 *   divisions.html   the Team Directory read by a field hand (one with two
 *                    divisions: a login with one is sent straight in); an
 *                    admin's card saved through it; and Manage Users, as a
 *                    company admin: Roles' Supervisor switch (PATCH ?name=)
 *                    and the Scheduler tab's switch (PATCH ?scheduler=)
 *   scheduler.html   Login names, as a company admin: who a login is
 *                    (PATCH ?login=)
 *
 * And the writes the endpoints now keep to company admins, sent from each
 * page with its own token, are refused (403) and leave the tables alone.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-dormant-endpoints-browser.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dormant-endpoints-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'DORMANTUI';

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
const ROUTES = {
  '/api/equipment':       require(path.join(ROOT, 'api/equipment.js')),
  '/api/employees':       require(path.join(ROOT, 'api/employees.js')),
  '/api/auth/verify':     require(path.join(ROOT, 'api/auth/verify.js')),
  '/api/company/users':   require(path.join(ROOT, 'api/company/users.js')),
  '/api/scheduler/board': require(path.join(ROOT, 'api/scheduler/board.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── People: a users row each; the page holds what login.js hands it ───────
const PEOPLE = {
  ADMIN:     { turf: 'admin', paving: 'admin', scheduler: 'admin' },   // a company admin (users.role admin)
  TIMESHEET: { timesheet: 'level1' },
  // A field hand with a second division: divisions.html sends a login with
  // one straight into it, so this is who sees the selector and its Team
  // Directory without being an admin.
  FIELD2:    { timesheet: 'level1', turf: 'level1' },
  PAYROLL:   { payroll: 'level3' },
  CODER:     { payroll: 'level2' },
};
const U = {};
const DIVS = ['turf', 'paving', 'kiewit', 'timesheet', 'payroll', 'scheduler'];
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const t of ['equipment_list', 'employees']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dormant UI', $2)`, [CO, DIVS]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const role = roles.turf || Object.values(roles)[0];   // users.role as Manage Users keeps it
    const username = 'dormui.' + name.toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
      VALUES ($1, $2, 'x', $3, false, $4::jsonb) RETURNING id, division_roles`, [username, CO, role, JSON.stringify(roles)]);
    // The roles as the database hands them back (jsonb keeps its own key
    // order), so divisions.html's check against /api/auth/verify finds
    // nothing changed and does not reload.
    const access = accessFromRow({ role, division_roles: row.division_roles, is_platform_admin: false, allowed_divisions: DIVS });
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, ...access }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, username, token, user: { userId: row.id, username, companyCode: CO, companyName: 'Dormant UI', ...access } };
  }
  // Turf's table holds the mower at 45; Paving's list the paver at 150 and
  // the mower again; Pinetree's list the excavator at 200.
  await q(`INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active) VALUES ($1, 'Turf Mower', 45, 0, TRUE)`, [CO]);
  const put = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())`, [CO + ':' + key, JSON.stringify(value)]);
  await put('fct_paving_lists', { equipment: [{ name: 'Paver', unit_cost: 150 }, { name: 'Turf Mower', unit_cost: 0 }] });
  await put('fct_kiewit_lists', { equipment: [{ name: 'Excavator', unit_cost: 200 }] });
  await q(`INSERT INTO employees (company_code, name, job_class, pw_rate, non_pw_rate, is_supervisor, phone, email, supervisor_name, sort_order)
           VALUES ($1, 'Dale Smith', 'Laborer', 52.5, 31.25, FALSE, NULL, NULL, 'Amy Todd', 0),
                  ($1, 'Amy Todd', 'Foreman', 61.25, 48.1, TRUE, '814-555-0142', 'amy@example.com', NULL, 1)`, [CO]);
}
const snapEquipment = () => q(`SELECT name, unit_cost::text, active FROM equipment_list WHERE company_code = $1 ORDER BY name`, [CO]);
const snapEmployees = () => q(`SELECT name, pw_rate::text, non_pw_rate::text, is_supervisor, phone FROM employees WHERE company_code = $1 ORDER BY name`, [CO]);

// ── Pages ────────────────────────────────────────────────────────────────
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

let browser = null, BASE = '';
async function openPage(file, who, division, ready) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ s, d }) => {
    localStorage.setItem('fct_token', s.token);
    localStorage.setItem('fct_user', JSON.stringify(s.user));
    if (d) localStorage.setItem('fct_division', d); else localStorage.removeItem('fct_division');
    localStorage.setItem('fct_company_code', s.user.companyCode);
    try { ['turf', 'paving', 'kiewit', 'payroll', 'timesheet', 'personal', 'scheduler']
      .forEach(x => sessionStorage.setItem('fct_mathis_nudge_' + x, '1')); } catch (_) { /* fine */ }
    // The minute-long polls stay out of the way.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { s: U[who], d: division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const query = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const h = ROUTES[p] || null;
    if (h) {
      const e = { m, p, query, status: null, probe: headers['x-test-probe'] === '1' };
      log.push(e);
      const out = await viaHandler(h, route, query, headers);
      e.status = out.status; e.body = out.body;
      return;
    }
    // The division records a page reads on load (the Scheduler's saved
    // bookings and crews among them): none, and any save taken.
    if (p.startsWith('/api/data/')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(m === 'GET' ? { value: null } : { ok: true }) }).catch(() => {});
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
  });
  await page.goto(BASE + '/' + file);
  if (ready) await page.waitForFunction(ready, null, { timeout: 45000 });
  await sleep(1500);   // the load's own reads
  return { ctx, page, errors, log };
}
const answered = (log, m, p, pred = () => true) => log.filter(e => e.m === m && e.p === p && e.status != null && !e.probe && pred(e));
const until = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(150); } };
const sideRecord = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value || null;
// The same request a write would send, from the page, with its token.
const sendFromPage = (page, method, url, body) => page.evaluate(async ([method, url, body]) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Test-Probe': '1', Authorization: 'Bearer ' + localStorage.getItem('fct_token') },
    body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (_) { /* none */ }
  return { status: r.status, body: j };
}, [method, url, body]);

// Each equipment read the page made was answered, without a single rate.
function equipmentReads(log) {
  const gets = answered(log, 'GET', '/api/equipment');
  assert(`  its GET /api/equipment was answered 200`, gets.length >= 1 && gets.every(e => e.status === 200), JSON.stringify(gets.map(e => [e.status, e.body])));
  assert(`  and carried no machine's rate`, gets.every(e => (e.body.equipment || []).every(r => !('unit_cost' in r))), JSON.stringify(gets.map(e => e.body)));
}
// The writes this login's page never sends, sent anyway: refused, tables untouched.
async function writesRefused(page) {
  const eq = await snapEquipment(), emp = await snapEmployees();
  const tries = [
    ['PUT', '/api/equipment', { equipment: [{ name: 'Turf Mower', unit_cost: 1 }] }],
    ['POST', '/api/equipment', { name: 'Turf Mower', unit_cost: 1 }],
    ['POST', '/api/employees', { name: 'Dale Smith', prevailing_rate: 99, is_supervisor: true }],
    ['PUT', '/api/employees', { employees: [{ name: 'Dale Smith', prevailing_rate: 99 }, { name: 'Amy Todd' }] }],
  ];
  for (const [m, url, body] of tries) {
    const r = await sendFromPage(page, m, url, body);
    assert(`  ${m} ${url} from this page is refused (403)`, r.status === 403 && r.body && r.body.error === 'Company admin access required', JSON.stringify(r));
  }
  assert(`  and the equipment list and the roster are as they were`, same(await snapEquipment(), eq) && same(await snapEmployees(), emp),
    JSON.stringify([await snapEquipment(), await snapEmployees()]));
}

async function timesheet() {
  console.log('\n[timesheet.html as a field hand: the equipment picker]');
  const o = await openPage('timesheet.html', 'TIMESHEET', 'timesheet', () => typeof equipmentNamesLoad === 'function');
  try {
    const got = await o.page.evaluate(async () => {
      const names = await equipmentNamesLoad();
      return { names, paving: equipNamesFor('paving'), kiewit: equipNamesFor('kiewit'), turf: equipNamesFor('turf') };
    });
    assert(`equipmentNamesLoad() gets every machine`, same(got.names, ['Excavator', 'Paver', 'Turf Mower']), JSON.stringify(got));
    assert(`  and each block's picker gets its own division's list`,
      same(got.paving, ['Paver', 'Turf Mower']) && same(got.kiewit, ['Excavator']) && same(got.turf, ['Turf Mower']), JSON.stringify(got));
    equipmentReads(o.log);
    await writesRefused(o.page);
  } finally { await o.ctx.close(); }
}

async function payroll() {
  console.log('\n[payroll.html as payroll: the split modal\'s equipment]');
  const o = await openPage('payroll.html', 'PAYROLL', 'payroll', () => typeof loadEquipmentForSplit === 'function');
  try {
    const got = await o.page.evaluate(async () => ({
      paving: await loadEquipmentForSplit('paving', null),
      kiewit: await loadEquipmentForSplit('kiewit', null),
      dust:   await loadEquipmentForSplit('dust', null),
    }));
    assert(`loadEquipmentForSplit() offers each division its own machines`,
      same(got.paving, ['Paver', 'Turf Mower']) && same(got.kiewit, ['Excavator']), JSON.stringify(got));
    assert(`  and a division with no list of its own every machine`, same(got.dust, ['Excavator', 'Paver', 'Turf Mower']), JSON.stringify(got));
    equipmentReads(o.log);
    await writesRefused(o.page);
  } finally { await o.ctx.close(); }
}

async function coding() {
  console.log('\n[coding.html as a coder: the equipment picker]');
  const o = await openPage('coding.html', 'CODER', 'payroll', () => typeof equipLoad === 'function');
  try {
    const got = await o.page.evaluate(async () => {
      const names = await equipLoad();
      return { names, state: equipState, kiewit: equipNamesFor('kiewit'), paving: equipNamesFor('paving') };
    });
    assert(`equipLoad() gets every machine, and says the list loaded`, same(got.names, ['Excavator', 'Paver', 'Turf Mower']) && got.state === 'ok', JSON.stringify(got));
    assert(`  and a sheet's picker gets its division's list`, same(got.kiewit, ['Excavator']) && same(got.paving, ['Paver', 'Turf Mower']), JSON.stringify(got));
    equipmentReads(o.log);
    await writesRefused(o.page);
  } finally { await o.ctx.close(); }
}

async function directory() {
  console.log('\n[divisions.html as a field hand: the Team Directory]');
  let o = await openPage('divisions.html', 'FIELD2', null, () => typeof openDirectory === 'function');
  try {
    await o.page.evaluate(() => openDirectory());
    await o.page.waitForFunction(() => /Amy Todd/.test(document.getElementById('dirListBody').textContent), null, { timeout: 15000 }).catch(() => {});
    const text = await o.page.evaluate(() => document.getElementById('dirListBody').textContent);
    assert(`the directory lists the roster with Amy's cell`, /Amy Todd/.test(text) && /Dale Smith/.test(text) && /814-555-0142/.test(text), text.slice(0, 300));
    const gets = answered(o.log, 'GET', '/api/employees', e => e.query.view === 'people');
    assert(`  its GET /api/employees?view=people was answered 200`, gets.length >= 1 && gets.every(e => e.status === 200), JSON.stringify(gets.map(e => e.status)));
    assert(`  with no Edit offered to a field hand`, !(await o.page.$('#dirListBody button.user-edit-btn')));
    const r = await sendFromPage(o.page, 'PATCH', '/api/employees?name=' + encodeURIComponent('Dale Smith'), { phone: '814-555-9999' });
    assert(`  and the card's save, sent from this page anyway, is refused (403)`, r.status === 403, JSON.stringify(r));
    await writesRefused(o.page);
  } finally { await o.ctx.close(); }

  console.log('\n[divisions.html as a company admin: a Team Directory card saved]');
  o = await openPage('divisions.html', 'ADMIN', null, () => typeof openDirectory === 'function');
  try {
    await o.page.evaluate(() => openDirectory());
    const edit = '#dirListBody button.user-edit-btn[data-dir-name="Dale Smith"]';
    await o.page.waitForSelector(edit, { timeout: 15000 });
    await o.page.click(edit);
    await o.page.fill('#dir-edit-phone', '814-555-0100');
    await o.page.click('#dir-save-btn');
    const saved = await (async () => { for (let i = 0; i < 60; i++) { const r = await snapEmployees(); const d = r.find(e => e.name === 'Dale Smith'); if (d && d.phone === '814-555-0100') return d; await sleep(150); } return null; })();
    assert(`the admin's save lands on Dale's card`, Boolean(saved), JSON.stringify(await snapEmployees()));
    const patches = answered(o.log, 'PATCH', '/api/employees');
    assert(`  through PATCH /api/employees?name=, answered 200`, patches.length >= 1 && patches.every(e => e.status === 200), JSON.stringify(patches.map(e => [e.status, e.body])));
    assert(`  and his rates and flags are untouched`, saved && saved.pw_rate === '52.5000' && saved.non_pw_rate === '31.2500' && saved.is_supervisor === false, JSON.stringify(saved));
  } finally { await o.ctx.close(); }
}

// The other PATCHes the employees gate sits in front of, sent by each page's
// own controls as a company admin: each must still be let through (200) and
// stored.
async function manageUsers() {
  console.log('\n[divisions.html as a company admin: Manage Users > Roles and > Scheduler]');
  const o = await openPage('divisions.html', 'ADMIN', null, () => typeof openUserModal === 'function');
  try {
    await o.page.evaluate(() => openUserModal());
    await o.page.click('#muTabBtnSupervisors');
    // Roles lists logins; a login's Supervisor switch is saved under its username.
    const login = U.FIELD2.username;
    const sup = `#supListBody label.sup-toggle:has(input[data-emp-name="${login}"][onchange*="is_supervisor"])`;
    const listed = await o.page.waitForSelector(sup, { timeout: 15000 }).then(() => true, () => false);
    assert(`Roles lists the field hand's login with a Supervisor switch`, listed);
    if (!listed) return;
    await o.page.click(sup + ' .slider');
    const row = await until(async () => (await q(`SELECT is_supervisor FROM employees WHERE company_code = $1 AND name = $2`, [CO, login]))
      .find(r => r.is_supervisor === true));
    assert(`  ticking Supervisor stores it on the login's row`, Boolean(row), JSON.stringify(await q(`SELECT name, is_supervisor FROM employees WHERE company_code = $1`, [CO])));
    const flag = answered(o.log, 'PATCH', '/api/employees', e => e.query.name === login);
    assert(`  through PATCH /api/employees?name=, answered 200`, flag.length === 1 && flag[0].status === 200, JSON.stringify(flag.map(e => [e.status, e.body])));
    const said = await until(() => o.page.evaluate(() => (/supervisor\.$/.test(document.getElementById('sup-result').textContent) ? document.getElementById('sup-result').textContent : '')));
    assert(`  and the page says so`, /is now a supervisor\./.test(said), said);

    await o.page.click('#muTabBtnScheduler');
    const sw = '#schListBody label.sup-toggle:has(input[data-person="Dale Smith"])';
    const onList = await o.page.waitForSelector(sw, { timeout: 15000 }).then(() => true, () => false);
    assert(`the Scheduler tab lists Dale with a switch`, onList);
    if (!onList) return;
    await o.page.click(sw + ' .slider');
    const off = await until(async () => { const v = await sideRecord('fct_off_scheduler'); return v && v.people && v.people['dale smith'] ? v : null; });
    assert(`  switching Dale off the Scheduler stores it`, Boolean(off), JSON.stringify(await sideRecord('fct_off_scheduler')));
    const sch = answered(o.log, 'PATCH', '/api/employees', e => e.query.scheduler === 'Dale Smith');
    assert(`  through PATCH /api/employees?scheduler=, answered 200`, sch.length === 1 && sch[0].status === 200, JSON.stringify(sch.map(e => [e.status, e.body])));
    assert(`  with no page error`, o.errors.length === 0, JSON.stringify(o.errors));
  } finally {
    await o.ctx.close();
    await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_off_scheduler']);
    await q(`DELETE FROM employees WHERE company_code = $1 AND name = $2`, [CO, U.FIELD2.username]);
  }
}

async function loginNames() {
  console.log('\n[scheduler.html as a company admin: Login names]');
  // A login is on this list once Manage Users > Roles has given it a row of
  // its own, under its username, that no one on the roster answers to.
  const login = U.FIELD2.username;
  await q(`INSERT INTO employees (company_code, name, is_supervisor, sort_order) VALUES ($1, $2, TRUE, 9)`, [CO, login]);
  const o = await openPage('scheduler.html', 'ADMIN', 'scheduler',
    () => typeof openLoginReview === 'function' && typeof state !== 'undefined' && state.board);
  try {
    const board = answered(o.log, 'GET', '/api/scheduler/board');
    assert(`the board loaded (200)`, board.length >= 1 && board.every(e => e.status === 200), JSON.stringify(board.map(e => [e.status, e.body && e.body.error])));
    await o.page.evaluate(() => openLoginReview());
    const pick = `#loginsOverlay select.login-pick[data-login="${login}"]`;
    const offered = await o.page.waitForSelector(pick, { timeout: 15000 }).then(() => true, () => false);
    assert(`Login names offers the admin a choice for the unmatched login`, offered);
    if (!offered) return;
    await o.page.selectOption(pick, 'p:Dale Smith');
    const rec = await until(async () => { const v = await sideRecord('fct_login_links'); return v && v.links && v.links[login] && v.links[login].person === 'Dale Smith' ? v : null; });
    assert(`  choosing Dale stores who the login is`, Boolean(rec), JSON.stringify(await sideRecord('fct_login_links')));
    const link = answered(o.log, 'PATCH', '/api/employees', e => e.query.login === login);
    assert(`  through PATCH /api/employees?login=, answered 200`, link.length === 1 && link[0].status === 200, JSON.stringify(link.map(e => [e.status, e.body])));
    assert(`  with no page error`, o.errors.length === 0, JSON.stringify(o.errors));
  } finally {
    await o.ctx.close();
    await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_login_links']);
    await q(`DELETE FROM employees WHERE company_code = $1 AND name = $2`, [CO, login]);
  }
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();
    await timesheet();
    await payroll();
    await coding();
    await directory();
    await manageUsers();
    await loginNames();
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    await browser.close().catch(() => {});
    server.close();
    await sleep(300);
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
