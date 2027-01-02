#!/usr/bin/env node
'use strict';
/**
 * Job money a save below level 3 does not change, against a real Postgres:
 * the real api/bid-items.js and api/data/[key].js, real sign-in tokens, the
 * real requireAuth reading each users row (api/lib/job-money-keep.js has the
 * merge rules; scripts/test-job-money-keep.js runs them case by case).
 *
 *   a bid line's price        kept as stored below level 3, or where the page
 *                             says it draws no money (costFree); a page that
 *                             does not say so is refused when it would change
 *                             one (409 Reload); a priced line's codes and unit
 *                             likewise; the bid mirror reads the line as stored
 *   a job saved whole         the same, line by line; lines the save leaves
 *                             out, lines with no id or a shared id, a record
 *                             sent with no bid; two priced lines' codes
 *                             swapped; the split by year from stale prices,
 *                             none (each year's bid budget the server's), or
 *                             with no bid; a new job with prices, or with a
 *                             line read as priced; under a compare-and-set,
 *                             and 503 after six lost rounds
 *   the read markers          `priced` and `pctWeight` on a line are never
 *                             stored, at any level; a kept line's answer says
 *                             whether it has a price, never what it is
 *   the old single job lists  refused below level 3 (a guard: so since the
 *                             daily-row money change)
 *   Cost Tracking's rows      below level 3 a save changes only their status,
 *                             rows with no id included; 409 after six lost
 *                             rounds
 *   a partial update's bid    admin and level 3 only, and its contract by year
 *   Mathis                    its writes run these handlers, and none of its
 *                             actions writes a job, a bid line or cost rows
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-job-money-keep-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool, Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'job-money-keep-test-secret';

const CO = 'JMKEEP';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
// `hook` (when set) is told of each statement after it ran: the races below
// land a colleague's save between a handler's read and its write.
let hook = null;
let statements = [];
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      statements.push(text);
      const rows = (await pool.query(text, values)).rows;
      if (hook) await hook(text, values, rows);
      return rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const H = {
  bid:  require(path.join(ROOT, 'api/bid-items.js')),
  data: require(path.join(ROOT, 'api/data/[key].js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': String(MIN_PAGE_REV) };
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_ADMIN: { turf: 'admin' }, T_L3: { turf: 'level3' }, T_L2: { turf: 'level2' }, T_L1: { turf: 'level1' }, T_SALES: { turf: 'sales' },
  P_L3: { paving: 'level3' }, P_L2: { paving: 'level2' }, P_SALES: { paving: 'sales' },
  K_L3: { kiewit: 'level3' }, K_L2: { kiewit: 'level2' },
  M_L3: { mansio: 'level3' }, M_L2: { mansio: 'level2' },
  TL2_PA: { turf: 'level2', paving: 'admin' }, TL3_PL2: { turf: 'level3', paving: 'level2' },
  PLAT: null,
};
const U = {};
function legacyRole(roles) {
  if (roles.turf === 'sales') return 'level1';
  if (roles.turf && roles.turf !== 'no_access') return roles.turf;
  return ['admin', 'level3', 'level2', 'level1'].find(r => Object.values(roles).includes(r)) || 'level1';
}

async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Job Money Keep Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [('jmk_' + name).toLowerCase(), CO, plat ? 'admin' : legacyRole(roles), plat, plat ? null : JSON.stringify(roles)]);
    // A token claims whatever it was signed with; requireAuth re-reads the row.
    const token = jwt.sign({ userId: row.id, username: ('jmk_' + name).toLowerCase(), companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token };
  }
}
async function teardown() {
  try { await q(`DELETE FROM bid_items WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  try { await q(`DELETE FROM cost_items WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  try { await q(`DELETE FROM purchase_orders WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  try { await q(`DELETE FROM projects WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

// ── Jobs ─────────────────────────────────────────────────────────────────
// Ids of this suite's own: projects.id and bid_items.id are keys across companies.
let jobN = 0;
const PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
const line = (id, uc, extra) => Object.assign({ id, cost_code: 'Sod', sub_code: 'S-' + id, description: 'Line ' + id,
  quantity: 10, unit: 'SY', unit_cost: uc, start_date: '2027-03-01', target_date: '2027-03-20', planned_rate: 100, change_orders: [] }, extra || {});
async function seed(division, record) {
  const id = `jmk${++jobN}${division[0]}`;
  const key = PREFIX[division] + id;
  if (division === 'turf') await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'Job') ON CONFLICT (id) DO NOTHING`, [id, CO]);
  const value = record === null ? null : Object.assign({ id, 'project-name': 'Job ' + id }, record);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())`, [CO + ':' + key, JSON.stringify(value)]);
  return { id, key, division };
}
const rowOf = async key => (await q(`SELECT value, updated_at::text AS t FROM app_data WHERE key = $1`, [CO + ':' + key]))[0];
const blob = async key => { const r = await rowOf(key); return r ? r.value : undefined; };
const bidOf = async key => ((await blob(key)) || {}).bidItems || [];
const lineOf = async (key, id) => (await bidOf(key)).find(b => b && b.id === id);
// The same, as {} where the line is gone (a check of its fields then fails, rather than crash).
const lineAt = async (key, id) => (await lineOf(key, id)) || {};
const raw = async key => (await q(`SELECT value::text AS v, updated_at::text AS t FROM app_data WHERE key = $1`, [CO + ':' + key]))[0];
const mirrorCost = async id => { const r = (await q(`SELECT unit_cost FROM bid_items WHERE id = $1`, [id]))[0]; return r ? Number(r.unit_cost) : undefined; };

// G1b: a change to a stored job record names the version the page read it
// at (baseVersion, without versions=1, so each answer is as it was). Each
// save here reads it just before, as a page holds the version of its last
// read; one that names a version of its own sends that. A key that carries
// no version (the cost rows, the old lists) and a job with no record send none.
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
const versionNow = async key => { const r = (await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]))[0]; return r ? r.v : null; };
const withBase = async (key, body) => {
  if (!JV.isVersionedKey(key) || 'baseVersion' in body) return body;
  const v = await versionNow(key);
  return v ? Object.assign({}, body, { baseVersion: v }) : body;
};
const putLine = async (user, job, item, extra) => call(H.bid, 'PUT',
  { id: item.id, projectId: job.id, projectKey: job.key }, await withBase(job.key, Object.assign({ bidItem: item, ts: Date.now() }, extra || {})), user);
const putJob = async (user, key, value, extra) => call(H.data, 'PUT', { key }, await withBase(key, Object.assign({ value }, extra || {})), user);
const patchJob = async (user, key, fields) => call(H.data, 'PATCH', { key }, await withBase(key, { fields }), user);
const FREE = { costFree: true };

// ── /api/bid-items ───────────────────────────────────────────────────────
async function testBidLine() {
  console.log('\n/api/bid-items — a line saved below level 3 keeps its stored price');
  let job = await seed('turf', { bidItems: [line('a', 5)] });
  const lineA = line('a', 99, { quantity: 12, start_date: '2027-04-01', target_date: '2027-04-30', planned_rate: 140,
    change_orders: [{ id: 'co1', date: '2027-02-01', qty_delta: 2, note: 'more' }] });
  let r = await putLine(U.T_L2, job, lineA, FREE);
  let a = await lineAt(job.key, 'a');
  assert('Turf level 2, costFree, sending 99 over 5: 200', r.statusCode === 200, show(r));
  assert('…the stored price is still 5', a && a.unit_cost === 5, JSON.stringify(a));
  assert('…its quantity, dates, Plan / Day and change orders are the request\'s', a && a.quantity === 12 && a.start_date === '2027-04-01'
    && a.target_date === '2027-04-30' && a.planned_rate === 140 && a.change_orders.length === 1 && a.change_orders[0].qty_delta === 2, JSON.stringify(a));
  assert('…the bid mirror holds 5', (await mirrorCost('a')) === 5, await mirrorCost('a'));
  assert('…the answer says the price was kept and that the line has one, never what it is, and the line\'s weight in percent complete', r.body && JSON.stringify(r.body)
    === JSON.stringify({ ok: true, pricesKept: true, priced: true, weights: { a: 100 } }), show(r));

  let before = await raw(job.key);
  r = await putLine(U.T_L2, job, line('a', 99, { quantity: 13 }));
  assert('the same without costFree (a page from before): 409 Reload, saying why', r.statusCode === 409 && r.body.error === 'Reload'
    && /only level 3 and admin/.test(r.body.detail) && /Reload the page/.test(r.body.detail), show(r));
  assert('…the job byte for byte as it was', JSON.stringify(await raw(job.key)) === JSON.stringify(before));
  r = await putLine(U.T_L2, job, line('a', '5.00', { quantity: 14 }));
  assert('…sending the stored price ("5.00"): 200, merged', r.statusCode === 200 && (await lineAt(job.key, 'a')).quantity === 14
    && (await lineAt(job.key, 'a')).unit_cost === 5, show(r));

  r = await putLine(U.T_L2, job, line('n', 7), FREE);
  let n = await lineAt(job.key, 'n');
  assert('Turf level 2, costFree, adding a line priced 7: 200, stored with no price ("")', r.statusCode === 200 && n && n.unit_cost === '', JSON.stringify(n));
  assert('…the mirror holds 0', (await mirrorCost('n')) === 0, await mirrorCost('n'));
  r = await putLine(U.T_L2, job, line('n2', 7));
  assert('…without costFree: 409 Reload, nothing added', r.statusCode === 409 && r.body.error === 'Reload' && !(await lineOf(job.key, 'n2')), show(r));

  job = await seed('turf', { bidItems: [{ id: 'q', cost_code: 'Old', quantity: 2, unitCost: 7 }] });
  r = await putLine(U.T_L2, job, { id: 'q', cost_code: 'Old', quantity: 3, unitCost: 7 }, FREE);
  let ql = await lineAt(job.key, 'q');
  assert('a line priced only by unitCost keeps unitCost 7 after a Turf level 2 edit', r.statusCode === 200 && ql.unitCost === 7 && !('unit_cost' in ql)
    && ql.quantity === 3, JSON.stringify(ql));
  assert('…the answer says it has a price, without it (weighed as the page weighs a line with no unit_cost); the mirror holds it', JSON.stringify(r.body) === JSON.stringify({ ok: true, pricesKept: true, priced: true, weights: { q: 0.001 } })
    && (await mirrorCost('q')) === 7, show(r));
  r = await putLine(U.T_L2, job, { id: 'q', cost_code: 'Old', quantity: 4, unit_cost: 9, unitCost: 7 });
  assert('…a price typed over it from a page from before: 409 Reload', r.statusCode === 409 && (await lineAt(job.key, 'q')).quantity === 3, show(r));

  console.log('\n/api/bid-items — a priced line keeps its codes and unit below level 3');
  job = await seed('turf', { bidItems: [line('pc', 5), line('np', '')] });
  r = await putLine(U.T_L2, job, line('pc', 5, { cost_code: 'Seed', sub_code: 'S-moved', unit: 'AC', quantity: 11 }), FREE);
  let pc = await lineAt(job.key, 'pc');
  assert('Turf level 2, costFree, a priced line sent with other codes and unit: 200, its codes and unit as stored', r.statusCode === 200
    && pc.cost_code === 'Sod' && pc.sub_code === 'S-pc' && pc.unit === 'SY' && pc.unit_cost === 5, `${show(r)} ${JSON.stringify(pc)}`);
  assert('…its quantity the request\'s', pc.quantity === 11, JSON.stringify(pc));
  const mrow = (await q(`SELECT cost_code, sub_code, unit, unit_cost::float AS uc, quantity::float AS qty FROM bid_items WHERE id = 'pc'`))[0] || {};
  assert('…and the bid mirror holds the stored codes, unit and price', mrow.cost_code === 'Sod' && mrow.sub_code === 'S-pc' && mrow.unit === 'SY'
    && mrow.uc === 5 && mrow.qty === 11, JSON.stringify(mrow));
  r = await putLine(U.T_L2, job, line('np', '', { sub_code: 'S-named', unit: 'LF' }), FREE);
  assert('…a line with no price renamed and re-measured: stored (Turf level 2 names the lines it adds)', r.statusCode === 200
    && (await lineAt(job.key, 'np')).sub_code === 'S-named' && (await lineAt(job.key, 'np')).unit === 'LF', show(r));
  before = await raw(job.key);
  r = await putLine(U.T_L2, job, line('pc', 5, { sub_code: 'S-moved' }));
  assert('…the priced line renamed from a page from before: 409 Reload, saying why', r.statusCode === 409 && r.body.error === 'Reload'
    && /cost code, sub code or unit of a line that has a price/.test(r.body.detail), show(r));
  assert('…the job byte for byte as it was', JSON.stringify(await raw(job.key)) === JSON.stringify(before));
  r = await putLine(U.T_L3, job, line('pc', 5, { sub_code: 'S-moved' }));
  assert('(control) level 3 renames it (200)', r.statusCode === 200 && (await lineAt(job.key, 'pc')).sub_code === 'S-moved', show(r));

  // The statement reads a price as hasPrice does (api/lib/job-money-keep.js):
  // each value on a line of its own, renamed by Turf level 2; the sub code is
  // kept exactly where hasPrice says the line has a price.
  const priceValues = [['unit_cost', 5], ['unit_cost', '5'], ['unit_cost', '$1,250.00'], ['unit_cost', '0'], ['unit_cost', '0.00'], ['unit_cost', ''],
    ['unit_cost', null], ['unit_cost', 'abc'], ['unit_cost', '-3'], ['unit_cost', '.5'], ['unit_cost', '-'], ['unit_cost', '1.2.3'], ['unit_cost', '5.'],
    ['unit_cost', true], ['unit_cost', { v: 1 }], ['unit_cost', 0], ['unitCost', 7], ['bid_item_cost', '0'], ['bidItemCost', '12-3'], ['unit_cost', '..5']];
  const { hasPrice } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
  job = await seed('turf', { bidItems: priceValues.map(([k, v], i) => ({ id: 'pv' + i, cost_code: 'Sod', sub_code: 'S' + i, quantity: 1, [k]: v })) });
  const disagree = [];
  for (let i = 0; i < priceValues.length; i++) {
    const [k, v] = priceValues[i];
    const stored = { id: 'pv' + i, cost_code: 'Sod', sub_code: 'S' + i, quantity: 1, [k]: v };
    r = await putLine(U.T_L2, job, { id: 'pv' + i, cost_code: 'Sod', sub_code: 'S' + i + '-new', quantity: 2, [k]: v }, FREE);
    const kept = (await lineAt(job.key, 'pv' + i)).sub_code === 'S' + i;
    if (r.statusCode !== 200 || kept !== hasPrice(stored)) disagree.push(`${k}=${JSON.stringify(v)}: ${r.statusCode} kept=${kept} hasPrice=${hasPrice(stored)}`);
  }
  assert(`the statement tells a priced line as hasPrice does, over ${priceValues.length} kinds of value`, disagree.length === 0, disagree.join('; '));

  // The mirror reads a line's price as a whole save's mirror does (syncForKey:
  // unit_cost, else unitCost), whichever save ran last.
  job = await seed('turf', { bidItems: [{ id: 'mo', cost_code: 'Sod', sub_code: 'S-mo', quantity: 2, unit_cost: '', unitCost: 7 }] });
  r = await putLine(U.T_L2, job, { id: 'mo', cost_code: 'Sod', sub_code: 'S-mo', quantity: 3, unit_cost: '', unitCost: 7 }, FREE);
  const afterLine = await mirrorCost('mo');
  r = await putJob(U.T_L3, job.key, await blob(job.key));
  const afterWhole = await mirrorCost('mo');
  assert('a line stored with unit_cost "" and unitCost 7: the mirror reads the same after a level 2 line save as after a whole save',
    r.statusCode === 200 && afterLine === afterWhole, `line save ${afterLine}, whole save ${afterWhole}`);

  job = await seed('turf', { bidItems: [line('x', 5), line('x', 9)] });
  r = await putLine(U.T_L2, job, line('x', 1, { quantity: 30 }), FREE);
  let xs = (await bidOf(job.key)).filter(b => b.id === 'x');
  assert('two lines sharing an id each keep their own price (5 and 9)', r.statusCode === 200 && xs.length === 2
    && xs[0].unit_cost === 5 && xs[1].unit_cost === 9 && xs.every(b => b.quantity === 30), JSON.stringify(xs));

  // A level 3 price lands while the level 2 line save waits on the row.
  job = await seed('turf', { bidItems: [line('r', 5)] });
  const tx = new Client({ connectionString: URL });
  await tx.connect();
  try {
    await tx.query('BEGIN');
    await tx.query(`UPDATE app_data SET value = jsonb_set(value, '{bidItems,0,unit_cost}', '6'), updated_at = NOW() WHERE key = $1`, [CO + ':' + job.key]);
    // The page read the job before the level 3's price: the version it names.
    const pending = putLine(U.T_L2, job, line('r', 5, { quantity: 50 }), Object.assign({ baseVersion: await versionNow(job.key) }, FREE));
    let waiting = false;
    for (let i = 0; i < 50 && !waiting; i++) {
      await sleep(40);
      waiting = (await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`))[0].n > 0;
    }
    assert('race: the level 2 line save waits on the row a level 3 holds', waiting);
    await tx.query('COMMIT');
    r = await pending;
    let rl = await lineAt(job.key, 'r');
    // On its version (G1b): the level 3's write moved it, so the level 2's
    // is told so and writes nothing; the page re-reads and sends it again.
    assert('race: the level 2 save, on the version it read, is answered Conflict once the level 3\'s lands: nothing of it written',
      r.statusCode === 409 && r.body.error === 'Conflict' && rl.unit_cost === 6 && rl.quantity === 10, `${show(r)} ${JSON.stringify(rl)}`);
    r = await putLine(U.T_L2, job, line('r', 5, { quantity: 50 }), FREE);
    rl = await lineAt(job.key, 'r');
    assert('race: the level 2 save lands (200) with the level 3\'s price, 6, and its own quantity', r.statusCode === 200 && rl.unit_cost === 6
      && rl.quantity === 50, `${show(r)} ${JSON.stringify(rl)}`);
  } finally { try { await tx.query('ROLLBACK'); } catch { /* committed */ } await tx.end(); }

  console.log('\n/api/bid-items — admin and level 3 set prices as before (control)');
  for (const [who, division] of [['T_L3', 'turf'], ['T_ADMIN', 'turf'], ['PLAT', 'turf'], ['P_L3', 'paving'], ['TL2_PA', 'paving'], ['TL3_PL2', 'turf']]) {
    job = await seed(division, { bidItems: [line('c', 5)] });
    r = await putLine(U[who], job, line('c', 8.5));
    assert(`${who} (${division}): 200 { ok: true }, the price 8.5 stored`, r.statusCode === 200 && JSON.stringify(r.body) === '{"ok":true}'
      && (await lineAt(job.key, 'c')).unit_cost === 8.5, show(r));
  }
  job = await seed('paving', { bidItems: [line('c', 5)] });
  r = await putLine(U.TL3_PL2, job, line('c', 8.5));
  assert('TL3_PL2 on Paving (level 2 there): refused the line save, as before (403)', r.statusCode === 403 && (await lineAt(job.key, 'c')).unit_cost === 5, show(r));

  console.log('\n/api/bid-items — a deleted or archived job is answered as before');
  job = await seed('turf', null);
  r = await putLine(U.T_L2, job, line('d', 9));
  assert('a deleted job, from a page from before: 409 Deleted', r.statusCode === 409 && r.body.error === 'Deleted', show(r));
  job = await seed('turf', { archived: true, archivedAt: '2027-01-01T00:00:00Z', bidItems: [line('d', 5)] });
  r = await putLine(U.T_L2, job, line('d', 9));
  assert('an archived job, from a page from before: 409 Archived', r.statusCode === 409 && r.body.error === 'Archived', show(r));
  r = await putLine(U.T_L2, job, line('d', 9), FREE);
  assert('…costFree: 409 Archived', r.statusCode === 409 && r.body.error === 'Archived', show(r));
  // A version the page holds of it (a record since gone from the table).
  r = await putLine(U.T_L2, { id: 'jmknone', key: 'fct_project_jmknone' }, line('d', 9), { baseVersion: '2026-12-01T00:00:00.000000Z' });
  assert('a job with no record: 404 as before (the page then saves the job whole)', r.statusCode === 404, show(r));
}

// ── /api/data job records ────────────────────────────────────────────────
async function testWholeJob() {
  console.log('\n/api/data job records — a job saved whole below level 3 keeps every stored price');
  const prices = [5, 7.25, '12'];
  const mk = () => ({ bidItems: [line('w1', prices[0]), line('w2', prices[1]), line('w3', prices[2])], 'contract-value': '913.29', pinned: false });
  const cases = [
    ['T_L1', 'turf', v => { v.pinned = true; }, v => v.pinned === true],
    ['T_SALES', 'turf', v => { v.bidItems[0].is_complete = true; }, v => v.bidItems[0].is_complete === true],
    ['T_L2', 'turf', v => { v.bidItems[1].quantity = 77; }, v => v.bidItems[1].quantity === 77],
    ['P_L2', 'paving', v => { v.bidItems[1].is_complete = true; v.bidItems[1].target_date = '2027-04-15'; },
      v => v.bidItems[1].is_complete === true && v.bidItems[1].target_date === '2027-04-15'],
    ['P_SALES', 'paving', v => { v.bidItems[0].is_complete = true; }, v => v.bidItems[0].is_complete === true],
    ['K_L2', 'kiewit', v => { v.pinned = true; }, v => v.pinned === true],
    ['M_L2', 'mansio', v => { v['contract-value'] = '914.00'; }, v => v['contract-value'] === '914.00'],
    ['TL3_PL2', 'paving', v => { v.bidItems[2].start_date = '2027-02-02'; }, v => v.bidItems[2].start_date === '2027-02-02'],
    ['TL2_PA', 'turf', v => { v.bidItems[2].quantity = 4; }, v => v.bidItems[2].quantity === 4],
  ];
  for (const [who, division, edit, edited] of cases) {
    const job = await seed(division, mk());
    const sent = JSON.parse(JSON.stringify(await blob(job.key)));
    edit(sent);
    sent.bidItems.forEach(b => { b.unit_cost = 432.17; });
    const r = await putJob(U[who], job.key, sent, FREE);
    const now = await blob(job.key);
    assert(`${who} (${division}), costFree, every price changed: 200, every price as stored`, r.statusCode === 200
      && JSON.stringify(now.bidItems.map(b => b.unit_cost)) === JSON.stringify(prices), `${show(r)} ${JSON.stringify(now.bidItems.map(b => b.unit_cost))}`);
    assert(`…and ${who}'s own edit stored`, edited(now), JSON.stringify(now));
  }

  console.log('\n/api/data job records — lines a stale copy leaves out');
  let job = await seed('turf', { bidItems: [line('o1', 5), line('o2', '')] });
  const staleCopy = JSON.parse(JSON.stringify(await blob(job.key)));
  let r = await putLine(U.T_L3, job, line('o3', 21.5));
  assert('a level 3 adds a priced line (200)', r.statusCode === 200 && (await lineAt(job.key, 'o3')).unit_cost === 21.5, show(r));
  r = await putJob(U.T_L1, job.key, Object.assign({}, staleCopy, { pinned: true }), FREE);
  assert('Turf level 1 pins the job from a copy read before it: the line and its price survive', r.statusCode === 200
    && (await lineAt(job.key, 'o3')).unit_cost === 21.5 && (await blob(job.key)).pinned === true, show(r));
  r = await putJob(U.T_L2, job.key, Object.assign({}, staleCopy, { pinned: true, client: 'Acme' }), FREE);
  assert('Turf level 2 edits a card field from that copy: the line and its price survive', r.statusCode === 200
    && (await lineAt(job.key, 'o3')).unit_cost === 21.5 && (await blob(job.key)).client === 'Acme', show(r));
  r = await putJob(U.T_L1, job.key, Object.assign({}, staleCopy, { pinned: false }));
  assert('…from a page that does not say it draws no money: 409 Reload (it would remove a priced line)', r.statusCode === 409
    && r.body.error === 'Reload' && (await blob(job.key)).pinned === true, show(r));

  job = await seed('turf', { bidItems: [line('u1', 5), line('u2', ''), line('u3', 8)] });
  let cur = await blob(job.key);
  r = await putJob(U.T_L2, job.key, Object.assign({}, cur, { bidItems: cur.bidItems.filter(b => b.id !== 'u2') }), FREE);
  assert('Turf level 2 removes a line with no price: removed', r.statusCode === 200 && !(await lineOf(job.key, 'u2')), show(r));
  cur = await blob(job.key);
  r = await putJob(U.T_L2, job.key, Object.assign({}, cur, { bidItems: cur.bidItems.filter(b => b.id !== 'u3') }), FREE);
  assert('Turf level 2 removes a priced line: kept, with its price', r.statusCode === 200 && (await lineAt(job.key, 'u3')).unit_cost === 8, show(r));
  cur = await blob(job.key);
  r = await putJob(U.T_L2, job.key, Object.assign({}, cur, { bidItems: cur.bidItems.concat([line('u4', 66)]) }), FREE);
  assert('Turf level 2 adds a line with a price: added with no price ("")', r.statusCode === 200 && (await lineAt(job.key, 'u4')).unit_cost === '', show(r));

  job = await seed('paving', { bidItems: [line('p1', 5), line('p2', 6)] });
  const pavingCopy = JSON.parse(JSON.stringify(await blob(job.key)));
  r = await putJob(U.P_L3, job.key, Object.assign({}, pavingCopy, { bidItems: [pavingCopy.bidItems[0]] }));
  assert('a Paving level 3 deletes a line (200)', r.statusCode === 200 && !(await lineOf(job.key, 'p2')), show(r));
  r = await putJob(U.P_L2, job.key, Object.assign({}, pavingCopy, { pinned: true }), FREE);
  assert('a Paving level 2 saving a copy that still holds it: the line does not come back', r.statusCode === 200
    && !(await lineOf(job.key, 'p2')) && (await blob(job.key)).pinned === true, show(r));

  console.log('\n/api/data job records — lines kept whole, as stored');
  job = await seed('turf', { bidItems: [line('i1', 5), { cost_code: 'NoId', quantity: 2, unit_cost: 9 }] });
  cur = await blob(job.key);
  cur.bidItems[1].unit_cost = 1; cur.pinned = true;
  r = await putJob(U.T_L1, job.key, cur, FREE);
  let bid = await bidOf(job.key);
  assert('a stored line with no id, priced 9: still 9, in its place', r.statusCode === 200 && bid.length === 2 && bid[1].unit_cost === 9
    && bid[1].cost_code === 'NoId', JSON.stringify(bid));
  r = await putJob(U.T_L1, job.key, cur);
  assert('…the same from a page from before: 409 Reload, nothing dropped unseen', r.statusCode === 409 && r.body.error === 'Reload', show(r));
  job = await seed('turf', { bidItems: [line('x', 5), line('x', 9)] });
  cur = await blob(job.key);
  cur.bidItems.forEach(b => { b.unit_cost = 7; });
  r = await putJob(U.T_L2, job.key, cur, FREE);
  bid = await bidOf(job.key);
  assert('two stored lines with id x, priced 5 and 9: still 5 and 9', r.statusCode === 200 && bid.map(b => b.unit_cost).join() === '5,9', JSON.stringify(bid));
  job = await seed('turf', { bidItems: [line('b1', 5)] });
  r = await putJob(U.T_L1, job.key, { id: job.id, 'project-name': 'Renamed', pinned: true }, FREE);
  bid = await bidOf(job.key);
  assert('a record saved with no bid by Turf level 1: the stored bid unchanged', r.statusCode === 200 && bid.length === 1 && bid[0].unit_cost === 5
    && (await blob(job.key))['project-name'] === 'Renamed', show(r));
  r = await putJob(U.T_L1, job.key, { id: job.id, 'project-name': 'Again' });
  assert('…from a page from before too', r.statusCode === 200 && (await bidOf(job.key)).length === 1, show(r));

  console.log('\n/api/data job records — stale prices');
  job = await seed('turf', { bidItems: [line('s1', 6)] });
  cur = await blob(job.key);
  cur.bidItems[0].unit_cost = 5;
  const before = await raw(job.key);
  r = await putJob(U.T_L1, job.key, Object.assign({}, cur, { pinned: true }));
  assert('Turf level 1, a page from before, a copy with a stale price: 409 Reload, nothing written', r.statusCode === 409 && r.body.error === 'Reload'
    && JSON.stringify(await raw(job.key)) === JSON.stringify(before), show(r));
  r = await putJob(U.T_L2, job.key, Object.assign({}, cur, { 'contract-amount': '1000', 'contract-years': { rest: '2028', years: [{ year: '2027', amount: '500', bid: '25' }] } }), FREE);
  assert('Turf level 2, costFree, stale prices and a change to the split by year: saved (200), the stored price kept',
    r.statusCode === 200 && (await lineAt(job.key, 's1')).unit_cost === 6, show(r));
  assert('…the year\'s bid budget worked out from the stored price (10 × 6 × 500 / 1,000 = 30), not the page\'s 25',
    sameJson((await blob(job.key))['contract-years'], { rest: '2028', years: [{ year: '2027', amount: '500', bid: '30' }] }),
    JSON.stringify((await blob(job.key))['contract-years']));
  r = await putJob(U.T_L2, job.key, Object.assign({}, cur, { client: 'Acme' }), FREE);
  assert('…without the change to the split: merged, the stored price kept', r.statusCode === 200 && (await lineAt(job.key, 's1')).unit_cost === 6
    && (await blob(job.key)).client === 'Acme', show(r));
  const years = { rest: '2028', years: [{ year: '2027', amount: '500', bid: '30' }] };
  await q(`UPDATE app_data SET value = jsonb_set(value, '{contract-years}', $2::jsonb) WHERE key = $1`, [CO + ':' + job.key, JSON.stringify(years)]);
  cur = await blob(job.key);
  cur.bidItems[0].unit_cost = 5;
  r = await putJob(U.T_L2, job.key, Object.assign({}, cur, { client: 'Acme 2', 'contract-years': { years: [{ bid: '30', amount: '500', year: '2027' }], rest: '2028' } }), FREE);
  assert('stale prices, and the split as stored with its keys in the page\'s order (not Postgres\'): no change to the split, saved',
    r.statusCode === 200 && (await blob(job.key)).client === 'Acme 2' && (await lineAt(job.key, 's1')).unit_cost === 6, show(r));

  console.log('\n/api/data job records — two priced lines\' codes swapped');
  // Stored: Sod / S-a priced 5 and Seed / S-b priced 500. Sent: the same ids
  // and prices with the codes, units and descriptions swapped, and a's
  // quantity 0 — each code then priced as the other was.
  const swapRec = () => ({ bidItems: [
    line('a', 5, { cost_code: 'Sod', sub_code: 'S-a', description: 'Sod laid', unit: 'SY' }),
    line('b', 500, { cost_code: 'Seed', sub_code: 'S-b', description: 'Seed sown', unit: 'AC' }),
  ] });
  const swapped = v => {
    const [a, b] = v.bidItems;
    [a.cost_code, b.cost_code] = [b.cost_code, a.cost_code];
    [a.sub_code, b.sub_code] = [b.sub_code, a.sub_code];
    [a.unit, b.unit] = [b.unit, a.unit];
    [a.description, b.description] = [b.description, a.description];
    a.quantity = 0;
    return v;
  };
  const codesOf = async key => (await bidOf(key)).map(b => `${b.cost_code}/${b.sub_code}/${b.unit}:${b.unit_cost}`).join(' ');
  const asStored = 'Sod/S-a/SY:5 Seed/S-b/AC:500';
  for (const [who, division, extra] of [['P_L2', 'paving', {}], ['K_L2', 'kiewit', {}], ['M_L2', 'mansio', FREE], ['T_L1', 'turf', FREE],
    ['T_SALES', 'turf', FREE], ['P_SALES', 'paving', FREE], ['TL3_PL2', 'paving', {}]]) {
    const job = await seed(division, swapRec());
    const r = await putJob(U[who], job.key, swapped(await blob(job.key)), extra);
    assert(`${who} (${division})${extra.costFree ? ', costFree' : ', a page from before'}: 200, and each price is still on its own codes and unit`,
      r.statusCode === 200 && (await codesOf(job.key)) === asStored, `${show(r)} ${await codesOf(job.key)}`);
    assert('…the quantity and description as stored too (a level that changes no bid line)', (await lineAt(job.key, 'a')).quantity === 10
      && (await lineAt(job.key, 'a')).description === 'Sod laid', JSON.stringify(await lineAt(job.key, 'a')));
  }
  let sw = await seed('turf', swapRec());
  r = await putJob(U.T_L2, sw.key, swapped(await blob(sw.key)), FREE);
  assert('T_L2, costFree: 200, each price still on its own codes and unit', r.statusCode === 200 && (await codesOf(sw.key)) === asStored,
    `${show(r)} ${await codesOf(sw.key)}`);
  assert('…its quantity stored (Turf level 2 sets quantities)', (await lineAt(sw.key, 'a')).quantity === 0, JSON.stringify(await lineAt(sw.key, 'a')));
  sw = await seed('turf', swapRec());
  let swBefore = await raw(sw.key);
  r = await putJob(U.T_L2, sw.key, swapped(await blob(sw.key)));
  assert('T_L2, a page from before: 409 Reload, saying a priced line\'s codes or unit would change', r.statusCode === 409 && r.body.error === 'Reload'
    && /cost code, sub code or unit of a line that has a price/.test(r.body.detail), show(r));
  assert('…the job byte for byte as it was', JSON.stringify(await raw(sw.key)) === JSON.stringify(swBefore));
  sw = await seed('turf', swapRec());
  r = await putJob(U.T_L3, sw.key, swapped(await blob(sw.key)));
  assert('(control) T_L3: the swap stored as sent', r.statusCode === 200 && (await codesOf(sw.key)) === 'Seed/S-b/AC:5 Sod/S-a/SY:500', await codesOf(sw.key));

  console.log('\n/api/data job records — a record sent with no bid, and the split by year');
  const yrs = n => ({ rest: '2028', years: [{ year: '2027', amount: '500', bid: String(n) }] });
  let nb = await seed('turf', { bidItems: [line('nb', 5)], 'contract-years': yrs(50) });
  r = await putJob(U.T_L2, nb.key, { id: nb.id, 'contract-years': yrs(1) }, FREE);
  assert('T_L2, costFree, no bid sent, a year as stored sent with another bid: saved, the stored bid and the year\'s bid as stored', r.statusCode === 200
    && (await lineAt(nb.key, 'nb')).unit_cost === 5 && (await blob(nb.key))['contract-years'].years[0].bid === '50', show(r));
  r = await putJob(U.T_L1, nb.key, { id: nb.id, 'contract-amount': '1000', 'contract-years': { rest: '2028', years: [{ year: '2027', amount: '400', bid: '0' }] }, pinned: true });
  assert('…T_L1 from a page from before, the year\'s amount changed: saved, its bid worked out from the stored bid (50 × 400 / 1,000)',
    r.statusCode === 200 && (await blob(nb.key)).pinned === true && (await blob(nb.key))['contract-years'].years[0].bid === '20'
    && (await lineAt(nb.key, 'nb')).unit_cost === 5, show(r));
  await q(`UPDATE app_data SET value = jsonb_set(value, '{contract-years}', $2::jsonb) WHERE key = $1`, [CO + ':' + nb.key, JSON.stringify(yrs(50))]);
  r = await putJob(U.T_L2, nb.key, { id: nb.id, 'contract-years': yrs(50), client: 'Acme' }, FREE);
  assert('…the split as stored: merged, the bid kept', r.statusCode === 200 && (await blob(nb.key)).client === 'Acme'
    && (await lineAt(nb.key, 'nb')).unit_cost === 5 && (await blob(nb.key))['contract-years'].years[0].bid === '50', show(r));

  console.log('\n/api/data job records — a job with no record yet');
  let key = 'fct_project_jmknew1';
  r = await putJob(U.T_L2, key, { id: 'jmknew1', bidItems: [line('nw', 5)] }, FREE);
  assert('Turf level 2, a bid with prices: 409 Refused, saying why, and no record made', r.statusCode === 409 && r.body.error === 'Refused'
    && /no record on the server yet/.test(r.body.detail) && (await rowOf(key)) === undefined, show(r));
  r = await putJob(U.T_L2, key, { id: 'jmknew1', bidItems: [line('nw', '')] }, FREE);
  assert('Turf level 2, a bid with no prices: stored', r.statusCode === 200 && (await bidOf(key)).length === 1, show(r));
  key = 'fct_project_jmknew2';
  r = await putJob(U.T_L3, key, { id: 'jmknew2', bidItems: [line('nw', 5)] });
  assert('(control) level 3: stored as sent', r.statusCode === 200 && (await lineAt(key, 'nw')).unit_cost === 5, show(r));
  key = 'fct_paving_project_jmknew3';
  r = await putJob(U.P_L2, key, { id: 'jmknew3', bidItems: [line('nw', 5)] });
  assert('Paving level 2, a page from before, a bid with prices: 409 Refused, no record', r.statusCode === 409 && r.body.error === 'Refused'
    && (await rowOf(key)) === undefined, show(r));

  console.log('\n/api/data job records — archived and deleted jobs, through the keep path too');
  job = await seed('turf', { archived: true, archivedAt: '2027-01-02T00:00:00Z', bidItems: [line('ar', 5)] });
  r = await putJob(U.T_L2, job.key, { id: job.id, bidItems: [line('ar', 5)] }, FREE);
  assert('a copy from before the archive: 409 Archived, as before', r.statusCode === 409 && r.body.error === 'Archived'
    && /archived, so it was not saved/.test(r.body.detail) && (await blob(job.key)).archived === true, show(r));
  r = await putJob(U.T_L2, job.key, { id: job.id, archived: true, archivedAt: '2027-01-02T00:00:00Z', bidItems: [line('ar', 5, { quantity: 1 })] }, FREE);
  // On its version (G1b), a whole save over an archived record lands only as
  // its restore (T35): the archive is not changed from a copy of it.
  assert('…a copy of the archive itself: 409 Archived, the archive as stored', r.statusCode === 409 && r.body.error === 'Archived'
    && (await lineAt(job.key, 'ar')).quantity === 10 && (await blob(job.key)).archived === true, show(r));
  job = await seed('turf', { restoredAt: '2027-01-03T00:00:00Z', archivedAt: '2027-01-02T00:00:00Z', bidItems: [line('rs', 5)] });
  r = await putJob(U.T_L2, job.key, { id: job.id, bidItems: [line('rs', 5)] }, FREE);
  assert('a copy from before a restore: 409 Archived ("restored"), as before', r.statusCode === 409 && r.body.error === 'Archived'
    && /restored/.test(r.body.detail), show(r));
  job = await seed('turf', null);
  r = await putJob(U.T_L2, job.key, { id: job.id, bidItems: [line('dl', 5)] }, FREE);
  assert('a deleted job: 409 Deleted, as before, and it stays deleted', r.statusCode === 409 && r.body.error === 'Deleted'
    && (await blob(job.key)) === null, show(r));
  r = await putJob(U.T_L3, job.key, { id: job.id, bidItems: [line('dl', 5)] });
  assert('(control) level 3 too: 409 Deleted', r.statusCode === 409 && r.body.error === 'Deleted', show(r));

  console.log('\n/api/data job records — admin and level 3 set prices as before (control)');
  for (const [who, division] of [['T_L3', 'turf'], ['T_ADMIN', 'turf'], ['PLAT', 'kiewit'], ['P_L3', 'paving'], ['K_L3', 'kiewit'], ['M_L3', 'mansio'], ['TL3_PL2', 'turf'], ['TL2_PA', 'paving']]) {
    job = await seed(division, { bidItems: [line('c1', 5), line('c2', 6)] });
    cur = await blob(job.key);
    cur.bidItems[0].unit_cost = 9.75;
    cur.bidItems = [cur.bidItems[0]];
    statements = [];
    r = await putJob(U[who], job.key, cur);
    bid = await bidOf(job.key);
    assert(`${who} (${division}): 200, the new price stored and the line removed, in today's one statement`, r.statusCode === 200
      && bid.length === 1 && bid[0].unit_cost === 9.75 && !statements.some(s => /updated_at::text AS t/.test(s)), show(r));
  }

  console.log('\n/api/data job records — the bid mirror and the purchase orders follow what was stored');
  job = await seed('turf', { bidItems: [line('m1', 5)] });
  cur = await blob(job.key);
  cur.bidItems[0].unit_cost = 99;
  r = await putJob(U.T_L2, job.key, cur, FREE);
  assert('after a Turf level 2 whole save the bid mirror holds the stored price (5)', r.statusCode === 200 && (await mirrorCost('m1')) === 5, await mirrorCost('m1'));
  const poKey = `${CO}:fct_purchase_orders:turf`;
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [poKey, JSON.stringify([{ id: 'jmk-po1', po_number: 'JMK-1', project_id: job.id, cost_code: 'Sod', sub_code: 'S-m1', status: 'pending',
      lines: [{ id: 'jmk-po1-l1', qty: '1', unit_cost: '222.33' }] }])]);
  cur = await blob(job.key);
  cur.bidItems[0].sub_code = 'S-m1 renamed';
  r = await putJob(U.T_L2, job.key, cur, FREE);
  let po = ((await q(`SELECT value FROM app_data WHERE key = $1`, [poKey]))[0].value || [])[0] || {};
  assert('Turf level 2 renaming a priced line\'s sub code, costFree: 200, the sub code as stored', r.statusCode === 200
    && (await lineAt(job.key, 'm1')).sub_code === 'S-m1', JSON.stringify(await lineAt(job.key, 'm1')));
  assert('…and the job\'s purchase order keeps it too', po.sub_code === 'S-m1', JSON.stringify(po));
  await q(`UPDATE app_data SET value = jsonb_set(value, '{bidItems}', (value->'bidItems') || $2::jsonb) WHERE key = $1`,
    [CO + ':' + job.key, JSON.stringify([line('m2', '', { sub_code: 'S-m2' })])]);
  await q(`UPDATE app_data SET value = jsonb_set(value, '{0,sub_code}', '"S-m2"') WHERE key = $1`, [poKey]);
  cur = await blob(job.key);
  cur.bidItems[1].sub_code = 'S-m2 renamed';
  r = await putJob(U.T_L2, job.key, cur, FREE);
  po = ((await q(`SELECT value FROM app_data WHERE key = $1`, [poKey]))[0].value || [])[0] || {};
  assert('(control) a line with no price renamed by Turf level 2 still renames the job\'s purchase order', r.statusCode === 200
    && (await lineAt(job.key, 'm2')).sub_code === 'S-m2 renamed' && po.sub_code === 'S-m2 renamed' && po.lines[0].unit_cost === '222.33', JSON.stringify(po));
}

// ── The compare-and-set ──────────────────────────────────────────────────
async function testCompareAndSet() {
  // G1b: a job's record is written on the version the save names, in one
  // statement, so a write between the handler's read and its write meets
  // another version: written once or told why not, never read round again.
  const VERSIONED_READ = /^\s*SELECT value, to_char\(updated_at AT TIME ZONE 'UTC'/;
  console.log('\n/api/data job records — a level 3 price lands between the read and the write');
  let job = await seed('turf', { bidItems: [line('k1', 5)] });
  const scoped = CO + ':' + job.key;
  const sent = await blob(job.key);
  sent.bidItems[0].quantity = 41;
  let fired = 0, reads = 0;
  hook = async (text, values) => {
    if (!VERSIONED_READ.test(text) || values[0] !== scoped) return;
    reads++;
    if (fired++) return;
    await q(`UPDATE app_data SET value = jsonb_set(value, '{bidItems,0,unit_cost}', '6'), updated_at = NOW() WHERE key = $1`, [scoped]);
  };
  let r;
  try { r = await putJob(U.T_L2, job.key, sent, FREE); } finally { hook = null; }
  let k1 = await lineAt(job.key, 'k1');
  assert('the write finds the record changed and writes nothing: Conflict (409), the level 3\'s price standing',
    r.statusCode === 409 && r.body.error === 'Conflict' && fired >= 1 && k1.unit_cost === 6 && k1.quantity === 10, `${show(r)} reads=${reads} ${JSON.stringify(k1)}`);
  r = await putJob(U.T_L2, job.key, sent, FREE);
  k1 = await lineAt(job.key, 'k1');
  assert('…sent again on the version read now, the save lands (200)', r.statusCode === 200, show(r));
  assert('…with the level 3\'s price (6) and the level 2\'s quantity (41)', k1.unit_cost === 6 && k1.quantity === 41, JSON.stringify(k1));

  console.log('\n/api/data job records — a write between every read');
  job = await seed('turf', { bidItems: [line('k2', 5)] });
  const scoped2 = CO + ':' + job.key;
  const before = (await raw(job.key)).v;
  const sent2 = await blob(job.key);
  sent2.bidItems[0].quantity = 42;
  let bumps = 0;
  hook = async (text, values) => {
    if (!VERSIONED_READ.test(text) || values[0] !== scoped2) return;
    bumps++;
    await q(`UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1`, [scoped2]);
  };
  statements = [];
  try { r = await putJob(U.T_L2, job.key, sent2, FREE); } finally { hook = null; }
  const writes = statements.filter(t => /^\s*(UPDATE|INSERT INTO) app_data/.test(t) && !/^\s*SELECT/.test(t));
  assert('Conflict (409), at once: the change was not saved, and the page reads the job again', r.statusCode === 409 && r.body.error === 'Conflict',
    `${show(r)} bumps=${bumps}`);
  assert('…nothing written', (await raw(job.key)).v === before);
  assert('…one write tried, no rounds (the read before it, and the one that answers the miss)', writes.length === 1 && bumps === 2,
    `writes=${writes.length} reads=${bumps}`);

  console.log('\n/api/data — time (control)');
  job = await seed('turf', { bidItems: Array.from({ length: 400 }, (_, i) => line('big' + i, (i % 9) + 0.5)) });
  const big = await blob(job.key);
  big.bidItems.forEach((b, i) => { b.quantity = i + 1; b.unit_cost = 1; });
  const t0 = Date.now();
  r = await putJob(U.T_L2, job.key, big, FREE);
  const ms = Date.now() - t0;
  const bb = await bidOf(job.key);
  assert(`a 400-line bid saved by Turf level 2 in under 2 s (${ms} ms), every price kept`, r.statusCode === 200 && ms < 2000
    && bb.length === 400 && bb[399].quantity === 400 && bb[399].unit_cost === (399 % 9) + 0.5, show(r));
}

// ── The split by year, and the markers a line is read with ───────────────
// A page below level 3 whose copy of the prices is stale, or holds none (each
// line read with `priced` and `pctWeight` in their place), keys a year of the
// split: saved, each year's bid budget the server's, worked out from the
// stored prices as a level 3 page works it out. The markers are never stored.
const MARKERS = ['priced', 'pctWeight'];
// Postgres hands an object's keys back in its own order.
const { stable } = require(path.join(ROOT, 'api/lib/wipe-guard.js'));
const sameJson = (a, b) => stable(a ?? null) === stable(b ?? null);
const withMarkers = rec => Object.assign({}, rec, { bidItems: rec.bidItems.map(b => {
  const out = Object.assign({}, b, { priced: !!(b.unit_cost !== '' && b.unit_cost != null && Number(b.unit_cost)), pctWeight: 33.3 });
  ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost'].forEach(k => delete out[k]);
  return out;
}) });
const markersIn = lines => (Array.isArray(lines) ? lines : []).filter(b => b && MARKERS.some(k => k in b)).map(b => b.id);
const hasAnyPrice = b => ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost'].some(k => b && b[k] !== undefined && b[k] !== null && b[k] !== '' && Number(b[k]) !== 0);
async function testSplitAndMarkers() {
  console.log('\n/api/data job records — the split by year keyed below level 3, from a stale copy of the prices');
  // $1,000,000; 12 × 12,345.67 and 3.5 × 20,000; 2025 fixed at $50,000.
  const splitJob = () => ({ 'contract-amount': '1000000', bidItems: [line('y1', 12345.67, { quantity: 12 }), line('y2', '20000', { quantity: '3.5' })],
    'contract-years': { rest: '2027', years: [{ year: '2025', amount: '250000', bid: '50000' }] } });
  let job = await seed('turf', splitJob());
  const copy = await blob(job.key);
  let r = await putJob(U.T_L3, job.key, Object.assign(await blob(job.key), { bidItems: [line('y1', 13000, { quantity: 12 }), line('y2', '20000', { quantity: '3.5' })] }));
  assert('(control) a level 3 re-prices a line meanwhile (12,345.67 → 13,000)', r.statusCode === 200 && (await lineAt(job.key, 'y1')).unit_cost === 13000, show(r));
  // The page works 2026's bid out from its own copy: 218,148.04 × 0.3 = 65,444.41.
  copy['contract-years'] = { rest: '2027', years: [{ year: '2025', amount: '250000', bid: '50000' }, { year: '2026', amount: '300000', bid: '65444.41' }] };
  r = await putJob(U.T_L2, job.key, copy, FREE);
  let stored = await blob(job.key);
  assert('Turf level 2, costFree, the year keyed from that copy: saved (200), not refused', r.statusCode === 200, show(r));
  assert('…the level 3\'s price kept (13,000)', (await lineAt(job.key, 'y1')).unit_cost === 13000, JSON.stringify(await lineAt(job.key, 'y1')));
  assert('…2026\'s bid budget worked out from the stored prices (226,000 × 0.3 = 67,800), 2025\'s as fixed',
    sameJson(stored['contract-years'], { rest: '2027', years: [{ year: '2025', amount: '250000', bid: '50000' },
      { year: '2026', amount: '300000', bid: '67800' }] }), JSON.stringify(stored['contract-years']));

  console.log('\n/api/data job records — the same from a copy read without prices (markers in their place)');
  job = await seed('turf', splitJob());
  const bare = withMarkers(await blob(job.key));
  // A later year added: the year that had the rest keeps what it had
  // ($750,000). The page, with no prices, works its bid out as -$50,000.
  bare['contract-years'] = { rest: '2028', years: [{ year: '2025', amount: '250000', bid: '50000' }, { year: '2027', amount: '750000', bid: '-50000' }] };
  bare.bidItems[1].quantity = '5';
  r = await putJob(U.T_L2, job.key, bare, FREE);
  stored = await blob(job.key);
  // Kept bid: 12 × 12,345.67 + 5 × 20,000 = 248,148.04.
  assert('Turf level 2, costFree: saved (200), the prices as stored, the quantity it set', r.statusCode === 200
    && (await lineAt(job.key, 'y1')).unit_cost === 12345.67 && (await lineAt(job.key, 'y2')).unit_cost === '20000' && (await lineAt(job.key, 'y2')).quantity === '5', show(r));
  assert('…each year\'s bid budget the server\'s: 2025 as fixed, 2027 what the split left it (248,148.04 − 50,000)',
    sameJson(stored['contract-years'], { rest: '2028', years: [{ year: '2025', amount: '250000', bid: '50000' }, { year: '2027', amount: '750000', bid: '198148.04' }] }),
    JSON.stringify(stored['contract-years']));
  bare['contract-years'].years[1].amount = '600000';
  r = await putJob(U.T_L2, job.key, bare, FREE);
  assert('…2027\'s part then keyed: its share of the kept bid (248,148.04 × 0.6 = 148,888.82)', r.statusCode === 200
    && (await blob(job.key))['contract-years'].years[1].bid === '148888.82', JSON.stringify((await blob(job.key))['contract-years']));
  assert('…no read marker stored on any line', markersIn(stored.bidItems).length === 0, JSON.stringify(stored.bidItems));

  console.log('\n/api/data job records — the read markers are not stored, at any level');
  for (const [who, division, extra] of [['T_L3', 'turf', {}], ['T_ADMIN', 'turf', {}], ['PLAT', 'kiewit', {}], ['T_L2', 'turf', FREE], ['P_L2', 'paving', FREE],
    ['K_L2', 'kiewit', FREE], ['M_L2', 'mansio', FREE], ['T_L3', 'turf', FREE]]) {
    job = await seed(division, { bidItems: [line('m1', 5), line('m2', '')] });
    const cur = await blob(job.key);
    cur.bidItems = cur.bidItems.map(b => Object.assign({}, b, { priced: b.id === 'm1', pctWeight: b.id === 'm1' ? 100 : 0.001 }));
    cur.client = 'Marked';
    r = await putJob(U[who], job.key, cur, extra);
    stored = await blob(job.key);
    assert(`${who} (${division})${extra.costFree ? ', costFree' : ''}: saved, its lines without priced or pctWeight, their prices as stored`,
      r.statusCode === 200 && stored.client === 'Marked' && markersIn(stored.bidItems).length === 0 && (await lineAt(job.key, 'm1')).unit_cost === 5,
      `${show(r)} ${JSON.stringify(stored.bidItems)}`);
  }
  r = await putJob(U.T_L3, 'fct_project_jmkmark1', { id: 'jmkmark1', bidItems: [line('n1', 5, { priced: true, pctWeight: 100 })] });
  assert('T_L3, a job with no record yet, its line marked: made, the line without the markers', r.statusCode === 200
    && markersIn(await bidOf('fct_project_jmkmark1')).length === 0 && (await lineAt('fct_project_jmkmark1', 'n1')).unit_cost === 5, show(r));
  job = await seed('turf', { bidItems: [line('pm', 5)] });
  let before = await raw(job.key);
  r = await patchJob(U.T_L3, job.key, { bidItems: [line('pm', 8, { priced: true, pctWeight: 100 })] });
  assert('T_L3, a bid merged in with the markers (a copy read without its prices): 403 Refused, saying why, the bid as stored',
    r.statusCode === 403 && r.body.error === 'Refused' && /read without its prices/.test(r.body.detail)
    && JSON.stringify(await raw(job.key)) === JSON.stringify(before), `${show(r)} ${JSON.stringify(await bidOf(job.key))}`);
  r = await patchJob(U.T_L3, job.key, { bidItems: [line('pm', 8)] });
  assert('(control) T_L3, the same bid merged in without them: merged, its price stored', r.statusCode === 200 && (await lineAt(job.key, 'pm')).unit_cost === 8, show(r));

  console.log('\n/api/data job records — a copy read without its prices (the markers in their place), saved by level 3 or admin');
  // A login moved up keeps the copy it read below level 3 (the page's own
  // copy, which it saves again as it loads): each line without its price.
  for (const [who, division] of [['T_L3', 'turf'], ['T_ADMIN', 'turf'], ['PLAT', 'kiewit'], ['P_L3', 'paving']]) {
    job = await seed(division, { 'contract-amount': '1000', bidItems: [line('c1', 40, { unitCost: 40 }), line('c2', '', { quantity: 3 }), line('c3', 7.5)],
      'contract-years': { rest: '2027', years: [{ year: '2026', amount: '500', bid: '230' }] } });
    const was = await blob(job.key);
    const copy = withMarkers(was);
    copy['contract-years'] = { rest: '2027', years: [{ year: '2026', amount: '500' }] };
    copy.bidItems = copy.bidItems.map(b => (b.id === 'c3' ? Object.assign({}, b, { quantity: 12 }) : b));
    copy.notes = 'From the copy';
    r = await putJob(U[who], job.key, copy);
    const after = await blob(job.key);
    const by = Object.fromEntries(after.bidItems.map(b => [b.id, b]));
    assert(`${who} (${division}), no costFree: saved (200), every price as stored (40 under both names, none, 7.5)`, r.statusCode === 200
      && by.c1.unit_cost === 40 && by.c1.unitCost === 40 && by.c2.unit_cost === '' && by.c3.unit_cost === 7.5, `${show(r)} ${JSON.stringify(after.bidItems)}`);
    assert('…the rest of the copy taken (the quantity it set, the note), no read marker stored', by.c3.quantity === 12 && after.notes === 'From the copy'
      && markersIn(after.bidItems).length === 0, JSON.stringify(after));
    assert('…the year\'s bid budget as stored (230), its amount unchanged', sameJson(after['contract-years'], was['contract-years']), JSON.stringify(after['contract-years']));
  }
  job = await seed('turf', { bidItems: [line('d1', 40), line('d2', 6)] });
  r = await putJob(U.T_L3, job.key, Object.assign(await blob(job.key), { bidItems: [line('d1', 41), line('d2', 6)] }));
  assert('(control) T_L3, the job with its prices, a new price: stored as sent (41)', r.statusCode === 200 && (await lineAt(job.key, 'd1')).unit_cost === 41, show(r));
  r = await putJob(U.T_L3, 'fct_project_jmkrc1', { id: 'jmkrc1', bidItems: [line('n1', undefined, { priced: true, pctWeight: 100 })].map(b => { delete b.unit_cost; return b; }) });
  assert('T_L3, a job with no record yet, a line read priced sent without its price: 409 Refused, saying why, no record made',
    r.statusCode === 409 && r.body.error === 'Refused' && /without its bid prices/.test(r.body.detail) && (await rowOf('fct_project_jmkrc1')) === undefined, show(r));
  job = await seed('turf', { bidItems: [line('e1', 40), line('e2', '')] });
  r = await putLine(U.T_L3, job, line('e1', undefined, { quantity: 20, priced: true, pctWeight: 100 }));
  assert('T_L3 through /api/bid-items, the line read without its price: saved (200), its price kept (40), the quantity taken',
    r.statusCode === 200 && (await lineAt(job.key, 'e1')).unit_cost === 40 && (await lineAt(job.key, 'e1')).quantity === 20
    && markersIn(await bidOf(job.key)).length === 0, `${show(r)} ${JSON.stringify(await bidOf(job.key))}`);
  r = await putLine(U.T_ADMIN, job, line('e2', undefined, { quantity: 2, priced: false, pctWeight: 0.001 }));
  assert('…T_ADMIN, an unpriced line so: saved, still unpriced', r.statusCode === 200 && (await lineAt(job.key, 'e2')).quantity === 2
    && !hasAnyPrice(await lineAt(job.key, 'e2')), `${show(r)} ${JSON.stringify(await bidOf(job.key))}`);

  console.log('\n/api/data job records — a job with no record yet, its lines read as priced');
  for (const [who, extra] of [['T_L2', FREE], ['T_L1', FREE], ['T_L2', {}]]) {
    const key = `fct_project_jmkmk${who}${extra.costFree ? 'f' : ''}`.toLowerCase();
    r = await putJob(U[who], key, { id: key.slice('fct_project_'.length), bidItems: [line('nm', undefined, { priced: true, pctWeight: 100 })].map(b => { delete b.unit_cost; return b; }) }, extra);
    assert(`${who}${extra.costFree ? ', costFree' : ', a page from before'}: 409 Refused (its prices were left out of it), no record made`,
      r.statusCode === 409 && r.body.error === 'Refused' && /no record on the server yet/.test(r.body.detail) && (await rowOf(key)) === undefined, show(r));
  }
  r = await putJob(U.T_L2, 'fct_project_jmkmkok', { id: 'jmkmkok', bidItems: [Object.assign(line('nm', undefined, { priced: false, pctWeight: 0.001 }), { unit_cost: '' })] }, FREE);
  assert('…read as not priced: made, without the markers', r.statusCode === 200 && (await bidOf('fct_project_jmkmkok')).length === 1
    && markersIn(await bidOf('fct_project_jmkmkok')).length === 0, show(r));

  console.log('\n/api/bid-items — the answer below level 3, and the markers');
  // ba: 10 at 5, 50 dollars, 100; a line with no price 0.001 (never a share
  // worked from the bid's 50 dollars).
  // ba stays weighed at its 10 when level 2 sets it to 4, and when a level 3
  // on a page that draws no money sets it to 6 (money-redact.js pctBasis).
  job = await seed('turf', { bidItems: [line('ba', 5), line('bb', '')] });
  r = await putLine(U.T_L2, job, line('bb', '', { quantity: 3, priced: false, pctWeight: 0.001 }), FREE);
  assert('Turf level 2, costFree, a line with no price: { ok, pricesKept, priced: false, weights }, no prices', JSON.stringify(r.body)
    === JSON.stringify({ ok: true, pricesKept: true, priced: false, weights: { ba: 100, bb: 0.001 } }), show(r));
  r = await putLine(U.T_L2, job, Object.assign(line('ba', undefined, { quantity: 4, priced: true, pctWeight: 99.9 })), FREE);
  assert('…a priced line sent without its price: { ok, pricesKept, priced: true, weights }, its price kept (5)', JSON.stringify(r.body)
    === JSON.stringify({ ok: true, pricesKept: true, priced: true, weights: { ba: 100, bb: 0.001 } }) && (await lineAt(job.key, 'ba')).unit_cost === 5 && (await lineAt(job.key, 'ba')).quantity === 4, show(r));
  r = await putLine(U.T_L2, job, line('bn', '', { priced: false, pctWeight: 0.001 }), FREE);
  assert('…a line it adds: { ok, pricesKept, priced: false, weights }', JSON.stringify(r.body) === JSON.stringify({ ok: true, pricesKept: true, priced: false, weights: { ba: 100, bb: 0.001, bn: 0.001 } }), show(r));
  r = await putLine(U.T_L3, job, line('ba', 5, { quantity: 6 }), FREE);
  assert('a level 3 on a page that draws no money: { ok, pricesKept, priced: true, weights }', JSON.stringify(r.body) === JSON.stringify({ ok: true, pricesKept: true, priced: true, weights: { ba: 100, bb: 0.001, bn: 0.001 } }), show(r));
  r = await putLine(U.T_L3, job, line('ba', 7, { quantity: 6 }));
  assert('(control) level 3 on a page that draws the money: { ok: true }, its price stored', JSON.stringify(r.body) === '{"ok":true}'
    && (await lineAt(job.key, 'ba')).unit_cost === 7, show(r));
  assert('(guard, as before) no line saved through /api/bid-items, at either level, holds a marker', markersIn(await bidOf(job.key)).length === 0,
    JSON.stringify(await bidOf(job.key)));

  console.log('\n/api/data — the old single job lists below level 3 (guard: refused since the daily-row money change)');
  for (const [who, key, lvl3] of [['T_L2', 'fct_projects', 'T_L3'], ['P_L2', 'fct_paving_projects', 'P_L3'], ['K_L2', 'fct_kiewit_projects', 'K_L3'],
    ['M_L2', 'fct_mansio_projects', 'M_L3'], ['T_SALES', 'fct_projects', 'T_ADMIN']]) {
    const old = [{ id: 'oldjob', 'project-name': 'Old Job', bidItems: [line('o1', 5)] }];
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [CO + ':' + key, JSON.stringify(old)]);
    const before = await raw(key);
    const redacted = [{ id: 'oldjob', 'project-name': 'Old Job', bidItems: [line('o1', undefined, { priced: true })].map(b => { delete b.unit_cost; return b; }) }];
    for (const [what, run] of [['saved', () => putJob(U[who], key, redacted)], ['saved as null', () => putJob(U[who], key, null)],
      ['merged into', () => patchJob(U[who], key, { 0: redacted[0] })]]) {
      r = await run();
      assert(`${who}: ${key} ${what}: 403 Refused, saying why, the list as it was`, r.statusCode === 403 && r.body.error === 'Refused'
        && /level 3 and admin only/.test(r.body.detail) && JSON.stringify(await raw(key)) === JSON.stringify(before), show(r));
    }
    r = await putJob(U[lvl3], key, old.concat([{ id: 'oldjob2' }]));
    assert(`(control) ${lvl3}: ${key} saved (200), as before`, r.statusCode === 200 && (await blob(key)).length === 2, show(r));
  }
}

// ── Cost Tracking's rows ─────────────────────────────────────────────────
async function testCostRows() {
  console.log('\n/api/data cost rows — below level 3 a save changes only their status');
  const rows = () => [
    { id: 1001.25, cost_code: 'Sod', sub_code: 'S-1', quantity: '10', bid_item_cost: '432.17', status: 'Active' },
    { id: 1002.5, cost_code: 'Sod', sub_code: 'S-2', quantity: '4', bid_item_cost: '61.29', status: 'Active' },
    { id: 1003.75, cost_code: 'Seed', sub_code: 'S-3', quantity: '2', bid_item_cost: '8', status: 'Active' },
  ];
  for (const [who, key] of [['T_L2', 'fct_cost_rows'], ['P_L2', 'fct_paving_cost_rows'], ['T_L1', 'fct_cost_rows']]) {
    const scoped = CO + ':' + key;
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [scoped, JSON.stringify(rows())]);
    const sent = rows().slice(0, 2);
    sent[0].status = 'Complete';
    sent[1].bid_item_cost = '1';
    sent.push({ id: 1004, cost_code: 'New', quantity: '1', bid_item_cost: '50', status: 'Active' });
    let r = await putJob(U[who], key, sent, FREE);
    let now = (await q(`SELECT value FROM app_data WHERE key = $1`, [scoped]))[0].value;
    assert(`${who} ${key}, costFree: 200, the status stored, the bid cost kept`, r.statusCode === 200 && now[0].status === 'Complete'
      && now[1].bid_item_cost === '61.29', `${show(r)} ${JSON.stringify(now)}`);
    assert('…a row the server does not hold is not added, a row left out is kept, in stored order', now.length === 3
      && now.map(x => x.id).join() === '1001.25,1002.5,1003.75', JSON.stringify(now));
    const before = JSON.stringify(now);
    sent[0].status = 'On Hold';
    r = await putJob(U[who], key, sent);
    assert('…the same from a page from before: 409 Reload, saying why, nothing written', r.statusCode === 409 && r.body.error === 'Reload'
      && /Cost Tracking/.test(r.body.detail) && JSON.stringify((await q(`SELECT value FROM app_data WHERE key = $1`, [scoped]))[0].value) === before, show(r));
    const statusOnly = JSON.parse(before).map(x => Object.assign({}, x, { status: 'At Risk' }));
    r = await putJob(U[who], key, statusOnly);
    now = (await q(`SELECT value FROM app_data WHERE key = $1`, [scoped]))[0].value;
    assert('…a status-only save from a page from before: 200, stored', r.statusCode === 200 && now.every(x => x.status === 'At Risk'), show(r));
  }
  const ci = await q(`SELECT bid_item_cost::float AS c, status FROM cost_items WHERE company_code = $1 ORDER BY id`, [CO]);
  assert('Turf\'s cost_items mirror holds the stored bid costs', ci.length === 3 && ci[0].c === 432.17 && ci[1].c === 61.29, JSON.stringify(ci));
  const r = await putJob(U.T_L3, 'fct_cost_rows', [{ id: 1, cost_code: 'Only', quantity: '1', bid_item_cost: '9', status: 'Active' }]);
  const now = (await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':fct_cost_rows']))[0].value;
  assert('(control) level 3: stored as sent', r.statusCode === 200 && now.length === 1 && now[0].bid_item_cost === '9', show(r));
  await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_kiewit_cost_rows']);
  const r2 = await putJob(U.K_L2, 'fct_kiewit_cost_rows', [{ id: 1, cost_code: 'Old', bid_item_cost: '3' }]);
  assert('no rows stored yet (a page moving its old local copy up): stored as sent', r2.statusCode === 200
    && (await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':fct_kiewit_cost_rows']))[0].value[0].bid_item_cost === '3', show(r2));

  console.log('\n/api/data cost rows — rows no id names alone');
  {
    const scoped = CO + ':fct_cost_rows';
    const odd = st => [{ cost_code: 'NoId', sub_code: 'N', quantity: '1', bid_item_cost: '3', status: st },
      { id: 7, cost_code: 'Twin', sub_code: 'A', quantity: '1', bid_item_cost: '4', status: st },
      { id: 7, cost_code: 'Twin', sub_code: 'B', quantity: '1', bid_item_cost: '5', status: st }];
    for (const extra of [FREE, {}]) {
      await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [scoped, JSON.stringify(odd('Active'))]);
      const r = await putJob(U.T_L2, 'fct_cost_rows', odd('Complete'), extra);
      const now = (await q(`SELECT value FROM app_data WHERE key = $1`, [scoped]))[0].value;
      assert(`T_L2${extra.costFree ? ', costFree' : ', a page from before'}: a row with no id and two sharing an id set Complete: 200, each stored Complete`,
        r.statusCode === 200 && now.map(x => x.status).join() === 'Complete,Complete,Complete', `${show(r)} ${JSON.stringify(now)}`);
    }
  }

  console.log('\n/api/data cost rows — six lost rounds in a row');
  {
    const scoped = CO + ':fct_cost_rows';
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [scoped, JSON.stringify(rows())]);
    const before = (await q(`SELECT value::text AS v FROM app_data WHERE key = $1`, [scoped]))[0].v;
    let reads = 0;
    hook = async (text, values) => {
      if (!/SELECT value, updated_at::text AS t FROM app_data/.test(text) || values[0] !== scoped) return;
      reads++;
      await q(`UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1`, [scoped]);
    };
    let r;
    const sent = rows().map(x => Object.assign({}, x, { status: 'Complete' }));
    try { r = await putJob(U.T_L2, 'fct_cost_rows', sent, FREE); } finally { hook = null; }
    assert('409 Reload, saying to make the change again (nothing sends it again: the page holds its rows Complete)', r.statusCode === 409
      && r.body.error === 'Reload' && /at the same moment/.test(r.body.detail) && /make the change again/.test(r.body.detail), `${show(r)} reads=${reads}`);
    assert('…nothing written, after six rounds', (await q(`SELECT value::text AS v FROM app_data WHERE key = $1`, [scoped]))[0].v === before && reads === 6, `reads=${reads}`);
  }
}

// ── PATCH ────────────────────────────────────────────────────────────────
async function testPatch() {
  console.log('\n/api/data PATCH — a bid merged in only by admin and level 3');
  const job = await seed('turf', { bidItems: [line('pa', 5)] });
  const before = await raw(job.key);
  let r = await patchJob(U.T_L2, job.key, { bidItems: [line('pa', 99)] });
  assert('Turf level 2: 403, saying why', r.statusCode === 403 && typeof r.body.error === 'string', show(r));
  assert('…the job byte for byte as it was', JSON.stringify(await raw(job.key)) === JSON.stringify(before));
  r = await patchJob(U.T_L3, job.key, { bidItems: [line('pa', 99)] });
  assert('(control) level 3: 200, merged', r.statusCode === 200 && (await lineAt(job.key, 'pa')).unit_cost === 99, show(r));
  r = await patchJob(U.T_L1, job.key, { invoices: [{ id: 'i1', amount: '345.67' }] });
  assert('(control) an invoices merge from level 1, as before (200)', r.statusCode === 200, show(r));

  console.log('\n/api/data PATCH — the contract by year merged in only by admin and level 3');
  const yrs = n => ({ rest: '2028', years: [{ year: '2027', amount: '500', bid: String(n) }] });
  await q(`UPDATE app_data SET value = jsonb_set(value, '{contract-years}', $2::jsonb) WHERE key = $1`, [CO + ':' + job.key, JSON.stringify(yrs(50))]);
  for (const who of ['T_L1', 'T_L2', 'T_SALES']) {
    const was = await raw(job.key);
    r = await patchJob(U[who], job.key, { 'contract-years': yrs(0) });
    assert(`${who}: 403, saying why, the job byte for byte as it was`, r.statusCode === 403 && typeof r.body.error === 'string'
      && JSON.stringify(await raw(job.key)) === JSON.stringify(was), show(r));
  }
  r = await patchJob(U.T_L3, job.key, { 'contract-years': yrs(60) });
  assert('(control) level 3: 200, merged', r.statusCode === 200 && (await blob(job.key))['contract-years'].years[0].bid === '60', show(r));
}

// ── Mathis ───────────────────────────────────────────────────────────────
async function testMathis() {
  console.log('\nMathis — its writes run the pages\' own handlers');
  const invoke = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
  const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
  // Every handler Mathis can run, and every action kind: none saves a job, a
  // bid line or cost rows. A kind that ever does must go through
  // api/bid-items.js or api/data/[key].js, so the money rule holds for it.
  // The Home tab's deadlines are their own table, and the hours a work day
  // the company's equipment setting, not a job. The office records are the
  // Team Directory's, vacation's, Custom Reporting's, the Auto Reports', the
  // report branding's and the Safety Center's own tables; the data handler is
  // run for the Scheduler board's rows alone (checked below), and the board's
  // own handler only to read it. The Timesheet's handler writes timesheet
  // entries (its edit of an approved entry is refused while the entry has
  // rows on a job); Payroll's rate refresh re-prices only the labor rows an
  // approval put on a job, as the Payroll page's own button does, for a
  // payroll approver. The Timesheet's job and supervisor lists are read only.
  // A job's bid lines (PR 4 G4) are saved by the pages' own line save,
  // api/bid-items.js, whose money rules hold for Mathis too (pinned below).
  // Fuel entries, Fuel Admin's vehicles and statement matches, a driver's
  // haul report and a Quarry Sales draft are their own tables; the fuel
  // employee and quarry sales lists are read only.
  const handlers = Object.keys(invoke.HANDLERS).sort();
  assert('the handlers Mathis runs are the purchase orders\', the catalogue\'s, the documents\', Procurement\'s, the supplier contacts\', the deadlines\', the equipment setting\'s, the office records\', the timesheets\', fuel\'s, the driver\'s, Quarry Sales\' and a job\'s bid lines\' alone',
    JSON.stringify(handlers) === JSON.stringify(['bid-items', 'company/branding', 'custom-report-schedules', 'custom-reports', 'data/[key]', 'deadlines', 'document-upload-url', 'documents', 'driver/schedule', 'email/report-schedules', 'employees', 'equipment-utilization', 'fuel-employees', 'fuel-statement-matches', 'fuel-submissions', 'fuel-vehicles', 'po-catalog', 'procurement', 'purchase-orders', 'quarry-sales-lists', 'quarry-sales-submissions', 'report-contacts', 'safety-documents', 'scheduler/board', 'supplier-contacts', 'timesheet-entries', 'timesheet-jobs', 'timesheet-supervisors', 'vacation']), JSON.stringify(handlers));
  const kinds = [...registry.KINDS, ...registry.FILE_KINDS, ...(registry.ROW_KINDS || [])];
  // Manage Lists' entries and the supplier list (G6: list.entry.*, supplier.*)
  // are the division's lists key, never a job's (checked below); the CRM's
  // records (PR 5 G7: crm.*) its own keys, and its pick lists Turf's lists key;
  // construction templates and Scale of Economy entries (PR 5 G8: cs.template.*,
  // soe.*) the division's templates or scale key. A job's own record (PR 4
  // G2: job.*) is merged into through the data handler, whose money rules
  // and Mathis tier table hold for it (pinned below). `cs` is the templates'
  // alone: a Construction Schedule kind is `conschedule.*` (G6), never `cs.*`.
  // A job's bid lines (PR 4 G4: bid.*) through the pages' line save (pinned below).
  // A library filing (docs8 B: library.file) is the Mathis library's own
  // table, through its own module; the report logo (branding.logo) and a
  // Safety Center post are the branding's and the Safety Center's, as above.
  // A tag on a library file (docs8 E: tag.*) is the library's tag table,
  // through its own module. A Sales Tracking line (7B-3: quarry.sale.*) is
  // the quarry's Sales Tracking key, through the data handler (pinned below),
  // or a scale-house sale's correction through Quarry Sales' own handler.
  const KIND_RE = /^(po|docs|procurement|supplier-contacts|deadline|employees|vacation|custom-report|custom-schedule|autoreport|report-contact|branding|safety|sched|timesheet|payroll|coding|fuel|fueladmin|driver|qsales|quarry\.sale|list|supplier|crm|cs\.template|soe|job|bid|conschedule|fin|library|tag)\./;
  const kindsOk = list => list.length > 0 && list.every(k => KIND_RE.test(k) || k === 'equipment.hours-per-day');
  assert('every Mathis action kind is a purchase order, document, Procurement row, supplier contact, deadline, hours a work day, office record, timesheet, fuel, haul report, quarry sale, Sales Tracking line, Manage Lists, supplier list, CRM, construction template, Scale of Economy, job record, bid line, Mathis library or library tag one',
    kindsOk(kinds), JSON.stringify(kinds.filter(k => !KIND_RE.test(k) && k !== 'equipment.hours-per-day')));
  assert('  (control) a stray Construction Schedule kind named cs.row, or a cs.* kind beside the templates\', is not one of them',
    !kindsOk(kinds.concat('cs.row')) && !kindsOk(kinds.concat('cs.header')) && kindsOk(kinds.concat('cs.template.add')));
  const src = ['api/lib/mathis-actions', 'api/lib/mathis-actions/kinds', 'api/ai'].flatMap(d => fs.readdirSync(path.join(ROOT, d)).filter(f => f.endsWith('.js')).map(f => path.join(ROOT, d, f)));
  // Its code, that is: a comment may name the flag (invoke.js says why it is
  // never sent), so comments are taken out first, as test-job-page-tabs-sync does.
  const strip = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const srcOf = rel => { try { return strip(fs.readFileSync(path.join(ROOT, rel), 'utf8')); } catch (err) { return ''; } };
  // The data handler saves a job as well, so where Mathis runs it is pinned,
  // call line by call line: one row per call shape and file, each with the
  // keys its builder may yield. A group's new call line is a new row.
  const dataUses = src.flatMap(f => (strip(fs.readFileSync(f, 'utf8')).match(/.*['"`]data\/\[key\]['"`].*/g) || [])
    .map(l => path.relative(ROOT, f) + ': ' + l.trim()));
  const { DIVISION_LISTS_KEY } = require(path.join(ROOT, 'api/lib/division-lists.js'));
  const CRM_KEYS = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/crm.js')).KEYS;
  const T8 = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/templates.js'));
  // Missing on the code before PR 4 G2: its row then fails rather than the whole section.
  const JW = (() => { try { return require(path.join(ROOT, 'api/lib/mathis-actions/kinds/job-write.js')); } catch (err) { return null; } })();
  const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
  const KS = 'api/lib/mathis-actions/kinds/';
  const SEK = require(path.join(ROOT, 'api/lib/scheduler-entries.js'));
  const DATA_CALLS = [
    // The handler itself, registered once.
    { file: 'api/lib/mathis-actions/invoke.js', line: /^'data\/\[key\]':\s+\(\) => require\('\.\.\/\.\.\/data\/\[key\]'\),$/, keys: () => true },
    // The Scheduler board's rows (PR 3 G3), by that key's name.
    { file: KS + 'scheduler.js', line: /handler: 'data\/\[key\]', method: 'PATCH', query: \{ key: ROWS_KEY \}/,
      keys: s => /\nconst ROWS_KEY = 'fct_scheduler_rows';\n/.test(s) },
    // A division's Manage Lists and supplier list (PR 5 G6): one entry's change
    // POSTed to the division's lists key, every key taken from it.
    { file: KS + 'lists.js', line: /^return \{ handler: 'data\/\[key\]', method: 'POST', query: \{ key \}/,
      keys: s => /\nconst keyOf = d => DIVISION_LISTS_KEY\[d\];\n/.test(s) && (s.match(/\bkey = [^;]+;/g) || []).every(x => x === 'key = keyOf(d);')
        && Object.values(DIVISION_LISTS_KEY).every(k => /^fct_([a-z]+_)?lists$/.test(k)) },
    // The CRM (PR 5 G7): a record's change to a CRM key, a pick list's value
    // to Turf's lists key, and a Turf opportunity's move to the Status Changes log.
    { file: KS + 'crm.js', line: /^return \{ handler: 'data\/\[key\]', method: 'POST', query: \{ key \}/,
      keys: s => /\nconst LISTS_KEY = 'fct_lists';\n/.test(s)
        && (s.match(/\bcallOf\([^,]+,/g) || []).every(x => x === 'callOf(key,' || x === 'callOf(LISTS_KEY,')
        && (s.match(/\bkey = [^;]+;/g) || []).every(x => ['key = KEYS[d][type];', 'key = (KEYS[d] || {})[type];', 'key = KEYS[g.division][g.type];'].includes(x))
        && Object.values(CRM_KEYS).flatMap(o => Object.values(o)).every(k => /^fct_(paving_)?crm_(people|companies|opportunities|fields)$/.test(k)) },
    { file: KS + 'crm.js', line: /handler: 'data\/\[key\]', method: 'POST', query: \{ key: STATUS_LOG_KEY \}/,
      keys: s => /\nconst STATUS_LOG_KEY = 'fct_crm_status_log';\n/.test(s) },
    // Construction templates and Scale of Economy entries (PR 5 G8): one
    // entry's change POSTed to the division's templates or scale key.
    // The quarry office's Sales Tracking lines (7B-3): up to ten lines' ops
    // POSTed to Sales Tracking's key alone (quarry-entries.js), never a job's.
    { file: KS + 'quarry-lines.js', line: /^const DATA = 'data\/\[key\]';$/,
      keys: s => /\nconst KEY = 'fct_quarry_sales';\n/.test(s) && (s.match(/\bDATA\b[^\n]*/g) || []).length === 2
        && /\nconst call = body => \(\{ handler: DATA, method: 'POST', query: \{ key: KEY \}, body \}\);\n/.test(s) },
    { file: KS + 'templates.js', line: /^return \{ handler: 'data\/\[key\]', method: 'POST', query: \{ key \}/,
      keys: s => (s.match(/\bkey = [^;`]+;/g) || []).every(x => x === 'key = tplKeyOf(d);' || x === 'key = scaleKeyOf(d);')
        && T8.TPL_DIVS.every(d => /^fct_([a-z]+_)?conschedule_templates$/.test(T8.tplKeyOf(d)))
        && T8.SCALE_DIVS.every(d => /^fct_([a-z]+_)?scale_manual$/.test(T8.scaleKeyOf(d))) },
    // The crew Scheduler's bookings, site times, notes and crews (PR 7E G3):
    // one booking, time, note or crew op POSTed to the Scheduler's bookings or
    // crews key (scheduler-entries.js), never a job's.
    { file: KS + 'sched-bookings.js', line: /^const call = \(key, body\) => \(\{ handler: 'data\/\[key\]', method: 'POST', query: \{ key \}, body \}\);$/,
      keys: s => /\nconst ASSIGN_KEY = SE\.ASSIGN_KEY;\nconst CREWS_KEY = SE\.CREWS_KEY;\n/.test(s)
        && (s.match(/(?<![.\w])call\([^,)]*,/g) || []).every(x => x === 'call(ASSIGN_KEY,' || x === 'call(CREWS_KEY,')
        && SEK.ASSIGN_KEY === 'fct_scheduler_assignments' && SEK.CREWS_KEY === 'fct_scheduler_crews' },
    // A job's own record (PR 4 G2): a merge on the version read, asking for
    // the version written, into a job record key alone (jobKeyOf), whatever
    // the division or id. The one call ./job-write.js makes...
    { file: KS + 'job-write.js', line: /^const call = \{ handler: 'data\/\[key\]', method: 'PATCH', query: \{ key, versions: '1' \}, body: \{ fields, baseVersion: at\.base \} \};$/,
      keys: s => /\nconst jobKeyOf = \(d, id\) => `\$\{PREFIX\[d\]\}project_\$\{id\}`;\n/.test(s)
        && Boolean(JW) && JW.JOB_DIVISIONS.length === 4 && JW.JOB_DIVISIONS.every(d => ['j1', 'a-2_b', String(Date.now())].every(id => JV.isJobRecordKey(JW.jobKeyOf(d, id)))) },
    // ...and the copy the job kinds' cards record of it, keyed the same way.
    { file: KS + 'jobs.js', line: /^const callOf = \(key, fields\) => \(\{ handler: 'data\/\[key\]', method: 'PATCH', query: \{ key, versions: '1' \}, body: \{ fields \} \}\);$/,
      // Every key it declares is a job record's; every write's key is the
      // card's own (keyParts reads the request's key, set from those).
      keys: s => (s.match(/\bconst key = [^;]+;/g) || []).length > 0 && (s.match(/\bconst key = [^;]+;/g) || []).every(x => x === 'const key = W.jobKeyOf(d, job.id);')
        && (s.match(/\bconst \{ key \} = [^;]+;/g) || []).every(x => x === 'const { key } = keyParts(item);')
        && /\nconst keyParts = item => \{\n\s+const req = item\.request \|\| \{\};\n\s+return \{ key: txt\(req\.key\)/.test(s)
        && (s.match(/\bW\.patchJob\([^)]*\)/g) || []).every(x => /^W\.patchJob\(ctx, key, /.test(x))
        && (s.match(/\bcallOf\([^,]+,/g) || []).every(x => x === 'callOf(key,') },
    // PR 4 G3: a job's invoices, Turf's combined invoices and contract by
    // year, the same merge, each key a job record's (jobKeyOf), each call
    // built from one (callOf) and run as built.
    { file: KS + 'invoices.js', line: /^const callOf = \(key, fields\) => \(\{ handler: 'data\/\[key\]', method: 'PATCH', query: \{ key, versions: '1' \}, body: \{ fields \} \}\);$/,
      keys: s => (s.match(/\bconst key = [^;]+;/g) || []).length > 0
        && (s.match(/\bconst key = [^;]+;/g) || []).every(x => /^const key = W\.jobKeyOf\((?:d|TURF), (?:job\.id|st\.projId|r\.job\.id|id)\);$/.test(x))
        && /\nconst keyParts = item => \{\n\s+const req = item\.request \|\| \{\};\n\s+return \{ key: txt\(req\.key\)/.test(s)
        && (s.match(/\bcallOf\([^,]+,/g) || []).every(x => x === 'callOf(key,' || x === 'callOf(w.key,')
        && (s.match(/\bC\.runCall\([^)]*/g) || []).every(x => /^C\.runCall\(ctx, call\b/.test(x)) },
    // A job's Construction Schedule (PR 4 G6): the tab's whole save on the
    // version read, asking for the version written, into a schedule key alone
    // (scheduleKeyOf), whatever the division or id...
    { file: KS + 'conschedule.js', line: /^const call = \{ handler: 'data\/\[key\]', method: 'PUT', query: \{ key, versions: '1' \}, body: \{ value, baseVersion: at\.base \} \};$/,
      keys: s => /\nconst keyFor = s => W\.scheduleKeyOf\(s\.d, s\.job\.id\);\n/.test(s) && /\nconst baseRequest = s => \(\{ key: keyFor\(s\), /.test(s)
        && (s.match(/\bconst key = [^;]+;/g) || []).every(x => x === 'const key = keyFor(s);' || x === 'const key = item.request.key;')
        && Boolean(JW) && ['turf', 'kiewit', 'mansio'].every(d => ['j1', 'a-2_b', String(Date.now())].every(id => JV.isScheduleKey(JW.scheduleKeyOf(d, id)))) },
    // ...and the copy its cards record of it, keyed the same way.
    { file: KS + 'conschedule.js', line: /^const callOf = \(key, what\) => \(\{ handler: 'data\/\[key\]', method: 'PUT', query: \{ key, versions: '1' \}, body: \{ change: what \} \}\);$/,
      keys: s => (s.match(/\bcallOf\([^,]+,/g) || []).every(x => x === 'callOf(key,') },
    // A new job (PR 4 G5): the record made under a new job record key
    // (jobKeyOf, the same rule as G2's row above), sent with the create knob
    // and nothing else...
    { file: KS + 'jobs.js', line: /^request: \{ key, id, number: num, call: \{ handler: 'data\/\[key\]', method: 'PUT', query: \{ key, versions: '1' \}, body: \{ value \} \} \} \}\],$/,
      keys: s => (s.match(/\bC\.runCall\([^)]*\{ mathis: [^)]*\)/g) || []).join() === 'C.runCall(ctx, call, { mathis: { create: true } })' && require(path.join(ROOT, 'api/lib/mathis-knobs.js')).KNOBS.includes('create') },
    // ...and a Turf job's archive or restore: the record read, its archive
    // fields set, a whole save on the version read, into the same key.
    { file: KS + 'jobs.js', line: /^request: \{ key, id: job\.id, call: \{ handler: 'data\/\[key\]', method: 'PUT', query: \{ key, versions: '1' \},$/,
      keys: s => /\nfunction archivePolicy\(authz, d\) \{\n[^]*?if \(d !== 'turf'\) return \{ ok: false/.test(s) },
    { file: KS + 'jobs.js', line: /^const call = \{ handler: 'data\/\[key\]', method: 'PUT', query: \{ key, versions: '1' \}, body: \{ value, baseVersion: at\.base \} \};$/,
      keys: s => /const \{ key, id \} = keyParts\(item\);\n\s+const at = await W\.baseFor\(ctx, key, current\);/.test(s) },
    // A division's bonus figures (PR 4 G5): the Financials tab's whole save
    // of them on the version read, into the division's bonus key alone.
    { file: KS + 'fin-settings.js', line: /^request: \{ key, call: \{ handler: 'data\/\[key\]', method: 'PUT', query: \{ key, versions: '1' \}, body: \{ value: after \} \} \} \}\],$/,
      keys: s => /\nconst keyOf = d => `\$\{W\.PREFIX\[d\]\}fin_settings`;\n/.test(s)
        && (s.match(/\bconst key = [^;]+;/g) || []).every(x => x === 'const key = keyOf(d);' || x === 'const key = keyOfItem(item);')
        && Boolean(JW) && JW.JOB_DIVISIONS.every(d => JV.isBonusKey(`${JW.PREFIX[d]}fin_settings`)) },
    { file: KS + 'fin-settings.js', line: /^const a = await C\.runCall\(ctx, \{ handler: 'data\/\[key\]', method: 'PUT', query: \{ key, versions: '1' \}, body: \{ value, baseVersion: at\.base \} \}\);$/,
      keys: s => /\n\s+const key = keyOfItem\(item\);\n\s+const at = await W\.baseFor\(ctx, key, current\);/.test(s) },
  ];
  // Every use is exactly one row's line in that row's file, each row has its
  // one line, and each row's keys hold.
  function callsOk(uses, readSrc) {
    const files = DATA_CALLS.map(r => r.file);
    const matched = uses.map(u => DATA_CALLS.filter(r => u.startsWith(r.file + ': ') && r.line.test(u.slice(r.file.length + 2))));
    const bad = uses.filter((u, i) => matched[i].length !== 1 || !files.some(f => u.startsWith(f + ': ')));
    const counts = DATA_CALLS.map(r => matched.filter(m => m.includes(r)).length);
    const keysBad = DATA_CALLS.filter(r => !r.keys(readSrc(r.file)));
    return { ok: !bad.length && counts.every(n => n === 1) && !keysBad.length, bad, counts, keysBad: keysBad.map(r => r.file) };
  }
  const calls = callsOk(dataUses, srcOf);
  assert('the data handler is run for the Scheduler board\'s rows, a division\'s lists, the CRM\'s keys, the templates and Scale of Economy keys, the Scheduler\'s bookings and crews keys, Sales Tracking\'s key, and a job\'s own record alone, each by its one call line and its own keys',
    calls.ok, JSON.stringify(calls) + ' | ' + dataUses.join(' | '));
  // The table stays red for what it is there to catch.
  const jobsFile = KS + 'jobs.js';
  const withJobsSrc = text => rel => (rel === jobsFile ? text : srcOf(rel));
  assert('  (control) a job kind that merges into a key that is not a job record\'s is refused by it',
    !callsOk(dataUses, withJobsSrc(srcOf(jobsFile).replace('const key = W.jobKeyOf(d, job.id);', "const key = 'fct_scheduler_rows';"))).ok
      && !callsOk(dataUses.concat(`${jobsFile}: request: { call: { handler: 'data/[key]', method: 'PATCH', query: { key: 'fct_scheduler_rows' }, body: { fields } } },`), srcOf).ok
      && !callsOk(dataUses.concat(`${KS}conschedule.js: return { handler: 'data/[key]', method: 'PUT', query: { key } };`), srcOf).ok);
  const invFile = KS + 'invoices.js';
  assert('  (control) an invoice kind that merges into a key that is not a job record\'s is refused by it',
    !callsOk(dataUses, rel => (rel === invFile ? srcOf(invFile).replace('const key = W.jobKeyOf(TURF, id);', "const key = 'fct_scheduler_rows';") : srcOf(rel))).ok
      && !callsOk(dataUses, rel => (rel === invFile ? srcOf(invFile).replace('callOf(key, send)', 'callOf(ROWS_KEY, send)') : srcOf(rel))).ok);
  assert('Mathis never sends costFree', src.every(f => !/costFree/.test(strip(fs.readFileSync(f, 'utf8')))),
    src.filter(f => /costFree/.test(strip(fs.readFileSync(f, 'utf8')))).map(f => path.relative(ROOT, f)).join(', '));
  assert('  (control) what is left after the strip still shows a body that sends it, and no comment that names it',
    /costFree/.test(strip("body: JSON.stringify({ value, costFree: true }), // costFree")) && !/costFree/.test(strip('// never sends `costFree`\n/* costFree */ const a = 1;')));
  // A job's bid lines (PR 4 G4): the line save is registered once, and its one
  // call line puts one line, by its id, into a job record key, on the version
  // read, asking for the version written, with `add` and `after` only for an
  // insert. The knobs (bidLine, markComplete) ride beside it, never in it.
  const BID_CALLS = [
    { file: 'api/lib/mathis-actions/invoke.js', line: /^'bid-items':\s+\(\) => require\('\.\.\/\.\.\/bid-items'\),$/ },
    { file: KS + 'bid-lines.js', line: /^const lineCall = \(key, jobId, bidItem, baseVersion, add, after\) => \(\{ handler: 'bid-items', method: 'PUT', query: \{ id: txt\(bidItem && bidItem\.id\), projectId: jobId, projectKey: key, versions: '1' \}, body: Object\.assign\(\{ bidItem, baseVersion, ts: Date\.now\(\) \}, add \? \{ add: true \} : \{\}, after !== undefined \? \{ after \} : \{\}\) \}\);$/ },
  ];
  const bidUses = src.flatMap(f => (strip(fs.readFileSync(f, 'utf8')).match(/.*['"`]bid-items['"`].*/g) || []).map(l => path.relative(ROOT, f) + ': ' + l.trim()));
  const bidOk = uses => uses.length === BID_CALLS.length && BID_CALLS.every(r => uses.filter(u => u.startsWith(r.file + ': ') && r.line.test(u.slice(r.file.length + 2))).length === 1);
  const BL = (() => { try { return require(path.join(ROOT, KS + 'bid-lines.js')); } catch (err) { return null; } })();
  assert('the bid line save is run by its one call line, each card\'s key a job record\'s (the job write\'s jobKeyOf)', bidOk(bidUses)
    && /\bconst key = W\.jobKeyOf\(/.test(srcOf(KS + 'bid-lines.js')) && (srcOf(KS + 'bid-lines.js').match(/\bconst key = [^;]+;/g) || []).every(x => /^const key = W\.jobKeyOf\(/.test(x) || x === 'const key = txt(req.key);')
    && Boolean(BL) && BL._test.lineCall('k', 'j', { id: 'l1' }, 'v').body.add === undefined && !('after' in BL._test.lineCall('k', 'j', { id: 'l1' }, 'v').body), bidUses.join(' | '));
  assert('  (control) a second call line, or one that drops the version, is refused by it',
    !bidOk(bidUses.concat(`${KS}invoices.js: return { handler: 'bid-items', method: 'PUT', query: {} };`))
      && !bidOk(bidUses.map(u => u.replace("projectKey: key, versions: '1' }", 'projectKey: key }'))));
  // Were one to save a bid line or a job: run through invoke as Mathis runs a
  // handler (the confirming login's token, the current build, the body as
  // built), a level 2's price change is refused with the sentence, and a
  // level 3's goes through.
  const hadBid = invoke.HANDLERS['bid-items'];
  invoke.HANDLERS['bid-items'] = () => H.bid;
  invoke.HANDLERS['data'] = () => H.data;
  try {
    const job = await seed('turf', { bidItems: [line('mt', 5)] });
    let v = await versionNow(job.key);
    let r = await quiet(() => invoke.invoke('bid-items', { method: 'PUT', query: { id: 'mt', projectId: job.id, projectKey: job.key },
      body: { bidItem: line('mt', 432.17), ts: Date.now(), baseVersion: v }, authorization: 'Bearer ' + U.T_L2.token }));
    assert('a level 2\'s bid line with a new price, run as Mathis runs a handler: 409, with the sentence to show', r.status === 409
      && r.body.error === 'Reload' && /only level 3 and admin/.test(r.body.detail) && (await lineAt(job.key, 'mt')).unit_cost === 5, JSON.stringify(r));
    const cur = await blob(job.key);
    cur.bidItems[0].unit_cost = 432.17;
    v = await versionNow(job.key);
    r = await quiet(() => invoke.invoke('data', { method: 'PUT', query: { key: job.key }, body: { value: cur, baseVersion: v }, authorization: 'Bearer ' + U.T_L2.token }));
    // (PR 4 G5: a marked whole save of a job record is an archive or a
    // restore of a Turf job at level 3 and admin, so a level 2's is refused
    // there, before the money rule's 409 Reload.)
    assert('…a level 2\'s job save with a new price: refused (403), nothing changed', r.status === 403 && r.body.error === 'Refused'
      && (await lineAt(job.key, 'mt')).unit_cost === 5, JSON.stringify(r));
    v = await versionNow(job.key);
    r = await quiet(() => invoke.invoke('bid-items', { method: 'PUT', query: { id: 'mt', projectId: job.id, projectKey: job.key },
      body: { bidItem: line('mt', 432.17), ts: Date.now(), baseVersion: v }, authorization: 'Bearer ' + U.T_L3.token }));
    assert('…a level 3\'s: 200, as before', r.status === 200 && (await lineAt(job.key, 'mt')).unit_cost === 432.17, JSON.stringify(r));
  } finally {
    if (hadBid) invoke.HANDLERS['bid-items'] = hadBid; else delete invoke.HANDLERS['bid-items'];
    delete invoke.HANDLERS['data'];
  }
}

(async () => {
  try {
    await setup();
    // Each section runs on whatever the one before left; one that crashes
    // (as on code from before the keep) counts once, and the rest still run.
    for (const section of [testBidLine, testWholeJob, testCompareAndSet, testSplitAndMarkers, testCostRows, testPatch, testMathis]) {
      try {
        await section();
      } catch (err) {
        failed++;
        console.error(`  ✗ ${section.name} crashed:`, err && err.stack || err);
      } finally {
        hook = null;
      }
    }
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    hook = null;
    await sleep(200);
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
