#!/usr/bin/env node
'use strict';
/**
 * Only Dust Control's own users may change its settings, lists and entries.
 *
 * Run: node scripts/test-dust-access.js
 * No DB and no server. The neon driver is stubbed with an in-memory users
 * table that records every statement; JWTs are real, signed against a test
 * secret, and go in through the real requireAuth and hasDivisionAccess.
 *
 * /api/dust-config, /api/dust-rows and /api/dust-audit checked only that the
 * caller was signed in to the company. Any account in it (a turf foreman, a
 * paving user, one whose dust role is "No access") could rewrite dust's UB
 * rate, equipment, customers and their rates, employee rates and cost codes,
 * rewrite or delete dust entries, and read all of it plus the audit log, while
 * /api/data/[key] already refused them the dust_settings, dust_lists and
 * dust_rows blobs. Now:
 *
 *   - dust-config: changing it needs dust access; reading it needs dust or
 *     intercompany access (intercompany.html prices dust billing with a
 *     customer's own UB rate from it);
 *   - dust-rows and dust-audit: dust access, either way;
 *   - a caller refused is refused before the handler touches the database:
 *     the only statement run is the users read behind requireAuth.
 *
 * Every refusal here fails on the code before the check.
 */

process.env.JWT_SECRET   = 'dust-access-test-secret';
process.env.DATABASE_URL = 'postgres://stub/stub';

const path   = require('path');
const Module = require('module');

const root = f => path.resolve(__dirname, '..', f);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

// ── The fake database ──────────────────────────────────────────────────────
// The users table, read the way requireAuth reads it. Every other statement
// is recorded and answers an empty company (no rows, and counts of 0): what
// matters is whether the handler got that far.
const USER_READ = /^SELECT u\.division_roles, .* FROM users u JOIN companies c ON c\.code = u\.company_code WHERE u\.id =/;
const DB = { users: new Map(), calls: [] };

function sql(strings, ...values) {
  const q = (Array.isArray(strings) ? strings.join('?') : String(strings)).replace(/\s+/g, ' ').trim();
  DB.calls.push({ q, values });
  if (USER_READ.test(q)) {
    const row = DB.users.get(values[0]);
    return Promise.resolve(row ? [{ ...row }] : []);
  }
  // A count with no GROUP BY is one row however empty the table; its columns
  // are the names after AS.
  if (/^SELECT \(?SELECT COUNT\(\*\)|^SELECT COUNT\(\*\)/.test(q) && !/GROUP BY/.test(q)) {
    const row = {};
    for (const m of q.matchAll(/ AS (\w+)/g)) row[m[1]] = 0;
    return Promise.resolve([row]);
  }
  return Promise.resolve([]);
}
/** The statements a call ran past requireAuth's own read of the account. */
const pastAuth = () => DB.calls.filter(c => !USER_READ.test(c.q));

const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sql };
  return origLoad.apply(this, arguments);
};

const jwt  = require('jsonwebtoken');
const auth = require(root('api/lib/auth.js'));

// ── Accounts, and signing in as them ────────────────────────────────────────
const COMPANY = 'FCT';
let nextId = 500;

function account(fields) {
  const row = {
    id: nextId++, username: 'user' + nextId, company_code: COMPANY, role: 'level1',
    divisions: null, division_roles: null, is_platform_admin: false, allowed_divisions: null,
    ...fields,
  };
  DB.users.set(row.id, row);
  return row;
}
function signIn(row) {
  return jwt.sign({
    userId: row.id, username: row.username, companyCode: COMPANY, companyName: 'Force Corp',
    ...auth.accessFromRow(row),
  }, process.env.JWT_SECRET, { expiresIn: '30d' });
}

function makeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
}
async function call(handlerPath, token, method, body, query) {
  const res = makeRes();
  DB.calls.length = 0;
  const saved = [console.error, console.warn, console.log];
  console.error = console.warn = console.log = () => {};   // the handlers log what they did
  try {
    await require(root(handlerPath))({
      method, query: query || {}, body,
      headers: token ? { authorization: 'Bearer ' + token } : {},
    }, res);
  } finally {
    [console.error, console.warn, console.log] = saved;
  }
  return { res, ran: pastAuth() };
}

// What each page sends.
const CONFIG_BODY = {
  settings: { ub_rate: 0.0425, ub_rate_base: 0.0425 },
  lists: {
    equipment: [{ id: 'eq1', name: 'Water truck 12' }],
    employees: ['A. Ruiz'], companies: [{ id: 'co1', name: 'Kiewit', ub_rate: 0.05, locations: [], personnel: [] }],
    materials: ['Water'], states: ['NV'], mu: ['gal'], employee_rates: { 'A. Ruiz': 38 }, cost_codes: [],
  },
};
const ROWS_BODY = { dustRows: [{ id: 'd1', date: '2026-12-01', company: 'Kiewit', v1Hours: 8 }], deletedIds: ['d0'] };

const ENDPOINTS = [
  { name: 'PUT /api/dust-config', file: 'api/dust-config.js', method: 'PUT', body: CONFIG_BODY,
    refusal: 'You do not have access to change the Dust Control settings.' },
  { name: 'GET /api/dust-config', file: 'api/dust-config.js', method: 'GET',
    refusal: 'You do not have access to the Dust Control settings.' },
  { name: 'PUT /api/dust-rows',   file: 'api/dust-rows.js',   method: 'PUT', body: ROWS_BODY,
    refusal: 'You do not have access to Dust Control.' },
  { name: 'GET /api/dust-rows',   file: 'api/dust-rows.js',   method: 'GET',
    refusal: 'You do not have access to Dust Control.' },
  { name: 'GET /api/dust-audit',  file: 'api/dust-audit.js',  method: 'GET', query: { limit: '2000' },
    refusal: 'You do not have access to Dust Control.' },
];

async function refused(who, token, ep) {
  const { res, ran } = await call(ep.file, token, ep.method, ep.body, ep.query);
  assert(`${who}: ${ep.name} is refused (403)`, res.statusCode === 403,
    `${res.statusCode} ${JSON.stringify(res.body)}`);
  assert(`  with "${ep.refusal}"`, !!res.body && res.body.error === ep.refusal, JSON.stringify(res.body));
  assert('  and the handler runs nothing against the database',
    ran.length === 0, ran.slice(0, 3).map(c => c.q.slice(0, 70)).join(' | '));
}
async function allowed(who, token, ep) {
  const { res, ran } = await call(ep.file, token, ep.method, ep.body, ep.query);
  assert(`${who}: ${ep.name} is answered 200 from the database`,
    res.statusCode === 200 && ran.length > 0,
    `${res.statusCode} ${JSON.stringify(res.body)} after ${ran.length} statement(s)`);
  return res;
}

async function main() {
  // ── Refused ───────────────────────────────────────────────────────────────
  console.log('\n[no dust access: refused before the database, whatever they send]');
  const refusedAccounts = [
    ['turf only',                    { division_roles: { turf: 'admin' } }],
    ['dust set to "No access"',      { division_roles: { turf: 'admin', dust: 'no_access' } }],
    ['paving admin',                 { role: 'admin', division_roles: { paving: 'admin', trucking: 'level3' } }],
    ['older account, turf listed',   { divisions: ['turf'], allowed_divisions: ['turf', 'dust'] }],
  ];
  for (const [who, fields] of refusedAccounts) {
    const token = signIn(account(fields));
    for (const ep of ENDPOINTS) await refused(who, token, ep);
  }

  console.log('\n[dust access taken away after sign-in: the account answers, not the token]');
  {
    const row = account({ division_roles: { dust: 'level3' } });
    const token = signIn(row);
    await allowed('dust level3, before', token, ENDPOINTS[0]);
    row.division_roles = { dust: 'no_access' };
    for (const ep of ENDPOINTS) await refused('dust level3, since set to "No access"', token, ep);
  }

  // ── Intercompany: reads the settings, changes nothing ──────────────────────
  console.log('\n[intercompany without dust: reads dust-config for its UB rates, changes nothing]');
  {
    const token = signIn(account({ division_roles: { intercompany: 'level3' } }));
    const get = await allowed('intercompany only', token, ENDPOINTS[1]);
    assert('  and is answered with the settings and lists it reads',
      get.statusCode === 200 && !!get.body && !!get.body.settings && !!get.body.lists,
      JSON.stringify(get.body).slice(0, 200));
    await refused('intercompany only', token, ENDPOINTS[0]);
    await refused('intercompany only', token, ENDPOINTS[2]);
    await refused('intercompany only', token, ENDPOINTS[3]);
    await refused('intercompany only', token, ENDPOINTS[4]);
  }

  // ── Allowed ───────────────────────────────────────────────────────────────
  console.log('\n[everyone Dust Control lets in still gets through]');
  const allowedAccounts = [
    ['dust level1',                   { division_roles: { dust: 'level1' } }],
    ['dust admin',                    { division_roles: { turf: 'level1', dust: 'admin' } }],
    ['platform admin',                { is_platform_admin: true }],
    ['older account, dust listed',    { divisions: ['turf', 'dust'] }],
    ['older account, company\'s list', { allowed_divisions: ['turf', 'dust'] }],
  ];
  for (const [who, fields] of allowedAccounts) {
    const row = account(fields);
    // divisions.html offers dust to exactly these accounts.
    assert(`${who}: dust is among the divisions the account can open`,
      auth.accessFromRow(row).allowedDivisions.includes('dust'));
    const token = signIn(row);
    for (const ep of ENDPOINTS) await allowed(who, token, ep);
  }

  // ── Not signed in: unchanged ───────────────────────────────────────────────
  console.log('\n[not signed in: still 401, and the preflight still answers]');
  for (const ep of ENDPOINTS) {
    const { res, ran } = await call(ep.file, null, ep.method, ep.body, ep.query);
    assert(`no token: ${ep.name} is 401 and runs nothing`, res.statusCode === 401 && ran.length === 0 && DB.calls.length === 0,
      `${res.statusCode}, ${DB.calls.length} statement(s)`);
  }
  for (const file of ['api/dust-config.js', 'api/dust-rows.js', 'api/dust-audit.js']) {
    const { res } = await call(file, null, 'OPTIONS');
    assert(`OPTIONS ${file.replace('api/', '/api/').replace('.js', '')} is 200 without a token`, res.statusCode === 200);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
