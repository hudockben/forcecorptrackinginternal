#!/usr/bin/env node
'use strict';
/**
 * An order a job page still deletes below level 3: the order is kept, and so
 * are its deliveries' cost rows — against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-kept-rows-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * A job page opened before the order's ✕ was hidden below level 3 still
 * draws it at level 2. Its deletePO sends a DELETE of each delivery's cost
 * row (api/daily-rows.js ?id=) and, at the same moment, the order list
 * without the order, naming it in deletedOrderIds (api/purchase-orders.js
 * PUT). The save keeps the order below level 3; the row deletes went
 * through, so the job lost its deliveries' cost. Now (api/lib/po-kept-rows.js)
 * those rows stay, whichever request lands first, and only those. Driven
 * through the real handlers with the neon driver swapped for this pool:
 *
 *  - the row deletes first, then the save: the rows are back as they were
 *    (same ids, same cost), their tombstones gone, each delivery linked to
 *    its row again, and the save's answer names them; two deliveries of the
 *    same day and quantity each get their own row back;
 *  - the save first, then the row deletes: they answer 200 and delete
 *    nothing; a later delete of the row by that login goes through;
 *  - never put back: a level 3 delete (order and rows go), one by a login
 *    moved up to level 3 since, a row another login deleted, a row whose
 *    delivery was taken off the order (before the save or after it), a row
 *    deleted outside the window, a row of an archived job, and rows of an
 *    order a save only left out (not named as deleted);
 *  - a second save puts nothing back twice;
 *  - each rule of the put-back on its own: the row's PO # is the order's,
 *    the row is on the delivery's job, no delete of its job's rows since,
 *    a row delete (not another path), the delivery still names it, the same
 *    login's delete (also after a second refused delete), a mark under five
 *    minutes old;
 *  - the requests in any order: a row delete that read no mark, then the
 *    whole save, then its delete statement; and rounds of the save and both
 *    row deletes sent at once;
 *  - the same login moves the kept order to another job soon after (from
 *    the old tab or any other): the old job keeps none of its rows, whichever
 *    request lands first, also for a delivery the old tab never had and for
 *    a delivery moved onto a split of another job; a link only cleared on the
 *    same job, or a move with nothing kept, removes nothing;
 *  - two logins' old tabs deleting the same order each keep their own rows.
 *
 * Invented names only.
 */
const path = require('path');
const Module = require('module');
const ROOT = path.resolve(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;

const URL_ = process.env.PG_TEST_URL;
if (!URL_) { console.log('PG_TEST_URL not set — skipping'); process.exit(0); }
const dbName = (() => { try { return new URL(URL_).pathname.slice(1); } catch { return ''; } })();
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); }
};

const { Pool } = require('pg');
const pool = new Pool({ connectionString: URL_, max: 8 });
// A statement of the handlers can be held at a gate (gate()), to put two
// requests' statements in a set order.
const GATES = [];
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = ''; strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  const g = GATES.find(x => !x.used && x.match(text));
  if (g) { g.used = true; g.hit(); await g.wait; }
  return c.query(text, values).then(r => r.rows);
};
// Holds the first statement `match` names until release(); hitP settles once
// it is held.
function gate(match) {
  let hit, release;
  const hitP = new Promise(r => { hit = r; });
  const wait = new Promise(r => { release = r; });
  GATES.push({ match, wait, hit, used: false });
  return { hitP, release };
}
// The single-row DELETE's own statement (the row and its tombstone).
const isRowDeleteStmt = t => t.includes('to_jsonb(daily_tracking.*) AS snap') && t.includes("'daily-delete'") && t.includes('WHERE row_id = $1');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};
process.env.DATABASE_URL = 'postgresql://stub/neondb';
const jwt = require('jsonwebtoken');
const poSync = require(path.join(ROOT, 'api/lib/po-sync.js'));
const HANDLERS = {
  '/api/purchase-orders': require(path.join(ROOT, 'api/purchase-orders.js')),
  '/api/daily-rows': require(path.join(ROOT, 'api/daily-rows.js')),
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const CO = 'FXKEPTROWS';
const PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
const T = {};

const fakeRes = () => ({ statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
  json(o) { this.body = o; return this; }, end() { return this; } });
async function call(method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  await HANDLERS[u.pathname]({ method, query: Object.fromEntries(u.searchParams), body: body ? JSON.parse(JSON.stringify(body)) : {},
    headers: { authorization: 'Bearer ' + T[as], 'x-fct-page-rev': '11', 'user-agent': 'test' } }, res);
  return { status: res.statusCode, body: res.body };
}
async function cleanup() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const t of ['po_deliveries', 'purchase_orders', 'daily_tracking', 'record_tombstones', 'record_tombstone_rejects']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function mkUser(u, roles) {
  const base = Object.values(roles)[0];
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1,$2,'x',$3,$4) RETURNING id",
    [u, CO, base, JSON.stringify(roles)]))[0].id;
  T[u] = jwt.sign({ userId: id, username: u, companyCode: CO, role: base, divisionRoles: roles }, process.env.JWT_SECRET);
}

const DAY = '2026-12-27';
// One job (`k`-job), two orders on it: a kept one (`k`-po9, two deliveries
// raised on it with their cost rows) and another (`k`-po7) the save carries.
// `lines`: [qty, unit cost] per delivery of the kept order.
async function seed(division, k, { lines = [[3, 10], [4, 10]], archived = false } = {}) {
  const job = `${k}-job`;
  const ln = (id, qty, cost, row) => ({ id, invoice_num: '', date: DAY, qty: String(qty), unit_cost: String(cost), tax: '', tax_pct: '', employee: '', po_row_id: row });
  const kept = { id: `${k}-po9`, po_number: `PO-${k}-9`, title: 'Infill', supplier: 'Test Supply Co', status: 'pending', notes: '',
    date_created: '2026-12-22', project_id: job, cost_code: '03-200', sub_code: '0610',
    lines: lines.map(([qty, cost], i) => ln(`${k}-l9${i + 1}`, qty, cost, `${k}-r9${i + 1}`)) };
  const other = { id: `${k}-po7`, po_number: `PO-${k}-7`, title: 'Geofabric', supplier: 'Test Supply Co', status: 'pending', notes: '',
    date_created: '2026-12-20', project_id: job, cost_code: '02-100', sub_code: '0420', lines: [ln(`${k}-l71`, 5, 10, `${k}-r71`)] };
  const key = poSync.blobKeyFor(CO, division);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [key, JSON.stringify([other, kept])]);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`${CO}:${PREFIX[division]}${job}`, JSON.stringify({ id: job, 'project-name': 'Sample Field Job A', status: 'In Progress', ...(archived ? { archived: true } : {}) })]);
  const rows = [[`${k}-r71`, 5, 10, `PO-${k}-7`, '02-100', '0420']]
    .concat(lines.map(([qty, cost], i) => [`${k}-r9${i + 1}`, qty, cost, `PO-${k}-9`, '03-200', '0610']));
  for (const [row, qty, cost, po, cc, sc] of rows) {
    await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, cost_code, sub_code, material,
               supplier, po_num, units_purchased, unit_cost, material_cost, quantity, created_at)
             VALUES ($1, $2, $3, $4, $5, 'Material', $6, $7, 'stone', 'Test Supply Co', $8, $9, $10, $11, $9, '2026-12-27T15:00:00Z')`,
      [row, CO, division, job, DAY, cc, sc, po, qty, cost, qty * cost]);
  }
  return { key, other, kept, at: (await read(division)).at };
}
async function read(division) {
  const r = await call('GET', `/api/purchase-orders?division=${division}`, null, 'fx.admin');
  return { list: (r.body && r.body.purchaseOrders) || [], at: r.body && r.body.updatedAt };
}
// What the old tab's deletePO saves: the list less the kept order, named as deleted.
const oldTabSave = (division, s, as, { name = true } = {}) => call('PUT', `/api/purchase-orders?division=${division}`, {
  purchaseOrders: [s.other], baseUpdatedAt: s.at, editedFields: {}, editedLineFields: {}, deletedLineIds: {},
  deletedOrderIds: name ? [s.kept.id] : [],
}, as);
const rowDelete = (division, rowId, as) => call('DELETE', `/api/daily-rows?division=${division}&id=${encodeURIComponent(rowId)}`, null, as);
const rowsOf = async k => (await q('SELECT row_id, material_cost::float AS cost, created_at FROM daily_tracking WHERE company_code = $1 AND row_id LIKE $2 ORDER BY row_id', [CO, k + '-%']));
const tombsOf = async k => (await q("SELECT record_id, deleted_by FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id LIKE $2 ORDER BY record_id", [CO, k + '-%']));
const linksOf = async (division, k) => {
  const po = (await read(division)).list.find(p => p.id === `${k}-po9`);
  return po ? (po.lines || []).map(l => `${l.id}:${l.po_row_id || '-'}`).join(',') : 'no order';
};
// Rows with their job: `row@job=cost`.
const rowsAt = async k => (await q('SELECT row_id, project_id, material_cost::float AS cost FROM daily_tracking WHERE company_code = $1 AND row_id LIKE $2 ORDER BY row_id', [CO, k + '-%']))
  .map(r => `${r.row_id}@${r.project_id}=${r.cost}`).join(',');
const tombsBy = async k => (await q("SELECT record_id, deleted_by, via FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id LIKE $2 ORDER BY record_id", [CO, k + '-%']))
  .map(t => `${t.record_id}:${t.deleted_by}:${t.via}`).join(',');
const keptJob = (division, job, name = 'Sample Field Job B') => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`${CO}:${PREFIX[division]}${job}`, JSON.stringify({ id: job, 'project-name': name, status: 'In Progress' })]);
// A delivery's cost row as a page writes it.
const addRow = (division, row, job, qty, cost, po, cc = '03-200', sc = '0610') => q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date,
    field_type, cost_code, sub_code, material, supplier, po_num, units_purchased, unit_cost, material_cost, quantity, created_at)
  VALUES ($1, $2, $3, $4, $5, 'Material', $6, $7, 'stone', 'Test Supply Co', $8, $9, $10, $11, $9, NOW())`, [row, CO, division, job, DAY, cc, sc, po, qty, cost, qty * cost]);
// The row delete's own statement only (the row out, its tombstone in), as if
// the rest of that request had not run yet: so the order still names it.
const deleteOnly = (division, rowId, by, via = 'daily-delete') => q(`WITH d AS (
    DELETE FROM daily_tracking WHERE row_id = $1 AND company_code = $2 AND division = $3
    RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap)
  INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, po_number, snapshot, deleted_by, via)
  SELECT $2, 'daily_row', d.division, d.row_id, d.division, 'deleted', d.po_num, d.snap, $4, $5 FROM d`, [rowId, CO, division, by, via]);
// The stored list, changed by hand (another path that changes it).
async function editStored(division, fn) {
  const key = poSync.blobKeyFor(CO, division);
  const [{ value }] = await q('SELECT value FROM app_data WHERE key = $1', [key]);
  fn(value);
  await q('UPDATE app_data SET value = $2::jsonb, updated_at = clock_timestamp() WHERE key = $1', [key, JSON.stringify(value)]);
}

(async () => {
  try {
    await cleanup();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company KR', '{turf,paving,kiewit,mansio}')", [CO]);
    await mkUser('fx.admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' });
    await mkUser('test.foreman.one', { turf: 'level2', paving: 'level2', kiewit: 'level2', mansio: 'level2' });
    await mkUser('test.foreman.two', { turf: 'level2', paving: 'level2' });
    await mkUser('test.manager.one', { turf: 'level3', paving: 'level3' });
    await mkUser('test.foreman.three', { turf: 'level2' });
    const L2 = 'test.foreman.one';

    console.log('\n[1. the row deletes land first, then the save]');
    for (const d of ['turf', 'paving', 'kiewit', 'mansio']) {
      const k = `a${d.slice(0, 2)}`;
      const s = await seed(d, k);
      const dels = [await rowDelete(d, `${k}-r91`, L2), await rowDelete(d, `${k}-r92`, L2)];
      const gone = (await rowsOf(k)).map(r => r.row_id).join();
      const put = await oldTabSave(d, s, L2);
      const rows = await rowsOf(k);
      ok(`${d}: the deletes went through first (rows then: ${gone})`, dels.every(r => r.status === 200) && gone === `${k}-r71`, dels.map(r => r.body));
      ok(`${d}: the save keeps the order (200, keptOrders)`, put.status === 200 && (put.body.keptOrders || []).some(o => o.id === s.kept.id), put.body);
      ok(`${d}: both cost rows are back, same ids and cost`, rows.map(r => `${r.row_id}=${r.cost}`).join() === `${k}-r71=50,${k}-r91=30,${k}-r92=40`, rows);
      ok(`${d}: with their own creation time`, rows.every(r => new Date(r.created_at).toISOString() === '2026-12-27T15:00:00.000Z'), rows.map(r => r.created_at));
      ok(`${d}: no tombstone left`, (await tombsOf(k)).length === 0, await tombsOf(k));
      ok(`${d}: each delivery names its row again`, (await linksOf(d, k)) === `${k}-l91:${k}-r91,${k}-l92:${k}-r92`, await linksOf(d, k));
      ok(`${d}: the answer names the rows put back, and sends the order as linked`,
        JSON.stringify((put.body.restoredRowIds || []).slice().sort()) === JSON.stringify([`${k}-r91`, `${k}-r92`])
          && (put.body.orders || []).some(p => p.id === s.kept.id && p.lines.every(l => l.po_row_id)), { restored: put.body.restoredRowIds, orders: put.body.orders });
      if (d === 'turf') {
        // A second save of the same kind: nothing twice.
        const again = await oldTabSave(d, { ...s, at: (await read(d)).at }, L2);
        const rows2 = await rowsOf(k);
        ok('turf: a second save puts nothing back twice (no restoredRowIds, rows once, same cost)',
          again.status === 200 && !again.body.restoredRowIds && rows2.map(r => `${r.row_id}=${r.cost}`).join() === `${k}-r71=50,${k}-r91=30,${k}-r92=40`,
          { restored: again.body.restoredRowIds, rows: rows2 });
      }
    }
    {
      // Two deliveries of the same day and quantity: each its own row.
      const k = 'atw';
      const s = await seed('turf', k, { lines: [[3, 10], [3, 12]] });
      await rowDelete('turf', `${k}-r92`, L2);
      await rowDelete('turf', `${k}-r91`, L2);
      await oldTabSave('turf', s, L2);
      ok('two deliveries of the same day and quantity each get their own row back (by cost)',
        (await linksOf('turf', k)) === `${k}-l91:${k}-r91,${k}-l92:${k}-r92`
          && (await rowsOf(k)).map(r => `${r.row_id}=${r.cost}`).join() === `${k}-r71=50,${k}-r91=30,${k}-r92=36`,
        { links: await linksOf('turf', k), rows: await rowsOf(k) });
    }

    console.log('\n[2. the save lands first, then the row deletes]');
    {
      const k = 'b';
      const s = await seed('turf', k);
      const put = await oldTabSave('turf', s, L2);
      const before = (await read('turf')).at;
      const dels = [await rowDelete('turf', `${k}-r91`, L2), await rowDelete('turf', `${k}-r92`, L2)];
      const after = (await read('turf')).at;
      ok('the save keeps the order', put.status === 200 && (put.body.keptOrders || []).some(o => o.id === s.kept.id), put.body);
      ok('the row deletes leave the order list as it was (no new version for other tabs to merge)', JSON.stringify(before) === JSON.stringify(after), { before, after });
      ok('the row deletes answer 200 and delete nothing', dels.every(r => r.status === 200 && r.body.ok)
        && (await rowsOf(k)).map(r => `${r.row_id}=${r.cost}`).join() === `${k}-r71=50,${k}-r91=30,${k}-r92=40`, { dels: dels.map(r => r.body), rows: await rowsOf(k) });
      ok('no tombstone, and each delivery still names its row', (await tombsOf(k)).length === 0
        && (await linksOf('turf', k)) === `${k}-l91:${k}-r91,${k}-l92:${k}-r92`, { tombs: await tombsOf(k), links: await linksOf('turf', k) });
      // A resend of the same delete a moment later (the page's own retry): still kept.
      const resend = await rowDelete('turf', `${k}-r91`, L2);
      ok('the page\'s resend of a delete a moment later deletes nothing either', resend.status === 200
        && (await rowsOf(k)).some(r => r.row_id === `${k}-r91`), resend.body);
      // Later, the same login deletes one of those rows on purpose: it goes.
      await q(`UPDATE record_tombstones SET snapshot = jsonb_set(snapshot, '{usedAt}', to_jsonb(NOW() - INTERVAL '2 minutes'))
               WHERE company_code = $1 AND kind = 'po_kept_row' AND record_id = $2`, [CO, `${k}-r91`]);
      const later = await rowDelete('turf', `${k}-r91`, L2);
      ok('a later delete of that row by the same login goes through, and stays deleted',
        later.status === 200 && !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`) && (await tombsOf(k)).length === 1
          && (await linksOf('turf', k)) === `${k}-l91:-,${k}-l92:${k}-r92`,
        { later: later.body, rows: await rowsOf(k), links: await linksOf('turf', k) });
    }

    console.log('\n[3. never put back]');
    {
      // Level 3: the order is deleted, and its rows with it.
      const k = 'c';
      const s = await seed('turf', k);
      await rowDelete('turf', `${k}-r91`, 'test.manager.one');
      const put = await oldTabSave('turf', s, 'test.manager.one');
      await rowDelete('turf', `${k}-r92`, 'test.manager.one');
      ok('level 3: the order is deleted', put.status === 200 && !(await read('turf')).list.some(p => p.id === s.kept.id), put.body);
      ok('level 3: both rows stay deleted, tombstoned', (await rowsOf(k)).map(r => r.row_id).join() === `${k}-r71`
        && (await tombsOf(k)).length === 2 && !put.body.restoredRowIds, { rows: await rowsOf(k), tombs: await tombsOf(k) });
    }
    {
      // A login moved up to level 3 since the save kept the order: its row
      // delete is a level 3 delete.
      const k = 'c2';
      const s = await seed('turf', k);
      await oldTabSave('turf', s, 'test.foreman.three');
      await q("UPDATE users SET role = 'level3', division_roles = $2 WHERE company_code = $1 AND username = 'test.foreman.three'", [CO, JSON.stringify({ turf: 'level3' })]);
      const del = await rowDelete('turf', `${k}-r91`, 'test.foreman.three');
      ok('a login moved up to level 3 since: its row delete goes through and stays deleted',
        del.status === 200 && !del.body.rowKept && !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`)
          && (await tombsOf(k)).map(t => t.record_id).join() === `${k}-r91`, { del: del.body, rows: await rowsOf(k) });
    }
    {
      // Another login's delete: stays deleted, before the save or after it.
      const k = 'd';
      const s = await seed('turf', k);
      await rowDelete('turf', `${k}-r91`, 'test.foreman.two');
      await rowDelete('turf', `${k}-r92`, L2);
      const put = await oldTabSave('turf', s, L2);
      ok('a row another login deleted stays deleted; the one this login deleted is back',
        (await rowsOf(k)).map(r => r.row_id).join() === `${k}-r71,${k}-r92`
          && (await tombsOf(k)).map(t => `${t.record_id}:${t.deleted_by}`).join() === `${k}-r91:test.foreman.two`
          && JSON.stringify(put.body.restoredRowIds) === JSON.stringify([`${k}-r92`]),
        { rows: await rowsOf(k), tombs: await tombsOf(k), restored: put.body.restoredRowIds });
      const k2 = 'd2';
      const s2 = await seed('turf', k2);
      await oldTabSave('turf', s2, L2);
      const other = await rowDelete('turf', `${k2}-r91`, 'test.foreman.two');
      ok('after the save, another login\'s delete of a kept row goes through and stays deleted',
        other.status === 200 && !(await rowsOf(k2)).some(r => r.row_id === `${k2}-r91`)
          && (await tombsOf(k2)).map(t => t.record_id).join() === `${k2}-r91`, { other: other.body, rows: await rowsOf(k2) });
    }
    {
      // A delivery taken off the order (a line removal), then the order deleted.
      const k = 'e';
      const s = await seed('turf', k);
      const stored = (await read('turf'));
      const po = stored.list.find(p => p.id === s.kept.id);
      await rowDelete('turf', `${k}-r91`, L2);
      const lineOff = await call('PUT', '/api/purchase-orders?division=turf', {
        purchaseOrders: [s.other, { ...po, lines: po.lines.filter(l => l.id !== `${k}-l91`) }], baseUpdatedAt: stored.at,
        editedFields: {}, editedLineFields: {}, deletedLineIds: { [s.kept.id]: [`${k}-l91`] }, deletedOrderIds: [],
      }, L2);
      const now = await read('turf');
      await rowDelete('turf', `${k}-r92`, L2);
      const put = await oldTabSave('turf', { ...s, at: now.at }, L2);
      ok('the line removal landed', lineOff.status === 200 && !now.list.find(p => p.id === s.kept.id).lines.some(l => l.id === `${k}-l91`), lineOff.body);
      ok('the row of the delivery taken off the order stays deleted; the other is back',
        (await rowsOf(k)).map(r => r.row_id).join() === `${k}-r71,${k}-r92` && (await tombsOf(k)).map(t => t.record_id).join() === `${k}-r91`,
        { rows: await rowsOf(k), tombs: await tombsOf(k), restored: put.body.restoredRowIds });
    }
    {
      // A delivery taken off the order after the save kept it (a line removal
      // on the Purchase Orders tab): its row's delete goes through.
      const k = 'e2';
      const s = await seed('turf', k);
      await oldTabSave('turf', s, L2);
      const stored = await read('turf');
      const po = stored.list.find(p => p.id === s.kept.id);
      const lineOff = await call('PUT', '/api/purchase-orders?division=turf', {
        purchaseOrders: [stored.list.find(p => p.id === s.other.id), { ...po, lines: po.lines.filter(l => l.id !== `${k}-l91`) }], baseUpdatedAt: stored.at,
        editedFields: {}, editedLineFields: {}, deletedLineIds: { [s.kept.id]: [`${k}-l91`] }, deletedOrderIds: [],
      }, L2);
      const del = await rowDelete('turf', `${k}-r91`, L2);
      ok('a delivery taken off the order after the save kept it: its row delete goes through and stays deleted',
        lineOff.status === 200 && del.status === 200 && !del.body.rowKept
          && (await rowsOf(k)).map(r => r.row_id).join() === `${k}-r71,${k}-r92` && (await tombsOf(k)).map(t => t.record_id).join() === `${k}-r91`,
        { lineOff: lineOff.status, del: del.body, rows: await rowsOf(k), tombs: await tombsOf(k) });
    }
    {
      // The same where the delivery left the order some other way that left
      // its row on the job (here, written straight into the stored list).
      const k = 'e3';
      const s = await seed('turf', k);
      await oldTabSave('turf', s, L2);
      const [{ value }] = await q('SELECT value FROM app_data WHERE key = $1', [s.key]);
      const po = value.find(p => p.id === s.kept.id);
      po.lines = po.lines.filter(l => l.id !== `${k}-l91`);
      await q('UPDATE app_data SET value = $2::jsonb, updated_at = clock_timestamp() WHERE key = $1', [s.key, JSON.stringify(value)]);
      const del = await rowDelete('turf', `${k}-r91`, L2);
      ok('a delivery no longer on the order by any other path: its row delete goes through and stays deleted',
        del.status === 200 && !del.body.rowKept && (await rowsOf(k)).map(r => r.row_id).join() === `${k}-r71,${k}-r92`
          && (await tombsOf(k)).map(t => t.record_id).join() === `${k}-r91`, { del: del.body, rows: await rowsOf(k), tombs: await tombsOf(k) });
    }
    {
      // Deleted outside the window.
      const k = 'f';
      const s = await seed('turf', k);
      await rowDelete('turf', `${k}-r91`, L2);
      await rowDelete('turf', `${k}-r92`, L2);
      await q("UPDATE record_tombstones SET deleted_at = NOW() - INTERVAL '10 minutes' WHERE company_code = $1 AND kind = 'daily_row' AND record_id LIKE $2", [CO, k + '-%']);
      const put = await oldTabSave('turf', s, L2);
      ok('rows deleted ten minutes before the save stay deleted', (await rowsOf(k)).map(r => r.row_id).join() === `${k}-r71`
        && (await tombsOf(k)).length === 2 && !put.body.restoredRowIds, { rows: await rowsOf(k), restored: put.body.restoredRowIds });
    }
    {
      // The job archived since.
      const k = 'g';
      const s = await seed('turf', k, { archived: true });
      await rowDelete('turf', `${k}-r91`, L2);
      const put = await oldTabSave('turf', s, L2);
      ok('a row of an archived job stays deleted', !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`) && !put.body.restoredRowIds,
        { rows: await rowsOf(k), restored: put.body.restoredRowIds });
    }
    {
      // A save that only leaves the order out (an older save shape): nothing marked.
      const k = 'h';
      const s = await seed('turf', k);
      const put = await oldTabSave('turf', s, L2, { name: false });
      const del = await rowDelete('turf', `${k}-r91`, L2);
      ok('an order a save only left out: the order is kept, but a row delete of it goes through',
        put.status === 200 && (await read('turf')).list.some(p => p.id === s.kept.id) && del.status === 200
          && !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`), { put: put.body.keptOrders, del: del.body, rows: await rowsOf(k) });
    }

    console.log('\n[4. each rule of the put-back on its own]');
    {
      // The row carries another order's number (moved to that order since).
      const k = 'm1';
      const s = await seed('turf', k);
      await q('UPDATE daily_tracking SET po_num = $3 WHERE company_code = $1 AND row_id = $2', [CO, `${k}-r91`, 'PO-OTHER-1']);
      await deleteOnly('turf', `${k}-r91`, L2);
      const put = await oldTabSave('turf', s, L2);
      ok('a row carrying another order\'s number stays deleted',
        !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`) && !(put.body.restoredRowIds || []).includes(`${k}-r91`),
        { rows: await rowsAt(k), restored: put.body.restoredRowIds });
    }
    {
      // The row is on another job than its delivery.
      const k = 'm2';
      const s = await seed('turf', k);
      await keptJob('turf', `${k}-job2`);
      await q('UPDATE daily_tracking SET project_id = $3 WHERE company_code = $1 AND row_id = $2', [CO, `${k}-r91`, `${k}-job2`]);
      await deleteOnly('turf', `${k}-r91`, L2);
      const put = await oldTabSave('turf', s, L2);
      ok('a row on another job than its delivery stays deleted',
        !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`) && !(put.body.restoredRowIds || []).includes(`${k}-r91`),
        { rows: await rowsAt(k), restored: put.body.restoredRowIds });
    }
    {
      // The job's rows deleted whole (level 3) after the row delete.
      const k = 'm3';
      const s = await seed('turf', k);
      await rowDelete('turf', `${k}-r91`, L2);
      await sleep(5);
      await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
               VALUES ($1, 'daily_code', 'turf', $2, 'turf', 'deleted', '{}'::jsonb, 'test.manager.one', 'daily-delete')`, [CO, 'job:' + JSON.stringify(`${k}-job`)]);
      const put = await oldTabSave('turf', s, L2);
      ok('a row whose job\'s rows were deleted whole since stays deleted',
        !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`) && !(put.body.restoredRowIds || []).includes(`${k}-r91`),
        { rows: await rowsAt(k), restored: put.body.restoredRowIds });
    }
    {
      // The same login took the row by another path than a row delete.
      const k = 'm4';
      const s = await seed('turf', k);
      await deleteOnly('turf', `${k}-r91`, L2, 'job-page-put');
      const put = await oldTabSave('turf', s, L2);
      ok('a row the same login removed by another path stays deleted',
        !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`) && !(put.body.restoredRowIds || []).includes(`${k}-r91`),
        { rows: await rowsAt(k), restored: put.body.restoredRowIds });
    }
    {
      // The delivery has another row since the mark: its old row's delete goes.
      const k = 'm6';
      const s = await seed('turf', k);
      await oldTabSave('turf', s, L2);
      await addRow('turf', `${k}-r99`, `${k}-job`, 3, 10, `PO-${k}-9`);
      await editStored('turf', v => { v.find(p => p.id === `${k}-po9`).lines[0].po_row_id = `${k}-r99`; });
      const del = await rowDelete('turf', `${k}-r91`, L2);
      ok('a delivery that names another row since: the old row\'s delete goes through, one row for the delivery',
        del.status === 200 && !del.body.rowKept && !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`)
          && (await rowsOf(k)).some(r => r.row_id === `${k}-r99`) && (await linksOf('turf', k)).startsWith(`${k}-l91:${k}-r99`),
        { del: del.body, rows: await rowsAt(k), links: await linksOf('turf', k) });
    }
    {
      // Another login deletes a marked row; this login's old tab then deletes
      // the order again: that delete is not this login's to put back.
      const k = 'm12';
      const s = await seed('turf', k);
      await oldTabSave('turf', s, L2);
      const other = await rowDelete('turf', `${k}-r91`, 'test.foreman.two');
      await oldTabSave('turf', { ...s, at: (await read('turf')).at }, L2);
      ok('another login\'s delete of a marked row stays deleted after a second refused delete',
        other.status === 200 && !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`)
          && (await tombsBy(k)) === `${k}-r91:test.foreman.two:daily-delete`, { rows: await rowsAt(k), tombs: await tombsBy(k) });
    }
    {
      // A mark more than five minutes old keeps nothing.
      const k = 'm13';
      const s = await seed('turf', k);
      await oldTabSave('turf', s, L2);
      await q("UPDATE record_tombstones SET deleted_at = NOW() - INTERVAL '6 minutes' WHERE company_code = $1 AND kind = 'po_kept_row' AND record_id LIKE $2", [CO, k + '-%']);
      const del = await rowDelete('turf', `${k}-r91`, L2);
      ok('a delete six minutes after the save goes through and stays deleted',
        del.status === 200 && !del.body.rowKept && !(await rowsOf(k)).some(r => r.row_id === `${k}-r91`)
          && (await tombsBy(k)) === `${k}-r91:${L2}:daily-delete`, { del: del.body, rows: await rowsAt(k) });
    }

    console.log('\n[5. the requests in any order]');
    for (const d of ['turf', 'mansio']) {
      // A row delete read no mark; the whole save ran (it found the row still
      // there); then the delete's statement took the row.
      const k = `i1${d.slice(0, 2)}`;
      const s = await seed(d, k);
      const g = gate(isRowDeleteStmt);
      const delP = rowDelete(d, `${k}-r91`, L2);
      await g.hitP;
      const put = await oldTabSave(d, s, L2);
      g.release();
      const del = await delP;
      const del2 = await rowDelete(d, `${k}-r92`, L2);
      ok(`${d}: a row delete that lands after the whole save is put back at once (rows, links, no tombstone)`,
        put.status === 200 && del.status === 200 && del2.status === 200
          && (await rowsAt(k)) === `${k}-r71@${k}-job=50,${k}-r91@${k}-job=30,${k}-r92@${k}-job=40`
          && (await linksOf(d, k)) === `${k}-l91:${k}-r91,${k}-l92:${k}-r92` && (await tombsBy(k)) === '',
        { del: del.body, del2: del2.body, rows: await rowsAt(k), links: await linksOf(d, k), tombs: await tombsBy(k) });
    }
    {
      // The save and both row deletes sent at once, a few milliseconds apart
      // in any order, round after round in all four divisions.
      const ROUNDS = 120;
      const bad = [];
      for (let i = 0; i < ROUNDS; i++) {
        const d = ['turf', 'paving', 'kiewit', 'mansio'][i % 4];
        const k = `cc${i}`;
        const s = await seed(d, k);
        const jitter = () => sleep(Math.floor(Math.random() * 25));
        const res = await Promise.all([
          jitter().then(() => oldTabSave(d, s, L2)),
          jitter().then(() => rowDelete(d, `${k}-r91`, L2)),
          jitter().then(() => rowDelete(d, `${k}-r92`, L2)),
        ]);
        const rows = await rowsAt(k);
        const links = await linksOf(d, k);
        const tombs = await tombsBy(k);
        if (rows !== `${k}-r71@${k}-job=50,${k}-r91@${k}-job=30,${k}-r92@${k}-job=40` || links !== `${k}-l91:${k}-r91,${k}-l92:${k}-r92`
          || tombs !== '' || !res.every(r => r.status === 200)) {
          bad.push({ i, d, rows, links, tombs, answers: res.map(r => r.status) });
        }
      }
      ok(`${ROUNDS} rounds of the save and both row deletes at once: each ends with the order, both rows, both links, no tombstone`,
        bad.length === 0, bad.slice(0, 3));
    }

    console.log('\n[6. the same login moves the kept order to another job soon after]');
    // The move as a page sends it (tracker.html, the order's job changed):
    // a new row minted on the new job for each delivery, a DELETE of each old
    // row, and the save naming the new rows. `order`: which lands first.
    const moveOrder = async (d, s, as, order, { only = null } = {}) => {
      const k = s.kept.id.replace(/-po9$/, '');
      await keptJob(d, `${k}-job2`);
      for (const [row, qty] of [[`${k}-n91`, 3], [`${k}-n92`, 4]]) await addRow(d, row, `${k}-job2`, qty, 10, `PO-${k}-9`);
      const cur = await read(d);
      const po = cur.list.find(p => p.id === s.kept.id);
      const movedPo = { ...po, project_id: `${k}-job2`,
        lines: po.lines.map(l => (!only || only.includes(l.id) ? { ...l, po_row_id: l.id.replace(/-l9/, '-n9') } : l)) };
      const save = () => call('PUT', `/api/purchase-orders?division=${d}`, {
        purchaseOrders: [cur.list.find(p => p.id === s.other.id), movedPo], baseUpdatedAt: cur.at,
        editedFields: { [s.kept.id]: ['project_id', 'cost_code', 'sub_code'] }, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [],
      }, as);
      const dels = () => Promise.all([`${k}-r91`, `${k}-r92`].map(id => rowDelete(d, id, as)));
      if (order === 'deletes first') { const r = await dels(); return { dels: r, put: await save() }; }
      if (order === 'save first') { const put = await save(); return { put, dels: await dels() }; }
      const [put, r] = await Promise.all([save(), dels()]);
      return { put, dels: r };
    };
    const moved = async (d, k, out, label) => {
      const rows = await rowsAt(k);
      ok(`${label}: the old job keeps none of the order's rows; the new job has the new ones`,
        rows === `${k}-n91@${k}-job2=30,${k}-n92@${k}-job2=40,${k}-r71@${k}-job=50`, { rows, dels: out.dels.map(r => r.body) });
      ok('      the order names the new rows, and each old row is tombstoned by that login',
        (await linksOf(d, k)) === `${k}-l91:${k}-n91,${k}-l92:${k}-n92`
          && /^[a-z0-9]+-r91:test\.foreman\.one:[a-z-]+,[a-z0-9]+-r92:test\.foreman\.one:[a-z-]+$/.test(await tombsBy(k)),
        { links: await linksOf(d, k), tombs: await tombsBy(k) });
    };
    {
      // Within the resend grace of the old tab's own (kept) row deletes, the
      // move's deletes landing before its save.
      const k = 'mva';
      const s = await seed('turf', k);
      await rowDelete('turf', `${k}-r91`, L2);
      await rowDelete('turf', `${k}-r92`, L2);
      await oldTabSave('turf', s, L2);
      const out = await moveOrder('turf', s, L2, 'deletes first');
      await moved('turf', k, out, 'moved within seconds of the refused delete, its row deletes landing first');
      ok('      the save tells the tab which old rows it removed',
        JSON.stringify((out.put.body.removedRowIds || []).slice().sort()) === JSON.stringify([`${k}-r91`, `${k}-r92`]), out.put.body.removedRowIds);
    }
    {
      // A delivery the old tab never had (its mark never used), moved within
      // the five minutes.
      const k = 'mvb';
      const s = await seed('turf', k);
      await rowDelete('turf', `${k}-r91`, L2);
      await oldTabSave('turf', s, L2);
      const out = await moveOrder('turf', s, L2, 'deletes first');
      await moved('turf', k, out, 'a delivery the old tab never had, moved within the five minutes');
    }
    {
      const k = 'mvc';
      const s = await seed('paving', k);
      await oldTabSave('paving', s, L2);
      await rowDelete('paving', `${k}-r91`, L2);
      await rowDelete('paving', `${k}-r92`, L2);
      const out = await moveOrder('paving', s, L2, 'save first');
      await moved('paving', k, out, 'paving: the move\'s save landing before its row deletes');
    }
    {
      const k = 'mvd';
      const s = await seed('kiewit', k);
      await oldTabSave('kiewit', s, L2);
      await rowDelete('kiewit', `${k}-r91`, L2);
      const out = await moveOrder('kiewit', s, L2, 'at once');
      await moved('kiewit', k, out, 'kiewit: the move\'s save and row deletes at once');
    }
    {
      // One delivery moved onto a split of another job (the page deletes its
      // old row, mints one on the split's job, and saves).
      const k = 'mve';
      const s = await seed('turf', k);
      await rowDelete('turf', `${k}-r91`, L2);
      await rowDelete('turf', `${k}-r92`, L2);
      await oldTabSave('turf', s, L2);
      await keptJob('turf', `${k}-job2`);
      await addRow('turf', `${k}-n91`, `${k}-job2`, 3, 10, `PO-${k}-9`, '03-300', '0700');
      const cur = await read('turf');
      const po = cur.list.find(p => p.id === s.kept.id);
      const split = { ...po, splits: [{ id: 'sp2', project_id: `${k}-job2`, cost_code: '03-300', sub_code: '0700' }],
        lines: po.lines.map(l => (l.id === `${k}-l91` ? { ...l, split: 'sp2', po_row_id: `${k}-n91` } : l)) };
      const del = await rowDelete('turf', `${k}-r91`, L2);
      const put = await call('PUT', '/api/purchase-orders?division=turf', {
        purchaseOrders: [cur.list.find(p => p.id === s.other.id), split], baseUpdatedAt: cur.at,
        editedFields: { [s.kept.id]: ['splits'] }, editedLineFields: { [s.kept.id]: { [`${k}-l91`]: ['split'] } }, deletedLineIds: {}, deletedOrderIds: [],
      }, L2);
      ok('a delivery moved onto a split of another job: its old row leaves the old job, the other delivery keeps its row',
        put.status === 200 && (await rowsAt(k)) === `${k}-n91@${k}-job2=30,${k}-r71@${k}-job=50,${k}-r92@${k}-job=40`
          && (await linksOf('turf', k)) === `${k}-l91:${k}-n91,${k}-l92:${k}-r92`,
        { del: del.body, put: put.status, rows: await rowsAt(k), links: await linksOf('turf', k) });
    }
    {
      // A save that only clears a delivery's link, on the same job: its kept
      // row stays on the job.
      const k = 'mvf';
      const s = await seed('turf', k);
      await oldTabSave('turf', s, L2);
      const cur = await read('turf');
      const po = cur.list.find(p => p.id === s.kept.id);
      const put = await call('PUT', '/api/purchase-orders?division=turf', {
        purchaseOrders: [cur.list.find(p => p.id === s.other.id), { ...po, lines: po.lines.map(l => (l.id === `${k}-l91` ? { ...l, po_row_id: null } : l)) }],
        baseUpdatedAt: cur.at, editedFields: {}, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [],
      }, L2);
      ok('a save that only clears a delivery\'s link on the same job removes nothing',
        put.status === 200 && (await rowsAt(k)) === `${k}-r71@${k}-job=50,${k}-r91@${k}-job=30,${k}-r92@${k}-job=40` && (await tombsBy(k)) === '',
        { rows: await rowsAt(k), tombs: await tombsBy(k), removed: put.body.removedRowIds });
    }
    {
      // A move with nothing kept (no refused delete before it), its row
      // deletes not arrived: the save itself removes nothing, as before.
      const k = 'mvg';
      const s = await seed('turf', k);
      await keptJob('turf', `${k}-job2`);
      for (const [row, qty] of [[`${k}-n91`, 3], [`${k}-n92`, 4]]) await addRow('turf', row, `${k}-job2`, qty, 10, `PO-${k}-9`);
      const cur = await read('turf');
      const po = cur.list.find(p => p.id === s.kept.id);
      const put = await call('PUT', '/api/purchase-orders?division=turf', {
        purchaseOrders: [cur.list.find(p => p.id === s.other.id), { ...po, project_id: `${k}-job2`, lines: po.lines.map(l => ({ ...l, po_row_id: l.id.replace(/-l9/, '-n9') })) }],
        baseUpdatedAt: cur.at, editedFields: { [s.kept.id]: ['project_id', 'cost_code', 'sub_code'] }, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [],
      }, L2);
      ok('a move with nothing kept: the save removes no old row itself (the page\'s own deletes do, as before)',
        put.status === 200 && (await rowsAt(k)).includes(`${k}-r91@${k}-job=30`) && (await rowsAt(k)).includes(`${k}-r92@${k}-job=40`) && (await tombsBy(k)) === '',
        { rows: await rowsAt(k), tombs: await tombsBy(k) });
    }

    console.log('\n[7. two logins\' old tabs delete the same order]');
    {
      const k = 'tl';
      const s = await seed('turf', k);
      const a = await oldTabSave('turf', s, L2);
      const b = await oldTabSave('turf', { ...s, at: (await read('turf')).at }, 'test.foreman.two');
      const delA = await rowDelete('turf', `${k}-r91`, L2);
      const delB = await rowDelete('turf', `${k}-r92`, 'test.foreman.two');
      ok('each login\'s row delete after both saves is kept: both rows stay, linked, no tombstone',
        a.status === 200 && b.status === 200 && delA.body.rowKept === true && delB.body.rowKept === true
          && (await rowsAt(k)) === `${k}-r71@${k}-job=50,${k}-r91@${k}-job=30,${k}-r92@${k}-job=40`
          && (await linksOf('turf', k)) === `${k}-l91:${k}-r91,${k}-l92:${k}-r92` && (await tombsBy(k)) === '',
        { delA: delA.body, delB: delB.body, rows: await rowsAt(k), links: await linksOf('turf', k), tombs: await tombsBy(k) });
    }
  } catch (e) {
    failed++;
    console.error(e);
  } finally {
    await cleanup().catch(() => {});
    Module._load = origLoad;
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
