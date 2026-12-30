#!/usr/bin/env node
'use strict';
/**
 * Payroll's proof that a Dust customer was renamed, on a real Postgres
 * (dustRenamedCustomers in api/timesheet-entries.js).
 *
 * A Dust Tracking row names its customer and carries no id. When payroll
 * corrects a day and a slot's stored name is no customer's name now, the slot
 * keeps the office's material and invoice only if the old name is proven to
 * be a listed customer's: everything filed under it names one customer id
 * that is still on the list. scripts/test-dust-injection.js checks the rule
 * around that proof against a stand-in for the database. Here every statement,
 * the proof's own SQL included, runs on PG_TEST_URL:
 *
 *   the timesheets   letter case and whitespace at either end (spaces, tabs,
 *                    no-break spaces) do not hide proof; another company's
 *                    timesheets and another division's neither prove a rename
 *                    nor make one ambiguous; a draft or submitted timesheet is
 *                    no proof and makes nothing ambiguous; an old name also
 *                    filed with no id, or with an id no longer on the list, is
 *                    ambiguous
 *   split cards      a Dust haul an approved day's split card routed under the
 *                    old name and the customer's id is proof, from another day,
 *                    from the card the day's own Edit Split replaces, or from
 *                    the split payroll last accepted on the day; one on a day
 *                    not approved (a coder's proposal included), another
 *                    company's, or one routed to another division (on either
 *                    card) is not
 *   the removal      an Intercompany removal against the haul stands on an
 *                    accepted rename, and is lifted on a move
 *   a failed read    either proof read failing stops the correction before
 *                    any Dust Tracking row is written (payroll's Edit Row is
 *                    refused); a correction that needs no proof makes no proof
 *                    read
 *   the names        a list name stored with a trailing tab or no-break space,
 *                    tidied later, is the same customer to the plan and to the
 *                    upsert's own SQL, so the office's late typing stands,
 *                    on a tidy and on a rename alike
 *   the handlers     a Timesheet-only login's Dust draft filed through the real
 *                    create handler neither proves a rename nor stops one when
 *                    payroll next corrects the day (real Edit Row); a customer
 *                    reached only through a Turf day's split card keeps its
 *                    details across payroll's real Edit Split after a rename,
 *                    also when a first try failed after saving its new card
 *                    and payroll saves again
 *
 * Invented data only (companies DRPTEST and DRPOTHER, "Sample Customer A/B/C",
 * "Sample Turf Job", logins test_drp_*).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-dust-rename-proof-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dust-rename-proof-test-secret';
process.env.DATABASE_URL = URL;

const CO = 'DRPTEST', OTH = 'DRPOTHER';
const pool = new Pool({ connectionString: URL, max: 6 });

// `failOn(text, values)` (when set) makes a statement it answers true for
// fail, as a dropped connection would. The handlers' sql and the helpers'
// below share it.
let failOn = null;
const textOf = (strings, values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return text;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      const text = typeof strings === 'string' ? strings : textOf(strings, values);
      const vals = typeof strings === 'string' ? (values[0] || []) : values;
      if (failOn && failOn(text, vals)) throw new Error('connection dropped (test)');
      return (await pool.query(text, vals)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};
// The helpers' own sql, the same tagged template over the same pool.
const pgSql = (strings, ...values) => {
  const text = textOf(strings, values);
  if (failOn && failOn(text, values)) return Promise.reject(new Error('connection dropped (test)'));
  return pool.query(text, values).then(r => r.rows);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const TS = require(path.join(ROOT, 'api/timesheet-entries.js'));
const { insertDustTrackingRows, dustRowId } = TS._test;
const { DUST_NAME_SPACE } = require(path.join(ROOT, 'api/lib/dust-injected.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const J = v => JSON.stringify(v);
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': String(MIN_PAGE_REV) };
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    await quiet(() => TS({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}
const show = r => `${r.statusCode} ${J(r.body)}`;

const A = 'Sample Customer A', B = 'Sample Customer B', C = 'Sample Customer C';
const B_NEW = 'Sample Customer B Renamed', A_NEW = 'Sample Customer A Renamed';
const V1 = 'Sample Distributor Truck 1';
const OFFICE = ['material', 'inv_number', 'inv_sent', 'inv_received', 'inv_status', 'cm_approval', 'inv_location'];
const A_DESK = { material: 'Mag Chloride', inv_number: 'INV-A1', inv_sent: '2026-12-12', inv_received: '2026-12-20',
  inv_status: 'paid', cm_approval: 'Approver A', inv_location: 'Sample Folder A' };
const B_DESK = { material: 'Calcium', inv_number: 'INV-B2', inv_sent: '2026-12-13', inv_received: '2026-12-21',
  inv_status: 'sent', cm_approval: 'Approver B', inv_location: 'Sample Folder B' };

// ── People and the companies' lists ───────────────────────────────────────
const PEOPLE = {
  PAYROLL:  { role: 'admin', roles: { turf: 'admin', dust: 'admin', payroll: 'level3', timesheet: 'level1', trucking: 'admin' } },
  TS_ONLY:  { roles: { timesheet: 'level1' } },
  DRIVER:   { roles: { timesheet: 'level1' } },
  DRIVER_O: { co: OTH, roles: { timesheet: 'level1' } },
};
const U = {};
async function teardown() {
  for (const c of [CO, OTH]) {
    try { await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [c]); } catch { /* ok */ }
    for (const t of ['dust_control_entries', 'truck_division_entries', 'truck_division_units', 'dust_settings', 'dropdown_lists',
      'dust_control_audit_log', 'record_tombstones', 'timesheet_audit_log', 'dust_equipment', 'dust_companies']) {
      try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [c]); } catch { /* ok */ }
    }
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [c + ':%']);
    await q(`DELETE FROM users WHERE company_code = $1`, [c]);
    await q(`DELETE FROM companies WHERE code = $1`, [c]);
  }
}
async function setup() {
  await teardown();
  const all = ['turf', 'payroll', 'timesheet', 'trucking', 'dust'];
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Proof Co', $2)`, [CO, all]);
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Other Co', $2)`, [OTH, all]);
  for (const [name, p] of Object.entries(PEOPLE)) {
    const co = p.co || CO;
    const username = ('test_drp_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, false, $4::jsonb) RETURNING id`, [username, co, p.role || 'level1', J(p.roles)]);
    U[name] = { id: row.id, username, co,
      token: jwt.sign({ userId: row.id, username, companyCode: co, role: p.role || 'level1' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}
// Each case starts from the same three customers (and the other company's
// own Sample Customer B), with nothing filed and no rows.
async function reset() {
  for (const c of [CO, OTH]) {
    for (const t of ['timesheet_entries', 'dust_control_entries', 'truck_division_entries', 'dust_control_audit_log', 'record_tombstones',
      'dust_equipment', 'dust_companies']) {
      try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [c]); } catch { /* ok */ }
    }
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [c + ':%']);
  }
  await q(`INSERT INTO dust_companies (id, company_code, name, v1_rate, sort_order) VALUES
    ('drp-a', $1, $2, 120, 0), ('drp-b', $1, $3, 125, 1), ('drp-c', $1, $4, 110, 2)`, [CO, A, B, C]);
  await q(`INSERT INTO dust_companies (id, company_code, name, v1_rate, sort_order) VALUES ('drpo-b', $1, $2, 99, 0)`, [OTH, B]);
  await q(`INSERT INTO dust_equipment (id, company_code, name, unit_number, vehicle_rate, sort_order) VALUES ('drp-e1', $1, $2, '101', 99, 0)`, [CO, V1]);
}
const rename = (id, name) => q(`UPDATE dust_companies SET name = $3 WHERE company_code = $1 AND id = $2`, [CO, id, name]);
const unlist = id => q(`DELETE FROM dust_companies WHERE company_code = $1 AND id = $2`, [CO, id]);

let dayN = 0;
const nextDate = () => { dayN++; return new Date(Date.UTC(2026, 9, 1) + dayN * 86400000).toISOString().slice(0, 10); };
// A timesheet as the database holds it (RETURNING *): what the evidence reads.
async function file(jobId, label, { co = CO, division = 'dust', status = 'approved', split = null } = {}) {
  const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division,
      job_id, job_label, computed_hours, start_time, end_time, submitted_at, truck_unit, split_destinations)
    VALUES ($1, $2, $3, 'daily', $4, $5, $6, $7, $8, 10, '05:00', '15:00', NOW(), $9, $10::jsonb) RETURNING *`,
    [co, co === CO ? U.DRIVER.id : U.DRIVER_O.id, co === CO ? U.DRIVER.username : U.DRIVER_O.username, nextDate(), status, division,
      jobId, label, V1, split ? J(split) : null]);
  return e;
}
const reload = async e => (await q(`SELECT * FROM timesheet_entries WHERE id = $1`, [e.id]))[0];
// A split card's stored row (blobBoundSplitRows) routing a haul to a Dust customer.
const card = (jobId, label, division = 'dust') => ({ cost_code: '', sub_code: '', labor_hours: 4,
  dest: { division, job_id: jobId, job_label: label, extras: { company: label, start_time: '05:00', end_time: '09:00' } } });

const legs = (...names) => names.map((n, i) => ({ ...(n ? { company: n } : {}),
  start_time: `${String(5 + i).padStart(2, '0')}:00`, end_time: `${String(6 + i).padStart(2, '0')}:00` }));
const slotId = (e, n) => dustRowId(e.id, n);
const officeTypes = (e, n, desk) => q(
  `UPDATE dust_control_entries SET material = $3, inv_number = $4, inv_sent = $5::date, inv_received = $6::date,
          inv_status = $7, cm_approval = $8, inv_location = $9
    WHERE company_code = $1 AND id = $2`, [CO, slotId(e, n), ...OFFICE.map(f => desk[f] || null)]);
async function slots(e) {
  const rows = await q(`SELECT id, company, ${OFFICE.map(f => (/^inv_(sent|received)$/.test(f) ? `${f}::text AS ${f}` : f)).join(', ')}
      FROM dust_control_entries WHERE company_code = $1 AND id LIKE $2`, [CO, `tsd-${e.id}-%`]);
  return new Map(rows.map(r => [r.id, r]));
}
const deskOf = r => (r ? `${r.company} | ${OFFICE.map(f => (r[f] == null ? '' : r[f])).join('|')}` : 'no row');
const sameDesk = (r, desk) => !!r && OFFICE.every(f => String(r[f] == null ? '' : r[f]) === String(desk[f] || ''));
const isBlank = r => !!r && OFFICE.every(f => r[f] == null || r[f] === '');
async function lastChange(e, n) {
  const [r] = await q(`SELECT changes FROM dust_control_audit_log WHERE company_code = $1 AND row_id = $2 AND action = 'UPDATE'
     ORDER BY id DESC LIMIT 1`, [CO, slotId(e, n)]);
  return r ? r.changes : undefined;
}
// A change line that renames the customer and touches nothing else.
const nameOnly = (ch, from, to) => !!ch && Object.keys(ch).length === 1 && !!ch.company
  && ch.company.from === from && ch.company.to === to;
const auditCount = async e => (await q(`SELECT count(*)::int AS n FROM dust_control_audit_log WHERE company_code = $1 AND row_id LIKE $2`,
  [CO, `tsd-${e.id}-%`]))[0].n;
const IC_KEY = `${CO}:fct_intercompany_removed_entries`;
const icRemove = (e, n) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = app_data.value || EXCLUDED.value`, [IC_KEY, J([{ source: 'dust', source_id: slotId(e, n) }])]);
async function icRemoved(e, n) {
  const [r] = await q(`SELECT value FROM app_data WHERE key = $1`, [IC_KEY]);
  return !!(r && Array.isArray(r.value) && r.value.some(t => t && t.source === 'dust' && t.source_id === slotId(e, n)));
}

// The day most cases correct: the driver's Dust day for A, approved by
// payroll as two hauls, A then B, and the office's details typed on each.
async function typedAB() {
  const e = await file('drp-a', A);
  await insertDustTrackingRows(pgSql, CO, e, legs('', B), { clearSuppression: true });
  await officeTypes(e, 1, A_DESK);
  await officeTypes(e, 2, B_DESK);
  return e;
}
// Payroll's correction that re-picks B by its new name in its own slot.
const repickB = async e => insertDustTrackingRows(pgSql, CO, await reload(e), legs('', B_NEW));
async function expectKept(label, e) {
  const r2 = (await slots(e)).get(slotId(e, 2));
  assert(label, r2 && r2.company === B_NEW && sameDesk(r2, B_DESK), deskOf(r2));
  return r2;
}
async function expectBlank(label, e) {
  const r2 = (await slots(e)).get(slotId(e, 2));
  const ch = (await lastChange(e, 2)) || {};
  assert(label, r2 && r2.company === B_NEW && isBlank(r2) && ch.inv_number && ch.inv_number.from === 'INV-B2'
    && ch.material && ch.material.from === 'Calcium', `${deskOf(r2)} audit ${J(ch)}`);
  return r2;
}

(async () => {
  console.log('Dust rename proof, on a real database\n');
  await setup();

  // ── The timesheets ──────────────────────────────────────────────────────
  console.log('[an approved Dust timesheet under the old name proves the rename]');
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept('B, re-picked by its new name, keeps its details', e);
    assert('and the audit log records the change of name only', nameOnly(await lastChange(e, 2), B, B_NEW), J(await lastChange(e, 2)));
  }
  {
    await reset();
    const e = await typedAB();
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank('with nothing filed under the old name, B starts blank and its details are in the audit log', e);
  }

  console.log('\n[letter case and whitespace at either end do not hide the proof]');
  for (const [label, filedAs] of [['other letter case and outer spaces', '  sample CUSTOMER b  '],
    ['a tab and a no-break space at either end', '\tSample Customer B\u00a0'], ['other letter case alone', 'SAMPLE CUSTOMER B']]) {
    await reset();
    const e = await typedAB();
    await file('drp-b', filedAs);
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept(`a timesheet filed under the old name in ${label} proves it`, e);
  }

  console.log('\n[another company\'s timesheets neither prove a rename nor make one ambiguous]');
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B, { co: OTH });
    await file('drpo-b', B, { co: OTH });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank('the other company\'s timesheets under the old name (with this company\'s id and its own) prove nothing', e);
  }
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await file('drp-c', B, { co: OTH });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept('and one under the old name with another id does not make this company\'s proof ambiguous', e);
  }

  console.log('\n[another division\'s timesheets neither prove a rename nor make one ambiguous]');
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B, { division: 'turf' });
    await file('drp-b', B, { division: 'trucking' });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank('Turf and trucking timesheets under the old name prove nothing', e);
  }
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await file('drp-c', B, { division: 'trucking' });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept('and a trucking one with another id does not make the Dust proof ambiguous', e);
  }

  console.log('\n[a draft or submitted timesheet is no proof, and makes nothing ambiguous]');
  for (const status of ['draft', 'submitted']) {
    await reset();
    const e = await typedAB();
    await file('drp-b', B, { status });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank(`a ${status} Dust timesheet under the old name, with B's id, proves nothing`, e);
  }
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await file('drp-c', B, { status: 'draft' });
    await file('drp-c', B, { status: 'submitted' });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept('a draft and a submitted one under the old name with another id leave the approved proof standing', e);
  }

  console.log('\n[an old name also filed with no id, or with an id off the list, is ambiguous]');
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await file(null, B);
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank('a timesheet under the old name with no id beside the proof: B starts blank', e);
  }
  {
    await reset();
    await q(`INSERT INTO dust_companies (id, company_code, name, v1_rate, sort_order) VALUES ('drp-gone', $1, 'Sample Customer Gone', 100, 9)`, [CO]);
    const e = await typedAB();
    await file('drp-b', B);
    await file('drp-gone', B);
    await unlist('drp-gone');
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank('one under the old name with the id of a customer since deleted: B starts blank', e);
  }
  {
    await reset();
    const e = await typedAB();
    await file(null, B);
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank('only a timesheet with no id under the old name: B starts blank', e);
  }

  {
    // A day with no customer of its own: its one haul was under a customer
    // since deleted, filed only under that customer's id; payroll's correction
    // leaves the haul with no customer at all.
    await reset();
    await q(`INSERT INTO dust_companies (id, company_code, name, v1_rate, sort_order) VALUES ('drp-gone', $1, 'Sample Customer Gone', 100, 9)`, [CO]);
    const e = await file(null, null);
    await insertDustTrackingRows(pgSql, CO, e, [{ company: 'Sample Customer Gone', start_time: '05:00', end_time: '10:00' }], { clearSuppression: true });
    await officeTypes(e, 1, B_DESK);
    const was = (await slots(e)).get(slotId(e, 1));
    await file('drp-gone', 'Sample Customer Gone');
    await unlist('drp-gone');
    await insertDustTrackingRows(pgSql, CO, await reload(e), [{ start_time: '05:00', end_time: '10:00' }]);
    const r1 = (await slots(e)).get(slotId(e, 1));
    const ch = (await lastChange(e, 1)) || {};
    assert('a haul left with no customer starts blank, the deleted customer\'s details in the audit log',
      was && was.company === 'Sample Customer Gone' && r1 && !r1.company && isBlank(r1) && ch.inv_number && ch.inv_number.from === 'INV-B2',
      `${deskOf(was)} -> ${deskOf(r1)} ${J(ch)}`);
  }

  // ── Split cards ─────────────────────────────────────────────────────────
  console.log('\n[an approved split card under the old name proves the rename]');
  {
    // B was only ever reached from a Turf day's split card.
    await reset();
    const e = await typedAB();
    await file('drp-turf-1', 'Sample Turf Job', { division: 'turf', split: [card('drp-b', B)] });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept('a Turf day\'s approved card routing a haul to B under its old name proves it', e);
    assert('and the audit log records the change of name only', nameOnly(await lastChange(e, 2), B, B_NEW), J(await lastChange(e, 2)));
  }
  {
    await reset();
    const e = await typedAB();
    await file('drp-turf-1', 'Sample Turf Job', { division: 'turf', split: [card('drp-b', '  sample customer B\u00a0')] });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept('in other letter case and with whitespace at either end too', e);
  }
  for (const [label, opts, row] of [
    ['on a day not yet approved', { division: 'turf', status: 'submitted' }, card('drp-b', B)],
    ['of another company', { division: 'turf', co: OTH }, card('drp-b', B)],
    ['routing the haul to trucking', { division: 'turf' }, card('drp-b', B, 'trucking')],
  ]) {
    await reset();
    const e = await typedAB();
    await file('drp-turf-1', 'Sample Turf Job', { ...opts, split: [row] });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank(`a card ${label} proves nothing`, e);
  }
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await file('drp-turf-1', 'Sample Turf Job', { division: 'turf', split: [card('drp-c', B)] });
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectBlank('an approved card under the old name with another id makes the timesheets\' proof ambiguous', e);
  }
  {
    // The Turf day's own card. Edit Split saves the new card, under B's new
    // name, before it writes the rows; the card it replaces is on the entry
    // as the request read it.
    await reset();
    const t = await file('drp-turf-1', 'Sample Turf Job', { division: 'turf', split: [card('drp-b', B)] });
    const dustDay = row => ({ ...row, division: 'dust', job_id: 'drp-b', job_label: B });
    await insertDustTrackingRows(pgSql, CO, dustDay(t), [{ company: B, start_time: '05:00', end_time: '09:00' }], { clearSuppression: true });
    await officeTypes(t, 1, B_DESK);
    await rename('drp-b', B_NEW);
    const before = await reload(t);
    await q(`UPDATE timesheet_entries SET split_destinations = $2::jsonb WHERE id = $1`, [t.id, J([card('drp-b', B_NEW)])]);
    await insertDustTrackingRows(pgSql, CO, { ...dustDay(before), job_label: B_NEW },
      [{ company: B_NEW, start_time: '05:00', end_time: '08:00' }], { clearSuppression: true });
    const r1 = (await slots(t)).get(slotId(t, 1));
    assert('the card the day\'s own Edit Split replaced proves it: the haul keeps B\'s details',
      r1 && r1.company === B_NEW && sameDesk(r1, B_DESK), deskOf(r1));
  }

  {
    // The day's own card also routed a haul to trucking under a job of the
    // same name: that is no Dust customer's filing.
    await reset();
    const t = await file('drp-turf-1', 'Sample Turf Job', { division: 'turf', split: [card('drp-b', B), card('trk-9', B, 'trucking')] });
    const dustDay = row => ({ ...row, division: 'dust', job_id: 'drp-b', job_label: B });
    await insertDustTrackingRows(pgSql, CO, dustDay(t), [{ company: B, start_time: '05:00', end_time: '09:00' }], { clearSuppression: true });
    await officeTypes(t, 1, B_DESK);
    await rename('drp-b', B_NEW);
    const before = await reload(t);
    await q(`UPDATE timesheet_entries SET split_destinations = $2::jsonb WHERE id = $1`, [t.id, J([card('drp-b', B_NEW)])]);
    await insertDustTrackingRows(pgSql, CO, { ...dustDay(before), job_label: B_NEW },
      [{ company: B_NEW, start_time: '05:00', end_time: '08:00' }], { clearSuppression: true });
    const r1 = (await slots(t)).get(slotId(t, 1));
    assert('a trucking haul on the replaced card under the same name does not make it ambiguous',
      r1 && r1.company === B_NEW && sameDesk(r1, B_DESK), deskOf(r1));
  }
  // An Edit Split that failed after saving its card: the stored card, and so
  // the entry the retry reads, already names B's new name, while the split
  // payroll last accepted (proposed_split, written once the rows are in) still
  // names its old one. A coder's proposal in that column (coded_source
  // 'precode', on a day not yet approved or one approved before approve wrote
  // its own split back) is no proof, and nor is payroll's own split on a day
  // since un-approved, like the card of a day not approved.
  for (const [label, status, source, kept] of [
    ['the split payroll last accepted proves it once the stored card names the new name', 'approved', 'approve', true],
    ['a coder\'s proposal on a day not yet approved proves nothing', 'submitted', 'precode', false],
    ['a coder\'s proposal left on an approved day proves nothing', 'approved', 'precode', false],
    ['payroll\'s split on a day since un-approved proves nothing while the day waits', 'submitted', 'approve', false],
  ]) {
    await reset();
    const t = await file('drp-turf-1', 'Sample Turf Job', { division: 'turf', split: [card('drp-b', B)] });
    const dustDay = row => ({ ...row, division: 'dust', job_id: 'drp-b', job_label: B });
    await insertDustTrackingRows(pgSql, CO, dustDay(t), [{ company: B, start_time: '05:00', end_time: '09:00' }], { clearSuppression: true });
    await officeTypes(t, 1, B_DESK);
    await rename('drp-b', B_NEW);
    await q(`UPDATE timesheet_entries SET status = $2, coded_source = $3, split_destinations = $4::jsonb, proposed_split = $5::jsonb
      WHERE id = $1`, [t.id, status, source, J([card('drp-b', B_NEW)]), J([card('drp-b', B)])]);
    await insertDustTrackingRows(pgSql, CO, { ...dustDay(await reload(t)), job_label: B_NEW },
      [{ company: B_NEW, start_time: '05:00', end_time: '08:00' }], { clearSuppression: true });
    const r1 = (await slots(t)).get(slotId(t, 1));
    assert(`${label}: the haul ${kept ? 'keeps B\'s details' : 'starts blank'}`,
      r1 && r1.company === B_NEW && (kept ? sameDesk(r1, B_DESK) : isBlank(r1)), deskOf(r1));
  }

  // ── The Intercompany removal ────────────────────────────────────────────
  console.log('\n[an Intercompany removal stands on an accepted rename, and is lifted on a move]');
  {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await icRemove(e, 2);
    await rename('drp-b', B_NEW);
    await repickB(e);
    await expectKept('B, renamed with proof, keeps its details', e);
    assert('and the removal against its haul stands', await icRemoved(e, 2));
  }
  {
    await reset();
    const e = await typedAB();
    await icRemove(e, 2);
    await insertDustTrackingRows(pgSql, CO, await reload(e), legs('', C));
    const r2 = (await slots(e)).get(slotId(e, 2));
    assert('C put into B\'s slot starts blank', r2 && r2.company === C && isBlank(r2), deskOf(r2));
    assert('and the removal against B\'s haul is lifted off C\'s', !(await icRemoved(e, 2)));
  }

  // ── A failed read ───────────────────────────────────────────────────────
  console.log('\n[a proof read that fails stops the correction before any Dust Tracking row is written]');
  for (const [label, test] of [
    ['the timesheets', text => /FROM timesheet_entries/.test(text) && /DISTINCT job_label, job_id/.test(text)],
    ['the split cards', text => /FROM timesheet_entries/.test(text) && /jsonb_array_elements/.test(text)],
  ]) {
    await reset();
    const e = await typedAB();
    await file('drp-b', B);
    await icRemove(e, 2);
    await rename('drp-b', B_NEW);
    const audits = await auditCount(e);
    let err = null, reads = 0;
    failOn = text => { const hit = test(text); if (hit) reads++; return hit; };
    try { await insertDustTrackingRows(pgSql, CO, await reload(e), legs('', C)); } catch (x) { err = x; }
    failOn = null;
    const rows = await slots(e);
    assert(`(${label}) the read was made and its failure is the correction's`, reads === 1 && !!err, `reads ${reads}, ${err && err.message}`);
    assert(`(${label}) both hauls are as they were`,
      rows.get(slotId(e, 1)) && rows.get(slotId(e, 1)).company === A && sameDesk(rows.get(slotId(e, 1)), A_DESK)
        && rows.get(slotId(e, 2)) && rows.get(slotId(e, 2)).company === B && sameDesk(rows.get(slotId(e, 2)), B_DESK),
      `${deskOf(rows.get(slotId(e, 1)))} / ${deskOf(rows.get(slotId(e, 2)))}`);
    assert(`(${label}) no audit line was written`, (await auditCount(e)) === audits);
    assert(`(${label}) and the Intercompany removal is untouched`, await icRemoved(e, 2));
  }

  {
    // A correction where every stored name is still a customer's on the list
    // needs no proof, so a proof read that would fail is never made.
    await reset();
    const e = await typedAB();
    let reads = 0;
    failOn = text => { const hit = /FROM timesheet_entries/.test(text); if (hit) reads++; return hit; };
    let err = null;
    try {
      await insertDustTrackingRows(pgSql, CO, await reload(e), legs('', B));
      await insertDustTrackingRows(pgSql, CO, await reload(e), legs('', C));
    } catch (x) { err = x; }
    failOn = null;
    const r2 = (await slots(e)).get(slotId(e, 2));
    assert('a correction whose stored names are all still on the list makes no proof read',
      !err && reads === 0 && r2 && r2.company === C && isBlank(r2), `reads ${reads}, ${err && err.message}, ${deskOf(r2)}`);
  }

  // ── The names ───────────────────────────────────────────────────────────
  console.log('\n[a list name with a stray tab or no-break space, tidied later, is the same customer]');
  {
    const names = ['Sample Customer A', '  Sample Customer A  ', 'Sample Customer A\t', '\u00a0Sample Customer A\u00a0',
      'Sample Customer A\r\n', '\u2003Sample Customer A', 'Sample\u00a0Customer A', '', null];
    const rows = await q(`SELECT lower(btrim(coalesce(n, ''), $2)) AS k FROM unnest($1::text[]) WITH ORDINALITY AS t(n, i) ORDER BY i`,
      [names, DUST_NAME_SPACE]);
    const differ = names.filter((n, i) => String(n == null ? '' : n).trim().toLowerCase() !== rows[i].k);
    assert('the SQL reads every name as String.trim() does', differ.length === 0, J(differ));
  }
  for (const [label, typed, tidied] of [['trailing tab', A + '\t', A], ['trailing no-break space', A + '\u00a0', A],
    ['a no-break space typed in later', A, A + '\u00a0']]) {
    await reset();
    await rename('drp-a', typed);
    const e = await file('drp-a', A);         // the label is stored trimmed (safeStr)
    await insertDustTrackingRows(pgSql, CO, e, legs(''), { clearSuppression: true });
    await officeTypes(e, 1, A_DESK);
    const before = (await slots(e)).get(slotId(e, 1));
    await rename('drp-a', tidied);
    // The office corrects the invoice number while payroll's correction is
    // between its read and its write.
    let typedLate = false;
    const racy = (strings, ...values) => {
      if (!typedLate && /INSERT INTO dust_control_entries/.test(strings.join(' ')) && values.includes(slotId(e, 1))) {
        typedLate = true;
        return q(`UPDATE dust_control_entries SET inv_number = 'INV-A1-R' WHERE company_code = $1 AND id = $2`, [CO, slotId(e, 1)])
          .then(() => pgSql(strings, ...values));
      }
      return pgSql(strings, ...values);
    };
    await insertDustTrackingRows(racy, CO, await reload(e), legs(''));
    const r1 = (await slots(e)).get(slotId(e, 1));
    assert(`(${label}) the row was written under the name as the list held it`, before && before.company === typed, J(before && before.company));
    assert(`(${label}) after the list's change, it keeps the office's details and the invoice number typed mid-correction`,
      typedLate && r1 && r1.company === tidied && r1.material === 'Mag Chloride' && r1.inv_number === 'INV-A1-R' && r1.inv_status === 'paid', deskOf(r1));
    assert(`(${label}) and no change of customer is logged`, !(await lastChange(e, 1)), J(await lastChange(e, 1)));
  }

  {
    // B was on the list with a trailing no-break space, its day's Tracking
    // row took the name so, and B was later renamed; payroll corrects the day
    // (B's slot now under its new name) while the office corrects the invoice
    // number.
    await reset();
    await rename('drp-b', B + '\u00a0');
    const e = await file('drp-b', B);          // the label is stored trimmed (safeStr)
    await insertDustTrackingRows(pgSql, CO, e, legs('', A), { clearSuppression: true });
    await officeTypes(e, 1, B_DESK);
    await officeTypes(e, 2, A_DESK);
    await rename('drp-b', B_NEW);
    let typedLate = false;
    const racy = (strings, ...values) => {
      if (!typedLate && /INSERT INTO dust_control_entries/.test(strings.join(' ')) && values.includes(slotId(e, 1))) {
        typedLate = true;
        return q(`UPDATE dust_control_entries SET inv_number = 'INV-B2-R' WHERE company_code = $1 AND id = $2`, [CO, slotId(e, 1)])
          .then(() => pgSql(strings, ...values));
      }
      return pgSql(strings, ...values);
    };
    const was = (await slots(e)).get(slotId(e, 1));
    await insertDustTrackingRows(racy, CO, await reload(e), legs('', A));
    const r2 = (await slots(e)).get(slotId(e, 1));
    assert('a renamed customer whose old list name had a no-break space keeps the invoice number typed mid-correction',
      was && was.company === B + '\u00a0' && typedLate && r2 && r2.company === B_NEW && r2.inv_number === 'INV-B2-R'
        && r2.material === 'Calcium', `${J(was && was.company)} ${deskOf(r2)}`);
  }

  // ── The real handlers ───────────────────────────────────────────────────
  // A Dust day the driver filed for A, approved by payroll through the real
  // approve as two hauls, A then B, with the office's details typed on each.
  const legsBody = names => ({
    trucking: { division: '', unit: V1, rows: names.map((c, i) => ({ start_time: `${String(5 + 5 * i).padStart(2, '0')}:00`,
      end_time: `${String(10 + 5 * i).padStart(2, '0')}:00`, ...(c ? { company: c } : {}) })) },
    dust: { rows: names.map((c, i) => ({ dest: 'dust', start_time: `${String(5 + 5 * i).padStart(2, '0')}:00`,
      end_time: `${String(10 + 5 * i).padStart(2, '0')}:00`, gallons_ub: 1000, vehicle1: V1, vehicle2: '', ...(c ? { company: c } : {}) })) },
  });
  async function approvedAB(jobId = 'drp-a', label = A) {
    const e = await file(jobId, label, { status: 'submitted' });
    const a = await call('POST', { action: 'approve', id: String(e.id) }, legsBody([null, B]), U.PAYROLL);
    if (a.statusCode !== 200) throw new Error('setup approve failed: ' + show(a));
    await officeTypes(e, 1, A_DESK);
    await officeTypes(e, 2, B_DESK);
    return e;
  }
  const draftVia = (who, label, jobId) => call('POST', {}, { entry_type: 'daily', work_date: nextDate(), division: 'dust',
    job_id: jobId, job_label: label, start_time: '06:00', end_time: '16:00', truck_unit: V1, supervisor_name: 'Sample Supervisor' }, U[who]);

  console.log('\n[a Timesheet-only login\'s Dust draft proves nothing to payroll\'s next correction]');
  {
    await reset();
    const e = await approvedAB();
    await rename('drp-b', B_NEW);
    const d = await draftVia('TS_ONLY', B, 'drp-b');
    const [drafted] = await q(`SELECT status, job_label, job_id FROM timesheet_entries WHERE company_code = $1 AND user_id = $2`, [CO, U.TS_ONLY.id]);
    assert('the Timesheet-only login files a Dust draft under B\'s old name, with B\'s id',
      d.statusCode === 200 && drafted && drafted.status === 'draft' && drafted.job_label === B && drafted.job_id === 'drp-b', `${show(d)} ${J(drafted)}`);
    const r = await call('POST', { action: 'resplit', id: String(e.id) }, legsBody([null, B_NEW]), U.PAYROLL);
    assert('payroll\'s Edit Row goes through', r.statusCode === 200, show(r));
    await expectBlank('B, re-picked by its new name, starts blank: the draft is no proof, B\'s details are in the audit log', e);
  }
  {
    // The control: the same correction with a timesheet payroll approved.
    await reset();
    const e = await approvedAB();
    await rename('drp-b', B_NEW);
    await file('drp-b', B);
    const r = await call('POST', { action: 'resplit', id: String(e.id) }, legsBody([null, B_NEW]), U.PAYROLL);
    assert('(control) with an approved timesheet under the old name, Edit Row goes through', r.statusCode === 200, show(r));
    await expectKept('(control) and B keeps its details', e);
  }
  {
    // The proof read fails during payroll's Edit Row: the correction is
    // refused, and the day's Dust Tracking rows, their audit log and the
    // Intercompany removal are as they were. (Truck Tracking and the entry's
    // unit are written before the Dust rows, and the refusal says so.)
    await reset();
    const e = await approvedAB();
    await rename('drp-b', B_NEW);
    await file('drp-b', B);
    await icRemove(e, 2);
    const audits = await auditCount(e);
    let reads = 0;
    failOn = text => { const hit = /FROM timesheet_entries/.test(text) && /jsonb_array_elements|DISTINCT job_label, job_id/.test(text); if (hit) reads++; return hit; };
    const r = await call('POST', { action: 'resplit', id: String(e.id) }, legsBody([null, C]), U.PAYROLL);
    failOn = null;
    const rows = await slots(e);
    assert('(failed proof read) payroll\'s Edit Row is refused', reads >= 1 && r.statusCode !== 200, `reads ${reads}, ${show(r)}`);
    assert('(failed proof read) both hauls keep their customers and details',
      rows.get(slotId(e, 1)) && rows.get(slotId(e, 1)).company === A && sameDesk(rows.get(slotId(e, 1)), A_DESK)
        && rows.get(slotId(e, 2)) && rows.get(slotId(e, 2)).company === B && sameDesk(rows.get(slotId(e, 2)), B_DESK),
      `${deskOf(rows.get(slotId(e, 1)))} / ${deskOf(rows.get(slotId(e, 2)))}`);
    assert('(failed proof read) no audit line is written and the Intercompany removal stands',
      (await auditCount(e)) === audits && await icRemoved(e, 2));
  }
  {
    // A renamed customer the day's own approved timesheet proves; the draft
    // names its old name with another customer's id.
    await reset();
    const e = await approvedAB();
    await rename('drp-a', A_NEW);
    const d = await draftVia('TS_ONLY', A, 'drp-c');
    assert('the Timesheet-only login files a draft under A\'s old name with C\'s id', d.statusCode === 200, show(d));
    const r = await call('POST', { action: 'resplit', id: String(e.id) }, legsBody([null, B]), U.PAYROLL);
    assert('payroll\'s Edit Row goes through', r.statusCode === 200, show(r));
    const r1 = (await slots(e)).get(slotId(e, 1));
    assert('A keeps its details under its new name: the draft does not make the proof ambiguous',
      r1 && r1.company === A_NEW && sameDesk(r1, A_DESK), deskOf(r1));
  }

  console.log('\n[a customer reached only through a Turf day\'s split card keeps its details across a rename]');
  const splitRow = (jobId, label) => ({ cost_code: '', sub_code: '', labor_hours: 10, equip_hours: 0, quantity: 0,
    dest: { division: 'dust', job_id: jobId, job_label: label, dust: { dest: 'dust', start_time: '06:00', end_time: '16:00', vehicle1: V1 } } });
  async function approvedTurfToB(split = [splitRow('drp-b', B)]) {
    const t = await file('drp-turf-1', 'Sample Turf Job', { division: 'turf', status: 'submitted' });
    const a = await call('POST', { action: 'approve', id: String(t.id) }, { split }, U.PAYROLL);
    if (a.statusCode !== 200) throw new Error('setup turf approve failed: ' + show(a));
    const r = (await slots(t)).get(slotId(t, 1));
    if (!r || r.company !== B) throw new Error('the card posted no Dust row for B: ' + deskOf(r));
    await officeTypes(t, 1, B_DESK);
    return t;
  }
  {
    await reset();
    const t = await approvedTurfToB();
    await rename('drp-b', B_NEW);
    const r = await call('POST', { action: 'resplit', id: String(t.id) }, { split: [splitRow('drp-b', B_NEW)] }, U.PAYROLL);
    assert('payroll\'s Edit Split, routing the haul to B by its new name, goes through', r.statusCode === 200, show(r));
    const r1 = (await slots(t)).get(slotId(t, 1));
    assert('the Dust haul keeps B\'s details', r1 && r1.company === B_NEW && sameDesk(r1, B_DESK), deskOf(r1));
    assert('and the audit log records the change of name only', nameOnly(await lastChange(t, 1), B, B_NEW), J(await lastChange(t, 1)));
    const [st] = await q(`SELECT split_destinations FROM timesheet_entries WHERE id = $1`, [t.id]);
    assert('the stored card now names B\'s new name', J(st.split_destinations).includes(B_NEW), J(st.split_destinations));
  }
  {
    // Another Turf day's card proves it for a Dust day's haul too.
    await reset();
    await approvedTurfToB();
    const e = await approvedAB('drp-c', C);
    await rename('drp-b', B_NEW);
    const r = await call('POST', { action: 'resplit', id: String(e.id) }, legsBody([null, B_NEW]), U.PAYROLL);
    assert('payroll\'s Edit Row on a Dust day goes through', r.statusCode === 200, show(r));
    await expectKept('B, known only from a Turf day\'s split card, keeps its details on the Dust day', e);
  }
  {
    // Routed to another customer instead: a move.
    await reset();
    const t = await approvedTurfToB();
    await rename('drp-b', B_NEW);
    const r = await call('POST', { action: 'resplit', id: String(t.id) }, { split: [splitRow('drp-c', C)] }, U.PAYROLL);
    assert('payroll\'s Edit Split routing the haul to C goes through', r.statusCode === 200, show(r));
    const r1 = (await slots(t)).get(slotId(t, 1));
    const ch = (await lastChange(t, 1)) || {};
    assert('C starts blank, and B\'s details are in the audit log',
      r1 && r1.company === C && isBlank(r1) && ch.inv_number && ch.inv_number.from === 'INV-B2', `${deskOf(r1)} ${J(ch)}`);
  }

  console.log('\n[an Edit Split that fails after saving its card still keeps B\'s details at payroll\'s retry]');
  // Edit Split saves the new card, under B's new name, before it writes any
  // row. A first try that fails after that leaves the stored card naming the
  // new name, so the retry's entry no longer holds the card that named the
  // old one; the split payroll last accepted still does.
  const homeRow = { cost_code: '01-100', sub_code: '', labor_hours: 5, equip_hours: 0, quantity: 0 };
  for (const [label, test, split] of [
    ['the split cards\' proof read', text => /FROM timesheet_entries/.test(text) && /jsonb_array_elements/.test(text),
      name => [splitRow('drp-b', name)]],
    ['the timesheets\' proof read', text => /FROM timesheet_entries/.test(text) && /DISTINCT job_label, job_id/.test(text),
      name => [splitRow('drp-b', name)]],
    ['the Turf row\'s own insert', text => /INSERT INTO daily_tracking/.test(text),
      name => [{ ...homeRow }, { ...splitRow('drp-b', name), labor_hours: 5 }]],
  ]) {
    await reset();
    const t = await approvedTurfToB(split(B));
    await rename('drp-b', B_NEW);
    let hits = 0;
    failOn = text => { const hit = test(text); if (hit) hits++; return hit; };
    const r1 = await call('POST', { action: 'resplit', id: String(t.id) }, { split: split(B_NEW) }, U.PAYROLL);
    failOn = null;
    const mid = (await slots(t)).get(slotId(t, 1));
    const [st] = await q(`SELECT split_destinations FROM timesheet_entries WHERE id = $1`, [t.id]);
    assert(`(${label} fails) the first Edit Split is refused with its new card already saved, the Dust row as it was`,
      hits >= 1 && r1.statusCode === 500 && J(st.split_destinations).includes(B_NEW)
        && mid && mid.company === B && sameDesk(mid, B_DESK), `hits ${hits}, ${show(r1)}, ${deskOf(mid)}`);
    const r2 = await call('POST', { action: 'resplit', id: String(t.id) }, { split: split(B_NEW) }, U.PAYROLL);
    assert(`(${label} fails) payroll's retry goes through`, r2.statusCode === 200, show(r2));
    const r = (await slots(t)).get(slotId(t, 1));
    const ch = await lastChange(t, 1);
    assert(`(${label} fails) the retry keeps B's details under its new name and logs its change of name only`,
      r && r.company === B_NEW && sameDesk(r, B_DESK) && nameOnly(ch, B, B_NEW), `${deskOf(r)} audit ${J(ch)}`);
  }

  await teardown();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error('FATAL', err);
  try { await teardown(); await pool.end(); } catch { /* ok */ }
  process.exit(1);
});
