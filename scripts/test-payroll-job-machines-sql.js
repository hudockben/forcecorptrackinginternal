#!/usr/bin/env node
'use strict';
/**
 * A job's assigned machines in Payroll's split window, for a payroll login
 * that is sales in Turf or Paving, against the real handlers and a real
 * Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-payroll-job-machines-sql.js
 *
 * The sales level is sent a job's record without its card, the machines
 * assigned to it among it (api/lib/money-redact.js SALES_CARD_JOB_KEYS). The
 * split window offers a job's machines and fills a haul's truck from them
 * (payroll.html splitEquipOptsFor, splitHaulTruckName), and read them from
 * the job's record: a coder or approver who is sales in Turf or Paving lost
 * them. Now:
 *
 *   /api/timesheet-job-costcodes?machines=1   sends the job's machines, as
 *                        stored, beside its codes, to a login with payroll
 *                        access and the job's division (sales included), and
 *                        nothing else of the job; nothing more to anyone else
 *                        (cost codes alone, as before), and nothing without
 *                        machines=1.
 *   /api/data, a Payroll page left open since before   a single read of a
 *                        job's record that names no page build and comes from
 *                        payroll.html carries the machines for such a login,
 *                        and nothing else of the card; no other read does
 *                        (the job pages, Intercompany, a batch, a script).
 *                        The old page's own functions, run against the
 *                        server, get the machines and the haul truck back.
 *   payroll.html         reads them from the payroll endpoint.
 *
 * Only this test's company (PAYMACH) is written, and it is taken off.
 */
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'payroll-machines-test-secret';
process.env.DATABASE_URL = URL_;
delete process.env.ANTHROPIC_API_KEY;

const ROOT = path.resolve(__dirname, '..');
// The Payroll page as it was before it read the machines from its own
// endpoint (the build a tab left open since still runs).
const OLD_PAGE_REF = 'b83d7fa3b7d3075b3b16545226ad80fc6d403bfb';
let OLD_PAYROLL = null;
try {
  OLD_PAYROLL = execFileSync('git', ['show', OLD_PAGE_REF + ':payroll.html'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
} catch { OLD_PAYROLL = null; }
if (!OLD_PAYROLL) {
  console.log(`SKIP: payroll.html of ${OLD_PAGE_REF.slice(0, 8)} is not in this clone's history (git fetch --deepen=300, then run again)`);
  process.exit(1);
}

const CO = 'PAYMACH';
const pool = new Pool({ connectionString: URL_, max: 10 });
const origLoad = Module._load;
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const neonShim = { neon: () => async (strings, ...values) => {
  if (typeof strings === 'string') return (await pool.query(strings, values[0] || [])).rows;
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return (await pool.query(text, values)).rows;
} };
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return neonShim;
  if (request === '@anthropic-ai/sdk') return function NoApi() { throw new Error('the Anthropic API is never called here'); };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const { requireFn } = require('./lib/fn-source');
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  cc: require(path.join(ROOT, 'api/timesheet-job-costcodes.js')),
};
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const J = v => JSON.stringify(v, (k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const same = (a, b) => J(a) === J(b);

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
// The headers each page sends: a job page names its build; Payroll names none.
const SITE = 'https://example.test/';
const PAYROLL_TAB = { referer: SITE + 'payroll.html' };
const JOB_PAGE = { referer: SITE + 'tracker.html', 'x-fct-page-rev': '8' };
async function call(handler, method, query, body, user, extra = {}) {
  const res = fakeRes();
  const headers = Object.assign({ authorization: 'Bearer ' + user.token }, extra);
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}
const machines = (user, division, jobId, more = { machines: '1' }) => call(H.cc, 'GET', Object.assign({ division, jobId }, more), undefined, user);
const readJob = (user, key, extra) => call(H.data, 'GET', { key }, undefined, user, extra);

// ── People and records ──────────────────────────────────────────────────
// roles: a division_roles map, or null for a platform admin.
const PEOPLE = {
  T_SALES_PAY: { turf: 'sales', payroll: 'level3' },
  P_SALES_PAY: { paving: 'sales', payroll: 'level3' },
  T_SALES_CODER: { turf: 'sales', payroll: 'level2' },
  T_SALES: { turf: 'sales' },
  T_SALES_TS: { turf: 'sales', timesheet: 'level1' },
  PAY_ONLY: { payroll: 'level3' },
  T_L1_PAY: { turf: 'level1', payroll: 'level3' },
  K_L1_PAY: { kiewit: 'level1', payroll: 'level3' },
  PLAT: null,
};
const U = {};
const CARD = {
  'project-name': 'North Field', 'job-number': '26-100', client: 'Example Schools', status: 'In Progress',
  gc: 'Pat Example', pm: 'Sam Example', 'contract-amount': '100000', notes: 'gate code 1234',
  assigned_employees: ['Ann Example'],
  bidItems: [{ id: 'b1', cost_code: '101', sub_code: 'A', description: 'Sod', quantity: '10', unit: 'SF', unit_cost: '4.25' }],
};
const JOBS = {
  fct_project_J1: Object.assign({}, CARD, { id: 'J1', assigned_equipment: ['Truck 7'] }),
  fct_project_J2: Object.assign({}, CARD, { id: 'J2', assigned_equipment: ['Truck 7', 'Loader 2'] }),
  fct_project_J3: Object.assign({}, CARD, { id: 'J3' }),
  fct_project_GONE: null,
  fct_paving_project_P1: Object.assign({}, CARD, { id: 'P1', assigned_equipment: ['Paver 4'] }),
  fct_kiewit_project_K1: Object.assign({}, CARD, { id: 'K1', assigned_equipment: ['Crane 1'] }),
};
const CARD_TEXT = /Pat Example|Sam Example|Ann Example|100000|gate code|unit_cost/;

async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stored = async key => {
  const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0].value : undefined;
};
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Payroll Machines Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio', 'payroll', 'timesheet']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const username = ('paymach_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, roles ? JSON.stringify(roles) : null]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
  for (const [k, v] of Object.entries(JOBS)) await put(k, v);
}

// ── The payroll endpoint ─────────────────────────────────────────────────
async function testEndpoint() {
  console.log('\n[/api/timesheet-job-costcodes?machines=1: the job\'s machines, to payroll with the division]');
  const a1 = await machines(U.T_SALES_PAY, 'turf', 'J2');
  assert('A1 Turf sales with payroll: 200, the job\'s machines as stored',
    a1.statusCode === 200 && same(a1.body && a1.body.assigned_equipment, ['Truck 7', 'Loader 2']), show(a1));
  assert('A1 and nothing else of the job: the answer is its codes and machines alone, no card, contract or price',
    a1.statusCode === 200 && same(Object.keys(a1.body || {}).sort(), ['assigned_equipment', 'cost_codes'])
      && !CARD_TEXT.test(JSON.stringify(a1.body)), show(a1));
  assert('A1 not kept by the browser (no-store)', /no-store/.test(String(a1.headers['cache-control'] || '')), J(a1.headers));
  const a2 = await machines(U.P_SALES_PAY, 'paving', 'P1');
  assert('A2 Paving sales with payroll: the Paving job\'s machines', a2.statusCode === 200 && same(a2.body.assigned_equipment, ['Paver 4']), show(a2));
  const a3 = await machines(U.T_SALES_CODER, 'turf', 'J1');
  assert('A3 a payroll coder (level 2) who is Turf sales: the machines', a3.statusCode === 200 && same(a3.body.assigned_equipment, ['Truck 7']), show(a3));
  const a4 = await machines(U.T_L1_PAY, 'turf', 'J1');
  const own = await readJob(U.T_L1_PAY, 'fct_project_J1', JOB_PAGE);
  assert('A4 Turf level 1 with payroll: the same machines as its own copy of the job',
    a4.statusCode === 200 && own.statusCode === 200 && same(a4.body.assigned_equipment, own.body.value.assigned_equipment)
      && same(a4.body.assigned_equipment, ['Truck 7']), `${show(a4)} | ${show(own)}`);
  const a5 = await machines(U.K_L1_PAY, 'kiewit', 'K1');
  const a5p = await machines(U.PLAT, 'turf', 'J2');
  assert('A5 Kiewit level 1 with payroll: Kiewit\'s machines; a platform admin a Turf job\'s',
    a5.statusCode === 200 && same(a5.body.assigned_equipment, ['Crane 1'])
      && a5p.statusCode === 200 && same(a5p.body.assigned_equipment, ['Truck 7', 'Loader 2']), `${show(a5)} | ${show(a5p)}`);
  const a6 = [await machines(U.T_SALES_PAY, 'turf', 'J3'), await machines(U.T_SALES_PAY, 'turf', 'GONE'), await machines(U.T_SALES_PAY, 'turf', 'NOPE')];
  assert('A6 a job with no machines, a deleted job and an unknown one: none ([])',
    a6.every(r => r.statusCode === 200 && same(r.body.assigned_equipment, [])), a6.map(show).join(' | '));

  console.log('\n[guards: nothing more to anyone else]');
  const g1 = await machines(U.PAY_ONLY, 'turf', 'J1');
  assert('payroll without Turf: its codes as before, no machines', g1.statusCode === 200 && Array.isArray(g1.body.cost_codes)
    && !has(g1.body, 'assigned_equipment') && !/Truck 7/.test(JSON.stringify(g1.body)), show(g1));
  const g2 = await machines(U.T_SALES_TS, 'turf', 'J1');
  assert('Turf sales with a timesheet and no payroll: its codes as before, no machines', g2.statusCode === 200
    && Array.isArray(g2.body.cost_codes) && !has(g2.body, 'assigned_equipment') && !/Truck 7/.test(JSON.stringify(g2.body)), show(g2));
  const g3 = await machines(U.T_SALES, 'turf', 'J1');
  assert('Turf sales with neither: refused (403), as before', g3.statusCode === 403 && !/Truck 7/.test(JSON.stringify(g3.body)), show(g3));
  const g4 = await machines(U.T_SALES_PAY, 'paving', 'P1');
  assert('a Paving job asked by a payroll login without Paving: no machines', g4.statusCode === 200
    && !has(g4.body, 'assigned_equipment') && !/Paver 4/.test(JSON.stringify(g4.body)), show(g4));
  const g5 = await machines(U.T_SALES_PAY, 'turf', 'J1', {});
  assert('without machines=1: the cost codes alone, as before', g5.statusCode === 200 && same(Object.keys(g5.body), ['cost_codes']), show(g5));
}

// ── A Payroll page left open since before ───────────────────────────────
async function testOldPayrollTab() {
  console.log('\n[/api/data: a Payroll tab from before reads the job\'s record for its machines]');
  const salesCopy = await readJob(U.T_SALES, 'fct_project_J1', PAYROLL_TAB);
  const b1 = await readJob(U.T_SALES_PAY, 'fct_project_J1', PAYROLL_TAB);
  const without = v => { const o = Object.assign({}, v); delete o.assigned_equipment; return o; };
  assert('B1 Turf sales with payroll, single read from payroll.html with no page build: the machines',
    b1.statusCode === 200 && b1.body.value && same(b1.body.value.assigned_equipment, ['Truck 7']), show(b1));
  assert('B1 and nothing else of the card: the rest is the sales copy exactly (no GC, PM, contract, crew)',
    b1.statusCode === 200 && salesCopy.statusCode === 200 && same(without(b1.body.value), salesCopy.body.value)
      && !/Pat Example|Sam Example|Ann Example|100000|gate code/.test(JSON.stringify(b1.body)), `${show(b1)} | ${show(salesCopy)}`);
  assert('B1 not kept by the browser (no-store)', /no-store/.test(String(b1.headers['cache-control'] || '')), J(b1.headers));
  const b2 = await readJob(U.P_SALES_PAY, 'fct_paving_project_P1', PAYROLL_TAB);
  assert('B2 Paving sales with payroll: the Paving job\'s machines', b2.statusCode === 200 && same(b2.body.value.assigned_equipment, ['Paver 4']), show(b2));

  // The old page's own functions, as a tab left open runs them.
  console.log('\n[B3: the old Payroll page, run against the server]');
  const oldCtx = payrollContext(OLD_PAYROLL, U.T_SALES_PAY, PAYROLL_TAB);
  const list = await oldCtx.ctx.loadEquipmentForSplit('turf', 'J1');
  oldCtx.ctx.splitEntry = { truck_unit: '' };
  assert('B3 its split list offers the job\'s machine', Array.isArray(list) && list.includes('Truck 7'), J({ list, fetched: oldCtx.fetched }));
  assert('B3 and its haul truck is the job\'s one machine again', oldCtx.ctx.splitHaulTruckName() === 'Truck 7',
    J({ truck: oldCtx.ctx.splitHaulTruckName(), proj: oldCtx.ctx.splitProjEquipment }));

  console.log('\n[guards: no other read carries them]');
  const sales = J(salesCopy.body.value);
  const cases = [
    ['a job page (tracker.html, build 8)', U.T_SALES_PAY, JOB_PAGE],
    ['payroll.html naming build 8', U.T_SALES_PAY, { referer: SITE + 'payroll.html', 'x-fct-page-rev': '8' }],
    ['tracker.html naming no build', U.T_SALES_PAY, { referer: SITE + 'tracker.html' }],
    ['intercompany.html', U.T_SALES_PAY, { referer: SITE + 'intercompany.html' }],
    ['no Referer', U.T_SALES_PAY, {}],
    ['Turf sales with no payroll, from payroll.html', U.T_SALES, PAYROLL_TAB],
  ];
  for (const [what, who, headers] of cases) {
    const r = await readJob(who, 'fct_project_J1', headers);
    assert(`${what}: no machines, the sales copy as before`, r.statusCode === 200 && !has(r.body.value, 'assigned_equipment')
      && J(r.body.value) === sales, show(r));
  }
  const batch = await call(H.data, 'GET', { key: '_batch', keys: 'fct_project_J1,fct_project_J2' }, undefined, U.T_SALES_PAY, PAYROLL_TAB);
  assert('a batch read from payroll.html: no machines', batch.statusCode === 200 && !/Truck 7|Loader 2/.test(JSON.stringify(batch.body))
    && J(batch.body.values.fct_project_J1) === sales, show(batch));
  const pay = await readJob(U.PAY_ONLY, 'fct_project_J1', PAYROLL_TAB);
  assert('payroll without Turf, from payroll.html: refused (403), as before', pay.statusCode === 403 && !/Truck 7/.test(JSON.stringify(pay.body)), show(pay));

  // A sales save of the copy carrying the machines keeps the stored card.
  const before = await stored('fct_project_J1');
  const v = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':fct_project_J1']);
  const sent = Object.assign({}, b1.body.value, { assigned_equipment: ['Other'], pm: 'X' });
  const w = await call(H.data, 'PUT', { key: 'fct_project_J1' }, { value: sent, baseVersion: v[0].v }, U.T_SALES_PAY, JOB_PAGE);
  const after = await stored('fct_project_J1');
  assert('a sales save of that copy, with the machines and the PM changed: saved, both kept as stored',
    w.statusCode === 200 && same(after.assigned_equipment, before.assigned_equipment) && after.pm === before.pm
      && !has(after, 'contractHidden'), `${show(w)} | ${J({ eq: after.assigned_equipment, pm: after.pm })}`);
}

// ── payroll.html ─────────────────────────────────────────────────────────
// The split window's machine functions from `src`, run in a vm, their fetch
// routed to the real handlers as `user` with `headers` (what the page sends
// besides its sign-in), /api/equipment answered with no machines.
function payrollContext(src, user, headers) {
  const fetched = [];
  const code = ['splitEquipNamesFor', 'loadEquipmentForSplit', 'splitHaulTruckName']
    .map(n => (n === 'loadEquipmentForSplit' ? 'async ' : '') + requireFn(src, n, 'payroll.html')).join('\n');
  const ctx = {
    splitEquipmentGlobal: null, splitEquipmentByDivision: null, splitProjEquipment: [], splitEntry: null,
    _projEquipCache: {}, URLSearchParams, console,
    authHeaders: () => ({ Authorization: 'Bearer ' + user.token }),
    fetch: async (url, opts) => {
      fetched.push(url);
      const sent = Object.assign({}, headers);
      const auth = opts && opts.headers && (opts.headers.Authorization || opts.headers.authorization);
      if (auth) sent.authorization = auth;
      const u = new URL(url, SITE);
      let res;
      if (u.pathname === '/api/equipment') {
        res = { statusCode: 200, body: { equipment: [] } };
      } else if (u.pathname === '/api/timesheet-job-costcodes') {
        res = fakeRes();
        await quiet(() => H.cc({ method: 'GET', query: Object.fromEntries(u.searchParams), body: {}, headers: sent }, res));
      } else if (u.pathname.startsWith('/api/data/')) {
        res = fakeRes();
        const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
        await quiet(() => H.data({ method: 'GET', query: Object.assign({ key }, Object.fromEntries(u.searchParams)), body: {}, headers: sent }, res));
      } else {
        res = { statusCode: 404, body: { error: 'not routed here' } };
      }
      const body = JSON.parse(JSON.stringify(res.body));
      return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => body };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { ctx, fetched };
}

async function testPage() {
  console.log('\n[payroll.html reads the machines from the payroll endpoint]');
  const fs = require('fs');
  const src = fs.readFileSync(path.join(ROOT, 'payroll.html'), 'utf8');
  const fn = requireFn(src, 'loadEquipmentForSplit', 'payroll.html');
  assert('C1 no longer reads the job\'s record for them, and names the payroll endpoint',
    !src.includes("'/api/data/' + encodeURIComponent(prefix + jobId)") && fn.includes('/api/timesheet-job-costcodes?')
      && /machines/.test(fn), fn.slice(0, 300));

  const page = payrollContext(src, U.T_SALES_PAY, PAYROLL_TAB);
  const l1 = await page.ctx.loadEquipmentForSplit('turf', 'J1');
  page.ctx.splitEntry = { truck_unit: '' };
  assert('C2 Turf sales with payroll: the split offers J1\'s machine, and its haul truck is it',
    l1.includes('Truck 7') && page.ctx.splitHaulTruckName() === 'Truck 7', J({ l1, truck: page.ctx.splitHaulTruckName(), fetched: page.fetched }));
  assert('C2 read from /api/timesheet-job-costcodes with machines=1',
    page.fetched.includes('/api/timesheet-job-costcodes?division=turf&jobId=J1&machines=1'), J(page.fetched));
  const l2 = await page.ctx.loadEquipmentForSplit('turf', 'J2');
  assert('C2 J2: both machines offered, and no haul truck filled (two machines: none to pick for him)',
    l2.includes('Truck 7') && l2.includes('Loader 2') && page.ctx.splitHaulTruckName() === '', J({ l2, truck: page.ctx.splitHaulTruckName() }));
  const n = page.fetched.length;
  await page.ctx.loadEquipmentForSplit('turf', 'J1');
  assert('C2 J1 again: from the page\'s own copy, no request', page.fetched.length === n && same(page.ctx.splitProjEquipment, ['Truck 7']),
    J({ fetched: page.fetched, proj: page.ctx.splitProjEquipment }));

  const pay = payrollContext(src, U.PAY_ONLY, PAYROLL_TAB);
  const l3 = await pay.ctx.loadEquipmentForSplit('turf', 'J1');
  pay.ctx.splitEntry = { truck_unit: '' };
  assert('C3 payroll without Turf: no machine of the job, no haul truck', !l3.includes('Truck 7') && pay.ctx.splitHaulTruckName() === '',
    J({ l3, truck: pay.ctx.splitHaulTruckName() }));
}

(async () => {
  try {
    await setup();
    await testEndpoint();
    await testOldPayrollTab();
    await testPage();
  } catch (err) {
    failed++;
    console.error('  ✗ threw:', err && err.stack);
  } finally {
    try { await teardown(); } catch { /* left */ }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
