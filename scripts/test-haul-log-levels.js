#!/usr/bin/env node
'use strict';
/**
 * Truck Tracking's haul log by level (api/lib/haul-log-level.js): the
 * Truck Tracking tab's rows, saved whole with the Manage Lists lists by
 * PUT /api/truck-division. Level 1 views the log and changes none of its
 * rows; level 2 and up change it as before, on any date; Manage Lists stays
 * at every level, its merges and unit renames of the rows included.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-haul-log-levels.js
 *      (the page checks need Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium
 *       and playwright; without them only the server checks run).
 *      ONLY=<words> runs the sections whose names hold them.
 *
 * Server, the real handler over a real Postgres:
 *  S1. level 1: an add, an edit and a delete in one save, beside a new
 *      driver on the list: the rows stay as stored, the list lands,
 *      answered 409 'Partly saved' (saved, haulLog 'view', the three ids);
 *      payroll's row's invoice fields and backup fee from level 1 the same;
 *      a save carrying the rows as stored answered 200; a log with no row
 *      of its own gets none.
 *  S2. level 2, level 3, admin and a platform admin: the same save stored
 *      as sent, 200.
 *  S3. a login with no role map, by its account role: level 1 keeps the
 *      rows, admin stores them.
 *  S4. level 1 Manage Lists: a driver merge and a unit rename rename every
 *      row on the old name (a row the page had not read included), payroll's
 *      row keeps its name; refused: a single row moved to another listed
 *      name, a rename that leaves a row on the old name, a rename with a
 *      notes change.
 *  S5. a page opened before this change (0108f732's body) at level 1: the
 *      answer's detail is what its banner shows, and it says Not saved.
 *  S6. Intercompany billing: a level 1 login adds no trucking entry for a
 *      haul the log does not hold; one for a haul it holds, and a level 2
 *      login's, are stored.
 * Page, this checkout's trucking.html over the same handlers:
 *  P1. level 1: no "+ Add Row", no CSV upload, the line "Your level views
 *      the haul log."; no box, picker or delete on any row, payroll's
 *      included; the invoice panel read-only; Manage Lists still offered.
 *  P2. level 2: "+ Add Row" and the row boxes offered; an added row and an
 *      edit are stored.
 *  P3. level 1 Manage Lists merge of two drivers: the list and every row
 *      renamed, stored; Undo not offered, and the line says why.
 *  P4. a login lowered from level 2 to level 1 while the page is open: its
 *      next edit is not stored, the page says so, shows the stored row and
 *      stops offering the boxes.
 *  P5. the 0108f732 build of trucking.html at level 1: an edit and an add
 *      are not stored; its banner says Not saved; the page keeps working
 *      (a customer added in Manage Lists lands).
 *
 * Company HLOGTEST; invented names; every row it stores is deleted at the end.
 */

const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'haul-log-levels-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
delete process.env.ANTHROPIC_API_KEY;

const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = c => {
  const run = (text, values) => c.query(text, values).then(r => r.rows);
  const f = (strings, ...values) => {
    let text = '', vals = values;
    if (typeof strings === 'string') { text = strings; vals = values[0] || []; }
    else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    let p = null; const go = () => (p = p || run(text, vals));
    return { text, values: vals, then(a, b) { return go().then(a, b); }, catch(b) { return go().catch(b); }, finally(x) { return go().finally(x); } };
  };
  f.transaction = async (arr) => {
    const list = typeof arr === 'function' ? arr(f) : arr;
    const cl = await c.connect();
    try { await cl.query('BEGIN'); const out = []; for (const x of list) out.push((await cl.query(x.text, x.values)).rows); await cl.query('COMMIT'); return out; }
    catch (e) { await cl.query('ROLLBACK').catch(() => {}); throw e; } finally { cl.release(); }
  };
  f.query = (text, values) => run(text, values);
  return f;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const TRUCK = require(path.join(ROOT, 'api/truck-division.js'));
const DATA = require(path.join(ROOT, 'api/data/[key].js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const J = v => JSON.stringify(v);
const canon = v => Array.isArray(v) ? v.map(canon)
  : (v && typeof v === 'object') ? Object.keys(v).sort().reduce((o, k) => (o[k] = canon(v[k]), o), {}) : v;
const same = (a, b) => J(canon(a)) === J(canon(b));
async function until(fn, ms = 10000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}
const ONLY = (process.env.ONLY || '').toLowerCase();
const wanted = name => !ONLY || ONLY.split(/\s+/).some(w => name.toLowerCase().includes(w));

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'HLOGTEST';
const PEOPLE = {
  t1:   { roles: { trucking: 'level1' } },
  t2:   { roles: { trucking: 'level2' } },
  t3:   { roles: { trucking: 'level3' } },
  ta:   { roles: { trucking: 'admin' } },
  plat: { roles: {}, plat: true, role: 'admin' },
  // No role map: read by the account role (users.role), trucking from the
  // account's division list.
  old1: { roles: null, divisions: ['trucking'], role: 'level1' },
  oldA: { roles: null, divisions: ['trucking'], role: 'admin' },
  // No Trucking access: Dust Control, Intercompany, and a Trucking setting
  // of sales or no access beside one.
  d1:   { roles: { dust: 'level1' } },
  d3:   { roles: { dust: 'level3' } },
  i1:   { roles: { intercompany: 'level1' } },
  tsd:  { roles: { trucking: 'sales', dust: 'level1' } },
  tni:  { roles: { trucking: 'no_access', intercompany: 'level2' } },
  ts:   { roles: { trucking: 'sales' } },
};
const IDS = {}, TOKENS = {};
const LISTS = () => ({
  drivers: ['Ada Quarrel', 'Bo Tinker', 'Cy Lumen'],
  customers: ['Fern Hollow Co', 'Gale Ridge Co'],
  units: [{ name: 'Unit 41', number: '41', type: 'triaxle' }, { name: 'Unit 42', number: '42', type: 'triaxle' }],
  locations: [], materials: [], rates: { 'Fern Hollow Co': '110' },
  removed: { drivers: [], customers: [], units: [], materials: [] },
});
const row = (id, extra = {}) => Object.assign({ id, task_number: 'TR-' + id.replace(/\D/g, '').padStart(4, '0'),
  actual_date: '2026-11-0' + (1 + (id.length % 8)), driver: 'Ada Quarrel', unit: 'Unit 41', actual_start: '07:00',
  actual_end: '15:00', total_hours: '8', haul_fee: '110', customer: 'Fern Hollow Co', description: 'Stone haul',
  division: 'Paving', notes: '', qb_invoice: '', invoiced_date: '', invoice_sent_date: '', invoice_status: 'Unpaid', date_paid: '' }, extra);
// Payroll's row (api/lib/truck-injected.js mints "tst-<entry>-..."), on an
// approved trucking day (setUp), or a read sweeps it.
let PAY = 'tst-0-row';
const PAYROLL_ROW = () => row(PAY, { task_number: 'TR-0901', driver: 'Bo Tinker', haul_fee: '95' });
const LOG = () => [row('r1'), row('r2', { driver: 'Bo Tinker', unit: 'Unit 42' }), row('r3', { customer: 'Gale Ridge Co' }), PAYROLL_ROW()];

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM timesheet_entries WHERE company_code = $1', [CO]).catch(() => {});
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'truck_division_entries', 'truck_division_units',
                   'dropdown_lists', 'intercompany_billing_entries']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 hour')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Haul Log Levels Co', '{trucking,intercompany,dust,scheduler}')", [CO]);
  for (const [name, p] of Object.entries(PEOPLE)) {
    const username = 'hlog_' + name;
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, divisions, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5, $6) RETURNING id`,
      [username, CO, p.role || 'level1', p.roles ? J(p.roles) : null, p.divisions || null, !!p.plat]))[0].id;
    IDS[name] = id;
    TOKENS[name] = jwt.sign({ userId: id, username, companyCode: CO, role: p.role || 'level1' }, process.env.JWT_SECRET);
  }
  const ts = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division)
                      VALUES ($1, $2, 'hlog_t2', 'daily', '2026-11-03', 'approved', 'trucking') RETURNING id`, [CO, IDS.t2]);
  PAY = 'tst-' + ts[0].id + '-row';
}
async function seed(log = LOG(), lists = LISTS(), board = {}) {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const t of ['truck_division_entries', 'truck_division_units', 'dropdown_lists', 'intercompany_billing_entries', 'record_tombstones']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  if (log) await putKey('fct_truck_division', log);
  await putKey('fct_truck_division_lists', lists);
  await putKey('fct_trucking_schedule', { version: 1, hidden: [], deleted: {}, assignments: board });
  await putKey('fct_trucking_labor_schedule', { version: 1, hidden: [], deleted: {}, assignments: {} });
}
// The Intercompany billing list, and a trucking entry as trucking.html
// builds it from a log row (_reconcileTruckingBilling), billed to the
// row's own customer.
const IC_KEY = 'fct_intercompany_billing_entries';
const IC_COMPANIES = [{ id: 'c-fern', name: 'Fern Hollow Co', divisions: ['trucking'] }, { id: 'c-gale', name: 'Gale Ridge Co', divisions: ['trucking'] }];
const icOf = (r, extra = {}) => Object.assign({ id: 'ic-' + r.id, source: 'trucking', source_id: r.id,
  company_id: r.customer === 'Gale Ridge Co' ? 'c-gale' : 'c-fern', company_name: r.customer,
  task_number: r.task_number, actual_date: r.actual_date, driver: r.driver, unit: r.unit,
  actual_start: r.actual_start, actual_end: r.actual_end, total_hours: r.total_hours, haul_fee: r.haul_fee,
  total: (parseFloat(r.total_hours) || 0) * (parseFloat(r.haul_fee) || 0), customer: r.customer, description: r.description,
  division: r.division, notes: r.notes, sent_at: '2026-11-05T12:00:00.000Z', sent_by: 'hlog_t2',
  qb_invoice: r.qb_invoice || '', invoiced_date: r.invoiced_date || '', invoice_sent_date: r.invoice_sent_date || '',
  invoice_status: r.invoice_status || 'Unpaid', date_paid: r.date_paid || '' }, extra);
// Without the server's write stamps.
const unstamp = v => (Array.isArray(v) ? v : []).map(e => Object.fromEntries(Object.entries(e || {}).filter(([k]) => !k.startsWith('_'))));
const bySrc = (list, sid) => (Array.isArray(list) ? list : []).find(e => e && e.source === 'trucking' && e.source_id === sid);
const setRoles = (name, roles) => q('UPDATE users SET division_roles = $1 WHERE id = $2', [J(roles), IDS[name]]);

// A handler run in-process, answered as Vercel would.
function call(handler, method, query, body, who) {
  return new Promise(resolve => {
    const req = { method, query: query || {}, body: body === undefined ? {} : body,
      headers: { authorization: 'Bearer ' + TOKENS[who] }, url: '/' };
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      send(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end(o) { resolve({ status: this.statusCode, body: o }); return this; },
    };
    const warn = console.warn;
    console.warn = () => {};
    Promise.resolve(handler(req, res)).catch(e => resolve({ status: 'threw', body: e.message }))
      .finally(() => { console.warn = warn; });
  });
}
const put = (who, entries, lists) => call(TRUCK, 'PUT', {}, { entries, lists }, who);
const show = r => J(r).slice(0, 600);
const ids = rows => (rows || []).map(e => e.id);
// A row of a stored log by id, {} when it is not there.
const byId = (rows, id) => (Array.isArray(rows) ? rows : []).find(e => e && e.id === id) || {};

// ── S1. Level 1: the rows stay as stored, the lists land ───────────────────
async function sectionLevel1() {
  console.log('\n[S1. level 1 views the haul log: rows kept as stored, the lists stored]');
  await seed();
  const before = await getKey('fct_truck_division');
  const sent = LOG().filter(e => e.id !== 'r3');                       // a delete
  sent.find(e => e.id === 'r1').haul_fee = '999';                      // an edit
  sent.unshift(row('r9', { driver: 'Cy Lumen' }));                     // an add
  const lists = LISTS(); lists.drivers.push('Dee Marlow');             // a new driver on the list
  const r = await put('t1', sent, lists);
  ok('answered 409 Partly saved: saved, haulLog view, the three rows named',
    r.status === 409 && r.body.saved === true && r.body.haulLog === 'view' && r.body.error === 'Partly saved'
      && same([...r.body.notSaved].sort(), ['r1', 'r3', 'r9']), show(r));
  ok('  its detail says Not saved in plain words', /^Not saved: your level views the haul log/.test(r.body.detail || ''), show(r));
  ok('  the rows are as stored (no add, no edit, no delete)', same(await getKey('fct_truck_division'), before), J(ids(await getKey('fct_truck_division'))));
  const l = await getKey('fct_truck_division_lists');
  ok('  the list it carried is stored (the new driver)', l && (l.drivers || []).includes('Dee Marlow'), J(l && l.drivers));

  // Payroll's row: its invoice fields and backup fee, from level 1.
  const sent2 = LOG();
  Object.assign(sent2.find(e => e.id === PAY), { invoice_status: 'Paid', qb_invoice: 'INV-77', haul_fee_override: 130 });
  const r2 = await put('t1', sent2, LISTS());
  ok('payroll\'s row: invoice fields and backup fee from level 1 kept as stored (409, named)',
    r2.status === 409 && same(r2.body.notSaved, [PAY]), show(r2));
  const p = byId(await getKey('fct_truck_division'), PAY);
  ok('  stored as it was', p && p.invoice_status === 'Unpaid' && !p.qb_invoice && p.haul_fee_override === undefined, J(p));

  // The rows as stored, with a list change: a plain save.
  const lists3 = LISTS(); lists3.customers.push('Hazel Point Co');
  const r3 = await put('t1', LOG(), lists3);
  ok('the rows as stored and a list change: 200, the list stored', r3.status === 200 && r3.body.ok === true
    && ((await getKey('fct_truck_division_lists')).customers || []).includes('Hazel Point Co'), show(r3));
  ok('  the rows untouched', same(await getKey('fct_truck_division'), before));

  // A log with nothing stored: level 1 makes none.
  await seed(null);
  const r4 = await put('t1', [row('r1')], LISTS());
  ok('no stored log: a level 1 add is answered 409 and no log is made', r4.status === 409
    && same(r4.body.notSaved, ['r1']) && (await getKey('fct_truck_division')) === undefined, show(r4));
}

// ── S2. Level 2 and up: as before ──────────────────────────────────────────
async function sectionHigher() {
  console.log('\n[S2. level 2, level 3, admin and a platform admin change the rows as before]');
  for (const who of ['t2', 't3', 'ta', 'plat']) {
    await seed();
    const sent = LOG().filter(e => e.id !== 'r3');
    sent.find(e => e.id === 'r1').haul_fee = '999';
    sent.find(e => e.id === 'r1').actual_date = '2025-01-02';     // any date: the log has no office-day line
    sent.unshift(row('r9', { driver: 'Cy Lumen' }));
    const r = await put(who, sent, LISTS());
    const got = await getKey('fct_truck_division');
    ok(`${who}: 200, the add, the edit (an old date too) and the delete stored`, r.status === 200 && r.body.ok === true
      && same(ids(got).filter(id => !id.startsWith('tst-')).sort(), ['r1', 'r2', 'r9'])
      && byId(got, 'r1').haul_fee === '999' && byId(got, 'r1').actual_date === '2025-01-02', show(r) + ' ' + J(ids(got)));
  }
}

// ── S3. No role map: by the account role ───────────────────────────────────
async function sectionNoRoleMap() {
  console.log('\n[S3. a login with no role map is read by its account role]');
  await seed();
  const before = await getKey('fct_truck_division');
  const sent = LOG(); sent.find(e => e.id === 'r2').notes = 'changed by an account level 1';
  const r = await put('old1', sent, LISTS());
  ok('account role level 1: 409, the row kept', r.status === 409 && r.body.haulLog === 'view'
    && same(await getKey('fct_truck_division'), before), show(r));
  const r2 = await put('oldA', sent, LISTS());
  ok('account role admin: 200, the row stored', r2.status === 200
    && byId(await getKey('fct_truck_division'), 'r2').notes === 'changed by an account level 1', show(r2));
}

// ── S4. Level 1 Manage Lists renames ───────────────────────────────────────
async function sectionRenames() {
  console.log('\n[S4. level 1 Manage Lists: a merge and a unit rename rename the rows; nothing else does]');
  // A row on the old name the page never read (added by a colleague since).
  const stored = LOG().concat([row('r7', { driver: 'Ada Quarrel', notes: 'added since' })]);
  stored.find(e => e.id === PAY).driver = 'Ada Quarrel';
  await seed(stored);
  // Merge "Ada Quarrel" into "Bo Tinker", as mergeIntoName sends it.
  const lists = LISTS();
  lists.drivers = lists.drivers.filter(d => d !== 'Ada Quarrel');
  lists.removed.drivers = ['Ada Quarrel'];
  lists.renamed = { drivers: { 'Ada Quarrel': 'Bo Tinker' } };
  const sent = LOG().map(e => (e.driver === 'Ada Quarrel' && !e.id.startsWith('tst-') ? Object.assign(e, { driver: 'Bo Tinker' }) : e));
  const r = await put('t1', sent, lists);
  const got = await getKey('fct_truck_division');
  ok('the merge renames every row on the old name, the one the page had not read included',
    ['r1', 'r3', 'r7'].every(id => byId(got, id).driver === 'Bo Tinker'), J(got.map(e => [e.id, e.driver])));
  ok('  nothing else on them changed', byId(got, 'r7').notes === 'added since' && byId(got, 'r1').haul_fee === '110');
  ok('  payroll\'s row keeps its name', byId(got, PAY).driver === 'Ada Quarrel');
  ok('  the lists stored', !((await getKey('fct_truck_division_lists')).drivers || []).includes('Ada Quarrel'));
  ok('  answered OK, the merge taken (a page opened before renames the boards and sign-ins only on OK), naming the row the page lacked',
    r.status === 200 && r.body.ok === true && r.body.haulLog === 'view' && same(r.body.notSaved, ['r7']), show(r));

  // The same from a fresh copy: 200.
  await seed();
  const fresh = LOG().map(e => (e.driver === 'Ada Quarrel' && !e.id.startsWith('tst-') ? Object.assign(e, { driver: 'Bo Tinker' }) : e));
  const r1 = await put('t1', fresh, lists);
  ok('from a copy that holds every row: 200', r1.status === 200 && r1.body.ok === true
    && (await getKey('fct_truck_division')).filter(e => !e.id.startsWith('tst-')).every(e => e.driver === 'Bo Tinker'), show(r1));

  // A unit rename (renameUnit): the unit renamed on the list and recorded.
  await seed();
  const ul = LISTS();
  ul.units = [{ name: 'Unit 41A', number: '41', type: 'triaxle' }, { name: 'Unit 42', number: '42', type: 'triaxle' }];
  ul.renamed = { units: { 'Unit 41': 'Unit 41A' } };
  const us = LOG().map(e => (e.unit === 'Unit 41' && !e.id.startsWith('tst-') ? Object.assign(e, { unit: 'Unit 41A' }) : e));
  const ru = await put('t1', us, ul);
  const gu = await getKey('fct_truck_division');
  ok('a unit rename: 200, every row on the old unit renamed', ru.status === 200
    && gu.filter(e => !e.id.startsWith('tst-') && e.id !== 'r2').every(e => e.unit === 'Unit 41A') && byId(gu, 'r2').unit === 'Unit 42', show(ru));

  // Refused: one row moved to another listed name, the old one still listed.
  await seed();
  let before = await getKey('fct_truck_division');
  const one = LOG(); one.find(e => e.id === 'r1').driver = 'Cy Lumen';
  const ra = await put('t1', one, LISTS());
  ok('refused: one row\'s driver changed to another listed name (409, kept)', ra.status === 409
    && same(ra.body.notSaved, ['r1']) && same(await getKey('fct_truck_division'), before), show(ra));
  // Refused: the merge's lists, but the copy leaves a row on the old name.
  const half = LOG(); half.find(e => e.id === 'r1').driver = 'Bo Tinker';    // r3 left on Ada Quarrel
  const rb = await put('t1', half, lists);
  const gb = await getKey('fct_truck_division');
  ok('refused: a rename that leaves a row on the old name (409, every row kept)', rb.status === 409
    && same(rb.body.notSaved, ['r1']) && byId(gb, 'r1').driver === 'Ada Quarrel' && byId(gb, 'r3').driver === 'Ada Quarrel', show(rb));
  // Refused: a rename with a notes change on the same row.
  await seed();
  before = await getKey('fct_truck_division');
  const mixed = LOG().map(e => (e.driver === 'Ada Quarrel' && !e.id.startsWith('tst-') ? Object.assign(e, { driver: 'Bo Tinker' }) : e));
  mixed.find(e => e.id === 'r1').notes = 'and a note';
  const rc = await put('t1', mixed, lists);
  const gc = await getKey('fct_truck_division');
  ok('a rename with a notes change: the rename taken, the note not (OK, haulLog view, naming that row)', rc.status === 200
    && rc.body.haulLog === 'view' && same(rc.body.notSaved, ['r1']) && byId(gc, 'r1').driver === 'Bo Tinker' && byId(gc, 'r1').notes === '', show(rc));
  // Refused: a rename the lists do not record.
  await seed();
  before = await getKey('fct_truck_division');
  const unrec = LISTS(); unrec.drivers = unrec.drivers.filter(d => d !== 'Ada Quarrel');
  const rd = await put('t1', fresh, unrec);
  ok('refused: a rename the lists do not record as renamed or removed (409, kept)', rd.status === 409
    && same(await getKey('fct_truck_division'), before), show(rd));
  // Refused: a rename to a name the lists do not hold (recorded removed and
  // renamed, the new name not listed).
  await seed();
  before = await getKey('fct_truck_division');
  const unl = LISTS();
  unl.drivers = unl.drivers.filter(d => d !== 'Ada Quarrel');
  unl.removed.drivers = ['Ada Quarrel'];
  unl.renamed = { drivers: { 'Ada Quarrel': 'Dee Marlow' } };
  const toUnl = LOG().map(e => (e.driver === 'Ada Quarrel' && !e.id.startsWith('tst-') ? Object.assign(e, { driver: 'Dee Marlow' }) : e));
  const re = await put('t1', toUnl, unl);
  ok('refused: a rename to a name the lists do not hold (409, kept)', re.status === 409
    && same(await getKey('fct_truck_division'), before), show(re));
  // Refused: a rename while the old name is still on the lists.
  const still = LISTS();
  still.renamed = { drivers: { 'Ada Quarrel': 'Bo Tinker' } };
  const rf = await put('t1', fresh, still);
  ok('refused: a rename while the old name is still on the lists (409, kept)', rf.status === 409
    && same(await getKey('fct_truck_division'), before), show(rf));
  // The merge from a copy that differs from the stored log only by the page's
  // own load-time tidy (a level 2 time edit stores the hours as a number):
  // taken, a plain OK.
  const tidyLog = LOG();
  byId(tidyLog, 'r1').total_hours = 9.5;
  byId(tidyLog, 'r3').actual_date = '11/03/2026';
  await seed(tidyLog);
  const tidySent = LOG().map(e => (e.driver === 'Ada Quarrel' && !e.id.startsWith('tst-') ? Object.assign(e, { driver: 'Bo Tinker' }) : e));
  byId(tidySent, 'r1').total_hours = '9.5';
  byId(tidySent, 'r3').actual_date = '2026-11-03';
  const rt = await put('t1', tidySent, lists);
  const gt = await getKey('fct_truck_division');
  ok('a merge from a copy that differs only by the page\'s own tidy: OK, no row named, renamed, the rest as stored',
    rt.status === 200 && rt.body.ok === true && !rt.body.notSaved && byId(gt, 'r1').driver === 'Bo Tinker'
      && byId(gt, 'r1').total_hours === 9.5 && byId(gt, 'r3').actual_date === '11/03/2026', show(rt) + ' ' + J(gt.map(e => [e.id, e.driver, e.total_hours, e.actual_date])));
}

// ── S5. A page opened before this change ───────────────────────────────────
async function sectionOldBody() {
  console.log('\n[S5. a save from a page opened before this change, at level 1]');
  await seed();
  const before = await getKey('fct_truck_division');
  // 0108f732's tdDivPut body: { entries: divEntries, lists: divTruckLists }.
  const sent = LOG(); sent.find(e => e.id === 'r2').total_hours = 9.5; sent.find(e => e.id === 'r2').actual_end = '16:30';
  const r = await put('t1', sent, LISTS());
  ok('answered 409 with saved: true, never a plain 200 ("Saved")', r.status === 409 && r.body.saved === true, show(r));
  ok('  the detail its banner shows: Not saved, the rest saved, reload to see the rows',
    /^Not saved: your level views the haul log, so changes to its rows are not stored\. Everything else was saved\. Reload this page to see the rows as saved\. Until then:$/.test(r.body.detail || ''), show(r));
  ok('  the row as stored', same(await getKey('fct_truck_division'), before));
  const again = await put('t1', sent, LISTS());
  ok('  the same save again: the same answer (no other step, no loop)', again.status === 409 && same(again.body.notSaved, ['r2']), show(again));

  // Its load-time tidy (_migrateExistingEntries) of rows stored untidy: a
  // number for the hours (a level 2 time edit stores one), MM/DD/YYYY, a fee
  // with $, a 12-hour time. No change: a plain OK, the rows as stored.
  const untidy = LOG();
  Object.assign(byId(untidy, 'r1'), { total_hours: 9.5, actual_end: '4:30 PM' });
  Object.assign(byId(untidy, 'r2'), { actual_date: '11/03/2026', haul_fee: '$110.00' });
  await seed(untidy);
  const stored = await getKey('fct_truck_division');
  const tidied = LOG();
  Object.assign(byId(tidied, 'r1'), { total_hours: '9.5', actual_end: '16:30' });
  Object.assign(byId(tidied, 'r2'), { actual_date: '2026-11-03', haul_fee: '110.00' });
  const rt = await put('t1', tidied, LISTS());
  ok('its load-time tidy of untidy stored rows: a plain OK (no Not saved on load), the rows as stored',
    rt.status === 200 && rt.body.ok === true && !rt.body.haulLog && same(await getKey('fct_truck_division'), stored), show(rt));
  byId(tidied, 'r3').notes = 'typed';
  const re = await put('t1', tidied, LISTS());
  ok('  the tidy beside a real edit: 409 naming only the edited row', re.status === 409 && same(re.body.notSaved, ['r3'])
    && same(await getKey('fct_truck_division'), stored), show(re));
}

// ── S6. Intercompany billing ───────────────────────────────────────────────
async function sectionIc() {
  console.log('\n[S6. Intercompany billing: below level 2 the trucking entries stand as the haul log has them]');
  const log = LOG().concat([row('r4', { customer: 'Gale Ridge Co', haul_fee: '' }), row('r5', { notes: 'billed late' })]);
  const IC = () => [icOf(byId(log, 'r1')), icOf(byId(log, 'r2'), { invoice_sent_date: '2026-11-20', payment_received_date: '2026-11-25' }),
    icOf(byId(log, 'r3'))];
  const putIc = (who, value) => call(DATA, 'PUT', { key: IC_KEY }, { value }, who);

  // No row added by any login below level 2: Truck Tracking level 1, and
  // the logins without Trucking (Dust Control, Intercompany, Trucking sales
  // or no access beside them), whose entries a level 2 page would rebuild
  // into the log as well.
  for (const who of ['t1', 'd1', 'd3', 'i1', 'tsd', 'tni']) {
    await seed(log);
    await putKey(IC_KEY, IC());
    const x = row('x-' + who, { driver: 'Cy Lumen', haul_fee: '640', notes: 'never hauled' });
    const r = await putIc(who, IC().concat([icOf(x)]));
    const got = await getKey(IC_KEY);
    const answer = who === 't1'
      ? r.status === 409 && r.body.saved === true && r.body.haulLog === 'view' && r.body.leftOut === 1 && /^Not billed in Intercompany/.test(r.body.detail || '')
      : r.status === 200;
    ok(`${who}: an entry for a haul the log does not hold is left out, the rest as stored (${who === 't1' ? '409 Partly saved' : '200'})`,
      answer && !bySrc(got, x.id) && same(unstamp(got), IC()), show(r) + ' ' + J(unstamp(got).map(e => e.source_id)));
  }

  // Level 1: a held haul's entry changed, one left out while its row still
  // bills, one Intercompany removed, an unpriced row billed, and the log's
  // own row sent for the first time.
  await seed(log);
  await putKey(IC_KEY, IC());
  await putKey('fct_intercompany_removed_entries', [{ source: 'trucking', source_id: 'r3', removed_at: '2026-11-21T00:00:00.000Z' }]);
  const sent = [
    icOf(byId(log, 'r1'), { haul_fee: '999', total: 7992, invoice_sent_date: '2026-11-22' }),
    icOf(Object.assign({}, byId(log, 'r4'), { haul_fee: '125' })),
    icOf(byId(log, 'r5')),
  ];
  const r = await putIc('t1', sent);
  const got = await getKey(IC_KEY);
  ok('level 1: a held haul\'s changed fee kept as listed ($880), Intercompany\'s own date as sent',
    bySrc(got, 'r1') && bySrc(got, 'r1').haul_fee === '110' && bySrc(got, 'r1').total === 880 && bySrc(got, 'r1').invoice_sent_date === '2026-11-22', J(bySrc(got, 'r1')));
  ok('  an entry left out while its row still bills is put back, its Intercompany dates with it',
    bySrc(got, 'r2') && bySrc(got, 'r2').id === 'ic-r2' && bySrc(got, 'r2').payment_received_date === '2026-11-25', J(bySrc(got, 'r2')));
  ok('  one Intercompany removed stays removed', !bySrc(got, 'r3'), J(bySrc(got, 'r3')));
  ok('  a new entry the log\'s row does not build (an unpriced row billed at 125) is left out', !bySrc(got, 'r4'), J(bySrc(got, 'r4')));
  ok('  a new entry that is the log\'s row as stored is taken', !!bySrc(got, 'r5'), J(unstamp(got).map(e => e.source_id)));
  ok('  answered 409 Partly saved, one left out, the rest stored', r.status === 409 && r.body.saved === true && r.body.leftOut === 1, show(r));

  // The same changes from a Dust Control login: kept the same way, 200.
  await seed(log);
  await putKey(IC_KEY, IC());
  const rd = await putIc('d1', [icOf(byId(log, 'r1'), { haul_fee: '999', total: 7992 }), IC()[2]]);
  ok('a Dust Control login: a changed fee kept and an entry left out put back (200, the list as stored)',
    rd.status === 200 && same(unstamp(await getKey(IC_KEY)), IC()), show(rd) + ' ' + J(unstamp(await getKey(IC_KEY)).map(e => [e.source_id, e.haul_fee])));

  // Level 2: as sent.
  await seed(log);
  await putKey(IC_KEY, IC());
  const r2 = await putIc('t2', sent);
  const g2 = await getKey(IC_KEY);
  ok('level 2: as sent', r2.status === 200 && bySrc(g2, 'r1').haul_fee === '999' && !bySrc(g2, 'r2') && !!bySrc(g2, 'r4'), show(r2));

  // Level 1: an entry rebuilt from the row as stored now (a level 2 repriced
  // the row since; billed under another company) is taken.
  const log2 = log.map(e => (e.id === 'r1' ? Object.assign({}, e, { haul_fee: '120', notes: 'repriced' }) : e));
  await seed(log2);
  await putKey(IC_KEY, IC());
  const r3 = await putIc('t1', [icOf(byId(log2, 'r1'), { company_id: 'c-ees', company_name: 'EES', customer: 'EES', customer_real: 'Fern Hollow Co' })].concat(IC().slice(1)));
  const g3 = await getKey(IC_KEY);
  ok('level 1: an entry that is the stored row as it reads now is taken', r3.status === 200 && bySrc(g3, 'r1').haul_fee === '120'
    && bySrc(g3, 'r1').total === 960 && bySrc(g3, 'r1').company_name === 'EES', show(r3) + ' ' + J(bySrc(g3, 'r1')));

  // Level 1: an entry whose row bills nothing now is removed (the page voids it).
  const log3 = log.map(e => (e.id === 'r2' ? Object.assign({}, e, { haul_fee: '' }) : e));
  await seed(log3);
  await putKey(IC_KEY, IC());
  const r4 = await putIc('t1', [IC()[0], IC()[2]]);
  ok('level 1: an entry whose row bills nothing is removed', r4.status === 200 && !bySrc(await getKey(IC_KEY), 'r2'), show(r4));

  // No log written yet: the tables' copy is the log the page is served.
  await seed(null);
  await putKey(IC_KEY, [icOf(byId(log, 'r2'))]);
  const t = byId(log, 'r1');
  await q(`INSERT INTO truck_division_entries (id, company_code, task_number, actual_date, driver, unit, actual_start, actual_end,
             total_hours, haul_fee, customer, description, division, notes, invoice_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'Unpaid')`,
    [t.id, CO, t.task_number, t.actual_date, t.driver, t.unit, t.actual_start, t.actual_end, t.total_hours, t.haul_fee, t.customer, t.description, t.division, t.notes]);
  const r5 = await putIc('t1', [icOf(t), icOf(byId(log, 'r2'))]);
  ok('no log written: an entry for a haul the tables hold, as its row builds it, is taken', r5.status === 200 && !!bySrc(await getKey(IC_KEY), 'r1'), show(r5));
  const r6 = await putIc('t1', [icOf(t), icOf(byId(log, 'r2')), icOf(row('r8'))]);
  ok('  and one for a haul they do not hold is left out (409)', r6.status === 409 && !bySrc(await getKey(IC_KEY), 'r8'), show(r6));
}

// ── S7. ?force=1 with no lists ─────────────────────────────────────────────
async function sectionForce() {
  console.log('\n[S7. ?force=1 with no lists: only a level 3 or admin login empties the lists]');
  for (const [who, takes] of [['t1', false], ['t2', false], ['t3', true], ['ta', true]]) {
    await seed();
    const r = await call(TRUCK, 'PUT', { force: '1' }, { entries: LOG() }, who);
    const l = await getKey('fct_truck_division_lists');
    ok(`${who}: ${takes ? '200, the lists emptied (as before)' : '409, the lists kept'}`, takes
      ? r.status === 200 && same(l.drivers, [])
      : r.status === 409 && same(l.drivers, LISTS().drivers) && l.rates && l.rates['Fern Hollow Co'] === '110', show(r) + ' ' + J(l && l.drivers));
  }
}

// ── The pages ───────────────────────────────────────────────────────────────
let chromium = null;
try { ({ chromium } = require('playwright')); } catch { chromium = null; }
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
const OLD_REV = '0108f732ad3ca6e6a7d2f4c6ae1214818bf565d2';
let OLD_TRUCKING = null;
try { OLD_TRUCKING = execFileSync('git', ['show', OLD_REV + ':trucking.html'], { cwd: ROOT, maxBuffer: 64 << 20 }).toString('utf8'); }
catch { OLD_TRUCKING = null; }
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const readBody = req => new Promise(resolve => {
  let s = ''; req.on('data', d => { s += d; }); req.on('end', () => resolve(s)); req.on('error', () => resolve(s));
});
const HANDLERS = {
  '/api/truck-division': TRUCK,
  '/api/scheduler/board': require(path.join(ROOT, 'api/scheduler/board.js')),
  '/api/scheduler/trucking': require(path.join(ROOT, 'api/scheduler/trucking.js')),
};
// The driver sign-ins (api/driver/logins.js), as a map a case sets and reads.
let LOGINS = {};
const STUBS = {
  '/api/timesheet-jobs': () => ({ jobs: [{ id: 'Test Job 100', label: 'Test Job 100' }] }),
  '/api/trucking-driver-reports': () => ({ reports: [] }),
  '/api/driver/logins': (method, body) => {
    if (method === 'PUT' && body && body.map) LOGINS = body.map;
    return { map: LOGINS, users: [{ username: 'hlog_drv', name: 'Driver' }] };
  },
};
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/api/')) {
    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    }
    const query = Object.fromEntries(u.searchParams);
    if (STUBS[p]) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(J(STUBS[p](req.method, body))); }
    let h = HANDLERS[p];
    if (!h && p.startsWith('/api/data/')) { h = DATA; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    if (!h) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(J({ ok: true })); }
    const vreq = { method: req.method, url: req.url, query, body, headers: req.headers };
    res.status = c => { res.statusCode = c; return res; };
    res.json = o => { if (!res.headersSent) res.setHeader('Content-Type', 'application/json'); res.end(J(o)); return res; };
    res.send = o => { res.end(typeof o === 'string' ? o : J(o)); return res; };
    const warn = console.warn;
    console.warn = () => {};
    try { await h(vreq, res); }
    catch (e) {
      console.log('    (handler threw)', p, e.message);
      if (!res.headersSent) { res.statusCode = 500; res.end('{"error":"threw"}'); }
    } finally { console.warn = warn; }
    if (!res.writableEnded) res.end();
    return;
  }
  let rel = decodeURIComponent(p === '/' ? '/index.html' : p);
  if (rel === '/old/trucking.html' && OLD_TRUCKING != null) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(OLD_TRUCKING); }
  if (rel.startsWith('/old/')) rel = rel.slice(4);
  const f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});
let BASE = null;
const base = () => (BASE = BASE || new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port))));

const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;
let browser;
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], userId: IDS[name], username: 'hlog_' + name, role: p.role || 'level1', companyCode: CO, companyName: 'Haul Log Levels Co',
    divisionRoles: p.roles, allowedDivisions: p.roles ? Object.keys(p.roles) : (p.divisions || []), isPlatformAdmin: !!p.plat };
}
async function openTrucking(name, { old = false, boards = false, refused = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  // The page's clock stands in the fixture's month (its hauls are November
  // 2026): Truck Tracking opens on the year the page's clock is in.
  await ctx.clock.install({ time: new Date('2026-11-20T15:00:00Z') });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const tab = { ctx, page, log: [], errors: [] };
  page.on('pageerror', e => tab.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) tab.errors.push('console: ' + m.text()); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_division', 'trucking');
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['trucking', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // No minute-long polls in a test that lasts seconds: a case reads the
    // stored rows itself where it needs them.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { token: TOKENS[name], u: userFor(name) });
  await page.route('**/api/**', async route => {
    const rq = route.request();
    const e = { m: rq.method(), path: decodeURIComponent(new URL(rq.url()).pathname), body: rq.postData() || '' };
    tab.log.push(e);
    // `tab.holdDiv`: a division save answered that much later (a slow line).
    if (tab.holdDiv && e.m === 'PUT' && e.path === '/api/truck-division') await sleep(tab.holdDiv);
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      try { e.answer = await resp.text(); } catch { e.answer = ''; }
      await route.fulfill({ response: resp, body: e.answer });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  await page.goto((await base()) + (old ? '/old/' : '/') + 'trucking.html');
  // `refused`: a login whose read of the division is refused (403).
  if (refused) await page.waitForFunction(() => typeof _divReadStatus !== 'undefined' && _divReadStatus === 403, null, { timeout: 30000 });
  else await page.waitForFunction(() => typeof _divEntriesLoaded !== 'undefined' && _divEntriesLoaded && Array.isArray(divEntries) && divEntries.length > 0, null, { timeout: 30000 });
  if (boards) {
    await page.click('.tab-btn[data-tab="scheduler"]');
    await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 15000 });
    return tab;
  }
  await page.click('.tab-btn[data-tab="truck-tracking"]');
  await page.waitForSelector('#tab-truck-tracking table.tr-tbl');
  return tab;
}
const closeTab = async tab => { try { await tab.ctx.close(); } catch { /* gone */ } };
const puts = tab => tab.log.filter(e => e.m === 'PUT' && e.path === '/api/truck-division');
const icPuts = tab => tab.log.filter(e => e.m === 'PUT' && e.path === '/api/data/' + IC_KEY);
const bannerOf = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
const errorsOf = tab => tab.errors.filter(x => !/favicon|mathis/i.test(x));

/** What the Truck Tracking tab offers, read off the page as drawn. */
async function offers(tab) {
  return tab.page.evaluate(() => {
    const root = document.getElementById('tab-truck-tracking');
    document.querySelectorAll('[id^="inv-row-"]').forEach(r => { r.style.display = 'table-row'; });
    const main = [...root.querySelectorAll('tr[id^="tr-main-"]')];
    const inv = [...root.querySelectorAll('tr[id^="inv-row-"]')];
    const boxes = rows => rows.reduce((n, r) => n + r.querySelectorAll('input, select, textarea, .cb').length, 0);
    return {
      addRow: [...root.querySelectorAll('button')].some(b => /\+ Add Row/.test(b.textContent)),
      csv: [...root.querySelectorAll('button')].some(b => /Upload CSV/.test(b.textContent)),
      line: (root.querySelector('#haul-log-ro') || {}).textContent || '',
      lists: [...root.querySelectorAll('button')].some(b => /Manage Lists/.test(b.textContent)),
      rows: main.length,
      mainBoxes: boxes(main),
      invBoxes: boxes(inv),
      deletes: root.querySelectorAll('.btn-del-row').length,
      feeNoteClick: !!root.querySelector('[id^="fee-ovr-"] [onclick]'),
    };
  });
}

async function pageLevel1() {
  console.log('\n[P1. trucking.html at level 1: the haul log read-only]');
  const log = LOG();
  // A backup fee on payroll's row, to see its note shown and not offered.
  Object.assign(log.find(e => e.id === PAY), { haul_fee_override: 120, haul_fee_payroll: '95', haul_fee: '120' });
  await seed(log);
  const tab = await openTrucking('t1');
  try {
    const o = await offers(tab);
    ok('no "+ Add Row" and no CSV upload', !o.addRow && !o.csv, J(o));
    ok('  the line "Your level views the haul log."', o.line === 'Your level views the haul log.', J(o));
    ok('  Manage Lists still offered', o.lists, J(o));
    ok('  every row drawn, none with a box, picker or delete (payroll\'s included)', o.rows === 4 && o.mainBoxes === 0 && o.deletes === 0, J(o));
    ok('  the invoice panel read-only', o.invBoxes === 0, J(o));
    const titles = await tab.page.evaluate(PAYID => [...document.querySelectorAll('#tr-main-' + PAYID + ' [title]')].map(x => x.getAttribute('title')), PAY);
    ok('  payroll\'s row: no tooltip offers its fee as set here (the Timesheet badge\'s included)',
      titles.length >= 2 && titles.some(t => /Injected from an approved timesheet entry/.test(t)) && !titles.some(t => /set here as a backup/.test(t)), J(titles));
    ok('  payroll\'s backup fee note shown, not offered', !o.feeNoteClick
      && /set here/.test(await tab.page.evaluate(PAYID => (document.getElementById('fee-ovr-' + PAYID) || {}).textContent || '', PAY)), J(o));
    const n = await tab.page.evaluate(PAYID => {
      const before = JSON.stringify(divEntries);
      addRow(); updateField('r1', 'notes', 'typed'); deleteRow('r2'); setBackupFee(PAYID, '1');
      return JSON.stringify(divEntries) === before;
    }, PAY);
    ok('  the page\'s own row functions change nothing at level 1', n);
    await sleep(900);
    ok('  and send no save', puts(tab).length === 0, J(puts(tab).map(e => e.status)));
    ok('no page errors', errorsOf(tab).length === 0, errorsOf(tab).join(' | '));
  } finally { await closeTab(tab); }
}

async function pageLevel2() {
  console.log('\n[P2. trucking.html at level 2: the haul log as before]');
  await seed();
  const tab = await openTrucking('t2');
  try {
    const o = await offers(tab);
    ok('"+ Add Row", the CSV upload, the row boxes and deletes offered', o.addRow && o.csv && o.mainBoxes > 0 && o.deletes === 3 && !o.line, J(o));
    await tab.page.evaluate(() => { addRow(); });
    const added = await tab.page.evaluate(() => divEntries[0].id);
    await tab.page.evaluate(id => { updateField(id, 'notes', 'level 2 row'); updateField('r1', 'haul_fee', '125'); }, added);
    const stored = await until(async () => {
      const v = await getKey('fct_truck_division');
      return v && v.some(e => e.id === added && e.notes === 'level 2 row') && v.find(e => e.id === 'r1').haul_fee === '125';
    }, 8000);
    ok('an added row and an edit are stored', stored, J(ids(await getKey('fct_truck_division'))));
    ok('  answered 200', puts(tab).length >= 1 && puts(tab).every(e => e.status === 200), J(puts(tab).map(e => [e.status, e.answer])));
    ok('no page errors', errorsOf(tab).length === 0, errorsOf(tab).join(' | '));
  } finally { await closeTab(tab); }
}

async function pageMerge() {
  console.log('\n[P3. trucking.html at level 1: a Manage Lists merge renames the rows]');
  await seed();
  const tab = await openTrucking('t1');
  try {
    await tab.page.evaluate(() => { openManageLists(); return mergeIntoName('drivers', 'Ada Quarrel', 'Bo Tinker'); });
    const done = await until(async () => {
      const v = await getKey('fct_truck_division');
      const l = await getKey('fct_truck_division_lists');
      return v && v.filter(e => !e.id.startsWith('tst-')).every(e => e.driver === 'Bo Tinker')
        && l && !(l.drivers || []).includes('Ada Quarrel');
    }, 8000);
    ok('the list and every row renamed, stored', done, J((await getKey('fct_truck_division') || []).map(e => [e.id, e.driver])));
    ok('  the save answered 200', puts(tab).length >= 1 && puts(tab).every(e => e.status === 200), J(puts(tab).map(e => [e.status, e.answer])));
    const undo = await tab.page.evaluate(() => {
      const body = document.getElementById('lists-backdrop');
      return { button: !![...body.querySelectorAll('.lists-undo button')].length, text: (body.querySelector('.lists-undo') || {}).textContent || '' };
    });
    ok('  Undo not offered, and the line says why', !undo.button && /Undo needs a level 2 or 3 login: your level views the haul log\./.test(undo.text), J(undo));
    ok('no page errors', errorsOf(tab).length === 0, errorsOf(tab).join(' | '));
  } finally { await closeTab(tab); }
}

async function pageLowered() {
  console.log('\n[P4. a login lowered from level 2 to level 1 while the page is open]');
  await seed();
  const tab = await openTrucking('t2');
  try {
    await setRoles('t2', { trucking: 'level1' });
    await tab.page.evaluate(() => { updateField('r1', 'notes', 'after the change'); });
    const said = await until(() => tab.page.evaluate(() => {
      const b = document.getElementById('save-error-banner');
      return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
    }), 8000);
    ok('the page says Not saved, plainly', /Not saved: your level views the haul log, so changes to its rows are not stored\. Everything else was saved\./.test(said || '')
      && !/kept locally/.test(said || ''), said);
    ok('  the row as stored', byId(await getKey('fct_truck_division'), 'r1').notes === '');
    const back = await until(() => tab.page.evaluate(() => divEntries.find(e => e.id === 'r1').notes === ''), 8000);
    ok('  the page shows the stored row', back);
    const o = await offers(tab);
    ok('  and stops offering the boxes and "+ Add Row"', !o.addRow && o.mainBoxes === 0 && o.line === 'Your level views the haul log.', J(o));
    ok('  one save, answered 409 (no loop)', puts(tab).length === 1 && puts(tab)[0].status === 409, J(puts(tab).map(e => e.status)));
    ok('no page errors', errorsOf(tab).length === 0, errorsOf(tab).join(' | '));
  } finally { await setRoles('t2', PEOPLE.t2.roles); await closeTab(tab); }
}

async function pageOld() {
  console.log('\n[P5. the 0108f732 build of trucking.html at level 1, against this server]');
  if (OLD_TRUCKING == null) { ok('the old build is in this checkout\'s history', false, OLD_REV); return; }
  await seed();
  const before = await getKey('fct_truck_division');
  const tab = await openTrucking('t1', { old: true });
  try {
    const o = await offers(tab);
    ok('it offers the rows (the build before this change)', o.addRow && o.mainBoxes > 0, J(o));
    await tab.page.evaluate(() => { addRow(); updateField('r1', 'haul_fee', '777'); });
    const said = await until(() => tab.page.evaluate(() => {
      const b = document.getElementById('save-error-banner');
      return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
    }), 8000);
    ok('its banner says Not saved', /Not saved: your level views the haul log/.test(said || ''), said);
    ok('  the edit and the add are not stored', same(await getKey('fct_truck_division'), before), J(ids(await getKey('fct_truck_division'))));
    ok('  no "Saved" shown for them', await tab.page.evaluate(() => { const el = document.getElementById('save-status'); return !el || el.style.display === 'none'; }));
    const n = puts(tab).length;
    await sleep(1500);
    ok('  no save sent again by itself', puts(tab).length === n, J(puts(tab).map(e => e.status)));
    // The page keeps working: a customer added in Manage Lists lands.
    await tab.page.evaluate(() => {
      openManageLists();
      const inp = document.getElementById('lists-new-customers');
      inp.value = 'Ivy Basin Co';
      addToList('customers');
    });
    const listed = await until(async () => ((await getKey('fct_truck_division_lists')) || {}).customers?.includes('Ivy Basin Co'), 8000);
    ok('  a customer added in Manage Lists is stored', listed);
    ok('  the rows still as stored', same(await getKey('fct_truck_division'), before));
  } finally { await closeTab(tab); }
}

// The office's day and two days on (the boards' hauls ahead of it).
const nyDay = (d = new Date()) => {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const g = t => p.find(x => x.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
};
const addDays = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function pageOldIc() {
  console.log('\n[P6. the 0108f732 page at level 1, Intercompany billing on: the billing list keeps to the haul log]');
  if (OLD_TRUCKING == null) { ok('the old build is in this checkout\'s history', false, OLD_REV); return; }
  const lists = Object.assign(LISTS(), { icKeep: ['Fern Hollow Co', 'Gale Ridge Co'] });
  await seed(LOG(), lists);
  await putKey('fct_intercompany_companies', IC_COMPANIES);
  const IC = () => LOG().map(r => (r.id === 'r2' ? icOf(r, { invoice_sent_date: '2026-11-20', payment_received_date: '2026-11-25' }) : icOf(r)));
  await putKey(IC_KEY, IC());
  const tab = await openTrucking('t1', { old: true });
  try {
    await sleep(1500);
    ok('on load: nothing sent to the billing list (it matches the log)', icPuts(tab).length === 0 && same(unstamp(await getKey(IC_KEY)), IC()),
      J(icPuts(tab).map(e => e.status)));
    // An edit the log refuses.
    let n = icPuts(tab).length;
    await tab.page.evaluate(() => { updateField('r1', 'haul_fee', '999'); });
    await until(() => icPuts(tab).length > n && icPuts(tab).every(e => e.status), 8000);
    await sleep(300);
    let ic = await getKey(IC_KEY);
    ok('an edit the log refused ($999): its billing entry stays as the log has it ($880)', bySrc(ic, 'r1') && bySrc(ic, 'r1').haul_fee === '110'
      && bySrc(ic, 'r1').total === 880 && byId(await getKey('fct_truck_division'), 'r1').haul_fee === '110', J(bySrc(ic, 'r1')));
    // A fee cleared: the page voids the entry, the log keeps the fee.
    n = icPuts(tab).length;
    await tab.page.evaluate(() => { updateField('r2', 'haul_fee', ''); });
    await until(() => icPuts(tab).length > n && icPuts(tab).every(e => e.status), 8000);
    await sleep(300);
    ic = await getKey(IC_KEY);
    ok('a fee cleared the log kept: its billing entry stays, Intercompany\'s dates with it', bySrc(ic, 'r2') && bySrc(ic, 'r2').id === 'ic-r2'
      && bySrc(ic, 'r2').payment_received_date === '2026-11-25', J(bySrc(ic, 'r2')));
    // A row the log refuses: not billed, and not marked sent.
    n = icPuts(tab).length;
    const added = await tab.page.evaluate(() => {
      addRow();
      const id = divEntries[0].id;
      updateField(id, 'driver', 'Cy Lumen'); updateField(id, 'customer', 'Fern Hollow Co');
      updateField(id, 'actual_start', '07:00'); updateField(id, 'actual_end', '13:00'); updateField(id, 'haul_fee', '110');
      return id;
    });
    await until(() => icPuts(tab).length > n && icPuts(tab).every(e => e.status), 8000);
    await sleep(500);
    ic = await getKey(IC_KEY);
    const badge = await tab.page.evaluate(id => (document.getElementById('ic-main-' + id) || {}).textContent || '', added);
    ok('a row the log refused is not billed in Intercompany', !bySrc(ic, added) && !byId(await getKey('fct_truck_division'), added).id, J(unstamp(ic).map(e => e.source_id)));
    ok('  and the page does not mark it sent ("IC" badge)', !/IC/.test(badge), badge);
    const last = icPuts(tab)[icPuts(tab).length - 1];
    ok('  its billing save answered 409 Partly saved (not a plain OK)', last && last.status === 409 && /"haulLog":"view"/.test(last.answer || ''), J(last && [last.status, last.answer]));
    ok('  its banner says why', /Not billed in Intercompany|Not saved: your level views the haul log/.test(await bannerOf(tab)), await bannerOf(tab));
  } finally { await closeTab(tab); }
}

async function pageOldMerge() {
  console.log('\n[P7. the 0108f732 page at level 1: a driver merge renames the boards\' hauls and the sign-ins]');
  if (OLD_TRUCKING == null) { ok('the old build is in this checkout\'s history', false, OLD_REV); return; }
  const F = addDays(nyDay(), 2);
  const haul = (id, driver) => ({ id, driver, division: 'trucking', project: 'Test Job 100', customer: 'Test Job 100',
    unit: 'Unit 41', start: '07:00', end: '15:00', notes: 'as set' });
  for (const kind of ['stale', 'tidy']) {
    const log = LOG();
    if (kind === 'tidy') byId(log, 'r1').total_hours = 9.5;     // a level 2 time edit stores a number
    await seed(log, LISTS(), { [F]: [haul('hf', 'Ada Quarrel')] });
    await putKey('fct_scheduler_assignments', { version: 1, assignments: {}, siteTimes: {} });
    await putKey('fct_projects_index', { ids: [], _ts: 1 });
    LOGINS = { hlog_drv: 'Ada Quarrel' };
    const tab = await openTrucking('t1', { old: true, boards: true });
    try {
      // A colleague adds a row on the old name after the page read the log.
      if (kind === 'stale') await putKey('fct_truck_division', (await getKey('fct_truck_division')).concat([row('r7', { notes: 'added since' })]));
      await tab.page.evaluate(() => openManageLists());
      await tab.page.waitForFunction(() => _driverLoginsLoaded, null, { timeout: 8000 });
      const n = puts(tab).length;
      await tab.page.evaluate(() => mergeIntoName('drivers', 'Ada Quarrel', 'Bo Tinker'));
      await until(() => puts(tab).length > n && puts(tab).every(e => e.status), 8000);
      const boardRenamed = await until(async () => {
        const b = await getKey('fct_trucking_schedule');
        return ((b.assignments || {})[F] || []).every(h => h.driver === 'Bo Tinker') && LOGINS.hlog_drv === 'Bo Tinker';
      }, 8000);
      const answers = puts(tab).slice(n).map(e => e.status);
      const g = await getKey('fct_truck_division');
      const note = await tab.page.evaluate(() => (typeof _listsNote === 'string' ? _listsNote : ''));
      const label = kind === 'stale' ? 'from a copy that lacks a row added since' : 'from a copy that differs only by its own tidy';
      ok(`${label}: answered OK`, answers.length >= 1 && answers.every(st => st === 200), J(puts(tab).slice(n).map(e => [e.status, (e.answer || '').slice(0, 100)])));
      ok('  every row renamed', g.filter(e => !e.id.startsWith('tst-')).every(e => e.driver === 'Bo Tinker'), J(g.map(e => [e.id, e.driver])));
      ok('  the board\'s haul and the driver\'s sign-in renamed with it', boardRenamed,
        J([((((await getKey('fct_trucking_schedule')).assignments) || {})[F] || []).map(h => h.driver), LOGINS]));
      ok('  no "lists did not save" said', !/did not save/.test(note) && !/Not saved/.test(await bannerOf(tab)), note + ' | ' + await bannerOf(tab));
    } finally { await closeTab(tab); }
  }
  LOGINS = {};
}

async function pageOldTidy() {
  console.log('\n[P8. the 0108f732 page at level 1 over rows stored untidy: no Not saved on load]');
  if (OLD_TRUCKING == null) { ok('the old build is in this checkout\'s history', false, OLD_REV); return; }
  const log = LOG();
  byId(log, 'r1').total_hours = 9.5;                     // a level 2 time edit stores a number
  byId(log, 'r2').actual_date = '11/03/2026';
  await seed(log);
  const tab = await openTrucking('t1', { old: true });
  try {
    await until(() => puts(tab).length && puts(tab).every(e => e.status), 8000);
    await sleep(500);
    ok('its load-time tidy is answered OK', puts(tab).length >= 1 && puts(tab).every(e => e.status === 200), J(puts(tab).map(e => [e.status, (e.answer || '').slice(0, 80)])));
    ok('  no banner', (await bannerOf(tab)) === '', await bannerOf(tab));
    ok('  the rows as stored', same(await getKey('fct_truck_division'), log));
    await tab.page.evaluate(() => {
      openManageLists();
      const inp = document.getElementById('lists-new-customers');
      inp.value = 'Ivy Basin Co';
      addToList('customers');
    });
    const listed = await until(async () => ((await getKey('fct_truck_division_lists')) || {}).customers?.includes('Ivy Basin Co'), 8000);
    ok('  a customer added next is stored, answered OK', listed && puts(tab).every(e => e.status === 200), J(puts(tab).map(e => e.status)));
  } finally { await closeTab(tab); }
}

async function pageLoweredRate() {
  console.log('\n[P9. a login lowered to level 1 while open saves a rate: the bar does not say it filled the rows]');
  await seed(LOG().concat([row('r4', { customer: 'Gale Ridge Co', haul_fee: '' })]));
  const tab = await openTrucking('t2');
  try {
    await setRoles('t2', { trucking: 'level1' });
    await tab.page.evaluate(() => { openManageLists(); updateCustomerRate('Gale Ridge Co', '140'); });
    const said = await until(() => bannerOf(tab), 8000);
    ok('the page says Not saved for the rows', /Not saved: your level views the haul log/.test(said || ''), said);
    await sleep(500);
    const bar = await tab.page.evaluate(() => {
      const b = document.getElementById('lists-backdrop');
      const u = b && b.querySelector('.lists-undo');
      return { undo: typeof _listsUndo === 'undefined' || !_listsUndo ? null : _listsUndo.kind, text: u ? u.textContent : '', button: !!(u && u.querySelector('button')) };
    });
    ok('  the Manage Lists bar neither says the rows were filled nor offers to undo it', bar.undo !== 'ratefill' && !/Filled/.test(bar.text) && !bar.button, J(bar));
    ok('  the rate stored, the row blank', ((await getKey('fct_truck_division_lists')).rates || {})['Gale Ridge Co'] === '140'
      && byId(await getKey('fct_truck_division'), 'r4').haul_fee === '');
  } finally { await setRoles('t2', PEOPLE.t2.roles); await closeTab(tab); }
}

async function pageUntidyLevel1() {
  console.log('\n[P10. trucking.html at level 1 over a row stored untidy: shown in its year, billed, nothing saved]');
  const log = LOG().concat([row('r5', { actual_date: '12/02/2026', haul_fee: '$110.00' })]);
  await seed(log);
  const tab = await openTrucking('t1');
  try {
    const read = () => tab.page.evaluate(() => {
      setYearFilter('2026');
      return { count: (document.querySelector('.yr-row-count') || {}).textContent || '', total: (document.getElementById('td-tot-r5') || {}).textContent || '' };
    });
    let v = await read();
    ok('the 2026 tab holds it (5 of 5 rows), its total $880.00', /^5 of 5 rows$/.test(v.count.trim()) && /880\.00/.test(v.total), J(v));
    await tab.page.evaluate(() => window._divReadStored && window._divReadStored());
    await sleep(1200);
    v = await read();
    ok('  the same after the page reads the log again', /^5 of 5 rows$/.test(v.count.trim()) && /880\.00/.test(v.total), J(v));
    ok('  nothing saved, the row as stored', puts(tab).length === 0 && same(await getKey('fct_truck_division'), log), J(puts(tab).map(e => e.status)));
  } finally { await closeTab(tab); }
}

async function pageNoAccess() {
  console.log('\n[P11. a Trucking sales login (no access) that reaches the page: told so, not shown an empty log]');
  await seed();
  const tab = await openTrucking('ts', { refused: true });
  try {
    await tab.page.click('.tab-btn[data-tab="truck-tracking"]');
    await tab.page.waitForSelector('#tab-truck-tracking table.tr-tbl');
    const v = await tab.page.evaluate(() => {
      const root = document.getElementById('tab-truck-tracking');
      return { line: (root.querySelector('#haul-log-ro') || {}).textContent || '', lists: !!root.querySelector('.btn-manage-lists'),
        addRow: [...root.querySelectorAll('button')].some(b => /\+ Add Row/.test(b.textContent)), body: root.querySelector('tbody') ? root.querySelector('tbody').textContent : '' };
    });
    ok('the line says the login has no access to the Trucking division', v.line === 'Your login has no access to the Trucking division.', J(v));
    ok('  no "+ Add Row", no Manage Lists, no "No entries yet"', !v.addRow && !v.lists && !/No entries yet/.test(v.body), J(v));
  } finally { await closeTab(tab); }
}

async function pageLoweredIc() {
  console.log('\n[P12. trucking.html, a login lowered to level 1 while open, Intercompany billing on: a row it adds is not billed]');
  const lists = Object.assign(LISTS(), { icKeep: ['Fern Hollow Co', 'Gale Ridge Co'] });
  await seed(LOG(), lists);
  await putKey('fct_intercompany_companies', IC_COMPANIES);
  const IC = () => LOG().map(r => icOf(r));
  await putKey(IC_KEY, IC());
  const tab = await openTrucking('t2');
  try {
    await sleep(1000);
    await setRoles('t2', { trucking: 'level1' });
    // The division save's answer comes late, so the billing sync goes first,
    // on the row this page still holds.
    tab.holdDiv = 4000;
    const n = icPuts(tab).length;
    const added = await tab.page.evaluate(() => {
      addRow();
      const id = divEntries[0].id;
      updateField(id, 'driver', 'Cy Lumen'); updateField(id, 'customer', 'Fern Hollow Co');
      updateField(id, 'actual_start', '07:00'); updateField(id, 'actual_end', '13:00'); updateField(id, 'haul_fee', '110');
      return id;
    });
    await until(() => icPuts(tab).length > n && icPuts(tab).every(e => e.status), 8000);
    await sleep(300);
    const first = await bannerOf(tab);
    const sent = icPuts(tab).slice(n);
    ok('its billing sync sent the row, answered 409 Partly saved', sent.length >= 1 && sent[0].status === 409 && /"leftOut":1/.test(sent[0].answer || ''),
      J(sent.map(e => [e.status, (e.answer || '').slice(0, 80)])));
    ok('  said quietly: no banner from it', first === '', first);
    await until(() => puts(tab).length && puts(tab).every(e => e.status), 8000);
    await sleep(1500);
    const ic = await getKey(IC_KEY);
    const badge = await tab.page.evaluate(id => (document.getElementById('ic-main-' + id) || {}).textContent || '', added);
    const said = await bannerOf(tab);
    ok('the row is not stored and not billed in Intercompany', !byId(await getKey('fct_truck_division'), added).id && !bySrc(ic, added)
      && same(unstamp(ic), IC()), J(unstamp(ic).map(e => e.source_id)));
    ok('  not marked sent', !/IC/.test(badge), badge);
    ok('  the page says Not saved for the rows, nothing about the billing list', /Not saved: your level views the haul log/.test(said) && !/Not billed in Intercompany/.test(said), said);
    ok('  no page errors', tab.errors.length === 0, J(tab.errors));
  } finally { await setRoles('t2', PEOPLE.t2.roles); await closeTab(tab); }
}

// One section's throw is counted and the next runs (a run before this
// change fails part-way through a section).
async function section(name, fn) {
  if (!wanted(name)) return;
  try { await fn(); }
  catch (e) { failed++; console.log('  ✗ ' + name + ' threw: ' + String(e && e.message || e).slice(0, 300)); }
}

(async () => {
  try {
    await setUp();
    await section('S1 level 1', sectionLevel1);
    await section('S2 higher', sectionHigher);
    await section('S3 role map', sectionNoRoleMap);
    await section('S4 renames', sectionRenames);
    await section('S5 old body', sectionOldBody);
    await section('S6 intercompany', sectionIc);
    await section('S7 force', sectionForce);
    if (!chromium || !CHROME) console.log('\n(no playwright or Chromium here — the page checks were skipped)');
    else {
      browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      await section('P1 page level 1', pageLevel1);
      await section('P2 page level 2', pageLevel2);
      await section('P3 page merge', pageMerge);
      await section('P4 page lowered', pageLowered);
      await section('P5 page old', pageOld);
      await section('P6 page old ic', pageOldIc);
      await section('P7 page old merge', pageOldMerge);
      await section('P8 page old tidy', pageOldTidy);
      await section('P9 page lowered rate', pageLoweredRate);
      await section('P10 page untidy', pageUntidyLevel1);
      await section('P11 page no access', pageNoAccess);
      await section('P12 page lowered ic', pageLoweredIc);
    }
  } catch (e) {
    failed++;
    console.log('  ✗ threw: ' + (e && e.stack || e));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await cleanUp().catch(() => {});
    server.close();
    await pool.end().catch(() => {});
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
