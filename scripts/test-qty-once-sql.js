#!/usr/bin/env node
'use strict';
/**
 * A code block's quantity counted once, against a real Postgres: the real
 * api/daily-rows.js and api/lib/qty-once.js, real sign-in tokens.
 *
 * The phone Daily Entry form put a code block's Quantity on every ticked crew
 * member's row (a crew of 3 putting down 100 SY stored 300). The form now puts
 * it on the first ticked crew member's row and says qtyOnce with its save; a
 * save from a phone still on the old form is corrected on the server: the
 * quantity stays on the block's first row, the others get 0, the answer says
 * so (qtyCorrected). Nothing else that writes daily rows is changed.
 *
 * The saves sent here are the pages' own: each job page's submitMobileEntry
 * (and the old one, scripts/fixtures/old-phone-form-cb7223c.js) run over
 * stand-in form fields, their body put together by the page's own drPostBulk
 * and _drOut (scripts/lib/mob-form-harness.js).
 *
 *   A  the old form: a crew of 3 → 100 / 0 / 0, on every division and level
 *      (level 2's rows priced from the lists as before); several blocks, each
 *      once, its machines' rows and the operator's machine as they were; two
 *      blocks on one code each once; a crew of 1 and a block with no quantity
 *      left as they are; the server log names the job and rows, no one's name
 *   B  the form as it is now: as sent (its marker), and as sent without it
 *      too; the old form's save with the marker added: left as it is
 *   C  a save that only partly matches the old form's: left as it is
 *   D  every other writer that POSTs rows: the Daily Tracking grid, a mass
 *      add, the CSV import, a copied row, the move of a job's embedded rows,
 *      an order's delivery row, a ticket's row: left as they are; the ids
 *      each page mints, and the other writers of the table (payroll, Undo,
 *      orders, tickets) write it directly, never through this
 *   E  the write-ahead log's resend, one row at a time: an old save's rows
 *      in order, in reverse, after the save landed, one before the save
 *      lands, two saves of the same crew; the form's own rows with and
 *      without the marker; a stored row of another submit, employee, hours
 *      or quantity is no reason; a row deleted since stays deleted, said
 *      once, nothing corrected
 *   F  an edit (PUT) is never changed, and answers no 409 (the old tab's
 *      own edit of a row set to 0 included: it still holds the quantity)
 *   G  two foremen's crews, the same figures, a moment apart: each crew
 *      counted once, as bulk saves and as rows sent again one at a time
 *   H  two requests of one submit handled at once (the save and a row of it
 *      sent alone, or rows sent alone): the quantity once; settle() keeps
 *      the earliest row's, never an edited row's
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db>_test node scripts/test-qty-once-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own. Invented names only.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'qty-once-test-secret';

const CO = 'QAQTYONCE';
const pool = new Pool({ connectionString: URL, max: 8 });
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '', params = values;
      if (typeof strings === 'string') { text = strings; params = values[0] || []; }
      else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return (await pool.query(text, params)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const { runForm } = require('./lib/mob-form-harness');
const { requireFn } = require('./lib/fn-source');
const OLD_FORM = require('./fixtures/old-phone-form-cb7223c.js').source;
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = { rows: require(path.join(ROOT, 'api/daily-rows.js')) };
const qtyOnce = require(path.join(ROOT, 'api/lib/qty-once.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);
const clone = v => JSON.parse(JSON.stringify(v));

// The server's log of what it changed, kept per call (calls made at once,
// section H, share it). The console is quieted while any call runs.
let warned = [], inCall = 0;
const REAL_WARN = console.warn, REAL_ERROR = console.error;
async function call(method, query, body, user) {
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
  };
  const headers = { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token };
  if (!inCall++) { warned = []; console.warn = (...a) => warned.push(a.join(' ')); console.error = () => {}; }
  try { await H.rows({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res); }
  catch (err) { res.statusCode = 'threw'; res.body = { error: err.message }; }
  finally { if (!--inCall) { console.warn = REAL_WARN; console.error = REAL_ERROR; } }
  return res;
}

// ── People, pages, jobs ──────────────────────────────────────────────────
const PEOPLE = {
  T_ADMIN: { turf: 'admin' }, T_L3: { turf: 'level3' }, T_L2: { turf: 'level2' },
  P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' }, K_L3: { kiewit: 'level3' }, K_L2: { kiewit: 'level2' }, M_L2: { mansio: 'level2' },
};
const PAGES = {
  turf:   { file: 'tracker.html',         pre: 'fct_' },
  paving: { file: 'paving.html',          pre: 'fct_paving_' },
  kiewit: { file: 'kiewit-pinetree.html', pre: 'fct_kiewit_' },
  mansio: { file: 'kiewit-mansio.html',   pre: 'fct_mansio_' },
};
const SRC = {};
for (const [d, p] of Object.entries(PAGES)) SRC[d] = fs.readFileSync(path.join(ROOT, p.file), 'utf8');
const U = {};
const CREW = ['Test Foreman One', 'Test Laborer Two', 'Test Laborer Three'];
const LISTS = {
  employees: [
    { name: CREW[0], non_prevailing_rate: 40, prevailing_rate: 60, job_class: 'Foreman' },
    { name: CREW[1], non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' },
    { name: CREW[2], non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' },
  ],
  equipment: [{ name: 'Sample Loader 1', unit_cost: 55 }, { name: 'Sample Roller 2', unit_cost: 35 }],
  suppliers: [],
};
const JOB = d => ({ id: 'qajob' + d, 'project-name': 'Sample Field Job ' + d, prevailing_wage: false,
  bidItems: [{ id: 'bi1', cost_code: 'Site', sub_code: 'Grade', unit: 'SY', quantity: '1000', unit_cost: '5' },
             { id: 'bi2', cost_code: 'Site', sub_code: 'Seed', unit: 'SF', quantity: '5000', unit_cost: '1' }] });
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);

async function teardown() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Qty Once Test Co', $2)`, [CO, Object.keys(PAGES)]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = ('qa_qty_' + name).toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
      VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`, [username, CO, JSON.stringify(roles)]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
  for (const [d, p] of Object.entries(PAGES)) {
    await putKey(p.pre + 'lists', LISTS);
    await putKey(p.pre + 'project_' + JOB(d).id, JOB(d));
  }
}
const clearJob = d => q(`DELETE FROM daily_tracking WHERE company_code = $1 AND project_id = $2`, [CO, JOB(d).id]);
const stored = d => q(`SELECT row_id, employee, cost_code, sub_code, labor_hours::float8 AS hrs, quantity::float8 AS qty,
    rate::float8 AS rate, equipment, equip_hours::float8 AS eqh, equip_unit_cost::float8 AS equc
  FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY created_at, id`, [CO, JOB(d).id]);
const qtyOf = rows => rows.map(r => r.qty);
const total = rows => rows.reduce((s, r) => s + r.qty, 0);
const byId = (rows, id) => rows.find(r => r.row_id === String(id));

/** The save a phone sends: the page's own form (or the old one) over these picks. */
async function phoneSave(d, spec, opts = {}) {
  const job = JOB(d);
  const out = await runForm({ pageSrc: SRC[d], submitSrc: opts.old ? OLD_FORM : undefined,
    spec: Object.assign({ projectId: job.id, date: '2026-12-21' }, spec), costFree: Boolean(opts.costFree),
    lists: LISTS, job, uidAt: opts.uidAt, offline: Boolean(opts.offline) });
  return out;
}
const post = (d, body, user) => call('POST', { division: d }, body, user);
const ONE_BLOCK = { crew: CREW, blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 100 }] };
const LEVEL = { turf: 'T_L2', paving: 'P_L2', kiewit: 'K_L2', mansio: 'M_L2' };
const LEVEL3 = { turf: 'T_L3', paving: 'P_L3', kiewit: 'K_L3', mansio: 'K_L3' };

(async () => {
  await setup();

  // ── A. The old form ──────────────────────────────────────────────────────
  console.log('\n[A. a phone still on the old form: a crew of 3, one block of 100 SY]');
  for (const d of Object.keys(PAGES)) {
    for (const lvl of [LEVEL[d], d === 'mansio' ? null : LEVEL3[d], d === 'turf' ? 'T_ADMIN' : null].filter(Boolean)) {
      await clearJob(d);
      const costFree = /L2$/.test(lvl);
      const form = await phoneSave(d, ONE_BLOCK, { old: true, costFree });
      const body = form.posts[0] && form.posts[0].body;
      assert(`${d} ${lvl}: the old form sends every row with the quantity, and no marker`,
        body && body.rows.length === 3 && body.rows.every(r => r.quantity === 100) && !('qtyOnce' in body), body);
      const r = await post(d, body, U[lvl]);
      const rows = await stored(d);
      assert(`${d} ${lvl}: stored 100 / 0 / 0, on Test Foreman One's row`,
        r.statusCode === 200 && J(rows.map(x => [x.employee, x.qty])) === J([[CREW[0], 100], [CREW[1], 0], [CREW[2], 0]]), [r.statusCode, r.body, rows]);
      assert(`${d} ${lvl}:   the answer says so`, r.body && r.body.qtyCorrected
        && J(r.body.qtyCorrected.keptOn) === J([String(body.rows[0].id)])
        && J(r.body.qtyCorrected.zeroed) === J([String(body.rows[1].id), String(body.rows[2].id)]), r.body);
      assert(`${d} ${lvl}:   the hours and the pay are as before`,
        rows.every(x => x.hrs === 8) && J(rows.map(x => x.rate)) === J([40, 30, 30]), rows);
      const log = warned.find(w => /older phone form/.test(w)) || '';
      assert(`${d} ${lvl}:   the server log names the job and the rows, and no one's name`,
        log.includes(JOB(d).id) && log.includes(String(body.rows[1].id)) && !CREW.some(n => log.includes(n)), warned);
    }
  }

  console.log('\n[A. several blocks, the operator\'s machine and a machine of its own]');
  for (const d of Object.keys(PAGES)) {
    await clearJob(d);
    const spec = { crew: CREW,
      blocks: [{ cc: 'Site', sc: 'Grade', hours: 6, qty: 100 }, { cc: 'Site', sc: 'Seed', hours: 2, qty: 400 }],
      equip: [{ name: 'Sample Loader 1', uc: 55, hours: 6, operator: CREW[2] }, { name: 'Sample Roller 2', uc: 35, hours: 3, operator: '' }] };
    const form = await phoneSave(d, spec, { old: true, costFree: true });
    const body = form.posts[0].body;
    const r = await post(d, body, U[LEVEL[d]]);
    const rows = await stored(d);
    const grade = rows.filter(x => x.sub_code === 'Grade' && x.hrs > 0), seed = rows.filter(x => x.sub_code === 'Seed');
    assert(`${d}: Grade 100 on its first row, 0 on the others`, J(qtyOf(grade)) === J([100, 0, 0]) && grade[0].employee === CREW[0], rows);
    assert(`${d}: Seed 400 on its first row, 0 on the others`, J(qtyOf(seed)) === J([400, 0, 0]) && seed[0].employee === CREW[0], rows);
    const op = rows.find(x => x.equipment === 'Sample Loader 1'), own = rows.find(x => x.equipment === 'Sample Roller 2');
    assert(`${d}: the operator's machine stays on his first row; the shared machine keeps its own row, quantity 0`,
      op && op.employee === CREW[2] && op.sub_code === 'Grade' && op.eqh === 6 && own && !own.employee && own.hrs === 0 && own.qty === 0 && rows.length === 7, rows);
    assert(`${d}: the answer names the two rows kept and the four set to 0`,
      r.body.qtyCorrected && r.body.qtyCorrected.keptOn.length === 2 && r.body.qtyCorrected.zeroed.length === 4, r.body);
  }

  console.log('\n[A. two blocks on the same code, hours and quantity: each block once]');
  {
    const d = 'turf';
    await clearJob(d);
    const form = await phoneSave(d, { crew: CREW.slice(0, 2), blocks: [{ cc: 'Site', sc: 'Grade', hours: 4, qty: 50 }, { cc: 'Site', sc: 'Grade', hours: 4, qty: 50 }] }, { old: true });
    await post(d, form.posts[0].body, U.T_L3);
    const rows = await stored(d);
    assert('100 in all: 50 / 0 / 50 / 0', J(qtyOf(rows)) === J([50, 0, 50, 0]) && total(rows) === 100, rows);
  }

  console.log('\n[A. left as they are: a crew of 1, a block with no quantity, no crew at all]');
  for (const [label, spec, want] of [
    ['a crew of 1', { crew: [CREW[0]], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 100 }] }, [100]],
    ['no quantity', { crew: CREW, blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: '' }] }, [0, 0, 0]],
    ['machines only (the old form dropped the quantity)', { crew: [], blocks: [{ cc: 'Site', sc: 'Grade', hours: 0, qty: 100 }],
      equip: [{ name: 'Sample Loader 1', uc: 55, hours: 4 }, { name: 'Sample Roller 2', uc: 35, hours: 4 }] }, [0, 0]],
  ]) {
    await clearJob('turf');
    const form = await phoneSave('turf', spec, { old: true });
    const r = await post('turf', form.posts[0].body, U.T_L3);
    const rows = await stored('turf');
    assert(`${label}: stored as sent, nothing said`, J(qtyOf(rows)) === J(want) && !r.body.qtyCorrected, [r.body, rows]);
  }

  // ── B. The form as it is now ─────────────────────────────────────────────
  console.log('\n[B. the form as it is now]');
  for (const d of Object.keys(PAGES)) {
    await clearJob(d);
    const form = await phoneSave(d, ONE_BLOCK, { costFree: true });
    const body = form.posts[0].body;
    assert(`${d}: the form sends the quantity on Test Foreman One's row alone, and says qtyOnce`,
      body.qtyOnce === true && J(body.rows.map(x => x.quantity)) === J([100, 0, 0]) && body.rows[0].employee === CREW[0], body);
    const r = await post(d, body, U[LEVEL[d]]);
    const rows = await stored(d);
    assert(`${d}:   stored as sent, nothing said`, J(qtyOf(rows)) === J([100, 0, 0]) && !r.body.qtyCorrected, [r.body, rows]);
    await clearJob(d);
    const bare = clone(body); delete bare.qtyOnce;
    const r2 = await post(d, bare, U[LEVEL[d]]);
    assert(`${d}:   and without its marker too (its rows are never the old form's)`,
      J(qtyOf(await stored(d))) === J([100, 0, 0]) && !r2.body.qtyCorrected, r2.body);
  }
  {
    await clearJob('turf');
    const form = await phoneSave('turf', ONE_BLOCK, { old: true });
    const marked = Object.assign(clone(form.posts[0].body), { qtyOnce: true });
    const r = await post('turf', marked, U.T_L3);
    assert('the old form\'s save that says qtyOnce: left as it is (300)', total(await stored('turf')) === 300 && !r.body.qtyCorrected, r.body);
  }

  // ── C. Partial matches ───────────────────────────────────────────────────
  console.log('\n[C. a save that only partly matches the old form\'s: left as it is]');
  const oldBody = async (extraSpec, opts) => clone((await phoneSave('turf', Object.assign({}, ONE_BLOCK, extraSpec || {}), Object.assign({ old: true }, opts || {}))).posts[0].body);
  const partial = [
    ['a row with a number for its id (the grid\'s)', b => { b.rows[1].id = Date.now() + Math.random(); }],
    ['a row minted two seconds later', b => { const t = qtyOnce.uidTime(b.rows[0].id) + 2000; b.rows[2].id = t.toString(36) + 'zz9x8w7v'; }],
    ['a row of another day', b => { b.rows[2].date = '2026-12-22'; }],
    ['a row with other hours', b => { b.rows[1].labor_hours = 7; }],
    ['a row with another quantity', b => { b.rows[2].quantity = 33; }],
    ['a row with a material and an order', b => { Object.assign(b.rows[1], { material: 'Sample Seed', po_num: 'QA-1', units_purchased: 2 }); }],
    ['a row with a timesheet entry', b => { b.rows[2].timesheet_entry_id = '77'; }],
    ['a row with a crew size', b => { b.rows[1].num_laborers = 3; }],
    ['another field type on one row', b => { b.rows[1].field_type = 'Sample Type'; }],
    ['the same row id twice', b => { b.rows[2].id = b.rows[1].id; }],
    ['one employee twice', b => { b.rows[2].employee = b.rows[1].employee; }],
    ['another key with the save', b => { b.costFree = true; }],
    // After two labour rows, so the run before it is a crew (two people):
    // refused by the machine-row rule itself, not by a crew of one.
    ['a labour row after a machine\'s own row', b => { b.rows.splice(2, 0, Object.assign({}, b.rows[0], { id: b.rows[0].id.slice(0, 8) + 'mach1x2y', employee: '', labor_hours: 0, quantity: 0, equipment: 'Sample Roller 2', equip_hours: 2 })); }],
    ['every row saying qtyOnce', b => { b.rows.forEach(r => { r.qtyOnce = true; }); }],
  ];
  for (const [label, change] of partial) {
    await clearJob('turf');
    const b = await oldBody();
    change(b);
    const r = await post('turf', b, U.T_L3);
    const rows = await stored('turf');
    assert(`${label}: nothing changed, nothing said`, r.statusCode === 200 && !r.body.qtyCorrected
      && rows.filter(x => x.hrs > 0).every(x => x.qty !== 0), [r.statusCode, r.body, rows]);
  }
  {
    await clearJob('turf');
    const form = await phoneSave('turf', { crew: CREW, blocks: [{ cc: 'Site', sc: 'Grade', hours: 4, qty: 50 }, { cc: 'Site', sc: 'Seed', hours: 4, qty: 70 }] }, { old: true });
    const b = clone(form.posts[0].body);
    [b.rows[3], b.rows[4]] = [b.rows[4], b.rows[3]];
    const r = await post('turf', b, U.T_L3);
    assert('the second block\'s crew in another order: left as it is', !r.body.qtyCorrected && total(await stored('turf')) === 360, r.body);
  }

  // ── D. Every other writer that POSTs daily rows ──────────────────────────
  console.log('\n[D. the other writers that add rows through this POST: left as they are]');
  // Each page mints these ids as asserted here; the shapes sent mirror them.
  for (const [d, src] of Object.entries(SRC)) {
    assert(`${d}: the grid's new row, a copied row and an imported row get a number for their id`,
      /const defaultDailyRow = \(\) => \(\{\s*id: Date\.now\(\) \+ Math\.random\(\),/.test(src)
      && /Object\.assign\(\{\}, src, \{ id: Date\.now\(\) \+ Math\.random\(\), material_cost: '' \}\)/.test(requireFn(src, 'copyDailyRow'))
      && /row\.id = Date\.now\(\) \+ Math\.random\(\);/.test(requireFn(src, 'commitImportCSV')));
    assert(`${d}: a ticket's and an inventory entry's rows get a number for their id`,
      (src.match(/id:\s+Date\.now\(\) \+ Math\.random\(\),\s*\n\s*_projectId:\s+(tr|entry)\.project_id,/g) || []).length >= 2);
    const po = requireFn(src, '_ensurePOLineRow');
    assert(`${d}: an order's delivery row (a uid()) has no hours and no quantity of its own`,
      /\.\.\.defaultDailyRow\(\),\s*\n\s*id:\s+uid\(\),/.test(po) && !/quantity\s*:/.test(po) && !/labor_hours\s*:/.test(po));
  }
  const num = i => 1766300000000 + i + Math.random();
  const GRID = (id, extra) => Object.assign({ id, date: '2026-12-21', field_type: '', employee: '', cost_code: 'Site', sub_code: 'Grade',
    job_class: '', rate: '', labor_hours: '', equipment: '', equip_unit_cost: '', equip_hours: '', material: '', supplier: '',
    po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '' }, extra || {});
  {
    await clearJob('turf');
    for (let i = 0; i < 3; i++) await post('turf', { projectId: JOB('turf').id, row: GRID(num(i), { employee: CREW[i], labor_hours: '8', quantity: '100' }) }, U.T_L3);
    assert('the grid: three rows each typed 100 stay 100 / 100 / 100', J(qtyOf(await stored('turf'))) === J([100, 100, 100]));
    await clearJob('turf');
    await post('turf', { projectId: JOB('turf').id, rows: [0, 1, 2, 3].map(i => GRID(num(10 + i))) }, U.T_L3);
    assert('a mass add of blank rows: stored as sent', (await stored('turf')).length === 4);
    await clearJob('turf');
    const r = await post('turf', { projectId: JOB('turf').id, rows: CREW.map((n, i) => GRID(num(20 + i), { employee: n, labor_hours: '8', quantity: '100' })) }, U.T_L3);
    assert('the CSV import: three rows of one day, code, hours and quantity stay 100 each', J(qtyOf(await stored('turf'))) === J([100, 100, 100]) && !r.body.qtyCorrected, r.body);
    await clearJob('turf');
    const form = await phoneSave('turf', ONE_BLOCK);
    await post('turf', form.posts[0].body, U.T_L3);
    const src = (await stored('turf'))[0];
    const copy = GRID(num(30), { employee: CREW[0], labor_hours: '8', quantity: '100', copyOf: src.row_id });
    const rc = await post('turf', { projectId: JOB('turf').id, row: copy }, U.T_L2);
    assert('a copied row (Copy on the phone\'s first row): stored with its quantity', byId(await stored('turf'), copy.id).qty === 100 && !rc.body.qtyCorrected);
    await clearJob('turf');
    // A job record's embedded rows moved in at a load: rows of several days,
    // the phone's from before its Quantity box among them (uid ids, quantity 0).
    const t0 = Date.UTC(2026, 1, 10);
    const emb = [
      GRID(t0.toString(36) + 'aa11bb22', { employee: CREW[0], labor_hours: '8', date: '2026-02-10' }),
      GRID((t0 + 1).toString(36) + 'aa11bb23', { employee: CREW[1], labor_hours: '8', date: '2026-02-10' }),
      GRID(num(40), { employee: CREW[2], labor_hours: '6', quantity: '120', date: '2026-02-11' }),
    ];
    const rm = await post('turf', { projectId: JOB('turf').id, rows: emb }, U.T_L3);
    assert('a job\'s embedded rows moved in: stored as sent', J(qtyOf(await stored('turf'))) === J([0, 0, 120]) && !rm.body.qtyCorrected, rm.body);
    await clearJob('turf');
    const delivery = GRID(Date.now().toString(36) + 'po1x2y3z', { employee: CREW[0], material: 'Sample Seed', supplier: 'Sample Supply', po_num: 'QA-7', units_purchased: '10', unit_cost: '3', material_cost: '30', field_type: 'Material' });
    const rp = await post('turf', { projectId: JOB('turf').id, row: delivery }, U.T_L3);
    assert('an order\'s delivery row: stored as sent', (await stored('turf')).length === 1 && !rp.body.qtyCorrected);
    const ticket = GRID(num(50), { employee: CREW[1], equipment: 'Sample Roller 2', equip_hours: '2', field_type: 'Hauling' });
    await post('turf', { projectId: JOB('turf').id, row: ticket }, U.T_L3);
    assert('a ticket\'s row: stored as sent', (await stored('turf')).length === 2);
  }
  {
    // The other writers of the table write it directly: never through the POST.
    const apiFiles = [];
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f); } else if (/\.js$/.test(e.name)) apiFiles.push(f);
    });
    walk(path.join(ROOT, 'api'));
    const rel = f => path.relative(ROOT, f).split(path.sep).join('/');
    const inserts = apiFiles.filter(f => /INSERT INTO daily_tracking/.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
    // api/lib/po-kept-rows.js puts back, as it was stored, a delivery's row an
    // old tab deleted beside an order delete that was refused (as Undo does).
    assert('the table\'s other writers are payroll, Undo, tickets and inventory, orders, and a kept order\'s rows put back, as when this was written',
      J(inserts) === J(['api/daily-rows.js', 'api/lib/daily-row-ops.js', 'api/lib/linked-entries.js', 'api/lib/po-kept-rows.js', 'api/lib/po-sync.js', 'api/timesheet-entries.js']), inserts);
    const users = apiFiles.filter(f => /require\([^)]*qty-once/.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
    // The review list of days stored before the fix (qty-review.js) reads its
    // helpers (which row the form put first) and corrects nothing itself.
    const planners = apiFiles.filter(f => /\.plan\(|\.settle\(/.test(fs.readFileSync(f, 'utf8')) && /qty-?once|qtyOnce/i.test(fs.readFileSync(f, 'utf8'))).map(rel);
    assert('  and the correction is the daily-rows POST\'s alone (the review list reads its helpers only)',
      J(users) === J(['api/daily-rows.js', 'api/lib/qty-review.js']) && J(planners) === J(['api/daily-rows.js']), [users, planners]);
    const src = fs.readFileSync(path.join(ROOT, 'api/daily-rows.js'), 'utf8');
    const post0 = src.indexOf("if (req.method === 'POST') {"), put0 = src.indexOf("if (req.method === 'PUT') {"), at = src.indexOf('qtyOnce.plan(');
    assert('  inside the POST, after a remove or Undo has gone its own way', post0 > 0 && at > src.indexOf('rowOps.postAction', post0) && at < put0 && src.indexOf('qtyOnce.plan(', at + 1) < 0);
    const mathis = apiFiles.filter(f => /mathis-actions/.test(f) && /(INSERT INTO|UPDATE)\s+daily_tracking/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    assert('  no Mathis card writes a daily row (none adds or changes one in this build)', mathis.length === 0, mathis);
  }

  // ── E. The write-ahead log's resend ─────────────────────────────────────
  console.log('\n[E. a save that did not land, sent again one row at a time]');
  // As _walReplay sends a kept POST (the page suite runs the page's own).
  const resend = entry => ({ projectId: entry.projectId, row: entry.row, ...(entry.qtyOnce ? { qtyOnce: true } : {}) });
  for (const d of Object.keys(PAGES)) {
    assert(`${d}: _walReplay sends a kept POST as mirrored here`,
      /\? JSON\.stringify\(\{ projectId: entry\.projectId, row: _drOut\(entry\.row\), \.\.\.\(entry\.qtyOnce \? \{ qtyOnce: true \} : \{\}\) \}\)/.test(requireFn(SRC[d], '_walReplay')));
  }
  const keptOld = async (d, spec, opts) => {
    const form = await phoneSave(d, spec || ONE_BLOCK, Object.assign({ old: true, offline: true }, opts || {}));
    return { form, entries: Object.values(form.wal) };
  };
  for (const d of Object.keys(PAGES)) {
    await clearJob(d);
    const { entries } = await keptOld(d, null, { costFree: true });
    assert(`${d}: the old form's save that did not land is kept row by row, without the marker`, entries.length === 3 && entries.every(e => !e.qtyOnce));
    const answers = [];
    for (const e of entries) answers.push((await post(d, resend(e), U[LEVEL[d]])).body);
    const rows = await stored(d);
    assert(`${d}:   sent again in order: 100 / 0 / 0`, J(rows.map(x => [x.employee, x.qty])) === J([[CREW[0], 100], [CREW[1], 0], [CREW[2], 0]]), rows);
    assert(`${d}:   the first answer says nothing, the next two say the row was set to 0`,
      !answers[0].qtyCorrected && J(answers.slice(1).map(a => a.qtyCorrected && a.qtyCorrected.zeroed)) === J([[String(entries[1].rowId)], [String(entries[2].rowId)]]), answers);
  }
  {
    await clearJob('turf');
    const { entries } = await keptOld('turf');
    for (const e of entries.slice().reverse()) await post('turf', resend(e), U.T_L3);
    const rows = await stored('turf');
    assert('in reverse: 100 in all, on the row that landed first', total(rows) === 100 && byId(rows, entries[2].rowId).qty === 100, rows);
    await clearJob('turf');
    const k2 = await keptOld('turf');
    await post('turf', k2.form.posts[0].body, U.T_L3);
    const before = J(await stored('turf'));
    const again = [];
    for (const e of k2.entries) again.push((await post('turf', resend(e), U.T_L3)).body);
    assert('the save landed after all (its answer lost): sent again, nothing changes and nothing is said',
      J(await stored('turf')) === before && again.every(a => !a.qtyCorrected) && total(await stored('turf')) === 100, again);
    await clearJob('turf');
    const k3 = await keptOld('turf');
    await post('turf', resend(k3.entries[1]), U.T_L3);
    const rb = await post('turf', k3.form.posts[0].body, U.T_L3);
    const rows3 = await stored('turf');
    assert('one row sent again before the save lands: 100 in all, on that row', total(rows3) === 100 && byId(rows3, k3.entries[1].rowId).qty === 100 && rb.body.qtyCorrected, [rb.body, rows3]);
    await clearJob('turf');
    const s1 = await keptOld('turf'), s2 = await keptOld('turf');
    for (const e of s1.entries.concat(s2.entries)) await post('turf', resend(e), U.T_L3);
    const rows4 = await stored('turf');
    assert('the same crew\'s day sent twice and both resent: each save counted once (200)', total(rows4) === 200 && rows4.length === 6, rows4);
  }
  {
    await clearJob('turf');
    const form = await phoneSave('turf', ONE_BLOCK, { offline: true });
    const entries = Object.values(form.wal);
    assert('the form as it is now keeps its rows with the marker', entries.length === 3 && entries.every(e => e.qtyOnce === true));
    for (const e of entries) await post('turf', resend(e), U.T_L3);
    assert('  sent again: as sent', J(qtyOf(await stored('turf'))) === J([100, 0, 0]));
    await clearJob('turf');
    for (const e of entries) { const b = resend(e); delete b.qtyOnce; await post('turf', b, U.T_L3); }
    assert('  and without the marker too', J(qtyOf(await stored('turf'))) === J([100, 0, 0]));
  }
  {
    const single = async (label, firstSpec, secondChange, wantKept) => {
      await clearJob('turf');
      const k = await keptOld('turf', firstSpec);
      await post('turf', resend(k.entries[0]), U.T_L3);
      const e = clone(k.entries[1]);
      secondChange(e.row);
      const r = await post('turf', resend(e), U.T_L3);
      const got = byId(await stored('turf'), e.row.id);
      assert(label, got && (wantKept ? got.qty !== 0 && !r.body.qtyCorrected : got.qty === 0), [r.body, got]);
    };
    await single('a stored row of another submit (two seconds apart) is no reason', null,
      row => { row.id = (qtyOnce.uidTime(row.id) + 2000).toString(36) + 'q1w2e3r4'; }, true);
    await single('nor one of the same employee', null, row => { row.employee = CREW[0]; }, true);
    await single('nor one with other hours', null, row => { row.labor_hours = 6; }, true);
    await single('nor one holding another quantity', null, row => { row.quantity = 90; }, true);
    await single('nor one of another code', null, row => { row.sub_code = 'Seed'; }, true);
    await single('nor a row sent with a material', null, row => { Object.assign(row, { material: 'Sample Seed', units_purchased: 1 }); }, true);
    await single('(control) the same row as kept: set to 0', null, () => {}, false);
  }

  {
    // A row deleted since (its tombstone stands) and sent again: it stays
    // deleted, is named once, and nothing is said corrected about it.
    await clearJob('turf');
    const k = await keptOld('turf');
    await post('turf', k.form.posts[0].body, U.T_L3);
    const row2 = String(k.entries[1].rowId);
    const del = await call('DELETE', { division: 'turf', id: row2 }, {}, U.T_L3);
    const r = await post('turf', resend(k.entries[1]), U.T_L3);
    const rows = await stored('turf');
    assert('a row deleted at level 3, then sent again from the old tab\'s log: stays deleted, named once, nothing corrected',
      del.statusCode === 200 && !byId(rows, row2) && J(r.body.removedIds) === J([row2]) && !r.body.qtyCorrected, [del.statusCode, r.body, rows]);
    await clearJob('turf');
    const k2 = await keptOld('turf');
    await post('turf', resend(k2.entries[0]), U.T_L3);
    const gone = String(k2.entries[1].rowId);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason)
      VALUES ($1, 'daily_row', 'turf', $2, 'turf', 'deleted') ON CONFLICT DO NOTHING`, [CO, gone]);
    const r2 = await post('turf', resend(k2.entries[1]), U.T_L3);
    const rows2 = await stored('turf');
    assert('  the same with its tombstone standing before it was ever stored',
      !byId(rows2, gone) && J(r2.body.removedIds) === J([gone]) && !r2.body.qtyCorrected && total(rows2) === 100, [r2.body, rows2]);
  }

  // ── G. Two crews, the same figures, a moment apart ───────────────────────
  console.log('\n[G. two foremen\'s crews of the same figures, a moment apart: each counted once]');
  const CREW2 = ['Test Foreman Four', 'Test Laborer Five'];
  const LISTS2 = Object.assign({}, LISTS, { employees: LISTS.employees.concat([
    { name: CREW2[0], non_prevailing_rate: 40, prevailing_rate: 60, job_class: 'Foreman' },
    { name: CREW2[1], non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' }]) });
  await putKey('fct_lists', LISTS2);
  const crewSave = (crew, at, opts) => runForm({ pageSrc: SRC.turf, submitSrc: opts.old ? OLD_FORM : undefined,
    spec: { projectId: JOB('turf').id, date: '2026-12-21', crew, blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 100 }] },
    costFree: true, lists: LISTS2, job: JOB('turf'), uidAt: at, offline: Boolean(opts.offline) });
  const firstOf = (rows, crew) => rows.filter(x => crew.includes(x.employee)).map(x => [x.employee, x.qty]);
  const T0 = Date.UTC(2026, 11, 21, 22, 0, 0);
  for (const [label, gap, firstOld] of [['both on the old form, 400 ms apart', 400, true], ['the first on the new form, the second on the old 700 ms later', 700, false]]) {
    await clearJob('turf');
    const f1 = await crewSave(CREW, T0, { old: firstOld }), f2 = await crewSave(CREW2, T0 + gap, { old: true });
    await post('turf', f1.posts[0].body, U.T_L2);
    const r2 = await post('turf', f2.posts[0].body, U.T_L2);
    const rows = await stored('turf');
    assert(`bulk saves, ${label}: 200 in all, 100 on each crew's first row`,
      total(rows) === 200 && J(firstOf(rows, CREW2)) === J([[CREW2[0], 100], [CREW2[1], 0]]) && J(firstOf(rows, CREW)) === J([[CREW[0], 100], [CREW[1], 0], [CREW[2], 0]]), rows);
    assert('  the second crew\'s answer keeps its quantity on its own first row',
      r2.body.qtyCorrected && J(r2.body.qtyCorrected.keptOn) === J([String(f2.posts[0].body.rows[0].id)]), r2.body);
  }
  for (const gap of [400, 150]) {
    await clearJob('turf');
    const f1 = await crewSave(CREW, T0, { old: true, offline: true }), f2 = await crewSave(CREW2, T0 + gap, { old: true, offline: true });
    const e1 = Object.values(f1.wal), e2 = Object.values(f2.wal);
    // Interleaved, as two phones coming back online at once send them.
    for (let i = 0; i < 3; i++) { if (e1[i]) await post('turf', resend(e1[i]), U.T_L2); if (e2[i]) await post('turf', resend(e2[i]), U.T_L2); }
    const rows = await stored('turf');
    assert(`both saves sent again row by row, ${gap} ms apart: 200 in all, 100 on each crew's first row`,
      total(rows) === 200 && J(firstOf(rows, CREW2)) === J([[CREW2[0], 100], [CREW2[1], 0]]), rows);
  }
  {
    // One submit's rows minted up to 60 ms apart (a slow phone) are still one submit's.
    await clearJob('turf');
    const k = await keptOld('turf');
    const at = qtyOnce.uidTime(k.entries[0].rowId);
    k.entries.forEach((e, i) => { const id = (at + 30 * i).toString(36) + 'slow' + i + 'x7y'; e.rowId = id; e.row = Object.assign({}, e.row, { id }); });
    for (const e of k.entries) await post('turf', resend(e), U.T_L3);
    assert('one submit\'s rows minted 60 ms apart, sent again row by row: still 100 / 0 / 0', J(qtyOf(await stored('turf'))) === J([100, 0, 0]));
  }
  await putKey('fct_lists', LISTS);

  // ── H. Two requests of one submit at once ────────────────────────────────
  console.log('\n[H. two requests of one submit handled at once: the quantity once]');
  {
    const runs = [], runs2 = [];
    for (let i = 0; i < 6; i++) {
      await clearJob('turf');
      const f = await phoneSave('turf', ONE_BLOCK, { old: true, costFree: true });
      const bulk = f.posts[0].body;
      const [a, b] = await Promise.all([post('turf', bulk, U.T_L2), post('turf', { projectId: bulk.projectId, row: bulk.rows[1] }, U.T_L2)]);
      const rows = await stored('turf');
      runs.push({ st: [a.statusCode, b.statusCode], qty: qtyOf(rows) });
      await clearJob('turf');
      const g = await phoneSave('turf', ONE_BLOCK, { old: true, costFree: true });
      await Promise.all(g.posts[0].body.rows.map(r => post('turf', { projectId: g.posts[0].body.projectId, row: r }, U.T_L2)));
      runs2.push(qtyOf(await stored('turf')));
    }
    assert('the save and its second row sent alone, at once (6 runs): 100 in all every time, all answered 200',
      runs.every(x => x.st.every(c => c === 200) && x.qty.length === 3 && x.qty.reduce((p, v) => p + v, 0) === 100 && x.qty.filter(v => v !== 0).length === 1), runs);
    assert('its three rows sent alone, at once (6 runs): 100 in all every time',
      runs2.every(x => x.length === 3 && x.reduce((p, v) => p + v, 0) === 100 && x.filter(v => v !== 0).length === 1), runs2);
  }
  {
    // settle() itself, over the state such a race leaves: two rows of one
    // block holding 100 (each stored as sent, marked).
    const sqlT = require('@neondatabase/serverless').neon('postgres://stub');
    const raced = async (opts = {}) => {
      await clearJob('turf');
      const f = await phoneSave('turf', ONE_BLOCK, { old: true });
      const rs = f.posts[0].body.rows.map((r, i) => Object.assign({}, r, { quantity: i < 2 ? 100 : 0 }));
      for (const r of rs) await post('turf', { projectId: JOB('turf').id, row: r, qtyOnce: true }, U.T_L3);
      if (opts.edit) await call('PUT', { division: 'turf', id: String(rs[1].id) }, { row: Object.assign({}, rs[1], { labor_hours: 7.5 }), projectId: JOB('turf').id }, U.T_L3);
      return rs;
    };
    const ctx = fix => ({ companyCode: CO, division: 'turf', projectId: JOB('turf').id, fix });
    let rs = await raced();
    assert('the race\'s state: 100 / 100 / 0', J(qtyOf(await stored('turf'))) === J([100, 100, 0]));
    let out = typeof qtyOnce.settle === 'function' ? await qtyOnce.settle(sqlT, ctx({ kept: [rs[1]], own: null, ms: qtyOnce.HOLD_MS })) : 'no settle';
    let rows = await stored('turf');
    assert('settle, by the request that kept the second row: the first keeps 100, the second gets 0',
      J(out) === J([String(rs[1].id)]) && J(qtyOf(rows)) === J([100, 0, 0]), [out, rows]);
    rs = await raced();
    out = typeof qtyOnce.settle === 'function' ? await qtyOnce.settle(sqlT, ctx({ kept: [rs[0]], own: new Set(rs.map(r => String(r.id))), ms: qtyOnce.SAME_SUBMIT_MS })) : 'no settle';
    assert('  by the bulk save that kept the first row: the same', J(out) === J([String(rs[1].id)]) && J(qtyOf(await stored('turf'))) === J([100, 0, 0]), out);
    const changed = await q(`SELECT (updated_at > created_at) AS bumped FROM daily_tracking WHERE row_id = $1`, [String(rs[1].id)]);
    assert('  the row set to 0 takes a new time, so open pages\' rows feed brings it', changed[0] && changed[0].bumped === true, changed);
    out = typeof qtyOnce.settle === 'function' ? await qtyOnce.settle(sqlT, ctx({ kept: [rs[0]], own: null, ms: qtyOnce.HOLD_MS })) : 'no settle';
    assert('  looked at again: nothing more to do', J(out) === J([]) && J(qtyOf(await stored('turf'))) === J([100, 0, 0]), out);
    rs = await raced({ edit: true });
    out = typeof qtyOnce.settle === 'function' ? await qtyOnce.settle(sqlT, ctx({ kept: [rs[1]], own: null, ms: qtyOnce.HOLD_MS })) : 'no settle';
    assert('  a row edited since it landed is never set to 0', J(out) === J([]) && J(qtyOf(await stored('turf'))) === J([100, 100, 0]), out);
    rs = await raced();
    await q(`UPDATE daily_tracking SET created_at = created_at - interval '10 minutes', updated_at = updated_at - interval '10 minutes' WHERE row_id = $1`, [String(rs[1].id)]);
    out = typeof qtyOnce.settle === 'function' ? await qtyOnce.settle(sqlT, ctx({ kept: [rs[0]], own: null, ms: qtyOnce.HOLD_MS })) : 'no settle';
    assert('  nor a row that landed minutes ago (a stored day is the review list\'s)', J(out) === J([]) && J(qtyOf(await stored('turf'))) === J([100, 100, 0]), out);
    // Another crew's row within the moment: the bulk save's settle never takes it.
    await clearJob('turf');
    await putKey('fct_lists', LISTS2);
    const c1 = await crewSave(CREW, T0, { old: true }), c2 = await crewSave(CREW2, T0 + 20, { old: true });
    await post('turf', c1.posts[0].body, U.T_L2);
    const c2rows = c2.posts[0].body.rows;
    for (const r of c2rows) await post('turf', { projectId: JOB('turf').id, row: Object.assign({}, r, { quantity: r === c2rows[0] ? 100 : 0 }), qtyOnce: true }, U.T_L2);
    out = typeof qtyOnce.settle === 'function' ? await qtyOnce.settle(sqlT, ctx({ kept: [c2rows[0]], own: new Set(c2rows.map(r => String(r.id))), ms: qtyOnce.SAME_SUBMIT_MS })) : 'no settle';
    assert('  a bulk save\'s settle leaves another crew\'s row alone, however close', J(out) === J([]) && total(await stored('turf')) === 200, out);
    await putKey('fct_lists', LISTS);
  }

  // ── F. An edit is never changed ──────────────────────────────────────────
  console.log('\n[F. an edit]');
  {
    await clearJob('turf');
    const form = await phoneSave('turf', ONE_BLOCK, { old: true });
    await post('turf', form.posts[0].body, U.T_L3);
    const second = form.posts[0].body.rows[1];
    const r = await call('PUT', { division: 'turf', id: String(second.id) }, { row: Object.assign({}, second, { quantity: 100 }), projectId: JOB('turf').id }, U.T_L3);
    const rows = await stored('turf');
    assert('a level 3 typing 100 on the second row: stored 100, answered 200', r.statusCode === 200 && byId(rows, second.id).qty === 100 && !r.body.qtyCorrected, [r.statusCode, r.body]);
    // The old tab that sent the save still holds 100 on every row: its own
    // edit of the second row's hours sends that 100 back. A normal edit, so
    // stored as sent and answered 200 (no 409): the review list of stored
    // days finds such a day.
    await clearJob('turf');
    const f2 = await phoneSave('turf', ONE_BLOCK, { old: true, costFree: true });
    await post('turf', f2.posts[0].body, U.T_L2);
    const held = f2.posts[0].body.rows[1];
    const r2 = await call('PUT', { division: 'turf', id: String(held.id) }, { row: Object.assign({}, held, { labor_hours: 7.5 }), projectId: JOB('turf').id }, U.T_L2);
    const rows2 = await stored('turf');
    assert('  the old tab\'s own edit of the second row (hours 7.5, the 100 it still holds): stored as sent, answered 200',
      r2.statusCode === 200 && byId(rows2, held.id).qty === 100 && byId(rows2, held.id).hrs === 7.5, [r2.statusCode, rows2]);
  }

  await teardown();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error(e); try { await teardown(); await pool.end(); } catch { /* */ } process.exit(1); });
