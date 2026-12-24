#!/usr/bin/env node
'use strict';
/**
 * Daily entries: a text too long for its column, and a division no daily
 * entry is kept in, each answered 400 in plain words with nothing written,
 * never the database's own words (api/daily-rows.js, api/lib/daily-row-ops.js),
 * against a real Postgres through the real handler.
 *
 *   1  the payroll arm of a save: a code too long, named; a field it does not
 *      write is not looked at
 *   2  a save with its job (a new row and a stored one): every bounded column
 *      named by the page's name for it, the first in column order
 *   3  a save with no job: the PO # (50 characters)
 *   4  new rows: a batch of 60 with one too long writes none of them; the
 *      first row as sent is named
 *   5  a live column narrower than the schema: the plain words, nothing
 *      written, the batches in one transaction
 *   6  a machine renamed to a longer name through the register's alias: the
 *      field edit, the save and new rows
 *   7  a division no daily entry is kept in (Quarry, a driver's, Payroll), at
 *      every level: refused before anything is read or written
 *   8  the divisions kept are the database's own rule
 *   9  counted as Postgres counts: a tab, a no-break space or a line break
 *      past the limit refused; plain spaces past it, and 255 emoji, saved;
 *      the field edit the same
 *  10  too long and too large at once; below level 3, the units hold still
 *      answers first on a save
 *  11  a text with a hidden character (a NUL, from a paste or an import):
 *      named the same way on every path, nothing written; one in a place no
 *      column names (the row's id) in plain words too
 *  12  two saves of new rows at once that share rows in another order: both
 *      saved (the one Postgres stops is sent once more), every row once
 * In 1 to 4 a text refused is refused before any write is sent. Guards:
 * ordinary saves, the too-large answers and the units hold as they were; no
 * 409 from a save; Dust, Trucking and Intercompany as they were; a read and a
 * delete where no daily entry is kept as they were; the database's own
 * refusal of a division keeps its 500, in plain words.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-daily-text-length-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql). It
 *      narrows two columns and the division rule of daily_tracking for a
 *      moment, and puts them back.
 *
 * Invented, round data only: company TXL, jobs job-a and the like, "Test
 * Worker One", "Test Loader", PO-0100.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'daily-text-length-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
const pool = new Pool({ connectionString: URL_, max: 6 });

// The driver as the neon driver is: a statement is sent when awaited, and
// sql.transaction sends a list of them as one transaction, on a connection of
// its own. Every statement sent is logged (LOG), and each transaction's size
// (TX). TX_STEP, when set, is awaited after each statement of a transaction
// (section 12 holds two transactions in step with it).
const LOG = [], TX = [];
let TX_STEP = null;
async function exec(text, params) {
  LOG.push(text);
  return (await pool.query(text, params)).rows;
}
function lazy(text, params) {
  let p = null;
  const run = () => (p || (p = exec(text, params)));
  return { _text: text, _params: params, then: (a, b) => run().then(a, b), catch: b => run().catch(b), finally: f => run().finally(f) };
}
const SQL = (strings, ...values) => {
  if (typeof strings === 'string') return lazy(strings, values[0] || []);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return lazy(text, values);
};
SQL.transaction = async queries => {
  const list = typeof queries === 'function' ? queries(SQL) : queries;
  TX.push(list.length);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = [];
    for (let i = 0; i < list.length; i++) {
      LOG.push(list[i]._text);
      out.push((await c.query(list[i]._text, list[i]._params)).rows);
      if (TX_STEP) await TX_STEP(list, i);
    }
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { c.release(); }
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => SQL };
  return origLoad.apply(this, arguments);
};

const jwt       = require('jsonwebtoken');
const dailyRows = require(path.join(ROOT, 'api/daily-rows.js'));
const rowOps    = require(path.join(ROOT, 'api/lib/daily-row-ops.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const CO = 'TXL';
const TOO_LARGE = 'A number in this change is too large to store on a daily entry.';
const NO_DAILY = 'Daily entries are not kept for this division.';
const GENERIC = 'A text in this change is too long to store on a daily entry.';
const HIDDEN = 'A text in this change has a hidden character that cannot be stored on a daily entry.';
const hidden = label => `The ${label} has a hidden character that cannot be stored on a daily entry.`;
const NOT_STORED = 'The server could not store this daily entry right now.';
// A write to daily_tracking sent (a refused text is refused before any).
const wrote = () => LOG.filter(t => /INSERT\s+INTO\s+daily_tracking|UPDATE\s+daily_tracking\s+SET/i.test(t));
const long = (n, ch = 'X') => ch.repeat(n);
const words = (label, max) => `The ${label} is too long (${max} characters at most).`;
// The database's own words never reach the page.
const dbWords = body => /value too long|character varying|violates|constraint|daily_tracking|byte sequence|encoding|0x00|deadlock/i.test(JSON.stringify(body || {}));
const plain400 = (r, detail) => r.statusCode === 400 && r.body && r.body.error === 'Invalid' && r.body.detail === detail && !dbWords(r.body);

// ── Who signs in ─────────────────────────────────────────────────────────
const ALL = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', dust: 'admin', trucking: 'admin', intercompany: 'admin' };
const PEOPLE = {
  admin: ['test.txl.admin', 'admin',  ALL],
  t_l3:  ['test.txl.l3',    'level3', { turf: 'level3' }],
  t_l2:  ['test.txl.l2',    'level2', { turf: 'level2' }],
  q_l3:  ['test.txl.ql3',   'level3', { turf: 'level3', quarry: 'level3', payroll: 'level3' }],
  d_l3:  ['test.txl.dl3',   'level3', { driver: 'level3' }],
  d_l1:  ['test.txl.dl1',   'level1', { driver: 'level1' }],
  plat:  ['test.txl.plat',  'admin',  null, true],
};
const TOKENS = {}, USER_IDS = {};
async function wipe() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM equipment_aliases WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM timesheet_entries WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
async function seedJob(division, id) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [`${CO}:${PREFIX[division]}${id}`, JSON.stringify({ id, 'project-name': 'Test ' + id, name: 'Test ' + id, status: 'In Progress', prevailing_wage: false, dailyRows: [] })]);
}
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co Text', $2)`,
    [CO, '{turf,paving,kiewit,mansio,dust,trucking,intercompany,quarry,payroll,driver}']);
  for (const [key, [username, role, roles, platform]] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, role, roles ? JSON.stringify(roles) : null, Boolean(platform)]))[0].id;
    USER_IDS[key] = id;
    TOKENS[key] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role }, process.env.JWT_SECRET);
  }
  await seedJob('turf', 'job-a');
  await seedJob('mansio', 'job-m');
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`${CO}:fct_lists`, JSON.stringify({ employees: [{ name: 'Test Worker One', job_class: 'Laborer', non_prevailing_rate: 40, prevailing_rate: 60 }],
      equipment: [{ name: 'Test Loader', unit_cost: 100 }] })]);
}

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
const PUT_STATUSES = [];
async function call(method, url, body, as = 'admin') {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as], 'x-fct-page-rev': '8', referer: 'https://app.example.test/tracker.html' } };
  await quietly(() => dailyRows(req, res));
  if (method === 'PUT') PUT_STATUSES.push(res.statusCode);
  return res;
}
// A row as a job page sends it: every key, blanks where nothing was typed.
const ROW = (id, extra) => Object.assign({ id, date: '2026-12-01', field_type: '', employee: 'Test Worker One', cost_code: 'Labor',
  sub_code: 'Install', job_class: 'Laborer', rate: '40', labor_hours: '8', equipment: '', equip_unit_cost: '', equip_hours: '',
  material: '', supplier: '', po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '10' }, extra || {});
const put = (id, row, { projectId = 'job-a', division = 'turf', as = 'admin' } = {}) =>
  call('PUT', `/api/daily-rows?division=${division}&id=${encodeURIComponent(id)}`,
    Object.assign({ row: Object.assign({ id }, row) }, projectId == null ? {} : { projectId }), as);
const post = (rows, { projectId = 'job-a', division = 'turf', as = 'admin' } = {}) =>
  call('POST', `/api/daily-rows?division=${division}`, { projectId, rows }, as);
let ridN = 0;
const patch = (id, fields, { division = 'turf', as = 'admin', rid = `test-txl-${++ridN}` } = {}) =>
  call('PATCH', `/api/daily-rows?division=${division}&id=${encodeURIComponent(id)}`, { rid, fields }, as);
const remove = (id, { division = 'turf', as = 'admin', rid = `test-txl-${++ridN}` } = {}) =>
  call('POST', `/api/daily-rows?division=${division}&action=remove`, { rid, id }, as);

async function sqlRow(id, over = {}) {
  const o = Object.assign({ job: 'job-a', division: 'turf', employee: 'Test Worker One', cost: 'Labor', sub: 'Install', cls: 'Laborer',
    supplier: null, po: null, equipment: null, ts: null }, over);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, job_class,
             labor_hours, rate, quantity, supplier, po_num, equipment, timesheet_entry_id, updated_at)
           VALUES ($1, $2, $3, $4, '2026-12-01', $5, $6, $7, $8, 8, 40, 10, $9, $10, $11, $12, NOW() - interval '1 hour')`,
    [id, o.job, CO, o.division, o.employee, o.cost, o.sub, o.cls, o.supplier, o.po, o.equipment, o.ts]);
}
const rowById = async id => (await q('SELECT *, updated_at::text AS v FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;
const countIds = async ids => Number((await q('SELECT count(*)::int AS n FROM daily_tracking WHERE company_code = $1 AND row_id = ANY($2)', [CO, ids]))[0].n);
async function payrollRow(id) {
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'test.txl.l3', 'daily', '2026-12-01') RETURNING id`, [CO, USER_IDS.t_l3]);
  const rid = `ts${ts.id}-1-0-${id}`;
  await sqlRow(rid, { ts: ts.id });
  return rid;
}
// What a stored row holds that a refused save must leave as it was.
const sameRow = (a, b) => Boolean(a && b) && ['employee', 'cost_code', 'sub_code', 'job_class', 'supplier', 'po_num', 'equipment', 'field_type', 'v']
  .every(k => String(a[k]) === String(b[k]));

async function section(title, fn) {
  console.log('\n' + title);
  const p0 = passed, f0 = failed;
  try { await fn(); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err)); }
  console.log(`  (${passed - p0} passed, ${failed - f0} failed)`);
}
async function quietly(fn) {
  const e = console.error, w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
}

(async () => {
  await setUp();

  await section('[1] the payroll arm of a save: a code too long, named; nothing written', async () => {
    const id = await payrollRow(1);
    const before = await rowById(id);
    LOG.length = 0;
    let r = await put(id, ROW(id, { cost_code: long(256) }), { as: 't_l3' });
    ok('a Cost Code of 256 characters: 400 "The Cost Code is too long (255 characters at most)."', plain400(r, words('Cost Code', 255)), r);
    ok('…refused before its write is sent (no UPDATE of the row)', wrote().length === 0, wrote().map(t => t.replace(/\s+/g, ' ').slice(0, 60)));
    ok('…not the database\'s words, and the row as it was', !dbWords(r.body) && sameRow(await rowById(id), before), [r.body, await rowById(id)]);
    r = await put(id, ROW(id, { employee: long(300), sub_code: long(256) }), { as: 't_l3' });
    ok('an Employee of 300 (not written by this save) and a Sub Code of 256: the Sub Code named', plain400(r, words('Sub Code', 255)), r);
    r = await put(id, ROW(id, { job_class: long(256) }), { as: 't_l3' });
    ok('a Job Class of 256: named', plain400(r, words('Job Class', 255)), r);
    ok('…the row as it was through all three', sameRow(await rowById(id), before), await rowById(id));
    r = await put(id, ROW(id, { employee: long(300), cost_code: long(255), sub_code: 'Install', job_class: 'Laborer' }), { as: 't_l3' });
    const after = await rowById(id);
    ok('(guard) a Cost Code of 255 and a long Employee it does not write: saved as before (200, partial)',
      r.statusCode === 200 && r.body.partial === true && after.cost_code.length === 255 && after.employee === 'Test Worker One', [r.body, after && after.employee]);
  });

  await section('[2] a save with its job: each column named by the page\'s name for it, nothing written', async () => {
    const cases = [['field_type', 'Field Type', 255], ['employee', 'Employee', 255], ['cost_code', 'Cost Code', 255], ['sub_code', 'Sub Code', 255],
      ['job_class', 'Job Class', 255], ['equipment', 'Equipment', 255], ['supplier', 'Supplier', 255], ['po_num', 'PO #', 50]];
    await sqlRow('tl-ex1');
    const before = await rowById('tl-ex1');
    for (const [k, label, max] of cases) {
      const fresh = await put('tl-new-' + k, ROW('tl-new-' + k, { [k]: long(max + 1) }), { as: 't_l3' });
      ok(`a new row, ${label} of ${max + 1}: 400 "${words(label, max)}", not added`, plain400(fresh, words(label, max)) && !(await rowById('tl-new-' + k)), fresh);
      LOG.length = 0;
      const stored = await put('tl-ex1', ROW('tl-ex1', { [k]: long(max + 1) }), { as: 't_l3' });
      ok(`a stored row, ${label} of ${max + 1}: the same, the row as it was, no write sent`,
        plain400(stored, words(label, max)) && sameRow(await rowById('tl-ex1'), before) && wrote().length === 0, [stored.body, wrote().length]);
    }
    const ftEmp = await put('tl-ex1', ROW('tl-ex1', { employee: long(256), field_type: long(256) }), { as: 't_l3' });
    ok('a Field Type and an Employee both too long: the Field Type (first in column order) named', plain400(ftEmp, words('Field Type', 255)), ftEmp);
    const two = await put('tl-ex1', ROW('tl-ex1', { supplier: long(256), equipment: long(256), employee: long(256) }), { as: 't_l3' });
    ok('three too long: the first in column order (Employee) named', plain400(two, words('Employee', 255)), two);
    const l2 = await put('tl-ex1', ROW('tl-ex1', { employee: long(256), rate: '', equip_unit_cost: '' }), { as: 't_l2' });
    ok('at level 2 (its money the server\'s): the same answer, the row as it was', plain400(l2, words('Employee', 255)) && sameRow(await rowById('tl-ex1'), before), l2);
  });

  await section('[3] a save with no job: the PO # of 51 characters', async () => {
    await sqlRow('tl-nj1', { po: 'PO-0100' });
    const before = await rowById('tl-nj1');
    LOG.length = 0;
    const r = await put('tl-nj1', ROW('tl-nj1', { po_num: long(51, '9') }), { projectId: null, as: 't_l3' });
    ok('400 "The PO # is too long (50 characters at most).", the row as it was, no write sent',
      plain400(r, words('PO #', 50)) && sameRow(await rowById('tl-nj1'), before) && wrote().length === 0, [r.body, wrote().length]);
    const e = await put('tl-nj1', ROW('tl-nj1', { employee: long(256) }), { projectId: null, as: 't_l3' });
    ok('an Employee of 256 the same way', plain400(e, words('Employee', 255)) && sameRow(await rowById('tl-nj1'), before), e);
  });

  await section('[4] new rows: a batch with one too long writes none; the first row as sent named', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `tl-b${i + 1}`);
    const rows = ids.map((id, i) => ROW(id, i === 54 ? { supplier: long(256) } : {}));
    TX.length = 0;
    LOG.length = 0;
    const r = await post(rows, { as: 't_l3' });
    ok('60 rows, the 55th with a Supplier of 256: 400 "The Supplier is too long (255 characters at most)."', plain400(r, words('Supplier', 255)), r);
    ok('…refused before any batch is sent', wrote().length === 0 && TX.length === 0, [wrote().length, TX]);
    ok('…none of the 60 written', (await countIds(ids)) === 0, await countIds(ids));
    const three = await post([ROW('tl-c1'), ROW('tl-c2', { po_num: long(51, '9') }), ROW('tl-c3', { employee: long(300) })], { as: 't_l3' });
    ok('three rows, the 2nd with a long PO #, the 3rd a long Employee: the 2nd\'s PO # named, none written',
      plain400(three, words('PO #', 50)) && (await countIds(['tl-c1', 'tl-c2', 'tl-c3'])) === 0, three);
    const l2 = await post([ROW('tl-c4', { rate: '', equip_unit_cost: '', field_type: long(256) })], { as: 't_l2' });
    ok('one row at level 2, a Field Type of 256: named, not written', plain400(l2, words('Field Type', 255)) && (await countIds(['tl-c4'])) === 0, l2);
    TX.length = 0;
    const good = await post(ids.map(id => ROW(id)), { as: 't_l3' });
    ok('the same 60 with nothing too long: all written as before, the two batches now in one transaction',
      good.statusCode === 200 && good.body.inserted === 60 && (await countIds(ids)) === 60 && TX.length === 1 && TX[0] === 2, [good.body, TX]);
  });

  await section('[5] a live column narrower than the schema: plain words, nothing written', async () => {
    await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND (char_length(supplier) > 100 OR char_length(sub_code) > 100)`, [CO]);
    await q('ALTER TABLE daily_tracking ALTER COLUMN supplier TYPE VARCHAR(100)');
    await q('ALTER TABLE daily_tracking ALTER COLUMN sub_code TYPE VARCHAR(100)');
    try {
      const ids = Array.from({ length: 60 }, (_, i) => `tl-n${i + 1}`);
      TX.length = 0;
      let r = await post(ids.map((id, i) => ROW(id, i === 54 ? { supplier: long(150) } : {})), { as: 't_l3' });
      ok('60 rows, the 55th\'s Supplier past the live column: 400 in plain words', plain400(r, GENERIC), r);
      ok('…none of the 60 written (the batches were one transaction)', (await countIds(ids)) === 0 && TX.length === 1, [await countIds(ids), TX]);
      r = await post([ROW('tl-n91'), ROW('tl-n92', { supplier: long(150) })], { as: 't_l3' });
      ok('two rows in one batch: the same, neither written', plain400(r, GENERIC) && (await countIds(['tl-n91', 'tl-n92'])) === 0, r);
      await sqlRow('tl-n-ex');
      const before = await rowById('tl-n-ex');
      r = await put('tl-n-ex', ROW('tl-n-ex', { supplier: long(150) }), { as: 't_l3' });
      ok('a save with its job: the same, the row as it was', plain400(r, GENERIC) && sameRow(await rowById('tl-n-ex'), before), r);
      r = await put('tl-n-ex', ROW('tl-n-ex', { supplier: long(150) }), { projectId: null, as: 't_l3' });
      ok('a save with no job: the same, the row as it was', plain400(r, GENERIC) && sameRow(await rowById('tl-n-ex'), before), r);
      r = await put('tl-n-new', ROW('tl-n-new', { supplier: long(150) }), { as: 't_l3' });
      ok('a new row: the same, not added', plain400(r, GENERIC) && !(await rowById('tl-n-new')), r);
      const pid = await payrollRow(5);
      const pBefore = await rowById(pid);
      r = await put(pid, ROW(pid, { sub_code: long(150) }), { as: 't_l3' });
      ok('the payroll arm: the same, the row as it was', plain400(r, GENERIC) && sameRow(await rowById(pid), pBefore), r);
      r = await patch('tl-n-ex', { supplier: long(150) }, { as: 't_l3' });
      ok('the field edit: the same, the row as it was', plain400(r, GENERIC) && sameRow(await rowById('tl-n-ex'), before), r);
    } finally {
      await q('ALTER TABLE daily_tracking ALTER COLUMN supplier TYPE VARCHAR(255)');
      await q('ALTER TABLE daily_tracking ALTER COLUMN sub_code TYPE VARCHAR(255)');
    }
    const cols = await q(`SELECT column_name, character_maximum_length AS n FROM information_schema.columns
                          WHERE table_name = 'daily_tracking' AND column_name IN ('supplier', 'sub_code')`);
    ok('(the two columns put back to 255)', cols.length === 2 && cols.every(c => Number(c.n) === 255), cols);
  });

  await section('[6] a machine renamed to a longer name through the register\'s alias', async () => {
    await q(`INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name) VALUES ($1, 'turf', 'test old loader', 'Test Old Loader', $2)`,
      [CO, long(300, 'L')]);
    await sqlRow('tl-al1');
    const before = await rowById('tl-al1');
    const rid = `test-txl-alias-${Date.now()}`;
    let r = await patch('tl-al1', { equipment: 'Test Old Loader' }, { rid });
    ok('the field edit: 400 "The Equipment is too long (255 characters at most).", the row as it was',
      plain400(r, words('Equipment', 255)) && sameRow(await rowById('tl-al1'), before), r);
    const receipt = await q(`SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_req' AND record_id = $2`, [CO, rid]);
    ok('…no receipt left for it', receipt.length === 0, receipt);
    r = await put('tl-al1', ROW('tl-al1', { equipment: 'Test Old Loader' }));
    ok('a save: the same', plain400(r, words('Equipment', 255)) && sameRow(await rowById('tl-al1'), before), r);
    r = await post([ROW('tl-al2', { equipment: 'Test Old Loader' })]);
    ok('a new row: the same, not added', plain400(r, words('Equipment', 255)) && !(await rowById('tl-al2')), r);
    await q('DELETE FROM equipment_aliases WHERE company_code = $1', [CO]);
  });

  await section('[7] a division no daily entry is kept in: refused before anything is read or written', async () => {
    const authOnly = list => list.filter(t => !/FROM\s+users\s+u\s+JOIN\s+companies/i.test(t));
    const cases = [['q_l3', 'quarry'], ['q_l3', 'payroll'], ['d_l3', 'driver'], ['d_l1', 'driver'], ['plat', 'quarry'], ['plat', 'executive'], ['plat', 'scheduler']];
    for (const [as, division] of cases) {
      const tries = {
        'a save with its job': () => put('tl-q1', ROW('tl-q1'), { division, as, projectId: 'job-q' }),
        'a save with no job': () => put('tl-q1', ROW('tl-q1'), { division, as, projectId: null }),
        'new rows': () => post([ROW('tl-q2')], { division, as, projectId: 'job-q' }),
        'a remove': () => remove('tl-q1', { division, as }),
        'a field edit': () => patch('tl-q1', { quantity: 5 }, { division, as }),
      };
      for (const [what, fn] of Object.entries(tries)) {
        LOG.length = 0;
        const r = await fn();
        const after = authOnly(LOG);
        ok(`${division}, ${as}, ${what}: 400 "${NO_DAILY}", no statement after the sign-in`,
          plain400(r, NO_DAILY) && after.length === 0, [r.statusCode, r.body, after.map(t => t.replace(/\s+/g, ' ').slice(0, 80))]);
      }
    }
    ok('…and nothing stored there', (await countIds(['tl-q1', 'tl-q2'])) === 0);
    const read = await call('GET', '/api/daily-rows?division=quarry&projectId=job-q', null, 'q_l3');
    ok('(guard) a read there answers as before (200, no rows)', read.statusCode === 200 && Array.isArray(read.body.rows) && read.body.rows.length === 0, read.body);
    const del = await call('DELETE', '/api/daily-rows?division=quarry&id=tl-q1', null, 'q_l3');
    ok('(guard) a delete there answers as before (200, ok)', del.statusCode === 200 && del.body && del.body.ok === true, [del.statusCode, del.body]);
    const none = await put('tl-q3', ROW('tl-q3'), { division: 'quarry', as: 't_l3' });
    ok('(guard) a login with no access there: 403 first, as before', none.statusCode === 403, none.body);
  });

  await section('[8] the divisions kept are the database\'s own rule', async () => {
    const file = fs.readFileSync(path.join(ROOT, 'neon-schema.sql'), 'utf8');
    const lines = file.match(/ADD\s+CONSTRAINT\s+daily_tracking_division_chk\s+CHECK\s*\(division IN \(([^)]*)\)\)/g) || [];
    const last = lines.length ? lines[lines.length - 1] : '';
    const inFile = (last.match(/'([a-z_]+)'/g) || []).map(s => s.slice(1, -1)).sort();
    const kept = Array.isArray(rowOps.DAILY_DIVISIONS) ? rowOps.DAILY_DIVISIONS.slice().sort() : null;
    ok('the list in code is the schema\'s CHECK, word for word', kept && inFile.length > 0 && JSON.stringify(kept) === JSON.stringify(inFile), [kept, inFile]);
    const live = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'daily_tracking_division_chk'`);
    const inDb = ((live[0] && live[0].def) || '').match(/'([a-z_]+)'/g) || [];
    ok('…and this database\'s', kept && JSON.stringify(inDb.map(s => s.slice(1, -1)).sort()) === JSON.stringify(kept), [inDb, kept]);
  });

  await section('[9] counted as Postgres counts', async () => {
    await sqlRow('tl-w1');
    const before = await rowById('tl-w1');
    for (const [name, ch] of [['a tab', '\t'], ['a no-break space', '\u00a0'], ['a line break', '\n']]) {
      const v = long(255) + ch;
      let r = await put('tl-w1', ROW('tl-w1', { employee: v }));
      ok(`255 characters and ${name}: a save refused, named, the row as it was`, plain400(r, words('Employee', 255)) && sameRow(await rowById('tl-w1'), before), r);
      r = await post([ROW('tl-w2', { employee: v })]);
      ok(`…new rows the same, not added`, plain400(r, words('Employee', 255)) && !(await rowById('tl-w2')), r);
      r = await patch('tl-w1', { employee: v });
      ok(`…the field edit the same words`, plain400(r, words('Employee', 255)) && sameRow(await rowById('tl-w1'), before), r);
    }
    const spaced = long(255) + '   ';
    let r = await patch('tl-w1', { employee: spaced });
    let now = await rowById('tl-w1');
    ok('the field edit: 255 characters and plain spaces saved, stored as the 255', r.statusCode === 200 && now.employee === long(255), [r.statusCode, r.body]);
    const emoji = '\u{1F600}'.repeat(255);
    r = await patch('tl-w1', { employee: emoji });
    now = await rowById('tl-w1');
    ok('the field edit: 255 emoji (510 UTF-16 units) saved, as a save stores them', r.statusCode === 200 && now.employee === emoji, [r.statusCode, r.body]);
    r = await patch('tl-w1', { employee: '\u{1F600}'.repeat(256) });
    ok('…256 emoji refused, named', plain400(r, words('Employee', 255)), r);
    r = await patch('tl-w1', { material: long(2001, 'M') });
    ok('the field edit\'s own limit on Material: 2,001 refused as "The Material is too long (2,000 characters at most)."',
      plain400(r, words('Material', '2,000')), r);
    r = await patch('tl-w1', { material: long(2000, 'M') });
    ok('…2,000 saved', r.statusCode === 200 && (await rowById('tl-w1')).material.length === 2000, [r.statusCode, r.body]);
    r = await patch('tl-w1', { material: long(2000, 'M') + ' ' });
    ok('…and 2,000 and a space refused (the database keeps all of a Material)', plain400(r, words('Material', '2,000')), r);
    r = await patch('tl-w1', { po_num: long(50, '9') + '  ' });
    ok('a PO # of 50 and plain spaces: saved as the 50', r.statusCode === 200 && (await rowById('tl-w1')).po_num === long(50, '9'), [r.statusCode, r.body]);
  });

  await section('[10] too long and too large at once: nothing written', async () => {
    let r = await post([ROW('tl-tt1', { field_type: long(256), rate: '10000000000' })], { as: 't_l3' });
    ok('new rows, a Field Type too long and a rate too large: today\'s "too large"', plain400(r, TOO_LARGE) && !(await rowById('tl-tt1')), r);
    r = await post([ROW('tl-tt2', { supplier: long(256), units_purchased: '10000000000' })], { as: 't_l3' });
    ok('new rows, a Supplier too long and units too large: the same', plain400(r, TOO_LARGE) && !(await rowById('tl-tt2')), r);
    r = await put('tl-tt1', ROW('tl-tt1', { field_type: long(256), rate: '10000000000' }), { as: 't_l3' });
    ok('a save adding a row, a Field Type too long and a rate too large: "too long", named, not added',
      plain400(r, words('Field Type', 255)) && !(await rowById('tl-tt1')), r);
    await sqlRow('tl-tt3');
    const before = await rowById('tl-tt3');
    r = await put('tl-tt3', ROW('tl-tt3', { supplier: long(256), units_purchased: '10000000000' }), { as: 't_l3' });
    ok('a save of a stored row, a Supplier too long and units too large: "too long", the row as it was',
      plain400(r, words('Supplier', 255)) && sameRow(await rowById('tl-tt3'), before), r);
    r = await put('tl-tt3', ROW('tl-tt3', { po_num: long(51, '9'), rate: '10000000000' }), { projectId: null, as: 't_l3' });
    ok('a save with no job, a PO # too long and a rate too large: "too long"', plain400(r, words('PO #', 50)) && sameRow(await rowById('tl-tt3'), before), r);
    r = await put('tl-tt4', ROW('tl-tt4', { rate: '', equip_unit_cost: '', units_purchased: '2000000', employee: long(256) }), { as: 't_l2' });
    ok('level 2, a save adding a row with units of 2,000,000 and an Employee too long: the units hold answers first ("too large"), not added',
      plain400(r, TOO_LARGE) && !(await rowById('tl-tt4')), r);
  });

  await section('[11] a text with a hidden character (a NUL): named, nothing written', async () => {
    const nul = 'Test A\u0000B';
    await sqlRow('tl-z1');
    const before = await rowById('tl-z1');
    let r = await put('tl-z1', ROW('tl-z1', { supplier: nul }), { as: 't_l3' });
    ok('a save of a stored row, a Supplier with a NUL: 400 "The Supplier has a hidden character…", the row as it was',
      plain400(r, hidden('Supplier')) && sameRow(await rowById('tl-z1'), before), r);
    r = await put('tl-z2', ROW('tl-z2', { employee: nul }), { as: 't_l3' });
    ok('a save adding a row, an Employee with one: named, not added', plain400(r, hidden('Employee')) && !(await rowById('tl-z2')), r);
    r = await put('tl-z1', ROW('tl-z1', { material: 'Sample\u0000Sand' }), { as: 't_l3' });
    ok('a Material with one (no length limit): named, the row as it was', plain400(r, hidden('Material')) && sameRow(await rowById('tl-z1'), before), r);
    r = await put('tl-z1', ROW('tl-z1', { po_num: 'PO\u00000100' }), { projectId: null, as: 't_l3' });
    ok('a save with no job, a PO # with one: named, the row as it was', plain400(r, hidden('PO #')) && sameRow(await rowById('tl-z1'), before), r);
    const pid = await payrollRow(11);
    const pBefore = await rowById(pid);
    r = await put(pid, ROW(pid, { job_class: nul }), { as: 't_l3' });
    ok('the payroll arm, a Job Class with one: named, the row as it was', plain400(r, hidden('Job Class')) && sameRow(await rowById(pid), pBefore), r);
    r = await post([ROW('tl-z3', { field_type: nul })], { as: 't_l3' });
    ok('one new row, a Field Type with one: named, not added', plain400(r, hidden('Field Type')) && !(await rowById('tl-z3')), r);
    const ids = Array.from({ length: 60 }, (_, i) => `tl-zb${i + 1}`);
    r = await post(ids.map((id, i) => ROW(id, i === 54 ? { supplier: nul } : {})), { as: 't_l3' });
    ok('60 new rows, the 55th with one: named, none of the 60 written', plain400(r, hidden('Supplier')) && (await countIds(ids)) === 0, [r.body, await countIds(ids)]);
    r = await post([ROW('tl-z4', { employee: long(256), supplier: nul })], { as: 't_l3' });
    ok('an Employee too long and a Supplier with one: the first in column order (Employee) named', plain400(r, words('Employee', 255)), r);
    r = await patch('tl-z1', { cost_code: nul });
    ok('the field edit, a Cost Code with one: named, the row as it was', plain400(r, hidden('Cost Code')) && sameRow(await rowById('tl-z1'), before), r);
    r = await put('tl-z\u00009', ROW('tl-z\u00009'), { as: 't_l3' });
    ok('one in the row\'s id (no column named): 400 in plain words', plain400(r, HIDDEN), r);
    r = await post([ROW('tl-z\u00008')], { as: 't_l3' });
    ok('…new rows the same', plain400(r, HIDDEN), r);
  });

  await section('[12] two saves of new rows at once, sharing rows in another order: both saved', async () => {
    // A sends tl-dl-001..100, B tl-dl-051..100 then 001..050 (two batches
    // each, each in one transaction). Each waits after its first batch until
    // the other has written its first: then each waits on the other, and
    // Postgres stops one (a deadlock).
    const ids = Array.from({ length: 100 }, (_, i) => `tl-dl-${String(i + 1).padStart(3, '0')}`);
    const rowsA = ids.map(id => ROW(id)), rowsB = [...ids.slice(50), ...ids.slice(0, 50)].map(id => ROW(id));
    const held = {};
    const gate = k => { let open; const p = new Promise(r => { open = r; }); held[k] = { p, open }; };
    gate('tl-dl-001'); gate('tl-dl-051');
    const other = { 'tl-dl-001': 'tl-dl-051', 'tl-dl-051': 'tl-dl-001' };
    let rolledBack = 0;
    const firstOf = list => list[0] && list[0]._params && list[0]._params[0];
    TX.length = 0;
    TX_STEP = async (list, i) => {
      const k = firstOf(list);
      if (i !== 0 || !other[k]) return;
      held[k].open();
      await Promise.race([held[other[k]].p, new Promise(r => setTimeout(r, 8000))]);
    };
    const origTx = SQL.transaction;
    SQL.transaction = async q => { try { return await origTx(q); } catch (e) { if (e && e.code === '40P01') rolledBack++; throw e; } };
    let a, b;
    try { [a, b] = await Promise.all([post(rowsA, { as: 't_l3' }), post(rowsB, { as: 't_l3' })]); }
    finally { TX_STEP = null; SQL.transaction = origTx; }
    ok('(the two did meet: Postgres stopped one as a deadlock)', rolledBack === 1, { rolledBack, TX });
    ok('both answered 200, neither with the database\'s words', a.statusCode === 200 && b.statusCode === 200 && !dbWords(a.body) && !dbWords(b.body),
      [a.statusCode, a.body, b.statusCode, b.body]);
    const n = await q('SELECT count(*)::int AS n, count(DISTINCT row_id)::int AS d FROM daily_tracking WHERE company_code = $1 AND row_id = ANY($2)', [CO, ids]);
    ok('…and every one of the 100 rows stored once', n[0].n === 100 && n[0].d === 100, n[0]);
  });

  await section('[guards] what saves today saves; the other answers as they were', async () => {
    const spaced = long(255) + '    ';
    let r = await post([ROW('tl-g1', { employee: spaced, supplier: spaced, po_num: long(50, '9') + ' ' })]);
    let g = await rowById('tl-g1');
    ok('new rows: 255 characters and plain spaces saved, stored as the 255', r.statusCode === 200 && g && g.employee === long(255) && g.supplier === long(255)
      && g.po_num === long(50, '9'), [r.body, g && g.employee.length]);
    r = await put('tl-g2', ROW('tl-g2', { employee: spaced }));
    ok('a save adding a row: the same', r.statusCode === 200 && (await rowById('tl-g2')).employee === long(255), r.body);
    r = await put('tl-g2', ROW('tl-g2', { cost_code: spaced }), { projectId: null });
    ok('a save with no job: the same', r.statusCode === 200 && (await rowById('tl-g2')).cost_code === long(255), r.body);
    const emoji = '\u{1F600}'.repeat(255);
    r = await post([ROW('tl-g3', { employee: emoji, sub_code: emoji })]);
    ok('new rows: 255 emoji saved', r.statusCode === 200 && (await rowById('tl-g3')).employee === emoji, r.body);
    r = await put('tl-g3', ROW('tl-g3', { supplier: emoji }));
    ok('a save: 255 emoji saved', r.statusCode === 200 && (await rowById('tl-g3')).supplier === emoji, r.body);
    r = await post([ROW('tl-g4', { material: long(5000, 'M') })]);
    ok('new rows: a Material of 5,000 saved as before (no limit of the database\'s)', r.statusCode === 200 && (await rowById('tl-g4')).material.length === 5000, r.body);

    r = await post([ROW('tl-g5', { rate: '', equip_unit_cost: '' })], { as: 't_l2' });
    ok('an ordinary new row at level 2: 200, added', r.statusCode === 200 && r.body.ok === true && r.body.inserted === 1, r.body);
    r = await put('tl-g5', ROW('tl-g5', { rate: '', equip_unit_cost: '', labor_hours: '6' }), { as: 't_l2' });
    ok('an ordinary save at level 2: 200, the hours stored', r.statusCode === 200 && r.body.ok === true && Number((await rowById('tl-g5')).labor_hours) === 6, r.body);
    r = await patch('tl-g5', { quantity: 12, sub_code: 'Seed' }, { as: 't_l2' });
    ok('an ordinary field edit at level 2: 200, stored', r.statusCode === 200 && (await rowById('tl-g5')).sub_code === 'Seed', r.body);

    r = await post([ROW('tl-g6', { rate: '10000000000' })]);
    ok('a number too large on new rows: today\'s 400', plain400(r, TOO_LARGE) && !(await rowById('tl-g6')), r);
    r = await put('tl-g5', ROW('tl-g5', { quantity: '10000000000' }));
    ok('a number too large on a save: today\'s 400', plain400(r, TOO_LARGE), r);
    r = await post([ROW('tl-g7', { rate: '', equip_unit_cost: '', units_purchased: '2000000' })], { as: 't_l2' });
    ok('units of 2,000,000 on a new row at level 2: today\'s 400', plain400(r, TOO_LARGE) && !(await rowById('tl-g7')), r);
    r = await patch('tl-g5', { quantity: '10000000000' });
    ok('a number too large on a field edit: today\'s 400', plain400(r, TOO_LARGE), r);

    for (const division of ['dust', 'trucking', 'intercompany']) {
      const id = `tl-d-${division}`;
      r = await post([ROW(id)], { division, projectId: 'job-x' });
      ok(`${division}: new rows as before (200, added)`, r.statusCode === 200 && r.body.inserted === 1, r.body);
      r = await put(id, ROW(id, { labor_hours: '5' }), { division, projectId: 'job-x' });
      ok(`${division}: a save as before (200)`, r.statusCode === 200 && r.body.ok === true, r.body);
      r = await put(id, ROW(id, { employee: long(256) }), { division, projectId: 'job-x' });
      ok(`${division}: a text too long the same plain 400`, plain400(r, words('Employee', 255)), r);
      r = await patch(id, { quantity: 5 }, { division });
      ok(`${division}: a field edit keeps "Not a job division"`, r.statusCode === 400 && r.body.error === 'Not a job division', r.body);
      r = await remove(id, { division });
      ok(`${division}: a remove keeps "Not a job division"`, r.statusCode === 400 && r.body.error === 'Not a job division', r.body);
    }

    // The database's own refusal of a division keeps its 500: Mansio, were
    // the live rule to leave it out, is not refused here first.
    const checkLine = (fs.readFileSync(path.join(ROOT, 'neon-schema.sql'), 'utf8')
      .match(/ALTER TABLE daily_tracking\s+ADD\s+CONSTRAINT daily_tracking_division_chk[^;]*/g) || []).pop();
    await q('ALTER TABLE daily_tracking DROP CONSTRAINT IF EXISTS daily_tracking_division_chk');
    await q(`ALTER TABLE daily_tracking ADD CONSTRAINT daily_tracking_division_chk CHECK (division IN ('turf','dust','paving','kiewit','trucking','intercompany')) NOT VALID`);
    try {
      r = await post([ROW('tl-m1')], { division: 'mansio', projectId: 'job-m' });
      ok('Mansio left out of the live rule: not refused here first, a 500 as today (the pages keep the row and send it again), nothing written',
        r.statusCode === 500 && !(r.body && r.body.detail === NO_DAILY) && !(await rowById('tl-m1')), r);
      ok('…in plain words, not the rule\'s name', r.body && r.body.detail === NOT_STORED && !dbWords(r.body), r.body);
    } finally {
      await q('ALTER TABLE daily_tracking DROP CONSTRAINT IF EXISTS daily_tracking_division_chk');
      await q(checkLine || `ALTER TABLE daily_tracking ADD CONSTRAINT daily_tracking_division_chk
        CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany'))`);
    }
    r = await post([ROW('tl-m2')], { division: 'mansio', projectId: 'job-m' });
    ok('(the rule put back: a Mansio row saves)', r.statusCode === 200 && r.body.inserted === 1, r.body);

    ok('no save in this file was answered 409', !PUT_STATUSES.includes(409), PUT_STATUSES);
  });

  await wipe();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  try { await pool.end(); } catch { /* gone */ }
  process.exit(1);
});
