#!/usr/bin/env node
'use strict';
/**
 * The list gate (Mathis actions PR 5, G5), against a real Postgres: the real
 * api/data/[key].js, api/supplier-contacts.js and api/daily-rows.js, real
 * sign-in tokens, the real requireAuth reading each users row, and the code
 * of the pages each older build served, read from git and run here over
 * those handlers (its request wrapper, apiPut, the saves that call it).
 *
 * Since build 6 a page changes a list one entry at a time (the list
 * endpoint); a page of build 8 saves a list whole only on the version it
 * read (a CSV "Replace all"). A tab left open on an older page still saved
 * its whole copy, and what a colleague had added since it read was gone.
 * From G5 the server takes a whole save or merge of a list only from a page
 * of build 8 on (MIN_LIST_REV), and only from a caller allowed every list
 * the key holds; naming no version, only where there is no list yet. An
 * older page is told, in words it shows as not kept, to reload, and never
 * a 403 (which those pages show as "kept locally"). Job saves and daily
 * entries are taken from build 5 on as before (MIN_PAGE_REV stays 5).
 *
 *   T1   builds 2 (two copies of it), 3, 4 and 5 at level 3: the lists saved
 *        whole after a colleague's entry: 409 Reload, the banner without
 *        "kept", one request, the entry still stored, the refusal logged;
 *        a build 6 page's CRM save and a build 7 page's templates save the
 *        same
 *   T2   Procurement's old supplier add (builds 2, 2 and 4) at level 3:
 *        four rounds, then "The supplier was not added: This page is out of
 *        date…", nothing stored
 *   T3   old CRM, templates and scale saves refused, shown not kept, nothing
 *        stored; saveCrmCompanies sends no second request by itself
 *   T4   an old Turf tab's supplier rename: the lists and the contacts,
 *        Procurement rows and purchase orders all left under the old name,
 *        both lines shown as not saved; the contacts route from build 7
 *        refused 'reload' (logged), from build 8 taken
 *   T5   the job index asks build 8 of a Turf level 2 and a Kiewit level 2,
 *        and a build 5 page's read of it shows the out-of-date line
 *   T6   a build 5 tab's job save, and daily entries from every build, land
 *   T7   a build 8 Replace all (on its version, forced) and endpoint calls land
 *   T8   a level 1 save of a CRM key on its version from build 8: 403
 *   T9   a merge into a list from build 7: Reload; from build 8 naming no
 *        version over a stored list: Conflict
 *   T10  build 2 at level 2, a Manage Lists cost code: the reload line
 *        without "kept" (a 403 there would read "kept locally")
 *   T11  the old Procurement add at Turf level 2: four rounds, the reload line
 *   T12  the job index asks build 5 of a Turf level 1, a Paving level 2 and a
 *        Kiewit level 1; a build 6 Paving level 2 tab's job and daily saves land
 *   T13  a build 4 Turf and Kiewit tab's template save: 409 Reload, never a
 *        401 or the sign-out note's cookie; its template apply (a schedule
 *        save) is PR 4's 401 with the cookie, as before
 *   A''  a build 5 to 7 tab's Scale of Economy unit map: taken where it
 *        differs from the stored map in one unit at most; two units: 409
 *        Reload, logged, nothing stored; the same unit changed by both: the
 *        later wins; a save landing between the read and the write is weighed
 *        again; a build 5 page's unit change lands with its jobs' units
 *   CRM  Kiewit's and Mansio's CRM keys: the build gate, then 403 "This
 *        division has no CRM"
 *
 * Every regression here fails on the code before G5 (abb0f50a), where an
 * older page's whole save of a list was written as sent.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-g5-gate-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own. The older pages are read
 *      from git: a clone without them prints SKIP and exits non-zero.
 */

const path   = require('path');
const vm     = require('vm');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'g5-gate-test-secret';
process.env.DATABASE_URL = URL_;

const ROOT = path.resolve(__dirname, '..');
const CO = 'P5G5GATE';
const SITE = 'https://app.example.test';

// ── The builds, read from git ────────────────────────────────────────────
// 2: the build-2 pages (3baf770^), and the same build as on the main branch
// then (bbf3c6c); 3: actions PR 3 (73f77f9); 4: money part 2 (7460d34);
// 5: PR 4 (9bd4ce11); 6: PR 5's lists (b185ee4d); 7: its CRM (c43df079).
const BUILDS = { b2: '3baf770^', main: 'bbf3c6c', head: '73f77f9', m2: '7460d34', b5: '9bd4ce11', b6: 'b185ee4d', b7: 'c43df079' };
const fileCache = new Map();
function fileAt(sha, rel) {
  const k = sha + ':' + rel;
  if (!fileCache.has(k)) {
    let body = null;
    try { body = execFileSync('git', ['show', k], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8'); } catch { body = null; }
    fileCache.set(k, body);
  }
  return fileCache.get(k);
}
for (const [name, sha] of Object.entries(BUILDS)) {
  if (!fileAt(sha, 'tracker.html')) {
    console.log(`SKIP: the ${name} pages (${sha}) are not in this clone's history (git fetch --deepen=400, then run again)`);
    process.exit(1);
  }
}

// ── The server: the real handlers on Postgres ────────────────────────────
const pool = new Pool({ connectionString: URL_, max: 8 });
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => (strings, ...vals) => {
      if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
      const text = strings.reduce((acc, s, i) => acc + s + (i < vals.length ? '$' + (i + 1) : ''), '');
      return pool.query(text, vals).then(r => r.rows);
    } };
  }
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const PR = require(path.join(ROOT, 'api/lib/page-rev.js'));
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
const LE = require(path.join(ROOT, 'api/lib/list-entries.js'));
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  contacts: require(path.join(ROOT, 'api/supplier-contacts.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
};
const LIST_REV = String(PR.MIN_LIST_REV || 8);
const RELOAD = 'This page is out of date, so the change was not saved. Reload the page, then make the change again.';
const NO_CRM = 'This division has no CRM.';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const J = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const same = (a, b) => J(a) === J(b);
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(20); } return false; }

// The server logs each refusal by build ("[old-page] refused …"): kept off
// the output and read where a check asks what was logged. Other warnings
// and errors of the handlers are kept off the output too.
const oldPageLog = [];
console.warn = (...args) => { const line = args.map(String).join(' '); if (line.startsWith('[old-page]')) oldPageLog.push(line); };
const errorAsBefore = console.error;
console.error = (...args) => { const line = args.map(String).join(' '); if (/^\s+✗|crashed|teardown/.test(line)) errorAsBefore.apply(console, args); };
const logged = async fn => { const from = oldPageLog.length; await fn(); return oldPageLog.slice(from); };

// ── Calls straight to a handler ──────────────────────────────────────────
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
// rev: the build a page names (null: none).
async function call(handler, method, query, body, user, rev) {
  const res = fakeRes();
  const headers = { authorization: 'Bearer ' + user.token, referer: SITE + '/tracker.html' };
  if (rev !== null && rev !== undefined) headers['x-fct-page-rev'] = String(rev);
  try { await handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res); }
  catch (err) { res.statusCode = 'threw'; res.body = { error: err.message }; }
  return res;
}
const put = (user, key, body, rev, query) => call(H.data, 'PUT', Object.assign({ key }, query || {}), body, user, rev);
const patch = (user, key, body, rev) => call(H.data, 'PATCH', { key }, body, user, rev);
const get = (user, key, rev, query) => call(H.data, 'GET', Object.assign({ key }, query || {}), undefined, user, rev);
let ridN = 0;
const post = (user, key, ops, rev) => call(H.data, 'POST', { key }, { rid: `g5gate.${Date.now()}.${++ridN}`, ops }, user, rev === undefined ? LIST_REV : rev);
const isReload = r => r.statusCode === 409 && r.body && r.body.error === 'Reload' && r.body.detail === RELOAD;

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_ADMIN: { turf: 'admin' }, T_L3: { turf: 'level3' }, T_L2: { turf: 'level2' }, T_L1: { turf: 'level1' }, T_SALES: { turf: 'sales' },
  P_ADMIN: { paving: 'admin' }, P_L3: { paving: 'level3' }, P_L2: { paving: 'level2' }, P_L1: { paving: 'level1' }, P_SALES: { paving: 'sales' },
  K_ADMIN: { kiewit: 'admin' }, K_L1: { kiewit: 'level1' }, K_L2: { kiewit: 'level2' }, K_L3: { kiewit: 'level3' }, K_SALES: { kiewit: 'sales' },
  M_ADMIN: { mansio: 'admin' }, M_L1: { mansio: 'level1' }, M_L2: { mansio: 'level2' }, M_L3: { mansio: 'level3' },
  PLAT: null,
};
const U = {};
async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const t of ['supplier_contacts', 'procurement_items', 'daily_tracking', 'record_tombstones', 'list_receipts', 'purchase_orders', 'projects']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Gate Test', $2)`, [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const username = ('p5g5_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, plat ? null : JSON.stringify(roles)]);
    U[name] = { id: row.id, username, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

// ── Stored values ────────────────────────────────────────────────────────
const S = key => CO + ':' + key;
const seedKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value)]);
const dropKey = key => q(`DELETE FROM app_data WHERE key = $1`, [S(key)]);
const blob = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].value : undefined; };
const raw = async key => { const r = await q(`SELECT value::text AS v, ${JV.VERSION_SQL} AS version FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v + '@' + r[0].version : null; };
const versionOf = async key => { const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v : null; };

const LISTS0 = () => ({
  employees: [{ name: 'Ann', non_prevailing_rate: 31, prevailing_rate: 50, job_class: 'Laborer' }],
  equipment: [{ name: 'Loader 1', unit_cost: 80 }],
  suppliers: [{ name: 'Acme Sod', state: 'PA', address: '', phone: '', website: '' }],
  field_types: ['Turf'], job_classes: ['Laborer'], cost_codes: [{ value: '01', description: 'Site' }],
  _crm_lists_seeded: true,
});
// …and an employee a colleague added after the old tab read the lists.
const LISTS1 = () => Object.assign(LISTS0(), { employees: LISTS0().employees.concat([{ name: 'Added Since', non_prevailing_rate: 20, prevailing_rate: 40, job_class: 'Laborer' }]) });

// ── An older page, run here over the handlers ────────────────────────────
// Its own code, lifted from the page it served: a function by name (with
// `async`), a one-line const, a block. Run in a context of its own with the
// globals it reads; `fetch` there goes to the handlers above.
function lift(src, name) {
  let start = src.indexOf(`\nfunction ${name}(`);
  if (start < 0) start = src.indexOf(`\nasync function ${name}(`);
  if (start < 0) {
    const m = new RegExp(`\\n( +)(async )?function ${name}\\(`).exec(src);
    if (!m) throw new Error(`${name} not found`);
    start = m.index;
  }
  start += 1;
  let depth = 0;
  for (let j = src.indexOf('{', src.indexOf(')', start)); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
function liftConst(src, name) {
  const m = new RegExp(`^ *const ${name}\\s*=.*$`, 'm').exec(src);
  if (!m) throw new Error(`const ${name} not found`);
  if (/[{[(]\s*$/.test(m[0])) {
    const at = m.index + m[0].length - 1;
    let depth = 0;
    for (let j = at; j < src.length; j++) {
      if ('{[('.includes(src[j])) depth++;
      else if ('}])'.includes(src[j]) && --depth === 0) return src.slice(m.index, src.indexOf(';', j) + 1);
    }
  }
  return m[0];
}
// The request wrapper every build has had: X-FCT-Page-Rev on each request
// to the site's API.
function wrapperOf(src) {
  const start = src.indexOf('\nconst FCT_PAGE_REV = ');
  const end = src.indexOf('\n})();', start);
  if (start < 0 || end < 0) throw new Error('no request wrapper');
  return src.slice(start + 1, end + 6);
}
// A request from the page, answered by the handlers. Every one is listed.
async function dispatch(input, init, log) {
  const u = new URL(String(input), SITE);
  const headers = { referer: SITE + '/tracker.html' };
  const h = init && init.headers;
  if (h && typeof h.forEach === 'function') h.forEach((v, k) => { headers[String(k).toLowerCase()] = String(v); });
  else if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
  const method = (init && init.method) || 'GET';
  const query = Object.fromEntries(u.searchParams);
  let handler;
  if (u.pathname.startsWith('/api/data/')) { handler = H.data; query.key = decodeURIComponent(u.pathname.slice('/api/data/'.length)); }
  else if (u.pathname === '/api/supplier-contacts') handler = H.contacts;
  else if (u.pathname === '/api/daily-rows') handler = H.rows;
  else throw new TypeError('Failed to fetch');
  const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : {};
  const res = fakeRes();
  await handler({ method, query, headers, body }, res);
  log.push({ method, path: u.pathname, key: query.key, query, rev: headers['x-fct-page-rev'] || null, status: res.statusCode, body: res.body, headers: res.headers });
  const answer = res.body === null || res.body === undefined ? null : JSON.stringify(res.body);
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode,
    headers: { get: n => { const v = res.headers[String(n).toLowerCase()]; return v === undefined ? null : String(v); } },
    json: async () => { if (answer === null) throw new SyntaxError('Unexpected end of JSON input'); return JSON.parse(answer); },
    text: async () => answer || '',
  };
}
function pageOf(build, file, user, opts = {}) {
  const src = fileAt(BUILDS[build], file);
  if (!src) throw new Error(`${file} not at ${build}`);
  const shown = [], requests = [], notices = [], logouts = [];
  const els = new Map();
  const el = id => {
    if (!els.has(id)) {
      const e = { id, hidden: false, style: {}, dataset: {}, value: '', isConnected: true, _text: '',
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, appendChild() {}, remove() {}, setAttribute() {} };
      Object.defineProperty(e, 'textContent', { get() { return e._text; }, set(v) { e._text = String(v); if (id === 'save-error-msg') shown.push(e._text); } });
      els.set(id, e);
    }
    return els.get(id);
  };
  const store = new Map();
  const ctx = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, Headers, URL, Promise,
    document: {
      getElementById: el, querySelector: () => null, querySelectorAll: () => [], createElement: () => el('_new.' + Math.random()),
      addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', body: el('_body'), hidden: false,
    },
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { origin: SITE, href: SITE + '/' + file, pathname: '/' + file, reload() {} },
    navigator: { userAgent: 'G5GateTest/1.0', onLine: true },
    confirm: () => true, alert: () => {}, prompt: () => null,
    addEventListener() {}, removeEventListener() {},
    fctToken: user.token, fctUser: { companyCode: CO, username: user.username },
    logout: () => { logouts.push(Date.now()); },
    _jobNotice: (id, text) => { notices.push({ id, text }); },
  };
  ctx.window = ctx; ctx.self = ctx;
  ctx.fetch = (input, init) => dispatch(input, init, requests);
  vm.createContext(ctx);
  vm.runInContext(wrapperOf(src), ctx);
  vm.runInContext(`const API_BASE = '/api';`, ctx);
  for (const g of opts.globals || []) vm.runInContext(g, ctx);
  for (const name of opts.consts || []) vm.runInContext(liftConst(src, name), ctx);
  for (const name of opts.names || []) vm.runInContext(lift(src, name), ctx);
  return {
    ctx, src, shown, requests, notices, logouts,
    run: code => vm.runInContext(code, ctx),
    last: () => shown[shown.length - 1] || '',
  };
}
const API_PUT = ['_showSaveError', '_keepaliveTake', 'apiPut'];
// The banner a refused list save shows: the reload line, nothing said kept.
const reloadShown = P => P.last() === '⚠ ' + RELOAD && !/kept/i.test(P.last());

// ── T1, T10 ──────────────────────────────────────────────────────────────
async function testOldWholeSaves() {
  console.log('\n[T1] an older page saves the lists whole after a colleague\'s entry (level 3)');
  for (const [build, rev] of [['b2', '2'], ['main', '2'], ['head', '3'], ['m2', '4'], ['b5', '5']]) {
    await seedKey('fct_lists', LISTS0());
    const P = pageOf(build, 'tracker.html', U.T_L3, { names: API_PUT, globals: ['var perm = { canSeeJobCost: true, canEdit: true };'] });
    const copy = LISTS0();                       // what the tab read
    copy.field_types.push('Track');              // its own change
    await seedKey('fct_lists', LISTS1());        // the colleague's, since
    let ok = null;
    const lines = await logged(async () => { ok = await P.ctx.apiPut('fct_lists', copy); });
    const v = await blob('fct_lists');
    assert(`build ${rev} (${build}): refused 409 Reload, the banner the reload line without "kept", one request, the colleague's entry still stored, logged once`,
      ok === false && P.requests.length === 1 && P.requests[0].rev === rev && isReload({ statusCode: P.requests[0].status, body: P.requests[0].body })
      && reloadShown(P) && same(v, LISTS1()) && lines.length === 1 && lines[0].includes('refused a save of the list fct_lists'),
      `${ok} ${JSON.stringify(P.requests.map(r => [r.rev, r.status, r.body]))} ${P.last()} ${J(v && v.employees)} ${JSON.stringify(lines)}`);
  }
  for (const [build, rev, key, was, since, sent] of [
    ['b6', '6', 'fct_crm_people', [{ id: 'p1', name: 'Pat' }], [{ id: 'p1', name: 'Pat' }, { id: 'p2', name: 'Added Since' }], [{ id: 'p1', name: 'Pat Q' }]],
    ['b7', '7', 'fct_conschedule_templates', [{ id: 't1', name: 'Sod', rows: [] }], [{ id: 't1', name: 'Sod', rows: [] }, { id: 't2', name: 'Added Since', rows: [] }], [{ id: 't1', name: 'Sod job', rows: [] }]],
  ]) {
    await seedKey(key, was);
    const P = pageOf(build, 'tracker.html', U.T_L3, { names: API_PUT, globals: ['var perm = { canSeeJobCost: true, canEdit: true };'] });
    await seedKey(key, since);
    let ok = null;
    const lines = await logged(async () => { ok = await P.ctx.apiPut(key, sent); });
    assert(`build ${rev}, a key it had not moved (${key}): refused the same, one request, the colleague's entry stored, logged`,
      ok === false && P.requests.length === 1 && P.requests[0].status === 409 && reloadShown(P) && same(await blob(key), since)
      && lines.length === 1 && lines[0].includes(`refused a save of the list ${key}`), `${ok} ${JSON.stringify(P.requests.map(r => [r.status, r.body]))} ${P.last()}`);
  }

  console.log('\n[T10] build 2 (as on the main branch) at level 2: a Manage Lists cost code');
  await seedKey('fct_lists', LISTS0());
  {
    const P = pageOf('main', 'tracker.html', U.T_L2, { names: API_PUT, globals: ['var perm = { canSeeJobCost: false, canEdit: true };'] });
    const copy = LISTS0(); copy.cost_codes.push({ value: '02', description: 'Base' });
    const ok = await P.ctx.apiPut('fct_lists', copy);
    assert('the reload line without "kept" (a 403 there shows "Your edits are kept locally"); nothing stored',
      ok === false && P.requests.length === 1 && P.requests[0].status === 409 && reloadShown(P) && same(await blob('fct_lists'), LISTS0()),
      `${JSON.stringify(P.requests.map(r => [r.status, r.body]))} ${P.last()}`);
  }
}

// ── T2, T11 ──────────────────────────────────────────────────────────────
async function testOldProcurementAdd() {
  console.log('\n[T2, T11] Procurement\'s old supplier add');
  for (const [build, who] of [['b2', 'T_L3'], ['main', 'T_L3'], ['m2', 'T_L3'], ['main', 'T_L2'], ['m2', 'T_L2']]) {
    await seedKey('fct_lists', LISTS0());
    const P = pageOf(build, 'tracker.html', U[who], {
      names: ['_showSaveError', '_unloadedSaveRefused', '_procNormLists', '_procAddSupplierNow'],
      consts: ['_procSupName', '_procSupKey'],
      globals: [
        'var perm = { canEdit: true, canSeeJobCost: ' + (who === 'T_L3') + ' };',
        'var _listsLoaded = true, _listsSaving = Promise.resolve(), activeTab = "procurement";',
        'var defaultLists = { employees: [], equipment: [], suppliers: [], field_types: [], job_classes: [], cost_codes: [] };',
        'var lists = ' + JSON.stringify(LISTS0()) + ';',
        'function renderSupplierTab() {}',
      ],
    });
    let err = null, got = null;
    const before = await raw('fct_lists');
    try { got = await P.ctx._procAddSupplierNow('Mulch Mart'); } catch (e) { err = e; }
    const rounds = P.requests.map(r => r.method).join(' ');
    const pageList = P.run('lists.suppliers.map(s => s.name).join("|")');
    assert(`${build} at ${who === 'T_L3' ? 'level 3' : 'Turf level 2'}: four GET and PUT rounds, then "The supplier was not added: ${RELOAD.slice(0, 30)}…"; nothing stored; the name off the page's list`,
      got === null && err && err.message === 'The supplier was not added: ' + RELOAD && rounds === 'GET PUT GET PUT GET PUT GET PUT'
      && P.requests.filter(r => r.method === 'PUT').every(r => r.status === 409 && r.body.error === 'Reload')
      && (await raw('fct_lists')) === before && pageList === 'Acme Sod',
      `${got} ${err && err.message} ${rounds} ${JSON.stringify(P.requests.filter(r => r.method === 'PUT').map(r => r.body))} ${pageList}`);
  }
}

// ── T3 ───────────────────────────────────────────────────────────────────
async function testOldOtherLists() {
  console.log('\n[T3] old CRM, templates and Scale of Economy saves');
  const PEOPLE0 = [{ id: 'p1', name: 'Pat' }];
  const COS0 = [{ id: 'c1', company_name: 'North Field' }];
  const TPL0 = [{ id: 't1', name: 'Sod', rows: [] }];
  const SCALE0 = [{ id: 's1', job: 'Old job', total_cost: '10' }];
  for (const build of ['b2', 'b5']) {
    await seedKey('fct_crm_people', PEOPLE0); await seedKey('fct_crm_companies', COS0);
    await seedKey('fct_conschedule_templates', TPL0); await seedKey('fct_scale_manual', SCALE0);
    const P = pageOf(build, 'tracker.html', U.T_L3, {
      names: API_PUT.concat(['saveCrmPeople', 'saveCrmCompanies', '_csPersistTemplates', 'saveScaleManualEntries']),
      consts: ['_crmCosSave'],
      globals: [
        'var perm = { canSeeJobCost: true, canEdit: true };',
        'var _crmDataVer = 0, _scaleManualLoaded = true, _projSubAggCache = null;',
        'var crmPeople = ' + JSON.stringify(PEOPLE0.concat([{ id: 'p9', name: 'New' }])) + ';',
        'var crmCompanies = ' + JSON.stringify(COS0.concat([{ id: 'c9', company_name: 'New Field' }])) + ';',
        'var _csTemplates = ' + JSON.stringify(TPL0.concat([{ id: 't9', name: 'New', rows: [] }])) + ';',
        'var scaleManualEntries = ' + JSON.stringify(SCALE0.concat([{ id: 's9', job: 'New', total_cost: '1' }])) + ';',
        'function _unloadedSaveRefused() {}',
      ],
    });
    for (const [fn, key, was] of [['saveCrmPeople', 'fct_crm_people', PEOPLE0], ['saveCrmCompanies', 'fct_crm_companies', COS0],
      ['_csPersistTemplates', 'fct_conschedule_templates', TPL0], ['saveScaleManualEntries', 'fct_scale_manual', SCALE0]]) {
      const from = P.requests.length, shownFrom = P.shown.length;
      P.ctx[fn]();
      await until(() => P.requests.length > from && P.shown.length > shownFrom);
      await sleep(60);   // a second request the page might send by itself
      const sent = P.requests.slice(from);
      assert(`${build}: ${fn} refused 409 Reload, shown not kept, one request, nothing stored`,
        sent.length === 1 && sent[0].key === key && sent[0].status === 409 && reloadShown(P) && same(await blob(key), was),
        `${JSON.stringify(sent.map(r => [r.key, r.status]))} ${P.last()} ${J(await blob(key))}`);
    }
    assert(`${build}: saveCrmCompanies is done (nothing queued behind the refused save)`, P.run('!_crmCosSave.busy && !_crmCosSave.again'));
  }
}

// ── T4 ───────────────────────────────────────────────────────────────────
async function testOldRename() {
  console.log('\n[T4] an old Turf tab renames a supplier');
  const PO_KEY = `fct_purchase_orders:turf`;
  const seedRename = async () => {
    await seedKey('fct_lists', LISTS0());
    await q(`DELETE FROM supplier_contacts WHERE company_code = $1`, [CO]);
    await q(`DELETE FROM procurement_items WHERE company_code = $1`, [CO]);
    await q(`INSERT INTO supplier_contacts (id, company_code, division, supplier_name, name, email) VALUES ($1, $2, 'turf', 'Acme Sod', 'Rep One', 'rep@example.test')`, [CO + '-sc1', CO]);
    await q(`INSERT INTO procurement_items (id, company_code, division, project_id, vendor, description) VALUES ($1, $2, 'turf', 'j1', 'Acme Sod', 'Sod')`, [CO + '-pi1', CO]);
    await seedKey(PO_KEY, [{ id: 'po1', poNumber: 'G5-1', supplier: 'Acme Sod', lines: [] }]);
  };
  const where = async () => ({
    list: (await blob('fct_lists')).suppliers.map(s => s.name).join('|'),
    contact: (await q(`SELECT supplier_name FROM supplier_contacts WHERE id = $1`, [CO + '-sc1']))[0].supplier_name,
    row: (await q(`SELECT vendor FROM procurement_items WHERE id = $1`, [CO + '-pi1']))[0].vendor,
    po: (await blob(PO_KEY))[0].supplier,
  });
  const procSrc = fileAt(BUILDS.b2, 'procurement.js');
  const renameMethod = (() => {
    const at = procSrc.indexOf('    async rename(from, to) {');
    let depth = 0;
    for (let j = procSrc.indexOf('{', at); j < procSrc.length; j++) {
      if (procSrc[j] === '{') depth++;
      else if (procSrc[j] === '}' && --depth === 0) return procSrc.slice(at, j + 1);
    }
    throw new Error('procurement.js rename not found');
  })();
  await seedRename();
  const P = pageOf('b2', 'tracker.html', U.T_L3, {
    names: API_PUT.concat(['saveLists', '_supRenamed']),
    consts: ['_procSupName', '_procSupKey'],
    globals: [
      'var perm = { canEdit: true, canSeeJobCost: true };',
      'var _listsLoaded = true, _listsSaving = Promise.resolve(), activeTab = "supplier", projectsList = [];',
      'var _supPendingFrom = new Map(), _supContactsOpen = new Set();',
      'var lists = ' + JSON.stringify(LISTS0()) + ';',
      'function renderSupplierTab() {} function renderDailyTable() {} function _supRedrawWhenIdle() {} function _supAfterPORename(f, t, a) { _renamedTo = t; } var _renamedTo = null;',
      // procurement.js's own request helper and rename, as that build had them.
      'var cfg = { division: "turf", apiBase: "/api", getToken: () => fctToken };',
      'const str = v => (v == null ? "" : String(v));',
      liftConst(procSrc, 'ERR_TEXT'),
      lift(procSrc, 'q'),
      lift(procSrc, 'api'),
      'function ccFresh() {} var contacts = { load: async () => {} }; var st = { projectId: null };',
      `var _C = { ${renameMethod} }; function _supContacts() { return _C; }`,
    ],
  });
  // The supplier's name typed over (the box's input handler), then left.
  const lines = await logged(async () => {
    P.run('lists.suppliers[0].name = "Green Acme"; saveLists();');
    P.ctx._supRenamed({ dataset: { supIdx: '0', supOldName: 'Acme Sod' }, value: 'Green Acme', isConnected: true });
    await until(() => P.requests.length >= 2 && P.shown.length >= 2);
    await sleep(60);
  });
  const w = await where();
  assert('the lists, the contacts, the Procurement row and the purchase order all still under the old name (no split)',
    w.list === 'Acme Sod' && w.contact === 'Acme Sod' && w.row === 'Acme Sod' && w.po === 'Acme Sod', JSON.stringify(w));
  assert('…the list save shown as not saved (the reload line, no "kept")', P.shown.includes('⚠ ' + RELOAD), JSON.stringify(P.shown));
  assert('…and the move: "were not moved to … This page is out of date…", not kept',
    P.shown.some(t => t.startsWith('⚠ The contacts, Procurement rows and purchase orders of "Acme Sod" were not moved to "Green Acme": ' + RELOAD) && !/kept/i.test(t)),
    JSON.stringify(P.shown));
  assert('…both refusals logged', lines.length === 2 && lines.some(l => l.includes('refused a save of the list fct_lists'))
    && lines.some(l => l.includes('refused a rename of a supplier\'s contacts')), JSON.stringify(lines));

  // The route on its own: from build 7, refused; from build 8, taken.
  await seedRename();
  let r = await call(H.contacts, 'POST', { division: 'turf', action: 'rename' }, { from: 'Acme Sod', to: 'Green Acme' }, U.T_L3, '7');
  assert('the contacts rename route from build 7: 409 {ok:false, error:"reload", message: the reload line}, nothing moved',
    r.statusCode === 409 && r.body.ok === false && r.body.error === 'reload' && r.body.message === RELOAD && (await where()).contact === 'Acme Sod', show(r));
  r = await call(H.contacts, 'POST', { division: 'turf', action: 'rename' }, { from: 'Acme Sod', to: 'Green Acme' }, U.T_L3, null);
  assert('…and from a page that names no build', r.statusCode === 409 && r.body.error === 'reload', show(r));
  r = await call(H.contacts, 'POST', { division: 'turf', action: 'rename' }, { from: 'Acme Sod', to: 'Green Acme' }, U.T_L3, LIST_REV);
  const w8 = await where();
  assert('(control) from build 8: taken, the contacts, row and order moved', r.statusCode === 200 && w8.contact === 'Green Acme' && w8.row === 'Green Acme'
    && w8.po === 'Green Acme', show(r) + JSON.stringify(w8));
}

// ── T5, T12 ──────────────────────────────────────────────────────────────
async function testIndexHeader() {
  console.log('\n[T5, T12] the build the job index asks for');
  await seedKey('fct_projects_index', { ids: [], _ts: 1 });
  await seedKey('fct_paving_projects_index', { ids: [], _ts: 1 });
  await seedKey('fct_kiewit_projects_index', { ids: [], _ts: 1 });
  await seedKey('fct_mansio_projects_index', { ids: [], _ts: 1 });
  const h = async (who, key) => { const r = await get(U[who], key, '5'); return r.statusCode === 200 ? r.headers['x-fct-min-page-rev'] : 'HTTP ' + r.statusCode; };
  const seen = {
    T_L2: await h('T_L2', 'fct_projects_index'), K_L2: await h('K_L2', 'fct_kiewit_projects_index'),
    T_SALES: await h('T_SALES', 'fct_projects_index'), T_L3: await h('T_L3', 'fct_projects_index'), PLAT: await h('PLAT', 'fct_paving_projects_index'),
    T_L1: await h('T_L1', 'fct_projects_index'), P_L2: await h('P_L2', 'fct_paving_projects_index'), K_L1: await h('K_L1', 'fct_kiewit_projects_index'),
  };
  assert('build 8 to a Turf level 2 and a Kiewit level 2 (and to Turf sales, level 3, a platform admin): each may change a list there',
    ['T_L2', 'K_L2', 'T_SALES', 'T_L3', 'PLAT'].every(w => String(seen[w]) === LIST_REV), JSON.stringify(seen));
  assert('build 5 (the job floor) to a Turf level 1, a Paving level 2 and a Kiewit level 1: none may change a list there',
    ['T_L1', 'P_L2', 'K_L1'].every(w => String(seen[w]) === String(PR.MIN_PAGE_REV)), JSON.stringify(seen));
  // Every level of every division, against who may change a list there
  // (spec 2.7): Turf sales, level 2, level 3 and admin; Paving sales, level
  // 3 and admin; Kiewit and Mansio level 2, level 3 and admin. Added in G5's
  // review: dropping Paving sales or Mansio level 2 from the table passed
  // every suite before.
  const INDEX = { T: 'fct_projects_index', P: 'fct_paving_projects_index', K: 'fct_kiewit_projects_index', M: 'fct_mansio_projects_index' };
  const WRITES = ['T_SALES', 'T_L2', 'T_L3', 'T_ADMIN', 'P_SALES', 'P_L3', 'P_ADMIN', 'K_L2', 'K_L3', 'K_ADMIN', 'M_L2', 'M_L3', 'M_ADMIN'];
  const NOT = ['T_L1', 'P_L1', 'P_L2', 'K_L1', 'M_L1'];
  const every = {};
  for (const w of WRITES.concat(NOT)) every[w] = await h(w, INDEX[w[0]]);
  assert('every login\'s own division\'s index: build 8 to each who may change a list there, build 5 to each who may not',
    WRITES.every(w => String(every[w]) === LIST_REV) && NOT.every(w => String(every[w]) === String(PR.MIN_PAGE_REV)), JSON.stringify(every));
  const kSales = await get(U.K_SALES, INDEX.K, '5');
  assert('…the sales level in Kiewit has no access there (no header to read)', kSales.statusCode === 403, show(kSales));
  for (const [who, key, shows] of [['T_L2', 'fct_projects_index', true], ['K_L2', 'fct_kiewit_projects_index', true], ['T_L1', 'fct_projects_index', false]]) {
    const P = pageOf('b5', who[0] === 'K' ? 'kiewit-pinetree.html' : 'tracker.html', U[who], { names: ['apiGetChecked', '_showPageOutOfDate'], globals: ['var _pageOutOfDateShown = false; function _jobNow() { return 0; }'] });
    const got = await P.ctx.apiGetChecked(key);
    const line = P.notices.find(n => n.id === 'page-rev');
    assert(`a build 5 page's read of the index, ${who}: ${shows ? 'the out-of-date line shown' : 'no out-of-date line'}`,
      got.ok && (shows ? Boolean(line && /out of date/.test(line.text)) : !line), JSON.stringify(P.notices));
  }
}

// ── T6, T12: job and daily saves from older pages ────────────────────────
async function testJobAndDailySaves() {
  console.log('\n[T6, T12] job saves from build 5, daily entries from every build');
  for (const [label, who, div, prefix, rev] of [['Turf level 3, build 5', 'T_L3', 'turf', 'fct_', '5'], ['Paving level 2, build 6', 'P_L2', 'paving', 'fct_paving_', '6']]) {
    const id = 'g5j' + div;
    const key = prefix + 'project_' + id;
    await seedKey(prefix + 'projects_index', { ids: [id], _ts: 1 });
    await seedKey(key, { id, 'project-name': 'Gate job', status: 'In Progress', notes: '' });
    const was = await blob(key);
    const r = await put(U[who], key, { value: Object.assign({}, was, { notes: 'from ' + rev }), baseVersion: await versionOf(key), costFree: who !== 'T_L3' || undefined }, rev);
    assert(`${label}: the job's save on its version lands`, r.statusCode === 200 && (await blob(key)).notes === 'from ' + rev, show(r));
    const revs = who === 'T_L3' ? ['2', '3', '4', '5', '6', '7', '8'] : ['6'];
    const bad = [];
    for (const rv of revs) {
      const rowId = `${CO}-g5${div}${rv}`;
      const ROW = { id: rowId, date: '2026-12-01', employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', labor_hours: '8', quantity: '10' };
      const add = await call(H.rows, 'POST', { division: div }, { projectId: id, row: ROW }, U[who], rv);
      const chg = await call(H.rows, 'PUT', { division: div, id: rowId }, { projectId: id, row: Object.assign({}, ROW, { quantity: '25' }) }, U[who], rv);
      const qty = (await q(`SELECT quantity FROM daily_tracking WHERE row_id = $1`, [rowId]))[0];
      const del = await call(H.rows, 'DELETE', { division: div, id: rowId }, undefined, U[who], rv);
      if (!(add.statusCode === 200 && chg.statusCode === 200 && qty && Number(qty.quantity) === 25 && del.statusCode === 200)) bad.push(`build ${rv}: ${show(add)} ${show(chg)} ${show(del)}`);
    }
    assert(`${label}: a daily entry added, changed and deleted from build${revs.length > 1 ? 's 2 to 8' : ' ' + revs[0]}: 200 each, never a 409`, !bad.length, bad.join(' | '));
  }
}

// ── T7, T8, T9 and the levels ────────────────────────────────────────────
async function testCurrentPages() {
  console.log('\n[T7] a page of build 8: Replace all on its version, and the endpoint');
  await seedKey('fct_crm_people', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  let r = await put(U.T_SALES, 'fct_crm_people', { value: [{ id: 'x' }], baseVersion: await versionOf('fct_crm_people') }, LIST_REV, { force: '1' });
  assert('a CSV Replace all (on its version, forced): stored', r.statusCode === 200 && same(await blob('fct_crm_people'), [{ id: 'x' }]), show(r));
  r = await post(U.T_SALES, 'fct_crm_people', [{ op: 'add', list: '', entry: { id: 'y', name: 'Yan' } }]);
  assert('an endpoint add: stored', r.statusCode === 200 && (await blob('fct_crm_people')).some(p => p.id === 'y'), show(r));
  await seedKey('fct_lists', LISTS0());
  r = await post(U.T_L2, 'fct_lists', [{ op: 'add', list: 'suppliers', entry: { name: 'Mulch Mart' } }]);
  assert('Procurement\'s add by name at Turf level 2, through the endpoint: stored', r.statusCode === 200
    && (await blob('fct_lists')).suppliers.some(s => s && s.name === 'Mulch Mart'), show(r));

  console.log('\n[T8] the endpoint\'s levels on a whole save');
  await seedKey('fct_crm_people', [{ id: 'a' }]);
  const before = await raw('fct_crm_people');
  r = await put(U.T_L1, 'fct_crm_people', { value: [{ id: 'z' }], baseVersion: await versionOf('fct_crm_people') }, LIST_REV);
  // The CRM's and Lucius's words: "The CRM is changed by sales, level 3 and
  // admin only, …", or without "changed by" where a check of who reads them
  // answers first (the same people, the same 403, nothing written).
  const crmWords = /^The CRM is (changed by )?sales, level 3 and admin only, so this was not saved\.$/;
  const luciusWords = /^Lucius is (changed by )?sales, level 3 and admin only, so this was not saved\.$/;
  assert('a Turf level 1 save of the CRM on its version from build 8: 403 in the CRM\'s words, nothing written',
    r.statusCode === 403 && crmWords.test(r.body.detail) && (await raw('fct_crm_people')) === before, show(r));
  for (const [who, key, want, words] of [
    ['T_L2', 'fct_conschedule_templates', 403, 'Construction templates are changed by sales, level 3 and admin only, so this was not saved.'],
    ['K_L2', 'fct_kiewit_conschedule_templates', 200, null],
    ['T_L2', 'fct_scale_manual', 403, null],
    ['T_SALES', 'fct_lucius_locations', 200, null],
    ['T_L1', 'fct_lucius_locations', 403, luciusWords],
    ['P_L2', 'fct_paving_lists', 403, 'The lists can be replaced or cleared by level 3 and admin only, so this was not saved.'],
  ]) {
    await seedKey(key, [{ id: 'lv1' }]);
    const v0 = await raw(key);
    const value = /_lists$/.test(key) ? LISTS0() : [{ id: 'lv1' }, { id: 'lv2' }];
    r = await put(U[who], key, { value, baseVersion: await versionOf(key) }, LIST_REV);
    assert(`${who} ${key} from build 8 on its version: ${want}${words ? ' with its words' : ''}`, r.statusCode === want
      && (!words || (words instanceof RegExp ? words.test(r.body.detail) : r.body.detail === words))
      && (want === 200 ? (await raw(key)) !== v0 : (await raw(key)) === v0), show(r));
  }

  console.log('\n[T9] a merge into a list');
  await seedKey('fct_crm_companies', [{ id: 'c1', company_name: 'North' }]);
  const was = await raw('fct_crm_companies');
  let lines = await logged(async () => { r = await patch(U.T_L3, 'fct_crm_companies', { fields: { 0: { company_name: 'South' } } }, '7'); });
  assert('from build 7: refused 409 Reload, logged, nothing merged', isReload(r) && (await raw('fct_crm_companies')) === was
    && lines.length === 1 && lines[0].includes('refused a partial save of the list fct_crm_companies'), show(r) + JSON.stringify(lines));
  // Below the levels the endpoint holds a merge to (LIST_LEVELS), an older
  // page is still told to reload, never shown a 403 ("kept locally"), and
  // the refusal is logged as every refusal by build is. Added in G5's
  // review: a build check after the levels, or one that logged nothing,
  // passed this suite before.
  await seedKey('fct_lists', LISTS0());
  await seedKey('fct_conschedule_templates', [{ id: 't1', name: 'Sod', rows: [] }]);
  for (const [who, key, fields] of [['T_L1', 'fct_lists', { field_types: ['Merged'] }], ['T_L2', 'fct_conschedule_templates', { 0: { name: 'Merged' } }],
    ['K_L1', 'fct_kiewit_lists', { job_classes: ['Merged'] }]]) {
    if (key === 'fct_kiewit_lists') await seedKey(key, LISTS0());
    const v0 = await raw(key);
    lines = await logged(async () => { r = await patch(U[who], key, { fields }, '7'); });
    assert(`${who} merging into ${key} from build 7: 409 Reload (not the levels' 403), logged once with the account and the build, nothing merged`,
      isReload(r) && (await raw(key)) === v0 && lines.length === 1 && lines[0].includes(`refused a partial save of the list ${key}`)
      && lines[0].includes(U[who].username) && lines[0].includes('page build 7'), show(r) + JSON.stringify(lines));
    r = await patch(U[who], key, { fields, baseVersion: await versionOf(key) }, LIST_REV);
    assert(`…from build 8 on its version: the levels' 403, nothing merged`, r.statusCode === 403 && (await raw(key)) === v0, show(r));
  }
  r = await patch(U.T_L3, 'fct_crm_companies', { fields: { 0: { company_name: 'South' } } }, LIST_REV);
  assert('from build 8 naming no version, over a stored list: 409 Conflict, nothing merged', r.statusCode === 409 && r.body.error === 'Conflict'
    && (await raw('fct_crm_companies')) === was, show(r));
  r = await patch(U.T_L3, 'fct_crm_companies', { fields: { 0: { company_name: 'South' } }, baseUpdatedAt: new Date().toISOString() }, LIST_REV);
  assert('from build 8 with baseUpdatedAt: 400, send baseVersion', r.statusCode === 400 && r.body.error === JV.SEND_BASE_VERSION, show(r));
  await dropKey('fct_crm_touches');
  r = await patch(U.T_L3, 'fct_crm_touches', { fields: { a: 1 } }, LIST_REV);
  assert('from build 8, naming no version, into no list: 404, nothing made', r.statusCode === 404 && (await blob('fct_crm_touches')) === undefined, show(r));

  console.log('\n[a whole save of build 8 naming no version: only where there is no list yet]');
  await dropKey('fct_crm_touches');
  r = await put(U.T_SALES, 'fct_crm_touches', { value: [{ id: 'n1' }] }, LIST_REV);
  const made = await raw('fct_crm_touches');
  const r2 = await put(U.T_SALES, 'fct_crm_touches', { value: [{ id: 'n2' }] }, LIST_REV);
  assert('the first made; the second, over it, 409 Conflict in the list\'s words, nothing written', r.statusCode === 200 && r2.statusCode === 409
    && r2.body.error === 'Conflict' && r2.body.detail === LE.listConflictBody().detail && (await raw('fct_crm_touches')) === made, show(r) + ' ' + show(r2));
  r = await put(U.T_SALES, 'fct_crm_touches', { value: [{ id: 'n3' }], baseUpdatedAt: new Date().toISOString() }, LIST_REV);
  assert('baseUpdatedAt from build 8: 400, send baseVersion', r.statusCode === 400 && r.body.error === JV.SEND_BASE_VERSION, show(r));
  // `baseVersion: null` names no version (as readListBase reads it): made
  // only where there is no list, never written over one. Added in G5's
  // review: a null taken as a named base fell through to the plain write,
  // which replaced the stored list, and passed every list suite.
  r = await put(U.T_SALES, 'fct_crm_touches', { value: [{ id: 'n4' }], baseVersion: null }, LIST_REV);
  assert('baseVersion null from build 8, over a stored list: 409 Conflict in the list\'s words, nothing written', r.statusCode === 409
    && r.body.error === 'Conflict' && r.body.detail === LE.listConflictBody().detail && (await raw('fct_crm_touches')) === made, show(r));
  await dropKey('fct_crm_fields');
  r = await put(U.T_SALES, 'fct_crm_fields', { value: [{ id: 'f1' }], baseVersion: null }, LIST_REV);
  assert('…where there is none: made', r.statusCode === 200 && same(await blob('fct_crm_fields'), [{ id: 'f1' }]), show(r));
  r = await put(U.T_SALES, 'fct_crm_touches', { value: null }, '7');
  assert('a delete from build 7: refused 409 Reload', isReload(r) && (await raw('fct_crm_touches')) === made, show(r));

  console.log('\n[a build 6 page renames a CRM pick list\'s value]');
  // A Turf page of build 6 renames the value through the endpoint, then
  // saves the CRM's records that use it whole, which G5 refuses from such a
  // page: the rename is refused too, so the list and the records keep the
  // value as one. Added in G5's review: before, the list took the new name
  // and the records kept the old.
  const CRM_PICKS = { crm_contact_types: ['Coach'], crm_sources: ['Referral'] };
  await seedKey('fct_lists', Object.assign(LISTS0(), CRM_PICKS));
  await seedKey('fct_crm_people', [{ id: 'p1', name: 'Pat', contact_type: 'Coach' }]);
  const listsWas = await raw('fct_lists'), peopleWas = await raw('fct_crm_people');
  lines = await logged(async () => { r = await post(U.T_SALES, 'fct_lists', [{ op: 'rename', list: 'crm_contact_types', match: 'Coach', to: 'Head Coach' }], '6'); });
  const rows = await put(U.T_SALES, 'fct_crm_people', { value: [{ id: 'p1', name: 'Pat', contact_type: 'Head Coach' }] }, '6');
  assert('build 6, the rename: 409 Reload, logged; its records\' whole save: 409 Reload; the list and the records both still "Coach"',
    isReload(r) && isReload(rows) && (await raw('fct_lists')) === listsWas && (await raw('fct_crm_people')) === peopleWas
    && lines.length === 1 && lines[0].includes('refused a rename in the list crm_contact_types of fct_lists'), show(r) + ' ' + show(rows) + JSON.stringify(lines));
  r = await post(U.T_L3, 'fct_lists', [{ op: 'rename', list: 'crm_sources', match: 'Referral', to: 'Word of mouth' }], '6');
  assert('…at level 3 too (before the level check)', isReload(r) && (await raw('fct_lists')) === listsWas, show(r));
  r = await post(U.T_L1, 'fct_lists', [{ op: 'rename', list: 'crm_sources', match: 'Referral', to: 'Word of mouth' }], '6');
  assert('…and below the CRM\'s levels: the reload line, never a 403', isReload(r) && (await raw('fct_lists')) === listsWas, show(r));
  r = await post(U.T_SALES, 'fct_lists', [{ op: 'add', list: 'crm_contact_types', entry: 'Trainer' }, { op: 'remove', list: 'crm_sources', match: 'Referral' }], '6');
  const r6 = await post(U.T_L3, 'fct_lists', [{ op: 'rename', list: 'field_types', match: 'Turf', to: 'Synthetic Turf' }], '6');
  let L = await blob('fct_lists');
  assert('build 6, a CRM pick list\'s add and remove, and a rename in another list: land (no records rewritten with them)',
    r.statusCode === 200 && r6.statusCode === 200 && same(L.crm_contact_types, ['Coach', 'Trainer']) && same(L.crm_sources, [])
    && same(L.field_types, ['Synthetic Turf']), show(r) + ' ' + show(r6));
  r = await post(U.T_SALES, 'fct_lists', [{ op: 'rename', list: 'crm_contact_types', match: 'Coach', to: 'Head Coach' }], '7');
  L = await blob('fct_lists');
  assert('build 7 (its records changed one at a time too): the rename lands', r.statusCode === 200 && same(L.crm_contact_types, ['Head Coach', 'Trainer']), show(r));

  console.log('\n[Kiewit\'s and Mansio\'s CRM keys]');
  for (const [who, key] of [['K_L3', 'fct_kiewit_crm_people'], ['M_L3', 'fct_mansio_crm_companies'], ['PLAT', 'fct_kiewit_crm_opportunities']]) {
    await dropKey(key);
    const old = await put(U[who], key, { value: [{ id: 'k1' }] }, '7');
    const cur = await put(U[who], key, { value: [{ id: 'k1' }] }, LIST_REV);
    const mrg = await patch(U[who], key, { fields: { a: 1 } }, LIST_REV);
    assert(`${who} ${key}: from build 7 Reload; from build 8, saved or merged, 403 "This division has no CRM"; nothing made`,
      isReload(old) && cur.statusCode === 403 && cur.body.detail === NO_CRM && mrg.statusCode === 403 && mrg.body.detail === NO_CRM
      && (await blob(key)) === undefined, `${show(old)} ${show(cur)} ${show(mrg)}`);
  }
}

// ── T13 ──────────────────────────────────────────────────────────────────
async function testOldTemplatesAndSchedules() {
  console.log('\n[T13] a build 4 tab\'s template save and template apply');
  for (const [file, div, prefix] of [['tracker.html', 'turf', 'fct_'], ['kiewit-pinetree.html', 'kiewit', 'fct_kiewit_']]) {
    const who = div === 'turf' ? 'T_L3' : 'K_L3';
    const tkey = prefix + 'conschedule_templates';
    const TPL = [{ id: 't1', name: 'Sod', rows: [{ kind: 'task', description: 'Lay sod', tid: 'r1' }] }];
    await seedKey(tkey, TPL);
    const jobId = 'g5cs' + div;
    await seedKey(prefix + 'projects_index', { ids: [jobId], _ts: 1 });
    await seedKey(prefix + 'project_' + jobId, { id: jobId, 'project-name': 'Schedule job' });
    const skey = prefix + 'conschedule_' + jobId;
    await seedKey(skey, { rows: [], header: {} });
    const P = pageOf('m2', file, U[who], {
      names: API_PUT.concat(['_csPersistTemplates', '_csApplyTemplate', '_csScheduleSave', '_csSaveNow']),
      globals: [
        'var perm = { canSeeJobCost: true, canEdit: true };',
        'var _csTemplates = ' + JSON.stringify(TPL.concat([{ id: 't2', name: 'Added here', rows: [] }])) + ';',
        `var _csData = { rows: [], header: {} }, _csProjId = ${JSON.stringify(jobId)}, _csDirty = false, _csSaveTimer = null;`,
        `function _csKey(id) { return ${JSON.stringify(prefix + 'conschedule_')} + id; }`,
        'async function _csEnsureTemplates() {} function renderConstructionSchedule() {} function _csSetSaveInd() {}',
        'var _csN = 0; function _csUid() { return "u" + (++_csN); }',
      ],
    });
    const tWas = await raw(tkey);
    P.ctx._csPersistTemplates();
    await until(() => P.requests.length >= 1 && P.shown.length >= 1);
    const t = P.requests[0];
    assert(`${div}: the template save refused 409 Reload (never a 401), no sign-out note's cookie, shown not kept, the tab signed in, nothing stored`,
      t && t.key === tkey && t.status === 409 && t.body.error === 'Reload' && !t.headers['set-cookie'] && reloadShown(P)
      && !P.logouts.length && (await raw(tkey)) === tWas, JSON.stringify(t && [t.status, t.body, t.headers['set-cookie']]) + ' ' + P.last());
    const sWas = await raw(skey);
    await P.ctx._csApplyTemplate('t1');
    P.ctx._csSaveNow();
    await until(() => P.requests.length >= 2 && P.logouts.length >= 1);
    const s = P.requests[1];
    assert(`${div}: (as before) its template apply, a schedule save: PR 4's 401 with the sign-out note's cookie, the tab signed out, nothing stored`,
      s && s.key === skey && s.status === 401 && /fct_signout_note=old-page/.test(String(s.headers['set-cookie'] || '')) && P.logouts.length === 1
      && (await raw(skey)) === sWas, JSON.stringify(s && [s.status, s.body, s.headers['set-cookie']]));
  }
}

// ── (A'') the Scale of Economy units from builds 5 to 7 ─────────────────
async function testOldUnitMaps() {
  console.log('\n[A\'\'] a unit map saved whole by a page of build 5 to 7');
  const KEY = 'fct_soe_units';
  const M0 = () => ({ 'Turf||Install': 'SF', 'Turf||Infill': 'TON' });
  await seedKey(KEY, M0());
  let lines = [];
  let r;
  lines = await logged(async () => { r = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' } }, '5'); });
  assert('build 5, one unit changed: taken, stored', r.statusCode === 200 && same(await blob(KEY), { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' }) && !lines.length, show(r));
  await seedKey(KEY, M0());
  r = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SF', 'Turf||Infill': 'TON', 'Base||Stone': 'TON' } }, '6');
  assert('build 6, one unit added: taken', r.statusCode === 200 && same(await blob(KEY), Object.assign(M0(), { 'Base||Stone': 'TON' })), show(r));
  await seedKey(KEY, M0());
  r = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SF' } }, '7');
  assert('build 7, one unit cleared: taken', r.statusCode === 200 && same(await blob(KEY), { 'Turf||Install': 'SF' }), show(r));
  await seedKey(KEY, M0());
  const v0 = await raw(KEY);
  r = await put(U.T_L3, KEY, { value: M0() }, '5');
  assert('build 5, nothing changed: answered ok, nothing written', r.statusCode === 200 && (await raw(KEY)) === v0, show(r));
  for (const rev of ['5', '7']) {
    await seedKey(KEY, M0());
    const was = await raw(KEY);
    lines = await logged(async () => { r = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SY', 'Turf||Infill': 'CY' } }, rev); });
    assert(`build ${rev}, two units differing from the stored map: 409 Reload, logged, nothing stored`, isReload(r) && (await raw(KEY)) === was
      && lines.length === 1 && lines[0].includes(`refused a save of ${KEY} that differs from the stored map in 2 units`), show(r) + JSON.stringify(lines));
  }
  await seedKey(KEY, M0());
  const was4 = await raw(KEY);
  r = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' } }, '4');
  assert('build 4, one unit: refused as before (PR 4: the jobs\' units from build 5 on)', isReload(r) && (await raw(KEY)) === was4, show(r));
  await seedKey(KEY, M0());
  const wasL2 = await raw(KEY);
  r = await put(U.T_L2, KEY, { value: { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' } }, '5');
  assert('build 5 at Turf level 2, one unit: 403 in the units\' words (the levels are the endpoint\'s)', r.statusCode === 403
    && r.body.detail === 'The Scale of Economy units are changed by level 3 and admin only, so this was not saved.' && (await raw(KEY)) === wasL2, show(r));
  await seedKey(KEY, M0());
  r = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' }, baseVersion: await versionOf(KEY) }, '5');
  assert('build 5 naming a version (no page of it does): refused 409 Reload', isReload(r), show(r));
  r = await patch(U.T_L3, KEY, { fields: { 'Turf||Install': 'SY' } }, '5');
  assert('a merge from build 5: refused 409 Reload', isReload(r), show(r));
  r = await put(U.T_L3, KEY, { value: ['SY'] }, '5');
  assert('build 5, not a map of units: refused 409 Reload', isReload(r), show(r));

  console.log('\n[A\'\'] the same unit changed by a colleague and by an older tab: the later wins');
  await seedKey(KEY, M0());
  r = await post(U.T_ADMIN, KEY, [{ op: 'set', list: '', match: 'Turf||Install', value: 'LF', expect: 'SF' }]);
  const r5 = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' } }, '5');
  assert('the colleague\'s set (build 8), then the older tab\'s save of that unit (read before it): the tab\'s, the later, stands',
    r.statusCode === 200 && r5.statusCode === 200 && same(await blob(KEY), { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' }), show(r) + show(r5));
  await seedKey(KEY, M0());
  const t5 = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' } }, '5');
  const t6 = await put(U.T_ADMIN, KEY, { value: { 'Turf||Install': 'LF', 'Turf||Infill': 'TON' } }, '6');
  assert('two older tabs (builds 5 and 6) that read the same map set that unit, one after the other: the later stands',
    t5.statusCode === 200 && t6.statusCode === 200 && same(await blob(KEY), { 'Turf||Install': 'LF', 'Turf||Infill': 'TON' }), show(t5) + show(t6));

  console.log('\n[A\'\'] an older tab that read the map before a colleague\'s change sends its copy unchanged');
  // Such a tab sends its whole copy each time the person leaves a unit's
  // box, changed or not (Enter, Escape, a click away): the one unit it then
  // differs in is the colleague's change, set back as the tab read it.
  // Added in G5's review: it was taken, and the colleague's change (or
  // clear, or new unit) was gone with nobody told.
  const unitNote = async unit => (await q(`SELECT snapshot, deleted_by, via FROM record_tombstones
    WHERE company_code = $1 AND kind = 'unit_was' AND scope = $2 AND record_id = $3`, [CO, KEY, unit]))[0];
  let sent;
  for (const [label, colleague, after] of [
    ['set a unit', { op: 'set', list: '', match: 'Turf||Install', value: 'LF', expect: 'SF' }, { 'Turf||Install': 'LF', 'Turf||Infill': 'TON' }],
    ['cleared a unit', { op: 'remove', list: '', match: 'Turf||Install', expect: 'SF' }, { 'Turf||Infill': 'TON' }],
    ['set a unit that was not set', { op: 'set', list: '', match: 'Base||Stone', value: 'EA', expect: null }, Object.assign(M0(), { 'Base||Stone': 'EA' })],
  ]) {
    const bad = [];
    for (const rev of ['5', '6', '7']) {
      await seedKey(KEY, M0());
      r = await post(U.T_ADMIN, KEY, [colleague]);
      const v = await raw(KEY);
      lines = await logged(async () => { sent = await put(U.T_L3, KEY, { value: M0() }, rev); });
      if (!(r.statusCode === 200 && same(await blob(KEY), after) && isReload(sent) && (await raw(KEY)) === v
        && lines.length === 1 && lines[0].includes('back as it was before its latest change'))) {
        bad.push(`build ${rev}: ${show(r)} ${show(sent)} ${J(await blob(KEY))} ${JSON.stringify(lines)}`);
      }
    }
    assert(`a colleague ${label} (build 8); an older tab (builds 5, 6, 7) sends the map it read before: 409 Reload, logged, the colleague's change stands`,
      !bad.length, bad.join(' | '));
  }
  await seedKey(KEY, M0());
  r = await post(U.T_ADMIN, KEY, [{ op: 'set', list: '', match: 'Turf||Install', value: 'LF', expect: 'SF' }]);
  let note = await unitNote('Turf||Install');
  assert('the endpoint\'s set notes the unit\'s setting before and after it, in the same write (unit_was)', r.statusCode === 200 && note
    && same(note.snapshot, { was: 'SF', became: 'LF', build: Number(LIST_REV) }) && note.deleted_by === U.T_ADMIN.username && note.via === 'page',
    JSON.stringify(note));
  await seedKey(KEY, M0());
  r = await put(U.T_ADMIN, KEY, { value: { 'Turf||Install': 'LF', 'Turf||Infill': 'TON' } }, '7');
  note = await unitNote('Turf||Install');
  sent = await put(U.T_L3, KEY, { value: M0() }, '5');
  assert('a colleague\'s change from an older tab (build 7, noted) and another login\'s older tab sending the map from before it: 409 Reload',
    r.statusCode === 200 && note && same(note.snapshot, { was: 'SF', became: 'LF', build: 7 }) && note.via === 'old_page'
    && isReload(sent) && same(await blob(KEY), { 'Turf||Install': 'LF', 'Turf||Infill': 'TON' }), show(r) + show(sent) + JSON.stringify(note));
  await seedKey(KEY, M0());
  r = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'LF', 'Turf||Infill': 'TON' } }, '6');
  sent = await put(U.T_L3, KEY, { value: M0() }, '6');
  assert('(guard) the person sets a unit back on the tab that changed it (the same login and build): taken',
    r.statusCode === 200 && sent.statusCode === 200 && same(await blob(KEY), M0()), show(r) + show(sent));
  await seedKey(KEY, M0());
  r = await post(U.T_ADMIN, KEY, [{ op: 'set', list: '', match: 'Turf||Install', value: 'LF', expect: 'SF' }]);
  sent = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SF', 'Turf||Infill': 'TON', 'Base||Stone': 'EA' } }, '6');
  assert('(guard) a colleague\'s change and the tab\'s own one, another unit: two units, 409 Reload as before',
    isReload(sent) && same(await blob(KEY), { 'Turf||Install': 'LF', 'Turf||Infill': 'TON' }), show(sent));
  await seedKey(KEY, M0());
  r = await post(U.T_ADMIN, KEY, [{ op: 'set', list: '', match: 'Turf||Install', value: 'LF', expect: 'SF' }]);
  await seedKey(KEY, { 'Turf||Install': 'YD', 'Turf||Infill': 'TON' });
  sent = await put(U.T_L3, KEY, { value: { 'Turf||Install': 'SF', 'Turf||Infill': 'TON' } }, '6');
  assert('(guard) a note of a change that is not the latest (the unit written since without one): not weighed, the one unit taken',
    sent.statusCode === 200 && same(await blob(KEY), M0()), show(sent));

  console.log('\n[A\'\'] a save landing between the read and the write');
  const race = async (colleague, sent) => {
    await seedKey(KEY, M0());
    let attempts = 0;
    LE.hooks._retryWait = () => Promise.resolve();
    LE.hooks._beforeWrite = async ({ attempt, key }) => {
      if (key !== KEY) return;
      attempts = attempt + 1;
      if (attempt === 0) await q(`UPDATE app_data SET value = $2::jsonb, updated_at = clock_timestamp() WHERE key = $1`, [S(KEY), JSON.stringify(colleague)]);
    };
    let res;
    const lns = await logged(async () => { res = await put(U.T_L3, KEY, { value: sent }, '6'); });
    LE.hooks._beforeWrite = null; LE.hooks._retryWait = null;
    return { res, attempts, lines: lns, now: await blob(KEY) };
  };
  let x = await race({ 'Turf||Install': 'SF', 'Turf||Infill': 'TON', 'Base||Stone': 'EA' }, { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' });
  assert('a colleague\'s other unit, in between: weighed again, now two units differ: 409 Reload, logged, the colleague\'s kept and nothing of the tab\'s',
    isReload(x.res) && x.attempts === 1 && same(x.now, { 'Turf||Install': 'SF', 'Turf||Infill': 'TON', 'Base||Stone': 'EA' })
    && x.lines.length === 1 && x.lines[0].includes('in 2 units'), show(x.res) + ' ' + x.attempts + ' ' + J(x.now) + JSON.stringify(x.lines));
  x = await race({ 'Turf||Install': 'LF', 'Turf||Infill': 'TON' }, { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' });
  assert('…a colleague\'s change of the same unit, in between: read again, still one unit: written, the later (the tab\'s) stands',
    x.res.statusCode === 200 && x.attempts === 2 && same(x.now, { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' }), show(x.res) + ' ' + x.attempts + ' ' + J(x.now));

  console.log('\n[A\'\'] a build 5 page sets a unit: the map and its jobs\' units both land');
  await seedKey(KEY, M0());
  await seedKey('fct_projects_index', { ids: ['g5u1'], _ts: 1 });
  const JOB = { id: 'g5u1', 'project-name': 'Units job', bidItems: [{ id: 'b1', cost_code: 'Turf', sub_code: 'Install', quantity: '100', unit: 'SF', unit_cost: '2' }] };
  await seedKey('fct_project_g5u1', JOB);
  const P = pageOf('b5', 'tracker.html', U.T_L3, {
    names: API_PUT.concat(['saveSoeUnitOverrides', '_soeSetUnit']),
    globals: [
      'var perm = { canSeeJobCost: true, canEdit: true };',
      'var soeUnitOverrides = ' + JSON.stringify(M0()) + ';',
      'var projectsList = [' + JSON.stringify(JOB) + '];',
      'function renderScaleOfEconomy() {}',
    ],
  });
  // The page's own job save (saveProject) sends the record on the version
  // it read, through the same request wrapper.
  const jobSaves = [];
  P.ctx.saveProject = id => {
    const p = P.run(`projectsList.find(x => x.id === ${JSON.stringify(id)})`);
    const done = (async () => {
      const base = await versionOf('fct_project_' + id);
      return P.ctx.fetch(`/api/data/fct_project_${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${U.T_L3.token}` },
        body: JSON.stringify({ value: p, baseVersion: base }) });
    })();
    jobSaves.push(done);
  };
  P.ctx._soeSetUnit('Turf', 'Install', 'SY');
  await until(() => P.requests.length >= 2);
  await Promise.all(jobSaves);
  const job = await blob('fct_project_g5u1');
  assert('the unit stored, and the job\'s bid line SY: both halves, from build 5', same(await blob(KEY), { 'Turf||Install': 'SY', 'Turf||Infill': 'TON' })
    && job.bidItems[0].unit === 'SY' && P.requests.every(r => r.rev === '5' && r.status === 200), JSON.stringify(P.requests.map(r => [r.key, r.rev, r.status, r.body])));
}

(async () => {
  try {
    await setup();
    await testOldWholeSaves();
    await testOldProcurementAdd();
    await testOldOtherLists();
    await testOldRename();
    await testIndexHeader();
    await testJobAndDailySaves();
    await testCurrentPages();
    await testOldTemplatesAndSchedules();
    await testOldUnitMaps();
  } catch (err) {
    failed++;
    errorAsBefore('  ✗ crashed:', err && err.stack || err);
  } finally {
    LE.hooks._beforeWrite = null; LE.hooks._retryWait = null;
    try { await teardown(); } catch (err) { errorAsBefore('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
