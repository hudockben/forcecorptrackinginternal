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
 *     customer's own UB rate from it), and a reader without dust access gets
 *     the UB rate and each customer's name and UB rate, and nothing else;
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
// `dust`, when set, is a company's dust config for GET /api/dust-config to
// read: { tables: {...} } as the normalized tables hold it, { blobs: {...} }
// as the dust_settings and dust_lists blobs do.
const DB = { users: new Map(), calls: [], dust: null };

function dustRead(q, values) {
  const t = (DB.dust && DB.dust.tables) || {}, b = (DB.dust && DB.dust.blobs) || {};
  if (/^SELECT ub_rate FROM dust_settings WHERE/.test(q)) return t.ub_rate != null ? [{ ub_rate: String(t.ub_rate) }] : [];
  if (/^SELECT \* FROM dust_equipment WHERE/.test(q)) return t.equipment || [];
  if (/^SELECT value FROM dropdown_lists WHERE .*'dust_employees'/.test(q)) return (t.employees || []).map(value => ({ value }));
  if (/^SELECT \* FROM dust_companies WHERE/.test(q)) return t.companies || [];
  if (/^SELECT \* FROM dust_company_locations WHERE/.test(q)) return t.locations || [];
  if (/^SELECT \* FROM dust_company_personnel WHERE/.test(q)) return t.personnel || [];
  if (/^SELECT value FROM app_data WHERE key = \?$/.test(q)) {
    const v = values[0] === COMPANY + ':dust_settings' ? b.settings : values[0] === COMPANY + ':dust_lists' ? b.lists : null;
    return v ? [{ value: JSON.parse(JSON.stringify(v)) }] : [];
  }
  return null;
}

function sql(strings, ...values) {
  const q = (Array.isArray(strings) ? strings.join('?') : String(strings)).replace(/\s+/g, ' ').trim();
  DB.calls.push({ q, values });
  if (USER_READ.test(q)) {
    const row = DB.users.get(values[0]);
    return Promise.resolve(row ? [{ ...row }] : []);
  }
  if (DB.dust) {
    const rows = dustRead(q, values);
    if (rows) return Promise.resolve(rows);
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

  await narrowRead();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

// ── What a reader without dust access is given ──────────────────────────────
// intercompany.html reads the UB rate and each customer's own UB rate, and
// nothing else (loadRates). Anyone else who may read the config is a dust
// user, who gets all of it.
function icRates(dc) {   // what intercompany.html makes of an answer
  const out = { ub: parseFloat(dc && dc.settings && dc.settings.ub_rate), customers: {} };
  const cos = dc && dc.lists && dc.lists.companies;
  if (Array.isArray(cos)) cos.forEach(co => {
    if (co && co.name && co.ub_rate != null && co.ub_rate !== '') {
      const r = parseFloat(co.ub_rate);
      if (!isNaN(r)) out.customers[String(co.name).trim().toLowerCase()] = r;
    }
  });
  return out;
}
const PRIVATE = ['employees', 'employee_rates', 'equipment', 'cost_codes', 'materials', 'states', 'mu'];

async function narrowRead() {
  const ic   = signIn(account({ division_roles: { intercompany: 'level3' } }));
  const dust = signIn(account({ division_roles: { dust: 'level1' } }));
  const lists = {
    employees: ['A. Ruiz'], employee_rates: { 'A. Ruiz': 38 }, cost_codes: [{ code: '310', sub_codes: [] }],
    equipment: [{ id: 'eq1', name: 'Water truck 12', vehicle_rate: 95 }], materials: ['Water'], states: ['NV'], mu: ['gal'],
    companies: [
      { id: 'co1', name: 'Kiewit', tier: 'A', v1_rate: 120, v2_rate: 140, ub_rate: 0.05,
        locations: [{ id: 'l1', name: 'Pad 7', state: 'NV' }], men: [{ id: 'p1', name: 'J. Doe' }] },
      null,
      { id: 'co2', name: 'Granite', v1_rate: 110 },
    ],
  };
  const cases = {
    'the normalized tables': {
      tables: {
        ub_rate: 0.0425, employees: ['A. Ruiz'],
        equipment: [{ id: 'eq1', name: 'Water truck 12', unit_number: '12', vehicle_rate: 95 }],
        companies: [
          { id: 'co1', name: 'Kiewit', tier: 'A', v1_rate: '120', v2_rate: '140', ub_rate: '0.05' },
          { id: 'co2', name: 'Granite', tier: '', v1_rate: '110', v2_rate: null, ub_rate: null },
        ],
        locations: [{ id: 'l1', dust_company_id: 'co1', name: 'Pad 7', state: 'NV' }],
        personnel: [{ id: 'p1', dust_company_id: 'co1', name: 'J. Doe' }],
      },
      blobs: { settings: { ub_rate: 0.0425, profit_margin: 22 }, lists },
      ub: 0.0425,
    },
    'the blobs, before the tables are filled': {
      blobs: { settings: { ub_rate: 0.04, profit_margin: 22 }, lists },
      ub: 0.04,
    },
  };
  for (const [from, dustCfg] of Object.entries(cases)) {
    console.log(`\n[GET /api/dust-config without dust access, read from ${from}: the UB rates and nothing else]`);
    DB.dust = dustCfg;
    const saved = [console.error, console.warn, console.log];
    let icRes, dustRes;
    try {
      ({ res: icRes } = await call('api/dust-config.js', ic, 'GET'));
      ({ res: dustRes } = await call('api/dust-config.js', dust, 'GET'));
      // A read from the blobs refills the tables in the background: let it finish quietly.
      console.error = console.warn = console.log = () => {};
      await new Promise(r => setTimeout(r, 100));
    } finally {
      [console.error, console.warn, console.log] = saved;
    }
    const body = icRes.body || {};
    assert('intercompany only: 200, with the settings and lists it reads',
      icRes.statusCode === 200 && !!body.settings && !!body.lists, `${icRes.statusCode} ${JSON.stringify(body).slice(0, 200)}`);
    assert('  the UB rate and nothing else of the settings',
      JSON.stringify(Object.keys(body.settings || {})) === '["ub_rate"]' && parseFloat(body.settings.ub_rate) === dustCfg.ub,
      JSON.stringify(body.settings));
    assert('  each customer\'s name and own UB rate, and nothing else of the lists',
      JSON.stringify(body.lists) === JSON.stringify({ companies: [{ name: 'Kiewit', ub_rate: 0.05 }, { name: 'Granite', ub_rate: null }] }),
      JSON.stringify(body.lists));
    assert(`  none of ${PRIVATE.join(', ')}, nor a customer's other rates, locations or company men`,
      !PRIVATE.some(k => body.lists && k in body.lists)
      && !(body.lists && (body.lists.companies || []).some(c => c && ('v1_rate' in c || 'men' in c || 'locations' in c || 'id' in c))),
      JSON.stringify(body.lists));
    const full = dustRes.body || {};
    // Employee pay rates are level 3 and admin only (api/lib/dust-money.js):
    // not sent to level 1, and the answer says so.
    assert('dust level1: 200 with all of it but the pay rates (equipment, cost codes, company men, profit margin)',
      dustRes.statusCode === 200 && full.lists && !('employee_rates' in full.lists) && full.moneyHidden === true
      && (full.lists.equipment || []).length === 1 && (full.lists.cost_codes || []).length === 1
      && full.lists.companies.some(c => c && c.name === 'Kiewit' && (c.men || []).length === 1 && Number(c.v1_rate) === 120)
      && full.settings.profit_margin === 22,
      JSON.stringify(full).slice(0, 300));
    assert('  and intercompany.html makes the same UB rates of either answer',
      JSON.stringify(icRates(body)) === JSON.stringify(icRates(full))
      && icRates(body).customers.kiewit === 0.05 && icRates(body).ub === dustCfg.ub,
      `${JSON.stringify(icRates(body))} vs ${JSON.stringify(icRates(full))}`);
  }
  DB.dust = null;
}

main().catch(err => { console.error(err); process.exit(1); });
