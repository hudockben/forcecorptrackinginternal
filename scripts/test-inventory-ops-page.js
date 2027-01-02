#!/usr/bin/env node
'use strict';
/**
 * The Infill Inventory tab saves one entry at a time (PR 6 G7, build 11),
 * against a real Postgres: the Turf page's own code over the real handlers.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-inventory-ops-page.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *      INV_OPS_PAGE=<file> runs it on another copy of tracker.html (an older
 *      build, to see which checks it fails); INV_OPS_ONLY=3,12 runs those
 *      sections alone.
 *
 * The page's own code is lifted into a sandbox whose fetch calls the real
 * api/data/[key].js (the inventory list and its ops), api/daily-rows.js and
 * api/trucking.js, with the neon driver swapped for a pool on this database:
 * its INVENTORY OPS block, the TICKET OPS block (whose helpers it uses), the
 * DAILY ROWS FEED block, the Infill Inventory tab's own input and change
 * listeners (fired as a person's typing and picking fires them), addINV,
 * copyINV, deleteINV, loadInventoryEntries, saveInventoryEntries with its
 * answer, the minute's read of the list (_pollInventory, with the stamp
 * helpers beside it), the records message's reader (_fctRecordsRead) and
 * the row writes today's code makes. Every request the page sends is counted
 * at the stub. Other people's writes go straight to the handlers.
 *
 * "Today's code" (the fallback's yardstick) is this same page with the
 * INVENTORY OPS block left out: every call into the block is guarded, so
 * that is the build 10 page's inventory code, word for word.
 *
 * Spec section 3, G7's T list ("the G5 tests on the inventory, at level 3
 * and admin; a copy sends one add; the fallback"). R: a regression, failing
 * on the build 10 page (337f039e) and passing on build 11:
 *   1  R  typing "12" in an entry's bags (level 3, admin): one `set` after
 *          the pause, of the bags and the poundage worked out from them; no
 *          daily-row write, no whole list (a PUT of the list and of the row
 *          per keystroke before)
 *   2  R  each cell (admin): every box and every pick sends one set of that
 *          field (with what a pick fills in), and the server writes the
 *          entry's cost row as the page's _syncINVRowField maps it: a pick's
 *          name alone (rowFields), its fill-ins the entry's (spec 2.11)
 *   3  R  two windows (level 3 and admin) change two entries at once: both
 *          stored (the later whole save undid the earlier before); one entry,
 *          two fields: both kept; the same field: the later save wins
 *   4  R  a job change: a set of the job alone; the server's new row id on the
 *          entry; the old row off Job A and the new one on Job B in Daily
 *          Tracking through the feed block (a feed read sent before the answer
 *          and answered after does not undo it), no reload; a later Daily
 *          Tracking edit of the new row: no 409
 *   5  R  + New Entry, the copy and the ✕ (admin): one add, ONE add, one
 *          remove; the server's number shown; the cost row on and off Daily
 *          Tracking through the feed block; no whole list, no row write
 *   6  R  a read while an op is out (the minute's, and a records message's):
 *          the page's copy kept; the leave prompt asks with an op waiting or
 *          out, and not once it is answered
 *   7  R  the page left with a field typed behind an op that is out (or one
 *          lost and waiting): sent, as keepalive
 *   8  R  an entry deleted on another screen, changed here: the endpoint's
 *          Gone said in a plain line; the entry leaves the list
 *   9     (guard, P-BR-P-7) a whole save carrying an entry deleted elsewhere
 *          (the PUT's deleted: [ids]): the plain line, as before
 *  10  R  a change refused (the login lowered to level 2 between load and
 *          change): the server's words; the box and entry back to what was
 *          saved; a refused ✕ puts the entry back, a refused add takes it off;
 *          a refused job change (admin) goes back to Job A and its row
 *  11  R  an owed Daily Tracking save of the entry's cost row does not write
 *          over the op's change (answer lost, slow, offline either order,
 *          kept to send again, still out), and no 409 after
 *  12  R  a lost answer: sent again under the same request id, made once
 *          (a set, an add, the 'online' resend)
 *  13  R  the fallback: the POST answered 404 "Not a list" (an older server),
 *          then 405: today's whole save and today's row writes, exactly as
 *          today's code sends them (compared request by request), for what
 *          was waiting too
 *  14     (guard, P-BR-P-4) the page's own save, then the minute's read: only
 *          stamps differ: nothing drawn, the scroll kept
 *  15     (guard) the ✕ on a Daily Tracking row an entry links (here), and
 *          the feed's removal of one deleted on another screen: the entry
 *          ends as the server's (unlinked) without a reload; its next change
 *          puts no row back
 *  16     (guard) an entry whose row names a PO #: the order's delivery
 *          follows the job pick (the row made), a bags change, a job change
 *          and the ✕, one delivery at most, never two
 *  17  R  a whole save waits for the ops and leaves out an add no read has
 *          carried; the add stays stored
 *  18     (guard) below level 3 (level 1, level 2, Turf sales): nothing loaded
 *          or read, no op sent; the server refuses an op (403), Paving sales'
 *          too
 *  19     (guard) a feed read sent before an op and answered after: the op's row
 *          stands
 *  20  R  a box left after its typed value went (its change event): no second
 *          op; a pick of what is stored sends nothing
 * The G7 review's findings (fix pass), each failing on the build 11 page as
 * first written (23ccfdb0) and passing after:
 *  21  R  O-1: the ✕ while a set is out, then the page left: the remove goes
 *          as keepalive under the request id it goes with later
 *  22  R  O-2: the page's own whole save after its op, another person's later
 *          change of that field: the list read first, the other change kept
 *          (a list save, and the sub code's bulk delete)
 *  23  R  O-3: the ✕ while a Daily Tracking save of its cost row is out or
 *          waiting: the remove waits, no 409; a refused ✕ lets the row go; a
 *          job change with an edit of the old row waiting: no 409
 *  24  R  O-4 (money F5): an op answered after the feed took its row off: the
 *          row stays off
 *  25  R  O-5: a read answered between a job change's write and its answer:
 *          the entry takes the server's new row
 *  26  R  O-6 (browsers F1): the copy at the end of the list, where the
 *          server puts it; a read keeps it there, nothing drawn
 *  27  R  O-7: the page left with an add out and a field typed behind it: the
 *          entry whole in an add of its own; the field kept in each landing
 *          order
 *  28  R  money F1: a field changed again behind an op out: the next set in
 *          the order last changed; the row ends with the last change (and the
 *          fallback's row write)
 *  29  R  money F2: the keepalive set at leaving in the order changed
 *  30  R  money F4: the fallback with a job change out and bags typed after
 *          it: written to the new row as today's code writes them
 *  31  R  browsers F2: a change refused with the cursor in its box: the box
 *          shows what was saved at once; leaving it sends nothing again
 *  32  R  browsers F3: a job pick, + New Entry, the copy and the ✕ keep the
 *          table's sideways scroll
 * The Trucking tab's G5b reviews' findings, as these ops had them too (R:
 * failing on cadb9ab0's page, passing after):
 *  33  R  F1: an entry put back by a whole save (its set answered 404) while
 *          the save waits for its read: the entry and its change kept; the
 *          minute's read goes on (G5c O3)
 *  34  R  F2: that read refused (401, 403): the save goes and says so
 *  35  R  F3: a Daily Tracking edit of the entry's row typed while its ✕ or
 *          job change is out (or its pause running), the op refused: saved
 *  36  R  F4: an op answered after a read took another person's newer change
 *          of its row: that change kept, on the page and on the server
 *  37  R  F5: the ✕ or a job change while the write-ahead log's replay of the
 *          row's save is out: it waits; no 409, no "deleted" line
 *  38  R  F6: hours out, a job change behind them, the page left and shown
 *          again: the old row leaves Daily Tracking with the answers
 *  39  R  browsers F1: a pick refused (rubber type, job) with the cursor in
 *          the tab: the picker shows what was saved at once
 * The G5c reviews' findings, on this tab (R: failing on 7502216b's page, or,
 * for a gap the earlier checks left, on the wrong fix fix-before-after names):
 *  40  R  O2: a job change refused with the entry's ✕ behind it and a Daily
 *          Tracking edit of its old row typed meanwhile: the ✕ made, no PUT
 *          of the row after it, no 409 (either order)
 *  41  R  O1: a job change refused with another job change behind it: the
 *          Daily Tracking edit its mark dropped is stored; hours typed on
 *          the entry meanwhile go on the row's PUT
 *  42  R  O4: the whole save that puts an entry back out, a read answered
 *          before it lands: the entry and its change stay
 *  43  R  O3: a whole save held behind an op failing for good: the minute's
 *          read goes on
 *  44  R  O5, gaps IG1, IG2, IG5: reads made before a whole save went, or
 *          answered while it is held, not taken; once it is answered, other
 *          people's changes taken, of the entry it put back too
 *  45  R  gap IG3: after one refused read, a later stale whole save still
 *          reads the list first
 *  46  R  gap IG4: a 503, 408 or 429 on that read is asked for again
 *  47  R  gaps G5, G8: the edit a refused ✕ kept (typed, or only in the
 *          write-ahead log) is stored, once
 *  48  R  gap G10: a set answered after a read took a newer change of its
 *          row: kept on the page and the server
 *  49  R  gap F5 for a POST: the ✕ or a job change waits for the log's
 *          replay of a POST of the row
 *  50  R  gap IG6: a refused rubber type pick, the cursor in the tab: the
 *          tab drawn once it leaves, the picker drawn or not
 * SFX-10 (the cards and the Totals follow typing; R: failing on 32d2e24b):
 *  51  R  the tab's listeners (a keystroke, a pick but the job's), a put back
 *          moving a money cell (_invOpCells) and a draw held for the cursor
 *          (_invOpDraw) call _invSummaryRefresh (a counted stand-in here), and
 *          none of them draws the tab; a job pick draws as before
 * The block's place (T only), FCT_PAGE_REV '11' on all four pages and Kiewit
 * Mansio built are scripts/test-inventory-ops-identity.js; two real windows,
 * the Purchase Orders tab after its refresh and the tab below level 3 are
 * scripts/test-inventory-ops-browser.js.
 *
 * Invented, round data only: company TSTINVP, jobs "Test Job A"/"Test Job B",
 * "Test Driver One", "Test Supplier", inventory INV-0007 and INV-0008, order
 * PO-0001.
 */

const path   = require('path');
const fs     = require('fs');
const vm     = require('vm');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'inventory-ops-page-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const jwt       = require('jsonwebtoken');
const dailyRows = require(path.join(ROOT, 'api/daily-rows.js'));
const trucking  = require(path.join(ROOT, 'api/trucking.js'));
const dataKey   = require(path.join(ROOT, 'api/data/[key].js'));
const poSync    = require(path.join(ROOT, 'api/lib/po-sync.js'));
const { fnSource, requireFn, sliceSource, missingGlobals } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const wait = ms => new Promise(r => setTimeout(r, ms));

// ── The page ─────────────────────────────────────────────────────────────
const PAGE = process.env.INV_OPS_PAGE || path.join(ROOT, 'tracker.html');
const FILE = path.basename(PAGE);
const PAGE_SRC = fs.readFileSync(PAGE, 'utf8');
if (!/const DIVISION\s*=\s*'turf'/.test(PAGE_SRC)) { console.error(`Not the Turf page (the Infill Inventory tab is on tracker.html only): ${FILE}`); process.exit(1); }
const D = 'turf';
const REV = (PAGE_SRC.match(/const FCT_PAGE_REV = '(\d+)'/) || [])[1] || '0';
const INV_KEY = 'fct_inventory';
const CO = 'TSTINVP';
const GONE_SET = n => `Inventory entry ${n} was deleted on another screen, so your change to it was not kept.`;
const GONE_LIST = n => `Inventory entry ${n} was deleted on another screen, so any change to it here was not kept.`;
const LEVEL_WORDS = 'Inventory is level 3 and admin only, so this was not saved.';

// ── Who signs in ─────────────────────────────────────────────────────────
const PEOPLE = {
  l1:    ['opsinv.l1',    'level1', 'level1'],
  l2:    ['opsinv.l2',    'level2', 'level2'],
  l3:    ['opsinv.l3',    'level3', 'level3'],
  l3b:   ['opsinv.l3b',   'level3', 'level3'],
  admin: ['opsinv.admin', 'admin',  'admin'],
  sales: ['opsinv.sales', 'level1', 'sales'],
};
const TOKENS = {}, NAMES = {};
const PERM = {
  l1:    { role: 'level1', isAdmin: false, isSales: false, canEdit: false, canSeeJobCost: false },
  l2:    { role: 'level2', isAdmin: false, isSales: false, canEdit: true,  canSeeJobCost: false },
  l3:    { role: 'level3', isAdmin: false, isSales: false, canEdit: true,  canSeeJobCost: true },
  l3b:   { role: 'level3', isAdmin: false, isSales: false, canEdit: true,  canSeeJobCost: true },
  admin: { role: 'admin',  isAdmin: true,  isSales: false, canEdit: true,  canSeeJobCost: true },
  sales: { role: 'sales',  isAdmin: false, isSales: true,  canEdit: false, canSeeJobCost: false },
};
const setLevel = (who, level) => q('UPDATE users SET division_roles = $2::jsonb WHERE company_code = $1 AND username = $3',
  [CO, JSON.stringify({ [D]: level }), PEOPLE[who][0]]);

async function wipe() {
  for (const t of ['daily_tracking', 'trucking_entries', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts',
    'po_deliveries', 'purchase_orders', 'inventory_items']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')`,
  [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => ((await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]))[0] || {}).value;

const LISTS = {
  employees: [{ name: 'Test Driver One', job_class: 'Trucking', non_prevailing_rate: 30, prevailing_rate: 45 }],
  equipment: [{ name: 'Tri-Axle 12', unit_cost: 95 }],
  suppliers: [{ name: 'Test Supplier' }],
  job_classes: ['Trucking', 'Laborer'],
  infill_types: ['SBR', 'EPDM'],
};
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', '{turf,paving}')`, [CO]);
  for (const [key, [username, role, level]] of Object.entries(PEOPLE)) {
    const roles = { [D]: level };
    if (key === 'sales') roles.paving = 'sales';
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
                         VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, CO, role, JSON.stringify(roles)]))[0].id;
    NAMES[key] = 'Test ' + key.toUpperCase();
    TOKENS[key] = jwt.sign({ userId: id, username, name: NAMES[key], companyCode: CO, role, divisionRoles: roles }, process.env.JWT_SECRET);
  }
}
// One entry as the tab holds it.
const INV = (id, n, extra) => Object.assign({ id, inv_number: 'INV-000' + n, project_id: '', inv_row_id: null, date: '2026-12-10',
  employee: 'Test Driver One', job_class: 'Trucking', rate: '20', hours: '8', rubber_type: 'SBR', bags_produced: '4', total_poundage: '8000',
  equipment: 'Turf Machine', equip_unit_cost: '', equip_hours: '', material: '', supplier: '', po_num: '', units_purchased: '', unit_cost: '10' }, extra);
// The jobs, the lists, the inventory and its one cost row (ik1, entry n1's on Job A) as each section starts.
async function seed() {
  for (const t of ['daily_tracking', 'trucking_entries', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts',
    'po_deliveries', 'purchase_orders', 'inventory_items']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const [id, name, num] of [['job-a', 'Test Job A', '9001'], ['job-b', 'Test Job B', '9002']]) {
    await putKey('fct_project_' + id, { id, 'project-name': name, name, 'job-number': num, status: 'In Progress', bidItems: [] });
  }
  await putKey('fct_projects_index', { ids: ['job-a', 'job-b'], _ts: 1000 });
  await putKey('fct_lists', LISTS);
  await putKey(INV_KEY, [INV('n1', 7, { project_id: 'job-a', inv_row_id: 'ik1' }), INV('n2', 8, {})]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, rate, labor_hours, equipment,
             equip_unit_cost, equip_hours, material, supplier, po_num, units_purchased, unit_cost, material_cost, quantity, created_at, updated_at)
           VALUES ('ik1', 'job-a', $1, $2, '2026-12-10', 'Test Driver One', 'Trucking', 20, 8, 'Turf Machine', 0, 0, 'SBR Rubber Infill', NULL, NULL,
                   4, 10, 0, 4, NOW() - interval '1 hour', NOW() - interval '1 hour')`, [CO, D]);
}
const invStored = async id => ((await getKey(INV_KEY)) || []).find(e => e && e.id === id) || null;
const invRow = async id => (await q(`SELECT row_id, project_id, date::text AS date, employee, job_class, rate::float8 AS rate, labor_hours::float8 AS hours,
  equipment, equip_unit_cost::float8 AS euc, equip_hours::float8 AS eh, material, supplier, po_num, units_purchased::float8 AS units,
  unit_cost::float8 AS uc, quantity::float8 AS quantity, material_cost::float8 AS mc
  FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0] || null;
const rowsOfJob = async job => (await q('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [CO, job])).map(r => r.row_id);
const touchRow = id => q('UPDATE daily_tracking SET updated_at = clock_timestamp() WHERE company_code = $1 AND row_id = $2', [CO, String(id)]);

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(method, url, body, who) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  let h = null, query = Object.fromEntries(u.searchParams);
  if (u.pathname === '/api/trucking') h = trucking;
  else if (u.pathname === '/api/daily-rows') h = dailyRows;
  else if (u.pathname.startsWith('/api/data/')) { h = dataKey; query = { ...query, key: decodeURIComponent(u.pathname.slice('/api/data/'.length)) }; }
  if (!h) return { statusCode: 200, body: { ok: true } };
  const req = { method, query, body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[who], 'x-fct-page-rev': REV, referer: 'https://app.example.test/' + FILE } };
  await h(req, res);
  return res;
}
let ridN = 0;
const rid = () => `other.${Date.now().toString(36)}.${++ridN}`;
// Another person's writes, straight to the handlers.
const other = {
  set: (id, fields, who = 'l3b') => call('POST', `/api/data/${INV_KEY}`, { rid: rid(), op: 'set', id, fields }, who),
  remove: (id, who = 'l3b') => call('POST', `/api/data/${INV_KEY}`, { rid: rid(), op: 'remove', id }, who),
  rowRemove: (id, who = 'l3b') => call('POST', `/api/daily-rows?division=${D}&action=remove`, { rid: rid(), id }, who),
};

// ── Lifting the page's code ──────────────────────────────────────────────
const blockOf = (src, begin, end) => {
  const a = src.indexOf(begin), b = src.indexOf(end);
  return a >= 0 && b > a ? src.slice(a, src.indexOf('\n', b) + 1) : null;
};
const FEED = blockOf(PAGE_SRC, '/* ══ DAILY ROWS FEED: begin', '/* ══ DAILY ROWS FEED: end');
const TR_OPS = blockOf(PAGE_SRC, '/* ══ TICKET OPS: begin', '/* ══ TICKET OPS: end');
const INV_OPS = blockOf(PAGE_SRC, '/* ══ INVENTORY OPS: begin', '/* ══ INVENTORY OPS: end');
const PAGE_FNS = ['uid', '_drShowSave', '_drSaveStart', '_drSaveOk', '_drSaveFail', '_fetchRetry', '_drSayRefused',
  '_walRead', '_walWrite', '_walAdd', '_walRemove', '_walReplay', '_drIsInjectedRow', '_drDropRowLocally', '_drOut',
  'drGetAll', '_drTrackWrite', '_drWaitForWrites', '_drMarkDeleted', '_drForgetRow', '_drPoJobOf', 'drPost', '_drPutNow',
  'drPutDebounced', 'drPutNow', 'drDelete', '_poRowDelete', '_poSplits', '_poSplitById', '_poLineJob',
  '_lineAmt', '_lineTaxPct', '_lineTax', '_lineUnitCostWithTax', '_detachLinkedRows', '_keepaliveTake', 'apiPut', '_drawKeepingScroll',
  // The Infill Inventory tab's own.
  'loadInventoryEntries', 'saveInventoryEntries', '_invListAnswer', 'nextINVNumber', 'addINV', 'deleteINV', 'copyINV', '_syncINVRowField',
  // The records message's reader (the 'inventory' kind).
  '_fctRecordsRead'];
function lift(n) {
  const body = requireFn(PAGE_SRC, n, FILE);
  const i = PAGE_SRC.indexOf(body);
  return (PAGE_SRC.slice(Math.max(0, i - 6), i) === 'async ' ? 'async ' : '') + body;
}
const DEFAULT_ROW = (() => { try { return sliceSource(PAGE_SRC, 'const defaultDailyRow = () => ({', '\n});', 'defaultDailyRow', ['quantity:']) + '\n});'; } catch { return null; } })();
// The tab's own listeners, as the page registers them on #inventory-root.
const INPUT_L = sliceSource(PAGE_SRC, "document.getElementById('inventory-root').addEventListener('input', e => {",
  "  _syncINVRowField(entry, field);\n  saveInventoryEntries();\n});", 'the Inventory input listener', ['entry[field] = el.value;'])
  + '  _syncINVRowField(entry, field);\n  saveInventoryEntries();\n});';
const CHANGE_L = sliceSource(PAGE_SRC, "document.getElementById('inventory-root').addEventListener('change', e => {",
  "\n  saveInventoryEntries();\n});", 'the Inventory change listener', ['drPost(entry.project_id, row);']) + '\n  saveInventoryEntries();\n});';
// The minute's read of the list, from the page's polls (with the stamp
// helpers before it), and the re-read a refused change asks for where the
// page has one.
const POLLS = (() => {
  const at = PAGE_SRC.indexOf('  const _plainEntry = e => {');
  const inv = fnSource(PAGE_SRC, '_pollInventory');
  if (at < 0 || !inv) throw new Error('the polls not found in ' + FILE);
  const end = PAGE_SRC.indexOf(inv) + inv.length;
  const reread = (PAGE_SRC.slice(end, end + 400).match(/\n\s*window\._invReread = [^\n]*/) || [''])[0];
  return PAGE_SRC.slice(at, end) + reread;
})();

// ── A page open as `who` ─────────────────────────────────────────────────
// The fake DOM: the Infill Inventory tab's boxes and picks (redrawn by
// renderInventoryTab: the table box's sideways scroll goes back to 0, as a
// redraw does), its money cells, the save indicator; the Trucking tab's root
// (the TICKET OPS block listens on it).
function el(tag, props = {}) {
  const e = { tagName: (tag || 'div').toUpperCase(), style: {}, value: '', className: '', textContent: '', dataset: {}, handlers: {},
    kids: [], scrollLeft: 0, removed: false, options: [],
    addEventListener(t, f) { (this.handlers[t] = this.handlers[t] || []).push(f); },
    remove() { this.removed = true; }, focus() {}, blur() {}, appendChild(c) { this.kids.push(c); this.options.push(c); return c; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; } };
  e.classList = { contains: c => e.className.split(/\s+/).includes(c), add() {}, remove() {} };
  return Object.assign(e, props);
}
const INV_SELECTS = ['project_id', 'employee', 'job_class', 'rubber_type', 'equipment', 'supplier'];
const INV_BOXES = ['date', 'rate', 'hours', 'bags_produced', 'equip_unit_cost', 'equip_hours', 'material', 'po_num', 'units_purchased', 'unit_cost'];
function page(who, { today = false } = {}) {
  const perm = PERM[who];
  const store = new Map(), inflight = new Set(), sent = [], answers = [], holds = [], losses = [];
  const notices = [], logs = [], calls = { invDrawn: 0, daily: 0, project: 0, po: 0, errors: [] };
  const winListeners = [];
  const invScroller = el('div');
  const cells = new Map();
  const cell = id => { if (!cells.has(id)) cells.set(id, el('span', { id })); return cells.get(id); };
  const root = el('div', { id: 'trucking-root' });
  const invRoot = el('div', { id: 'inventory-root' });
  const boxes = [];
  const live = () => boxes.filter(x => !x.removed);
  invRoot.querySelectorAll = sel => {
    if (/overflow-x:auto/.test(sel)) return [invScroller];
    const m = /data-inv-field="([^"]+)"/.exec(sel);
    return m ? live().filter(x => x.dataset.invField === m[1]) : [];
  };
  const rowEl = id => ({ querySelector: s => { const m = /data-inv-field="([^"]+)"/.exec(s); return m ? (live().find(x => x.dataset.invId === id && x.dataset.invField === m[1]) || null) : null; } });
  const boxFor = (id, field) => el(INV_SELECTS.includes(field) ? 'select' : 'input', { dataset: { invId: id, invField: field },
    closest: s => (s === 'tr' ? rowEl(id) : s === '#inventory-root' ? invRoot : null) });
  const box = (id, field) => live().find(x => x.dataset.invId === id && x.dataset.invField === field) || null;
  const label = el('span');
  const indicator = el('div');
  indicator.querySelector = () => label;
  const document = {
    visibilityState: 'visible', activeElement: null, body: el('body'),
    createElement: t => el(t),
    getElementById(id) {
      if (id === 'trucking-root') return root;
      if (id === 'inventory-root') return invRoot;
      if (id === 'dr-save-indicator') return indicator;
      if (/^inv-/.test(id)) return cell(id);
      return null;
    },
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
  };
  let stand = null;
  // Requests that fail before they reach the server (the network down), while set.
  let offline = null;
  const fetch = (url, opts = {}) => {
    const u = new URL(url, 'http://x');
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    const full = u.pathname + u.search;
    sent.push({ method, url: full, body, keepalive: Boolean(opts.keepalive) });
    const p = (async () => {
      if (offline && offline(full, method, body)) { await null; throw new TypeError('Failed to fetch'); }
      const early = holds.find(x => x.before && x.pred(full, method, body));
      if (early) { early.arrived(); await early.gate; }
      const made = stand && stand(full, method, body);
      const res = made || await call(method, full, body, who);
      answers.push({ method, url: full, status: res.statusCode, body: res.body, sent: body });
      const h = holds.find(x => !x.before && x.pred(full, method, body));
      if (h) { h.arrived(); await h.gate; }
      const l = losses.find(x => x.left > 0 && x.pred(full, method, body));
      if (l) { l.left--; throw new TypeError('Failed to fetch'); }
      return new Response(res.body == null ? null : JSON.stringify(res.body), { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  };
  const say = (...a) => logs.push(a.map(String).join(' '));
  const ctx = vm.createContext({
    console: { log() {}, info() {}, warn: say, error: say }, Promise, setTimeout, clearTimeout, setInterval() { return 0; }, clearInterval() {},
    JSON, Date, Math, Object, Array, String, Number, Set, Map, WeakSet, WeakMap, Boolean, Error, TypeError, Infinity, NaN, RegExp, Symbol,
    encodeURIComponent, decodeURIComponent, URLSearchParams, URL, parseFloat, parseInt, isNaN, isFinite,
    Response, fetch, document, alert() {}, confirm: () => true,
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    __notice: (key, text, opts) => notices.push({ key, text, info: Boolean(opts && opts.info) }), __calls: calls,
  });
  // `window` is the page's global (window._invReread, window.addEventListener).
  vm.runInContext(`var window = this; var self = this;
    var scrollX = 0, scrollY = 0; function scrollTo(x, y) { scrollX = x; scrollY = y; }
    function addEventListener(t, f) { __win.push({ t, f }); } function removeEventListener() {}`, Object.assign(ctx, { __win: winListeners }));
  vm.runInContext(`
    var API_BASE = '/api', DIVISION = ${JSON.stringify(D)}, fctToken = ${JSON.stringify(TOKENS[who])};
    var fctUser = ${JSON.stringify({ name: NAMES[who], username: PEOPLE[who][0] })};
    var _aggCacheRowCount = 0, _projSubAggCacheRowCount = 0, _poSaving = false, _poAfterSave = [];
    var _deletedRowIds = new Set(), _drRowWrites = {}, _drSaveTimers = {}, _drSavePending = {}, _drDeletesOwed = new Set();
    var _DR_WRITE_WAIT_MS = 2000;
    var _WAL_KEY = 'fct_dr_wal_${D}@${CO}', _WAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000, _walCache = null, _walReplaying = false;
    var _drInflight = 0, _drSaveHideTimer = null;
    var projectsList = [], archivedProjects = [], purchaseOrders = [], truckingEntries = [], inventoryEntries = [];
    var dailyViewProjId = 'job-a', activeTab = 'inventory', _projectsLoaded = true, _AUTO_REPORT = false;
    var _inventoryLoaded = false, _FCT_CACHE_SCOPE = '', _trPage = 0, _trPayrollUndrawn = false;
    var perm = ${JSON.stringify(perm)};
    var lists = ${JSON.stringify(LISTS)};
    var _drHistoryWaiting = new WeakSet();
    var _poLinkChanges = new Map(), _poDeletedLines = {};
    function _walAdoptLegacy() {} function _walAdoptPerUser() {} function _fctSetMakingRoom() { return false; }
    function _showSaveError(...a) { __calls.errors.push(a); } function saveProjectIndex() {} function _drTakeKeptCodes() {} function _drAdoptNoPrice() {}
    function renderDailyTable() { __calls.daily++; } function renderPOTab() {} function renderProjectPOs() {} function renderCostTable() {}
    function renderTruckingTab() {} function renderInventoryTab() { __invDraw(); }
    function savePurchaseOrders() { __calls.po++; } function saveProject() { __calls.project++; } function saveTruckingEntries() {}
    function _unloadedSaveRefused() {} function _bidMatListChanged() {} function _bidTakeMarks() {} function _homePickerFocused() { return false; }
    function _jobNotice(key, text, opts) { __notice(key, text, opts); } function _jobNoticeClear() {}
    function _jobNameOf(id) { return 'Test ' + id; } function logout() {} function esc(s) { return String(s); }
    function fmt(v, d) { return (Number(v) || 0).toFixed(d === undefined ? 2 : d); }
    function _poNoteLinkChange(id, v) { _poLinkChanges.set(String(id), v); }
    function _poLineFromDaily(l) { return Boolean(l && l.source === 'daily'); }
    function _poProjectIds(po) { return po && po.project_id ? [po.project_id] : []; }
    function _drJobs() { return projectsList.concat(archivedProjects); }
    function getProj(id) { return projectsList.find(p => String(p.id) === String(id)) || null; }
    function getArchivedProj() { return null; }
    function _localDateStr() { return '2026-12-10'; }
    function _poNum(v) { return parseFloat(String(v == null ? '' : v).replace(/[$,\\s]/g, '')); }
    function _poNum0(v) { const f = _poNum(v); return isNaN(f) ? 0 : f; }
    function _ensurePOLineRow() {}
    function _isEditing() { const e = document.activeElement; return Boolean(e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT')); }
    async function apiGetChecked(key) {
      const r = await fetch(API_BASE + '/data/' + key, { headers: { Authorization: 'Bearer ' + fctToken } });
      if (!r.ok) return { ok: false, value: null, status: r.status };
      const j = await r.json();
      return { ok: true, value: j ? j.value : null, status: r.status };
    }
    function _drAdoptPO(r) {
      if (!r || !r.ok || typeof r.clone !== 'function') return;
      r.clone().json().then(j => { if (j && j.po) __calls.poAnswers = (__calls.poAnswers || 0) + 1; }).catch(() => {});
    }
  `, Object.assign(ctx, {
    __invDraw: () => {
      calls.invDrawn++;
      invScroller.scrollLeft = 0;
      boxes.forEach(x => { x.removed = true; });
      boxes.length = 0;
      (vm.runInContext('inventoryEntries', ctx) || []).forEach(e => {
        INV_BOXES.concat(INV_SELECTS).forEach(f => {
          const x = boxFor(String(e.id), f);
          x.value = e[f] == null ? '' : String(e[f]);
          if (INV_SELECTS.includes(f)) x.options = ['', x.value, 'job-a', 'job-b', 'Test Driver One', 'Trucking', 'Laborer', 'SBR', 'EPDM',
            'Turf Machine', 'Tri-Axle 12', 'Test Supplier'].map(value => ({ value }));
          boxes.push(x);
        });
      });
    },
  }));
  if (DEFAULT_ROW) vm.runInContext(DEFAULT_ROW, ctx);
  else vm.runInContext(`function defaultDailyRow() { return { date: '', field_type: '', employee: '', cost_code: '', sub_code: '', labor_hours: '', quantity: '' }; }`, ctx);
  if (FEED) vm.runInContext(FEED, ctx, { filename: FILE + ':feed' });
  for (const n of PAGE_FNS) {
    let code;
    try { code = lift(n); } catch (e) { continue; }
    vm.runInContext(code, ctx, { filename: FILE + ':' + n });
  }
  if (TR_OPS) vm.runInContext(TR_OPS, ctx, { filename: FILE + ':ticket-ops' });
  if (INV_OPS && !today) vm.runInContext(INV_OPS, ctx, { filename: FILE + ':inventory-ops' });
  vm.runInContext(INPUT_L, ctx, { filename: FILE + ':inv-input' });
  vm.runInContext(CHANGE_L, ctx, { filename: FILE + ':inv-change' });
  vm.runInContext(`var __pollInventory;
    (function () {\n${POLLS}\n  __pollInventory = _pollInventory;\n})();
    var _pollInventory = __pollInventory;`, ctx, { filename: FILE + ':polls' });
  const run = code => vm.runInContext(code, ctx);
  const fire = (t, target) => (invRoot.handlers[t] || []).forEach(f => f({ type: t, target }));
  const owed = () => run(`typeof _invOpsOwed === 'function' ? _invOpsOwed() : 0`);
  const takeBox = (id, field) => { let x = box(id, field); if (!x) { x = boxFor(id, field); boxes.push(x); } return x; };
  const api = {
    who, perm, ctx, run, sent, answers, notices, calls, logs, store, document, invScroller, cell, box, owed,
    hasOps: Boolean(INV_OPS) && !today,
    stand: f => { stand = f; },
    // A request held: before the server sees it (before: true), or its answer after the server made it.
    hold(pred, { before = false } = {}) {
      let release, arrived; const gate = new Promise(r => { release = r; }); const came = new Promise(r => { arrived = r; });
      const h = { pred, gate, before, arrived }; holds.push(h);
      const go = () => { const i = holds.indexOf(h); if (i >= 0) holds.splice(i, 1); release(); };
      go.came = came;
      return go;
    },
    lose(pred, n = 1) { losses.push({ pred, left: n }); },
    offline: f => { offline = f; },
    // The page's own window listeners (online, pagehide).
    fireWin: t => winListeners.filter(x => x.t === t).forEach(x => x.f({ type: t, preventDefault() {}, returnValue: undefined })),
    // An edit of a cost row in this page's Daily Tracking (the row's own debounced save).
    dtEdit(rowId, k, v) {
      return run(`(() => { const p = projectsList.find(p => (p.dailyRows || []).some(x => String(x.id) === ${JSON.stringify(String(rowId))}));
        const r = p.dailyRows.find(x => String(x.id) === ${JSON.stringify(String(rowId))}); r[${JSON.stringify(k)}] = ${JSON.stringify(String(v))}; drPutDebounced(r.id, r); })()`);
    },
    entries: () => run('JSON.parse(JSON.stringify(inventoryEntries))'),
    entry: id => run(`JSON.parse(JSON.stringify(inventoryEntries.find(e => e && e.id === ${JSON.stringify(id)}) || null))`),
    rows: (job = 'job-a') => run(`(getProj(${JSON.stringify(job)}) || { dailyRows: [] }).dailyRows.map(r => String(r.id)).sort().join(' ')`),
    row: (rowId, job = 'job-a') => run(`JSON.parse(JSON.stringify((getProj(${JSON.stringify(job)}) || { dailyRows: [] }).dailyRows.find(r => String(r.id) === ${JSON.stringify(String(rowId))}) || null))`),
    async load() {
      run(`projectsList = ${JSON.stringify(['job-a', 'job-b'].map(id => ({ id, 'project-name': 'Test ' + id, name: 'Test ' + id, bidItems: [], dailyRows: [] })))};`);
      if (FEED) {
        await run(`(async () => { const s = _drNextSeq(); const d = await drGetAll({ since: '2026-01-01', asOf: true });
          if (_drFeedCursor === null && typeof d.asOf === 'string') _drFeedCursor = d.asOf;
          _drApplyFeed(d.rows, [], s, { load: true, now: true, whole: _drJobs().map(p => p.id) }); })()`);
      }
      // The page's own load of the list (nothing below level 3).
      await run('loadInventoryEntries()');
      run('renderInventoryTab()');
      sent.length = 0; answers.length = 0;
    },
    // A person types in an entry's box: an input event per keystroke, the cursor staying there.
    async type(id, field, value, { each = 0 } = {}) {
      const x = takeBox(id, field);
      document.activeElement = x;
      const steps = each ? [...String(value)].map((_, i) => String(value).slice(0, i + 1)) : [String(value)];
      for (const v of steps) {
        x.value = v;
        fire('input', x);
        if (each) await wait(each);
      }
    },
    // The cursor leaves the tab's boxes.
    leave() { document.activeElement = null; fire('focusout', invRoot); },
    // The box left as a browser does: its change event (the value changed since it took the cursor), then focusout.
    blur(id, field) {
      const x = box(id, field);
      if (x) fire('change', x);
      document.activeElement = null; fire('focusout', invRoot);
    },
    // A pick: input then change, as a select fires them.
    pick(id, field, value) {
      const x = takeBox(id, field);
      x.value = String(value);
      fire('input', x);
      fire('change', x);
    },
    poll: (force) => run(`_pollInventory(${force ? 'true' : ''})`),
    records: kind => run(`typeof _fctRecordsRead === 'function' ? _fctRecordsRead(${JSON.stringify(kind)}) : undefined`),
    feed: () => run(`typeof _pollDailyRows === 'function' ? _pollDailyRows() : Promise.resolve()`),
    // The page left: true when it asked first.
    leavePrompt() {
      let asked = false;
      const ev = { type: 'beforeunload', preventDefault() { asked = true; }, returnValue: undefined };
      winListeners.filter(x => x.t === 'beforeunload').forEach(x => x.f(ev));
      return asked || (ev.returnValue !== undefined && ev.returnValue !== null);
    },
    ops: (from = 0) => sent.slice(from).filter(s => s.method === 'POST' && s.url === `/api/data/${INV_KEY}`),
    listPuts: (from = 0) => sent.slice(from).filter(s => s.method === 'PUT' && s.url.startsWith(`/api/data/${INV_KEY}`)),
    rowWrites: (from = 0) => sent.slice(from).filter(s => s.method !== 'GET' && /^\/api\/daily-rows/.test(s.url)),
    writes: (from = 0) => sent.slice(from).filter(s => s.method !== 'GET'),
    invReads: (from = 0) => sent.slice(from).filter(s => s.method === 'GET' && s.url.startsWith(`/api/data/${INV_KEY}`)),
    noticeText: () => notices.map(n => n.text).join(' | '),
    missing: () => missingGlobals(logs),
    async settle(ms = 15000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        await wait(10);
        if (!inflight.size && !owed() && !Object.keys(run('_drRowWrites')).length && !Object.keys(run('_drSavePending || {}')).length) {
          await wait(30);
          if (!inflight.size && !owed()) return true;
        }
      }
      return false;
    },
  };
  return api;
}

let section_n = 0;
const ONLY = process.env.INV_OPS_ONLY ? process.env.INV_OPS_ONLY.split(',').map(x => x.trim()) : null;
async function section(title, fn) {
  if (ONLY && !ONLY.some(n => title.startsWith(`[${n}]`))) return;
  console.log('\n' + title);
  const p0 = passed, f0 = failed;
  section_n++;
  try { await seed(); await fn(); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err)); }
  console.log(`  (${passed - p0} passed, ${failed - f0} failed)`);
}
const fieldsOf = s => JSON.stringify(s && s.body && s.body.fields);
const open = async (who, opts) => { const A = page(who, opts); await A.load(); return A; };
// A held request's arrival, as a check: false after 6 s (a page that never sends it).
async function came(go, what) {
  const yes = await Promise.race([go.came.then(() => true), wait(6000).then(() => false)]);
  ok(what, yes);
  return yes;
}
const opWrite = (url, method) => method === 'POST' && url === `/api/data/${INV_KEY}`;
const rowPut = rowId => (url, method) => method === 'PUT' && /^\/api\/daily-rows/.test(url) && url.includes('id=' + rowId);
const shapes = list => list.map(s => s.method + ' ' + s.url);

// A run that stops short (a wait nothing ends) is a failure, not a quiet exit.
let finished = false;
process.on('beforeExit', () => {
  if (finished) return;
  console.log('  ✗ the run stopped before its end (a wait that nothing ended)');
  console.log(`\n${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});

(async () => {
  await setUp();
  console.log(`(page: ${FILE}, build ${REV}${INV_OPS ? '' : ' — no INVENTORY OPS block'})`);

  for (const who of ['l3', 'admin']) {
    await section(`[1] ${who}: typing "12" in an entry's bags: one set after the pause, no daily-row write, no whole list`, async () => {
      const A = await open(who);
      await A.type('n1', 'bags_produced', '12', { each: 120 });
      await wait(200);
      ok('nothing is sent while typing (no PUT of the list, no row write, no op)', A.writes().length === 0, shapes(A.writes()));
      await wait(900);
      await A.settle();
      const ps = A.ops();
      ok('one op after the pause: a set of the bags and the poundage worked out from them, with a request id', ps.length === 1 && ps[0].body.op === 'set'
        && ps[0].body.id === 'n1' && fieldsOf(ps[0]) === '{"bags_produced":"12","total_poundage":"24000"}' && /^tab\./.test(ps[0].body.rid || ''), ps.map(s => s.body));
      ok('  and nothing else: no daily-row write, no whole list (counted at the stub)', A.rowWrites().length === 0 && A.listPuts().length === 0
        && A.writes().length === 1, shapes(A.writes()));
      const e = await invStored('n1'), r = await invRow('ik1');
      ok('  stored: bags 12, poundage 24000; its cost row: units and quantity 12, material cost 12 × 10', e && e.bags_produced === '12'
        && e.total_poundage === '24000' && r && r.units === 12 && r.quantity === 12 && r.mc === 120, [e, r]);
      ok('  this page\'s Daily Tracking row shows 12 (the answer\'s row)', Number((A.row('ik1') || {}).quantity) === 12, A.row('ik1'));
      ok('  the box still holds what was typed', A.box('n1', 'bags_produced') && A.box('n1', 'bags_produced').value === '12');
      ok('  no page code missing from the sandbox', !A.missing().length, A.missing());
    });
  }

  await section('[2] admin: each cell: one set of that field (with what a pick fills in, which the cost row takes too); the cost row as the page maps it', async () => {
    // INV-0007 with no employee and another job class, so that the employee's
    // pick and what it fills in are changes.
    await q(`UPDATE app_data SET value = jsonb_set(jsonb_set(value, '{0,employee}', '""'), '{0,job_class}', '"Laborer"') WHERE key = $1`, [CO + ':' + INV_KEY]);
    const A = await open('admin');
    // [field, value, box or pick, the set's fields, the entry's stored values, the cost row's]
    // A pick's fill-ins (an employee's job class and rate, a machine's unit
    // cost) go on the entry and, since PR 670 Q3, on its cost row as well: the
    // set still names the name picked alone (rowFields, G7 fix), and the server
    // writes what the pick filled in with it. The rate is the list's for the
    // job (job-a is not prevailing wage: the standard 30).
    const CELLS = [
      ['date', '2026-12-12', 'box', { date: '2026-12-12' }, { date: '2026-12-12' }, { date: '2026-12-12' }],
      ['rate', '25', 'box', { rate: '25' }, { rate: '25' }, { rate: 25 }],
      ['hours', '6', 'box', { hours: '6' }, { hours: '6' }, { hours: 6 }],
      ['bags_produced', '5', 'box', { bags_produced: '5', total_poundage: '10000' }, { bags_produced: '5', total_poundage: '10000' }, { units: 5, quantity: 5, mc: 50 }],
      ['equip_unit_cost', '15', 'box', { equip_unit_cost: '15' }, { equip_unit_cost: '15' }, { euc: 15 }],
      ['equip_hours', '3', 'box', { equip_hours: '3' }, { equip_hours: '3' }, { eh: 3 }],
      ['material', 'Test Bags', 'box', { material: 'Test Bags' }, { material: 'Test Bags' }, { material: 'Test Bags' }],
      ['po_num', 'PO-0042', 'box', { po_num: 'PO-0042' }, { po_num: 'PO-0042' }, { po_num: 'PO-0042' }],
      ['units_purchased', '7', 'box', { units_purchased: '7' }, { units_purchased: '7' }, { units: 7, mc: 70 }],
      ['unit_cost', '12', 'box', { unit_cost: '12' }, { unit_cost: '12' }, { uc: 12, mc: 84 }],
      ['employee', 'Test Driver One', 'pick', { employee: 'Test Driver One', job_class: 'Trucking', rate: '30' },
        { employee: 'Test Driver One', job_class: 'Trucking', rate: '30' }, { employee: 'Test Driver One', job_class: 'Trucking', rate: 30 }],
      ['job_class', 'Laborer', 'pick', { job_class: 'Laborer' }, { job_class: 'Laborer' }, { job_class: 'Laborer' }],
      ['rubber_type', 'EPDM', 'pick', { rubber_type: 'EPDM' }, { rubber_type: 'EPDM' }, { material: 'EPDM Rubber Infill' }],
      ['equipment', 'Tri-Axle 12', 'pick', { equipment: 'Tri-Axle 12', equip_unit_cost: '95' }, { equipment: 'Tri-Axle 12', equip_unit_cost: '95' },
        { equipment: 'Tri-Axle 12', euc: 95 }],
      ['supplier', 'Test Supplier', 'pick', { supplier: 'Test Supplier' }, { supplier: 'Test Supplier' }, { supplier: 'Test Supplier' }],
    ];
    for (const [field, value, how, set, entryWant, rowWant] of CELLS) {
      const P = A;
      const from = P.sent.length;
      if (how === 'box') { await P.type('n1', field, value); P.leave(); }
      else P.pick('n1', field, value);
      await wait(50); await P.settle();
      const ps = P.ops(from);
      ok(`${field}: one set of ${JSON.stringify(set)}; no row write, no whole list`, ps.length === 1 && fieldsOf(ps[0]) === JSON.stringify(set)
        && !P.rowWrites(from).length && !P.listPuts(from).length, shapes(P.writes(from)).concat(ps.map(s => fieldsOf(s))));
      const rowFields = Object.keys(set).length > 1 && field !== 'bags_produced' ? [field] : undefined;
      ok(`  its rowFields: ${rowFields ? JSON.stringify(rowFields) + ' (the name picked alone)' : 'none (every field it carries)'}`,
        Boolean(ps[0]) && JSON.stringify(ps[0].body.rowFields) === JSON.stringify(rowFields), ps[0] && ps[0].body);
      const e = await invStored('n1'), r = await invRow('ik1');
      ok(`  stored on the entry, and on its cost row as _syncINVRowField maps it: ${JSON.stringify(rowWant)}`,
        e && Object.keys(entryWant).every(k => e[k] === entryWant[k]) && r && Object.keys(rowWant).every(k => r[k] === rowWant[k]),
        [entryWant, e && Object.fromEntries(Object.keys(entryWant).map(k => [k, e[k]])), r && Object.fromEntries(Object.keys(rowWant).map(k => [k, r[k]]))]);
    }
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  for (const [a, b] of [['l3', 'admin'], ['admin', 'l3']]) {
    await section(`[3] two windows (${a} and ${b}) change two entries at once: both stored; one entry, two fields: both kept; the same field: the later save wins`, async () => {
      const A = await open(a), B = await open(b);
      await A.type('n1', 'hours', '6');
      await B.type('n2', 'material', 'Bags from B');
      A.leave(); B.leave();
      await A.settle(); await B.settle();
      let n1 = await invStored('n1'), n2 = await invStored('n2');
      ok('window A\'s change of INV-0007 and window B\'s of INV-0008 are both stored', n1.hours === '6' && n2.material === 'Bags from B', [n1, n2]);
      ok('  INV-0007\'s cost row took the hours', (await invRow('ik1')).hours === 6, await invRow('ik1'));
      await A.type('n2', 'rate', '33');
      await B.type('n2', 'hours', '3');
      A.leave(); B.leave();
      await A.settle(); await B.settle();
      n2 = await invStored('n2');
      ok('one entry, two fields from two windows: both kept (and B\'s material)', n2.rate === '33' && n2.hours === '3' && n2.material === 'Bags from B', n2);
      await A.type('n1', 'equip_hours', '4'); A.leave(); await A.settle();
      await B.type('n1', 'equip_hours', '5'); B.leave(); await B.settle();
      n1 = await invStored('n1');
      ok('the same field from two windows: the later save wins', n1.equip_hours === '5' && n1.hours === '6', n1);
      await A.poll(); await A.settle();
      await B.poll(); await B.settle();
      ok('  each window shows the other\'s changes at its next read', (A.entry('n2') || {}).hours === '3' && (A.entry('n1') || {}).equip_hours === '5'
        && (B.entry('n1') || {}).hours === '6' && (B.entry('n2') || {}).rate === '33', [A.entry('n1'), A.entry('n2'), B.entry('n1'), B.entry('n2')]);
    });
  }

  await section('[4] a job change: the job alone; the server\'s new row on Job B, the old one off Job A, through the feed block', async () => {
    const A = await open('l3');
    ok('(the page holds INV-0007\'s row on Job A)', Boolean(A.row('ik1')), A.rows());
    // A feed read sent before the change and answered after it, still holding ik1 on Job A.
    await touchRow('ik1');
    const late = A.hold(url => /changedSince=/.test(url));
    const feeding = A.feed();
    await came(late, '(the feed read sent, its answer held)');
    A.pick('n1', 'project_id', 'job-b');
    await wait(50); await A.settle();
    const ps = A.ops();
    ok('one op: a set of the job alone', ps.length === 1 && fieldsOf(ps[0]) === '{"project_id":"job-b"}', ps.map(s => s.body));
    ok('  no daily-row write from the page (no DELETE of the old row, no POST of a new one), no whole list', A.rowWrites().length === 0
      && A.listPuts().length === 0, shapes(A.writes()));
    const e = await invStored('n1');
    ok('stored: Job B, a new row id made by the server; the old row gone', e && e.project_id === 'job-b' && /^inv-/.test(String(e.inv_row_id || ''))
      && !(await invRow('ik1')), [e, await invRow('ik1')]);
    const nr = e && await invRow(e.inv_row_id);
    ok('  the new row on Job B as today\'s job change posts it (units and quantity = bags, material cost = units purchased × unit cost)',
      nr && nr.project_id === 'job-b' && nr.units === 4 && nr.quantity === 4 && nr.mc === 0 && nr.hours === 8 && nr.rate === 20
      && nr.employee === 'Test Driver One' && nr.material === 'SBR Rubber Infill', nr);
    const mine = A.entry('n1');
    ok('the page\'s entry: Job B and the server\'s row id', mine && mine.project_id === 'job-b' && String(mine.inv_row_id) === String(e.inv_row_id), mine);
    ok('  Daily Tracking, without a reload: the old row off Job A, the new row on Job B', !A.row('ik1') && Boolean(A.row(e.inv_row_id, 'job-b')),
      [A.rows('job-a'), A.rows('job-b')]);
    late();
    await feeding; await A.settle();
    ok('the feed\'s answer read before the change does not undo it (ik1 not back on Job A, the new row kept on Job B)',
      !A.row('ik1') && Boolean(A.row(e.inv_row_id, 'job-b')), [A.rows('job-a'), A.rows('job-b')]);
    await A.feed(); await A.settle();
    ok('  nor does the next one', !A.row('ik1') && Boolean(A.row(e.inv_row_id, 'job-b')), [A.rows('job-a'), A.rows('job-b')]);
    A.dtEdit(e.inv_row_id, 'employee', 'Test Driver Typed');
    await wait(1000); await A.settle();
    ok('a Daily Tracking edit of the new row: saved, no 409', (await invRow(e.inv_row_id)).employee === 'Test Driver Typed'
      && !A.answers.some(x => /daily-rows/.test(x.url) && x.status === 409), A.answers.filter(x => /daily-rows/.test(x.url)).map(x => [x.status, x.body]));
    await A.type('n1', 'hours', '5'); A.leave(); await A.settle();
    const r2 = await invRow(e.inv_row_id);
    ok('  the entry\'s next change writes the new row (hours 5), the row\'s own edit kept', r2 && r2.hours === 5 && r2.employee === 'Test Driver Typed', r2);
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[5] admin: + New Entry, the copy and the ✕: one add, ONE add, one remove; the cost row on and off Daily Tracking', async () => {
    const A = await open('admin');
    A.run('addINV()');
    const id = A.run('inventoryEntries[inventoryEntries.length - 1].id');
    await A.settle();
    let ps = A.ops();
    ok('+ New Entry: one add of the new entry, no whole list, no row write', ps.length === 1 && ps[0].body.op === 'add' && ps[0].body.id === id
      && ps[0].body.entry && ps[0].body.entry.equipment === 'Turf Machine' && !A.listPuts().length && !A.rowWrites().length, shapes(A.writes()));
    const added = await invStored(id);
    ok('  stored, numbered by the server (INV-0009), which the page shows', added && added.inv_number === 'INV-0009' && (A.entry(id) || {}).inv_number === 'INV-0009',
      [added, A.entry(id)]);
    let from = A.sent.length;
    A.pick(id, 'project_id', 'job-a');
    await A.settle();
    const withRow = await invStored(id);
    ok('  given Job A: one set; its row made by the server, on this page\'s Job A', A.ops(from).length === 1 && withRow && /^inv-/.test(String(withRow.inv_row_id || ''))
      && Boolean(await invRow(withRow.inv_row_id)) && Boolean(A.row(withRow.inv_row_id)), [withRow, A.rows()]);
    from = A.sent.length;
    A.run("copyINV('n1')");
    await A.settle();
    ps = A.ops(from);
    const body = ps[0] && ps[0].body;
    ok('the copy: ONE add, of the source\'s fields, no job, no number, link or stamps', ps.length === 1 && body.op === 'add' && body.entry.bags_produced === '4'
      && body.entry.employee === 'Test Driver One' && body.entry.project_id === ''
      && !Object.keys(body.entry).some(k => k.charAt(0) === '_' || k === 'inv_row_id' || k === 'inv_number'), ps.map(s => s.body));
    ok('  no whole list, no row write', !A.listPuts(from).length && !A.rowWrites(from).length, shapes(A.writes(from)));
    const copy = body && A.entry(body.id);
    const storedCopy = body && await invStored(body.id);
    ok('  stored with the next number (INV-0010); the page\'s copy carries the stamps of its own add, none of its source\'s', storedCopy
      && storedCopy.inv_number === 'INV-0010' && copy && copy.inv_number === 'INV-0010'
      && Object.keys(copy).filter(k => k.charAt(0) === '_').every(k => copy[k] === storedCopy[k])
      && (copy._l == null || copy._l !== A.entry('n1')._l), [copy, storedCopy]);
    from = A.sent.length;
    A.run(`deleteINV(${JSON.stringify(id)})`);
    ok('the ✕: off the list at once', !A.entry(id));
    await A.settle();
    ps = A.ops(from);
    ok('  one remove', ps.length === 1 && ps[0].body.op === 'remove' && ps[0].body.id === id, ps.map(s => s.body));
    ok('  no row write and no whole list from the page', !A.rowWrites(from).length && !A.listPuts(from).length, shapes(A.writes(from)));
    ok('  gone on the server with its row; its row off this page\'s Daily Tracking and marked deleted', !(await invStored(id)) && !(await invRow(withRow.inv_row_id))
      && !A.row(withRow.inv_row_id) && A.run(`_deletedRowIds.has(${JSON.stringify(String(withRow.inv_row_id))})`), A.rows());
    await A.feed(); await A.poll(); await A.settle();
    ok('  the next reads bring neither back; the copy and INV-0007, INV-0008 kept', !A.entry(id) && !A.row(withRow.inv_row_id)
      && A.entries().map(e => e.inv_number).sort().join(' ') === 'INV-0007 INV-0008 INV-0010', A.entries().map(e => e.inv_number));
  });

  await section('[6] a read while an op is out keeps the page\'s copy (the minute\'s, a records message\'s); the leave prompt', async () => {
    const A = await open('l3');
    await A.type('n1', 'hours', '5');
    ok('the leave prompt asks while a change is waiting its pause', A.leavePrompt() === true);
    A.leave(); await A.settle();
    ok('  (it went, and was stored)', (await invStored('n1')).hours === '5', await invStored('n1'));
    const go = A.hold((u, m) => m !== 'GET' && u.startsWith(`/api/data/${INV_KEY}`), { before: true });
    await A.type('n1', 'hours', '6'); A.leave();
    await came(go, '(the change sent, held before the server)');
    await other.set('n1', { material: 'Other side' });
    await A.poll();
    ok('the minute\'s read while the change is out keeps the page\'s hours (6) and takes the other change', (A.entry('n1') || {}).hours === '6'
      && A.entry('n1').material === 'Other side', A.entry('n1'));
    ok('  the box still shows 6', (A.box('n1', 'hours') || {}).value === '6', A.box('n1', 'hours') && A.box('n1', 'hours').value);
    await other.set('n2', { material: 'Said by a message' });
    const r0 = A.sent.length;
    A.records('inventory');
    await wait(200);
    ok('a records message of the inventory kind reads the list now', A.invReads(r0).length === 1, shapes(A.sent.slice(r0)));
    ok('  and keeps the page\'s hours (6), taking the other change of INV-0008', (A.entry('n1') || {}).hours === '6'
      && (A.entry('n2') || {}).material === 'Said by a message', [A.entry('n1'), A.entry('n2')]);
    ok('the leave prompt asks while the change is out', A.leavePrompt() === true);
    go();
    await A.settle();
    const e = await invStored('n1');
    ok('once answered: stored, beside the other person\'s change (both kept)', e.hours === '6' && e.material === 'Other side', e);
    ok('  and the page does not ask before it is left', A.leavePrompt() === false);
    await A.poll(); await A.settle();
    ok('  the next read shows both', (A.entry('n1') || {}).hours === '6' && A.entry('n1').material === 'Other side', A.entry('n1'));
  });

  await section('[7] the page left with a field typed behind an op that is out (or one lost and waiting): sent, as keepalive', async () => {
    let A = await open('l3');
    let go = A.hold(opWrite, { before: true });
    await A.type('n1', 'hours', '3'); A.leave();
    await came(go, '(the hours sent as an op, held before the server)');
    await A.type('n1', 'material', 'Left typed');
    ok('the leave prompt asks', A.leavePrompt());
    A.fireWin('pagehide');
    await wait(50);
    const carried = A.sent.filter(s => s.method === 'POST' && s.body && s.body.fields && s.body.fields.material === 'Left typed');
    ok('the material typed goes before the page is gone, as keepalive', carried.length === 1 && carried[0].keepalive, A.ops().map(s => [s.body.fields, s.keepalive]));
    go(); await A.settle();
    let e = await invStored('n1');
    ok('  stored: hours 3 and the material', e.hours === '3' && e.material === 'Left typed', e);
    await seed();
    A = await open('l3');
    A.offline(opWrite);
    await A.type('n1', 'hours', '4'); A.leave();
    await wait(300);
    await A.type('n1', 'material', 'Left again');
    A.offline(null);
    const from = A.sent.length;
    A.fireWin('pagehide');
    const left = A.sent.slice(from).filter(s => s.method === 'POST' && s.keepalive);
    ok('an op lost and waiting, a field behind it: both go, as keepalive, as the page is left',
      left.some(s => s.body.fields && s.body.fields.material === 'Left again') && left.some(s => s.body.fields && s.body.fields.hours === '4'),
      A.ops(from).map(s => [s.body.fields, s.keepalive]));
    await wait(300); await A.settle();
    e = await invStored('n1');
    ok('  stored: hours 4 and the material', e.hours === '4' && e.material === 'Left again', e);
  });

  await section('[8] an entry deleted on another screen, changed here: the endpoint\'s Gone said in a plain line; the entry leaves the list', async () => {
    const A = await open('l3');
    const rm = await other.remove('n2');
    ok('(INV-0008 deleted on another screen)', rm.statusCode === 200, [rm.statusCode, rm.body]);
    await A.type('n2', 'hours', '2'); A.leave();
    await A.settle(); await wait(50);
    ok('the line: "' + GONE_SET('INV-0008') + '"', A.notices.some(n => n.text === GONE_SET('INV-0008')), A.notices);
    ok('  INV-0008 off the page\'s list and its kept copy; still deleted', !A.entry('n2') && !(await invStored('n2'))
      && !JSON.parse(A.store.get('fct_inventory') || '[]').some(e => e.id === 'n2'), [A.entries().map(e => e.id), await invStored('n2')]);
    ok('  INV-0007 kept', Boolean(A.entry('n1')) && Boolean(await invStored('n1')));
  });

  await section('[9] (guard, P-BR-P-7) a whole save carrying an entry deleted on another screen: the plain line, as before', async () => {
    const A = await open('l3');
    const rm = await other.remove('n1');
    ok('(INV-0007 deleted on another screen)', rm.statusCode === 200, [rm.statusCode, rm.body]);
    A.run(`inventoryEntries.find(e => e.id === 'n1').bags_produced = '9'; saveInventoryEntries();`);
    await A.settle(); await wait(50);
    const ip = A.answers.find(x => x.method === 'PUT' && x.url === `/api/data/${INV_KEY}`);
    ok('(the whole save answered 200 with deleted: ["n1"])', ip && ip.status === 200 && JSON.stringify(ip.body.deleted) === '["n1"]', ip && [ip.status, ip.body]);
    ok('the page says so: "' + GONE_LIST('INV-0007') + '"', A.notices.some(n => n.text === GONE_LIST('INV-0007')), A.notices);
    ok('  INV-0007 is off the page\'s list, INV-0008 kept', A.run(`inventoryEntries.map(e => e.id).join(' ')`) === 'n2', A.run('inventoryEntries.map(e => e.id)'));
  });

  await section('[10] a change refused (the login lowered to level 2 since the page loaded): the server\'s words; back to what was saved', async () => {
    let A = await open('l3');
    await setLevel('l3', 'level2');
    try {
      await A.type('n1', 'hours', '13'); A.leave();
      await A.settle(); await wait(200);
      ok('(refused: 403; stored hours 8)', (await invStored('n1')).hours === '8' && A.answers.some(x => x.method === 'POST' && x.status === 403),
        A.answers.map(x => [x.method, x.url, x.status]));
      ok('the entry and its box show what was saved (8), not the refused 13', (A.entry('n1') || {}).hours === '8' && (A.box('n1', 'hours') || {}).value === '8',
        [A.entry('n1') && A.entry('n1').hours, A.box('n1', 'hours') && A.box('n1', 'hours').value]);
      ok('  its row on this page too (8)', Number((A.row('ik1') || {}).labor_hours) === 8, A.row('ik1'));
      const said = A.noticeText();
      ok(`  the line says so, in the server's words: "Your change to inventory entry INV-0007 was not saved: ${LEVEL_WORDS} It is back to what was last saved."`,
        said.includes(`Your change to inventory entry INV-0007 was not saved: ${LEVEL_WORDS} It is back to what was last saved.`), said);
      await A.poll(); await A.settle();
      ok('  and the next minute leaves it at 8', (A.entry('n1') || {}).hours === '8', A.entry('n1'));
      A.notices.length = 0;
      A.run(`deleteINV('n2')`);
      await A.settle(); await wait(100);
      ok('a refused ✕: the entry back in the list, said so', Boolean(A.entry('n2')) && Boolean(await invStored('n2'))
        && A.noticeText().includes(`Inventory entry INV-0008 was not deleted: ${LEVEL_WORDS} It is back in the list.`), [A.noticeText(), A.entries().map(e => e.id)]);
      A.notices.length = 0;
      A.run('addINV()');
      await A.settle(); await wait(100);
      ok('a refused + New Entry: not on the list, said so', A.entries().length === 2 && ((await getKey(INV_KEY)) || []).length === 2
        && A.noticeText().includes(`The new inventory entry INV-0009 was not added: ${LEVEL_WORDS}`), [A.noticeText(), A.entries().map(e => e.inv_number)]);
    } finally {
      await setLevel('l3', 'level3');
    }
    // An admin's job change refused: the job archived on another screen.
    await seed();
    A = await open('admin');
    const pj = await getKey('fct_project_job-b');
    await putKey('fct_project_job-b', Object.assign({}, pj, { archived: true }));
    A.pick('n1', 'project_id', 'job-b');
    await A.settle(); await wait(200);
    const e = await invStored('n1');
    ok('admin: a job change refused: stored on Job A with its row', e.project_id === 'job-a' && e.inv_row_id === 'ik1' && Boolean(await invRow('ik1')), e);
    ok('  the page\'s entry back on Job A with its row link, its pick back on Job A', (A.entry('n1') || {}).project_id === 'job-a'
      && A.entry('n1').inv_row_id === 'ik1' && (A.box('n1', 'project_id') || {}).value === 'job-a' && Boolean(A.row('ik1')),
      [A.entry('n1'), A.box('n1', 'project_id') && A.box('n1', 'project_id').value]);
    ok('  a line that says it was not saved', /Your change to inventory entry INV-0007 was not saved: .+ It is back to what was last saved\./.test(A.noticeText()), A.noticeText());
  });

  await section('[11] an owed Daily Tracking save of the entry\'s cost row does not write over the op\'s change', async () => {
    // The op's answer lost after the server made it; the row edited in Daily Tracking before the op is sent again.
    let A = await open('l3');
    A.lose(opWrite, 1);
    await A.type('n1', 'hours', '10'); A.leave();
    await wait(150);
    A.dtEdit('ik1', 'employee', 'Test Driver Typed');
    await wait(4000); await A.settle();
    let r = await invRow('ik1');
    ok('answer lost, the row edited meanwhile: the entry\'s hours (10) on its row, the row\'s edit kept', (await invStored('n1')).hours === '10'
      && r && r.hours === 10 && r.employee === 'Test Driver Typed', r);
    await A.feed(); await A.settle();
    ok('  this page\'s row after the next feed read: 10, as stored', Number((A.row('ik1') || {}).labor_hours) === 10, A.row('ik1'));
    // The op's answer slow; the row edited meanwhile.
    await seed();
    A = await open('l3');
    let go = A.hold(opWrite);
    await A.type('n1', 'hours', '10'); A.leave();
    await came(go, '(the hours sent as an op, its answer held)');
    A.dtEdit('ik1', 'employee', 'Test Driver Typed');
    await wait(1500);
    go(); await A.settle(); await wait(200); await A.settle();
    r = await invRow('ik1');
    ok('answer slow, the row edited meanwhile: the row carries the entry\'s hours (10) and the row\'s edit', r && r.hours === 10 && r.employee === 'Test Driver Typed', r);
    // Offline: the entry's hours and then the row's edit; back online in either order.
    for (const opFirst of [true, false]) {
      await seed();
      A = await open('l3');
      A.offline(() => true);
      await A.type('n1', 'hours', '10'); A.leave();
      await wait(100);
      A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      await wait(2500);
      A.offline(null);
      if (opFirst) { A.fireWin('online'); await wait(300); await A.run('_walReplay()'); }
      else { await A.run('_walReplay()'); A.fireWin('online'); }
      await wait(500); await A.settle(); await wait(200); await A.settle();
      r = await invRow('ik1');
      ok(`offline, then back with ${opFirst ? 'the op first, then the kept row save' : 'the kept row save first, then the op'}: entry and row at 10 hours, the row's edit kept`,
        (await invStored('n1')).hours === '10' && r && r.hours === 10 && r.employee === 'Test Driver Typed', r);
    }
    // The row's save fails and is kept to send again; the entry's rate changed; the kept save sent again.
    await seed();
    A = await open('l3');
    A.offline(rowPut('ik1'));
    A.dtEdit('ik1', 'quantity', '9');
    await wait(900); await A.settle();
    ok('(the row\'s save failed and is kept to send again)', Boolean(A.run(`_walRead()['put_ik1']`)), A.run('Object.keys(_walRead())'));
    await A.type('n1', 'rate', '24'); A.leave();
    await wait(300); await A.settle(4000);
    ok('(the entry\'s rate stored, its row too)', (await invStored('n1')).rate === '24' && (await invRow('ik1')).rate === 24, await invRow('ik1'));
    A.offline(null);
    await A.run('_walReplay()');
    await wait(300); await A.settle();
    r = await invRow('ik1');
    ok('the kept row save sent again: the row keeps the entry\'s rate (24) and its own quantity (9)', r && r.rate === 24 && r.quantity === 9, r);
    // The row's save reaches the server after the entry's change (held before the server).
    await seed();
    A = await open('l3');
    go = A.hold(rowPut('ik1'), { before: true });
    A.dtEdit('ik1', 'quantity', '9');
    await came(go, '(the row\'s save sent, held before the server)');
    await A.type('n1', 'rate', '24'); A.leave();
    await wait(1200);
    go(); await A.settle(); await wait(200); await A.settle();
    r = await invRow('ik1');
    ok('the row\'s save lands after the entry\'s: the row keeps the entry\'s rate (24) and its own quantity (9)', r && r.rate === 24 && r.quantity === 9, r);
    // A save of the row that never answers: the set waits once (2 s here), then goes.
    await seed();
    A = await open('l3');
    go = A.hold(rowPut('ik1'), { before: true });
    A.dtEdit('ik1', 'equip_hours', '6');
    await came(go, '(the row\'s save sent, held before the server)');
    const from = A.sent.length;
    await A.type('n1', 'hours', '16'); A.leave();
    await wait(1000);
    ok('a save of its row out: the set waits', !A.ops(from).length, A.ops(from).map(s => s.body));
    await wait(1800);
    ok('  a save that does not answer: the set goes after the wait, once', A.ops(from).length === 1 && A.ops(from)[0].body.fields.hours === '16',
      A.ops(from).map(s => s.body));
    go(); await A.settle();
    ok('  stored: the entry\'s hours (16)', (await invStored('n1')).hours === '16', await invStored('n1'));
    A.dtEdit('ik1', 'employee', 'Test Driver Three');
    await wait(1000); await A.settle();
    ok('a later Daily Tracking edit of the row: saved, no 409 on any of the page\'s row writes', (await invRow('ik1')).employee === 'Test Driver Three'
      && !A.answers.some(x => /daily-rows/.test(x.url) && x.status === 409), A.answers.filter(x => /daily-rows/.test(x.url)).map(x => x.status));
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[12] a lost answer: sent again under the same request id, made once', async () => {
    let A = await open('l3');
    A.lose(opWrite, 1);
    await A.type('n2', 'material', 'Again'); A.leave();
    await wait(3000); await A.settle();
    let ps = A.ops();
    ok('a set: sent twice, under one request id', ps.length === 2 && ps[0].body.rid === ps[1].body.rid, ps.map(s => s.body));
    const rep = A.answers.filter(x => x.method === 'POST')[1];
    ok('  the second answered as the change already made', rep && rep.status === 200 && rep.body.replayed === true, rep && rep.body);
    const receipts = await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1 AND kind = 'inventory_req' AND record_id = $2`,
      [CO, ps[0] && ps[0].body.rid]);
    ok('  made once (one receipt), stored', receipts[0].n === 1 && (await invStored('n2')).material === 'Again', [receipts, await invStored('n2')]);
    ok('  and the page holds no op owed', A.hasOps && !A.owed() && A.leavePrompt() === false);
    await seed();
    A = await open('l3');
    A.lose(opWrite, 1);
    A.run('addINV()');
    await wait(3000); await A.settle(20000);
    ps = A.ops();
    const all = (await getKey(INV_KEY)) || [];
    ok('an add: sent twice under one request id; one entry stored', ps.length === 2 && ps[0].body.rid === ps[1].body.rid
      && all.filter(e => e.id === ps[0].body.id).length === 1 && all.length === 3, [ps.map(s => s.body.rid), all.map(e => e.inv_number)]);
    ok('  the page holds it once, numbered by the server', A.entries().filter(e => ps[0] && e.id === ps[0].body.id).length === 1
      && (A.entry(ps[0] && ps[0].body.id) || {}).inv_number === 'INV-0009', A.entries().map(e => e.inv_number));
    await seed();
    A = await open('l3');
    A.offline(opWrite);
    await A.type('n1', 'hours', '1'); A.leave();
    await wait(300);
    A.offline(null);
    A.fireWin('online');
    await A.settle();
    ps = A.ops();
    ok('back online: sent again at once under the same id; stored', ps.length === 2 && ps[0].body.rid === ps[1].body.rid
      && (await invStored('n1')).hours === '1', ps.map(s => s.body.rid));
  });

  // The requests a page sends, as today's code would compare them: the ops
  // left out, row ids a page makes and entry ids normalised, stamps dropped.
  const norm = (list, ids) => list.filter(s => !(s.method === 'POST' && s.url === `/api/data/${INV_KEY}`)).map(s => {
    const idOf = v => { const k = String(v); if (!ids.has(k)) ids.set(k, 'id' + ids.size); return ids.get(k); };
    const scrub = v => {
      if (Array.isArray(v)) return v.map(scrub);
      if (!v || typeof v !== 'object') return v;
      const o = {};
      Object.keys(v).sort().forEach(k => {
        if (k.charAt(0) === '_' && k !== '_projectId') return;
        o[k] = (k === 'id' || k === 'inv_row_id') && v[k] != null && !/^(n1|n2|ik1)$/.test(String(v[k])) ? idOf(v[k]) : scrub(v[k]);
      });
      return o;
    };
    const url = s.url.replace(/id=([^&]+)/, (m, v) => 'id=' + (/^(ik1)$/.test(decodeURIComponent(v)) ? v : idOf(decodeURIComponent(v))));
    return JSON.stringify([s.method, url, scrub(s.body)]);
  });
  // Today's steps, the same on each page: an hours edit of INV-0007 (its row
  // written), INV-0008 given Job A (a row posted), its bags (that row
  // written), the ✕ on INV-0007 (its row deleted), + New Entry, a copy.
  async function todaysSteps(P) {
    await P.type('n1', 'hours', '7'); P.leave();
    await wait(1000); await P.settle();
    P.pick('n2', 'project_id', 'job-a');
    await wait(100); await P.settle();
    await P.type('n2', 'bags_produced', '6'); P.leave();
    await wait(100); await P.settle();
    P.run(`deleteINV('n1')`);
    await wait(100); await P.settle();
    P.run('addINV()');
    await wait(100); await P.settle();
    P.run(`copyINV('n2')`);
    await wait(100); await P.settle();
  }
  const storedShape = async () => ((await getKey(INV_KEY)) || []).map(e => [e.inv_number, e.project_id || '', e.hours, e.bags_produced, e.inv_row_id ? 'row' : '']
    .join(':')).sort().join(' ') + ' / ' + JSON.stringify((await q(`SELECT project_id, labor_hours::float8 AS h, quantity::float8 AS q, units_purchased::float8 AS u
      FROM daily_tracking WHERE company_code = $1 ORDER BY project_id, quantity`, [CO])));
  for (const [status, answer] of [[404, { error: 'Not a list', detail: 'This key does not hold a list of entries.' }], [405, { error: 'Method not allowed' }]]) {
    await section(`[13] the fallback: the POST answered ${status}${status === 404 ? ' "Not a list" (an older server)' : ''}: today's whole save and row writes, exactly`, async () => {
      // Today's code, on its own seed.
      const T0 = await open('l3', { today: true });
      await todaysSteps(T0);
      const want = norm(T0.sent.filter(s => s.method !== 'GET'), new Map());
      const wantStored = await storedShape();
      ok('(today\'s code sent no op: its row writes and whole saves)', !T0.ops().length && T0.rowWrites().length >= 4 && T0.listPuts().length >= 4,
        shapes(T0.writes()));
      await seed();
      const F = await open('l3');
      F.stand((url, method) => (method === 'POST' && url === `/api/data/${INV_KEY}` ? { statusCode: status, body: answer } : null));
      await todaysSteps(F);
      const opsSent = F.answers.filter(x => x.method === 'POST' && x.url === `/api/data/${INV_KEY}`);
      ok(`(the first change was sent as an op, answered ${status}; none after it)`, opsSent.length === 1 && opsSent[0].status === status
        && F.hasOps && F.run('_invOpOff') === true, opsSent.map(x => [x.status, x.sent]));
      const got = norm(F.sent.filter(s => s.method !== 'GET'), new Map());
      ok('every row write and whole save, in order, as today\'s code sends them', JSON.stringify(got) === JSON.stringify(want),
        { today: want.map(x => x.slice(0, 160)), fallback: got.map(x => x.slice(0, 160)) });
      ok('  stored the same (the entries, their rows)', (await storedShape()) === wantStored, [await storedShape(), wantStored]);
      // What was waiting when the answer came goes the same way.
      await seed();
      const W = await open('l3');
      const go = W.hold(opWrite);
      W.stand((url, method) => (method === 'POST' && url === `/api/data/${INV_KEY}` ? { statusCode: status, body: answer } : null));
      await W.type('n1', 'hours', '7'); W.leave();
      await came(go, '(the hours sent as an op, its answer held)');
      await W.type('n2', 'material', 'Waiting');
      await W.type('n1', 'rate', '22'); W.leave();
      go(); await W.settle(); await wait(200); await W.settle();
      const rows = W.rowWrites().map(s => s.method + ' ' + s.url.replace(/^.*id=/, '') + ' ' + JSON.stringify({ h: s.body.row.labor_hours, r: s.body.row.rate }));
      ok('what was waiting too: today\'s row writes of INV-0007\'s hours and rate (none for INV-0008, which has no row)',
        W.rowWrites().length >= 1 && W.rowWrites().every(s => s.method === 'PUT' && /id=ik1/.test(s.url))
        && W.rowWrites().some(s => s.body.row.labor_hours === '7') && W.rowWrites().some(s => s.body.row.rate === '22'), rows);
      const last = W.listPuts().pop();
      ok('  and a whole save carrying both changes', last && last.body.value.find(e => e.id === 'n1').hours === '7' && last.body.value.find(e => e.id === 'n1').rate === '22'
        && last.body.value.find(e => e.id === 'n2').material === 'Waiting', last && last.body.value);
      const e1 = await invStored('n1'), e2 = await invStored('n2'), r = await invRow('ik1');
      ok('  stored', e1.hours === '7' && e1.rate === '22' && e2.material === 'Waiting' && r.hours === 7 && r.rate === 22, [e1, e2, r]);
    });
  }

  await section('[14] (guard, P-BR-P-4) the page\'s own save, then the minute\'s read: only stamps differ: nothing drawn, the scroll kept', async () => {
    const A = await open('l3');
    await A.type('n1', 'hours', '9'); A.leave();
    await wait(1000); await A.settle(); await wait(50);
    A.invScroller.scrollLeft = 300;
    const d0 = A.calls.invDrawn;
    await A.poll(); await A.settle();
    ok('the read after its own change draws nothing (no redraw, the table not scrolled back)', A.calls.invDrawn === d0 && A.invScroller.scrollLeft === 300,
      { drawn: A.calls.invDrawn - d0, scrollLeft: A.invScroller.scrollLeft });
    const st = ((await getKey(INV_KEY)) || []).map(e => [e.id, e._l].join(':')).join(' ');
    ok('  the server\'s stamps taken on (so the next read matches)', A.entries().map(e => [e.id, e._l].join(':')).join(' ') === st,
      [A.entries().map(e => [e.id, e._l]), st]);
    const d1 = A.calls.invDrawn;
    await A.poll();
    ok('  the next read draws nothing either', A.calls.invDrawn === d1);
    await other.set('n2', { material: 'From elsewhere' });
    A.invScroller.scrollLeft = 300;
    await A.poll(); await A.settle();
    ok('a real change is drawn, keeping the table\'s sideways scroll', A.calls.invDrawn > d1 && (A.entry('n2') || {}).material === 'From elsewhere'
      && A.invScroller.scrollLeft === 300, [A.calls.invDrawn - d1, A.entry('n2'), A.invScroller.scrollLeft]);
  });

  await section('[15] (guard) a row an entry links, deleted in Daily Tracking (here, or on another screen): the entry ends as the server\'s, no row put back', async () => {
    let A = await open('l3');
    A.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => String(r.id) === 'ik1'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    await A.settle();
    ok('the ✕ here: the row gone; the page\'s entry let go of it at once', !(await invRow('ik1')) && (A.entry('n1') || {}).inv_row_id == null, A.entry('n1'));
    ok('  as the server\'s', (await invStored('n1')).inv_row_id == null, await invStored('n1'));
    await A.type('n1', 'hours', '2'); A.leave(); await A.settle();
    ok('  its next change stored; no row put back', (await invStored('n1')).hours === '2' && !(await invRow('ik1')) && !A.row('ik1')
      && !(await rowsOfJob('job-a')).length, [await invStored('n1'), await rowsOfJob('job-a')]);
    await seed();
    A = await open('l3');
    const rr = await other.rowRemove('ik1');
    ok('(INV-0007\'s row deleted on another screen)', rr.statusCode === 200, rr.body);
    await A.feed(); await A.settle();
    ok('this page\'s feed takes it off Daily Tracking', !A.row('ik1'), A.rows());
    await A.poll(); await A.settle();
    ok('  the next read of the list leaves the page\'s entry unlinked, as the server\'s', (A.entry('n1') || {}).inv_row_id == null
      && (await invStored('n1')).inv_row_id == null, [A.entry('n1'), await invStored('n1')]);
    await A.type('n1', 'hours', '3'); A.leave(); await A.settle();
    ok('  its next change stored; no row put back', (await invStored('n1')).hours === '3' && !(await invRow('ik1')) && !A.row('ik1')
      && !(await rowsOfJob('job-a')).length, [await invStored('n1'), await rowsOfJob('job-a')]);
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[16] (guard) an entry whose row names a PO #: the order\'s delivery follows; one at most, never two', async () => {
    const uid = (await q('SELECT id FROM users WHERE company_code = $1 AND username = $2', [CO, PEOPLE.l3[0]]))[0].id;
    const po = { id: 'po-1', po_number: 'PO-0001', project_id: 'job-a', cost_code: 'Materials', sub_code: 'Infill', title: 'Test Infill',
      supplier: 'Test Supplier', status: 'ordered', date_created: '2026-12-01', lines: [] };
    const made = await poSync.upsertPO(makeSql(pool), { companyCode: CO, division: D, po, username: PEOPLE.l3[0], userId: uid, via: 'po-save' })
      .catch(err => ({ ok: false, err: String(err) }));
    ok('(the order PO-0001 on Job A)', made && made.ok, made);
    const lines = async () => (((await poSync.readPOBlob(makeSql(pool), `${CO}:fct_purchase_orders:${D}`)).list.find(p => p.id === 'po-1') || {}).lines || []);
    const A = await open('l3');
    // INV-0008 (no job yet): its PO #, supplier and units purchased (its row's
    // material cost: units purchased × unit cost), then Job A.
    await A.type('n2', 'po_num', 'PO-0001'); A.leave(); await wait(100); await A.settle();
    A.pick('n2', 'supplier', 'Test Supplier'); await A.settle();
    await A.type('n2', 'units_purchased', '5'); A.leave(); await wait(100); await A.settle();
    ok('no job: no row, no delivery', (await lines()).length === 0, await lines());
    A.pick('n2', 'project_id', 'job-a');
    await wait(100); await A.settle();
    let e = await invStored('n2');
    let l = await lines();
    ok('given Job A: its row made, and the order has it as one delivery of its bags (4)', e.inv_row_id && l.length === 1
      && String(l[0].po_row_id) === String(e.inv_row_id) && Number(l[0].qty) === 4, [e, l]);
    await A.type('n2', 'bags_produced', '7'); A.leave(); await wait(1000); await A.settle();
    e = await invStored('n2');
    l = await lines();
    ok('bags to 7: still one delivery, of 7', l.length === 1 && String(l[0].po_row_id) === String(e.inv_row_id) && Number(l[0].qty) === 7, l);
    const first = e.inv_row_id;
    A.pick('n2', 'project_id', 'job-b');
    await wait(100); await A.settle();
    e = await invStored('n2');
    l = await lines();
    ok('moved to Job B (not the order\'s job): the old row\'s delivery leaves the order; none in its place', String(e.inv_row_id) !== String(first)
      && !l.some(x => String(x.po_row_id) === String(first)) && l.length === 0, [e, l]);
    A.pick('n2', 'project_id', 'job-a');
    await wait(100); await A.settle();
    e = await invStored('n2');
    l = await lines();
    ok('back on Job A: its new row\'s delivery, one', l.length === 1 && String(l[0].po_row_id) === String(e.inv_row_id) && Number(l[0].qty) === 7, l);
    A.run(`deleteINV('n2')`);
    await wait(100); await A.settle();
    l = await lines();
    ok('the ✕: the delivery leaves the order', l.length === 0 && !(await invStored('n2')), l);
    ok('no 409 on any of the page\'s writes', !A.answers.some(x => x.status === 409), A.answers.filter(x => x.status >= 400).map(x => [x.method, x.url, x.status, x.body]));
  });

  await section('[17] a whole save waits for the ops and leaves out an add no read has carried; the add stays stored', async () => {
    const A = await open('l3');
    const go = A.hold(opWrite);
    A.run('addINV()');
    await came(go, '(the add sent as an op, its answer held)');
    A.run('saveInventoryEntries()');
    await wait(50);
    ok('no whole save while the add is out', A.listPuts().length === 0, shapes(A.writes()));
    go();
    await A.settle();
    const puts = A.listPuts();
    const addId = (A.ops()[0] || { body: {} }).body.id;
    ok('  sent once it is answered, without the new entry', puts.length === 1 && Boolean(addId) && !puts[0].body.value.some(e => e.id === addId),
      puts.map(p => p.body.value.map(e => e.id)));
    ok('  the new entry still stored, the others kept', Boolean(addId) && Boolean(await invStored(addId)) && Boolean(await invStored('n1')) && Boolean(await invStored('n2')));
  });

  await section('[18] (guard) below level 3 (level 1, level 2, Turf sales): nothing loaded or read, no op sent; the server refuses an op', async () => {
    for (const who of ['l1', 'l2', 'sales']) {
      const A = await open(who);
      A.run(`_inventoryLoaded = false;`);
      await A.run('loadInventoryEntries()');
      await A.poll();
      A.records('inventory');
      await wait(100);
      ok(`${who}: no read of the inventory (load, the minute's read, a records message), nothing held`, !A.sent.some(s => s.url.startsWith(`/api/data/${INV_KEY}`))
        && A.entries().length === 0, shapes(A.sent));
      A.run('addINV()');
      await A.type('n1', 'hours', '1'); A.leave();
      await wait(1000); await A.settle();
      ok(`  no op or whole save sent (the tab's code reached anyway)`, !A.writes().some(s => s.url.startsWith(`/api/data/${INV_KEY}`)), shapes(A.writes()));
      const r = await call('POST', `/api/data/${INV_KEY}`, { rid: rid(), op: 'set', id: 'n1', fields: { hours: '1' } }, who);
      ok(`  the server answers 403 to an op`, r.statusCode === 403, [r.statusCode, r.body]);
    }
    const p = await call('POST', '/api/data/fct_paving_inventory', { rid: rid(), op: 'add', entry: { date: '2026-12-10' } }, 'sales');
    ok('Paving sales: the server answers 403 to an op on Paving\'s inventory', p.statusCode === 403, [p.statusCode, p.body]);
    ok('  stored unchanged', (await invStored('n1')).hours === '8' && ((await getKey(INV_KEY)) || []).length === 2);
  });

  await section('[19] (guard) a feed read sent before an op and answered after it: the op\'s row stands', async () => {
    const A = await open('l3');
    await A.feed(); await A.settle();
    await touchRow('ik1');
    const go = A.hold((u, m) => m === 'GET' && /daily-rows/.test(u) && /changedSince/.test(u));
    const f = A.feed();
    await came(go, '(the feed read sent, its answer held)');
    await A.type('n1', 'hours', '12'); A.leave();
    for (let i = 0; i < 60 && Number((A.row('ik1') || {}).labor_hours) !== 12; i++) await wait(50);
    await wait(100);
    ok('(the change answered: the row\'s labor hours 12 here)', Number((A.row('ik1') || {}).labor_hours) === 12, A.row('ik1'));
    go();
    await f; await A.settle();
    ok('  the older feed answer does not put 8 back', Number((A.row('ik1') || {}).labor_hours) === 12, A.row('ik1'));
    await A.feed(); await A.settle();
    ok('  the next feed read: 12', Number((A.row('ik1') || {}).labor_hours) === 12, A.row('ik1'));
  });

  await section('[20] a box left after its typed value went (its change event): no second op; a pick of what is stored sends nothing', async () => {
    const A = await open('l3');
    await A.type('n1', 'hours', '6');
    await wait(1000); await A.settle();
    A.blur('n1', 'hours');
    await A.settle();
    ok('typed, sent after the pause, then the box left: one set only', A.ops().length === 1 && A.writes().length === 1, shapes(A.writes()));
    let from = A.sent.length;
    await A.type('n1', 'hours', '7');
    A.blur('n1', 'hours');
    await A.settle(); await wait(1000); await A.settle();
    ok('  typed and left at once: one set of 7', A.ops(from).length === 1 && fieldsOf(A.ops(from)[0]) === '{"hours":"7"}' && A.writes(from).length === 1,
      shapes(A.writes(from)));
    from = A.sent.length;
    const go = A.hold(opWrite);
    await A.type('n1', 'hours', '8'); A.leave();
    await came(go, '(the hours sent as an op, its answer held)');
    A.blur('n1', 'hours');
    go(); await A.settle();
    ok('  left again while its op is out, the same value: no second op', A.ops(from).length === 1 && A.writes(from).length === 1, shapes(A.writes(from)));
    from = A.sent.length;
    A.pick('n1', 'rubber_type', 'SBR');
    await A.settle();
    ok('  a pick of what is stored: nothing sent', A.writes(from).length === 0, shapes(A.writes(from)));
    ok('  stored 8', (await invStored('n1')).hours === '8');
  });

  // ── The review's findings (PR 6 G7 fix pass): each fails on 23ccfdb0 ────
  await section('[21] the ✕ while a set of the entry is out, then the page left: the remove goes too, as keepalive, under the request id it goes with later (review O-1)', async () => {
    let A = await open('l3');
    const setOut = (u, m, b) => opWrite(u, m) && Boolean(b) && b.op === 'set';
    let go = A.hold(setOut, { before: true });
    await A.type('n1', 'hours', '9'); A.leave();
    await came(go, '(the hours sent as an op, held before the server)');
    A.run(`deleteINV('n1')`);
    const from = A.sent.length;
    A.fireWin('pagehide');
    await wait(50);
    const rm = A.ops(from).filter(s => s.body.op === 'remove');
    ok('the remove goes before the page is gone, as keepalive', rm.length === 1 && rm[0].keepalive && rm[0].body.id === 'n1',
      A.ops(from).map(s => [s.body.op, s.keepalive]));
    await wait(300);
    ok('  the entry and its cost row deleted on the server', !(await invStored('n1')) && !(await invRow('ik1')), [await invStored('n1'), await invRow('ik1')]);
    // The page gone: its held set lands after, and nothing more is sent.
    A.run('_invOpOff = true');
    go(); await wait(300);
    ok('  the set held lands after it: Gone, nothing brought back', !(await invStored('n1'))
      && A.answers.some(x => x.sent && x.sent.op === 'set' && x.status === 409), A.answers.map(x => [x.sent && x.sent.op, x.status]));
    // The page shown again (kept by the browser as it was left): the remove
    // goes again under its request id, made once; no line.
    await seed();
    A = await open('l3');
    go = A.hold(setOut, { before: true });
    await A.type('n1', 'hours', '9'); A.leave();
    await came(go, '(the hours sent as an op, held before the server)');
    A.run(`deleteINV('n1')`);
    const f2 = A.sent.length;
    A.fireWin('pagehide');
    await wait(300);
    go(); await A.settle(); await wait(100);
    const rms = A.ops(f2).filter(s => s.body.op === 'remove');
    ok('the page shown again: the remove sent again under the same request id, its answer the server\'s first (made once)', rms.length === 2
      && rms[0].body.rid === rms[1].body.rid && A.answers.some(x => x.sent && x.sent.op === 'remove' && x.status === 200 && x.body && x.body.replayed),
      A.answers.map(x => [x.sent && x.sent.op, x.status, x.body && x.body.replayed]));
    ok('  no "deleted on another screen" line (the ✕ was this page\'s); the entry off the list, its row off Daily Tracking; nothing owed',
      !A.notices.length && !A.entry('n1') && !A.row('ik1') && !A.owed(), [A.noticeText(), A.rows(), A.owed()]);
    ok('  stored: deleted, with its row', !(await invStored('n1')) && !(await invRow('ik1')));
  });

  await section('[22] the page\'s own whole save after its op and another person\'s later change of that field: the other change kept (review O-2)', async () => {
    // Every entry carries a read marker (_l): an endpoint write before the page loads.
    await other.set('n2', { material: 'Stamp all' });
    let A = await open('l3');
    ok('(the page holds _l on its entries)', Boolean((A.entry('n1') || {})._l), A.entry('n1'));
    await A.type('n1', 'hours', '9'); A.leave(); await A.settle();
    await other.set('n1', { hours: '12' });
    const r0 = A.sent.length;
    A.run('saveInventoryEntries()');
    await A.settle(); await wait(100);
    ok('a whole save (a list put back) keeps the other person\'s hours (12)', (await invStored('n1')).hours === '12', await invStored('n1'));
    const after = A.sent.slice(r0).map(s => s.method + ' ' + s.url.replace(/\?.*$/, ''));
    ok('  the list read again just before it, then saved once', A.invReads(r0).length === 1 && A.listPuts(r0).length === 1
      && after.indexOf('GET /api/data/' + INV_KEY) < after.indexOf('PUT /api/data/' + INV_KEY), after);
    // Through the sub code's bulk delete in Cost Tracking (_detachLinkedRows,
    // which saves the list whole): the save's own change taken, the other
    // person's kept.
    await seed();
    await other.set('n2', { material: 'Stamp all' });
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, cost_code, sub_code, material, created_at, updated_at)
             VALUES ('ik2', 'job-a', $1, $2, '2026-12-10', '01', '01.01', 'SBR Rubber Infill', NOW(), NOW())`, [CO, D]);
    await q(`UPDATE app_data SET value = jsonb_set(jsonb_set(value, '{1,project_id}', '"job-a"'), '{1,inv_row_id}', '"ik2"') WHERE key = $1`, [CO + ':' + INV_KEY]);
    A = await open('l3');
    await A.type('n1', 'hours', '9'); A.leave(); await A.settle();
    await other.set('n1', { hours: '12' });
    A.run(`_detachLinkedRows(id => id === 'ik2')`);
    await A.settle(); await wait(100);
    const n1 = await invStored('n1'), n2 = await invStored('n2');
    ok('the bulk delete\'s whole save: INV-0007 keeps the other person\'s hours (12); INV-0008 lets go of its row (the save\'s own change)',
      A.listPuts().length === 1 && n1.hours === '12' && (n2.inv_row_id == null || n2.inv_row_id === ''), [n1.hours, n2.inv_row_id, shapes(A.listPuts())]);
    ok('  INV-0008 otherwise as stored', n2.material === 'Stamp all' && n2.project_id === 'job-a', n2);
    // No read marker on the page (no endpoint write before it loaded): the
    // server dates the copy by the stored stamps, which hold every value a
    // field has had: nothing read first.
    await seed();
    A = await open('l3');
    await A.type('n1', 'hours', '9'); A.leave(); await A.settle();
    await other.set('n1', { hours: '12' });
    const r1 = A.sent.length;
    A.run('saveInventoryEntries()');
    await A.settle(); await wait(100);
    ok('no read marker on the page: the other hours kept too, the save sent at once (no read first)', (await invStored('n1')).hours === '12'
      && A.invReads(r1).length === 0 && A.listPuts(r1).length === 1, [(await invStored('n1')).hours, shapes(A.sent.slice(r1))]);
  });

  await section('[23] the ✕ on an entry while a Daily Tracking save of its cost row is out or waiting: no 409 (review O-3)', async () => {
    const dr409 = P => P.answers.filter(x => /daily-rows/.test(x.url) && x.status === 409);
    let A = await open('l3');
    const go = A.hold(rowPut('ik1'), { before: true });
    A.dtEdit('ik1', 'cost_code', '01');
    await came(go, '(the row\'s save out, held before the server)');
    A.run(`deleteINV('n1')`);
    await wait(300);
    ok('the remove waits for the row\'s save out', A.ops().length === 0, shapes(A.writes()));
    go(); await A.settle(); await wait(200); await A.settle();
    ok('  then goes: no 409 on the page\'s own Daily Tracking save', A.ops().filter(s => s.body.op === 'remove').length === 1 && !dr409(A).length,
      [shapes(A.writes()), dr409(A).map(x => x.body)]);
    ok('  the entry and its row gone, here and on the server', !(await invStored('n1')) && !(await invRow('ik1')) && !A.row('ik1'));
    // An edit of the row still waiting its pause: not sent after the ✕.
    await seed();
    A = await open('l3');
    A.dtEdit('ik1', 'cost_code', '02');
    A.run(`deleteINV('n1')`);
    await wait(1500); await A.settle(); await wait(200);
    ok('an edit of the row waiting its pause: no write of the row after the ✕, no 409', !dr409(A).length && !A.rowWrites().length,
      [shapes(A.rowWrites()), dr409(A).map(x => x.body)]);
    ok('  the entry and its row gone', !(await invStored('n1')) && !(await invRow('ik1')) && !A.row('ik1'));
    // (guard) A refused ✕: the row not left marked deleted; its next edit goes.
    await seed();
    A = await open('l3');
    await setLevel('l3', 'level2');
    try {
      A.run(`deleteINV('n1')`);
      await A.settle(); await wait(100);
    } finally { await setLevel('l3', 'level3'); }
    ok('(guard) a refused ✕: the entry back; its row not marked deleted here, no delete of it owed', Boolean(A.entry('n1')) && !A.run(`_deletedRowIds.has('ik1')`)
      && !A.run(`_drDelOut.has('ik1')`) && Boolean(A.row('ik1')), [A.entries().map(e => e.id), A.run('[..._deletedRowIds]')]);
    const f = A.sent.length, a0 = A.answers.length;
    A.dtEdit('ik1', 'cost_code', '03');
    await wait(1200); await A.settle();
    ok('  its next Daily Tracking edit goes, answered 200', A.rowWrites(f).length === 1 && A.answers.slice(a0).some(x => /daily-rows/.test(x.url) && x.status === 200),
      [shapes(A.rowWrites(f)), A.answers.slice(a0).map(x => x.status)]);
    // A job change deletes the old row on the server too: an edit of it still
    // waiting its pause is not sent after it (the review's W1).
    await seed();
    A = await open('l3');
    A.dtEdit('ik1', 'cost_code', '04');
    const go3 = A.hold(opWrite);
    A.pick('n1', 'project_id', 'job-b');
    await came(go3, '(the job change made, its answer held)');
    await wait(1300);
    go3(); await A.settle(); await wait(200); await A.settle();
    const e = await invStored('n1');
    ok('a job change with an edit of the old row waiting its pause: no write of it after, no 409; on Job B with a new row, ik1 gone',
      !dr409(A).length && !A.rowWrites().length && e.project_id === 'job-b' && Boolean(await invRow(e.inv_row_id)) && !(await invRow('ik1')) && !A.row('ik1'),
      [shapes(A.rowWrites()), dr409(A).map(x => x.body), e.project_id]);
  });

  await section('[24] an op answered late, after the feed took its row off (deleted on another screen meanwhile): the row stays off this page (review O-4, money F5)', async () => {
    const A = await open('l3');
    const go = A.hold(opWrite);
    await A.type('n1', 'hours', '9'); A.leave();
    await came(go, '(the set made on the server, its answer held)');
    const rr = await other.rowRemove('ik1');
    ok('(ik1 removed on another screen)', rr.statusCode === 200, [rr.statusCode, rr.body]);
    await A.feed(); await A.settle(3000);
    ok('(the feed took ik1 off this page)', !A.row('ik1'), A.rows());
    go(); await A.settle(); await wait(100);
    ok('ik1 not back in Daily Tracking after the late answer', !A.row('ik1'), A.rows());
    await A.feed(); await A.settle();
    ok('  nor after the next feed read', !A.row('ik1'), A.rows());
    await A.poll(); await A.settle();
    ok('  the entry let go of it at the next read of the list, its hours (9) kept', !(A.entry('n1') || {}).inv_row_id && A.entry('n1').hours === '9', A.entry('n1'));
    const e = await invStored('n1');
    ok('  stored: unlinked, hours 9; no row', e.hours === '9' && !e.inv_row_id && !(await invRow('ik1')), e);
  });

  await section('[25] a job change made on the server, a read of the list answered before its answer: the entry takes the server\'s new row (review O-5)', async () => {
    const A = await open('l3');
    const go = A.hold(opWrite);
    A.pick('n1', 'project_id', 'job-b');
    await came(go, '(the job change made on the server, its answer held)');
    await A.poll();
    go(); await A.settle();
    const e = await invStored('n1');
    ok('the entry\'s row link is the server\'s new row (not ik1, deleted)', /^inv-/.test(String(e.inv_row_id)) && String((A.entry('n1') || {}).inv_row_id) === String(e.inv_row_id),
      [A.entry('n1'), e.inv_row_id]);
    ok('  the new row on Job B in Daily Tracking, ik1 off Job A', Boolean(A.row(e.inv_row_id, 'job-b')) && !A.row('ik1'), [A.rows('job-a'), A.rows('job-b')]);
    const go2 = A.hold(opWrite);
    await A.type('n1', 'hours', '11'); A.leave();
    await came(go2, '(the hours sent, the answer held)');
    ok('  the next change goes on the new row\'s copy here while it is out (11)', Number((A.row(e.inv_row_id, 'job-b') || {}).labor_hours) === 11, A.row(e.inv_row_id, 'job-b'));
    go2(); await A.settle();
    ok('  stored on the entry and on the new row (11)', (await invStored('n1')).hours === '11' && (await invRow(e.inv_row_id)).hours === 11);
  });

  await section('[26] the copy goes at the end of the list, where the server puts it (shown first, as + New Entry\'s): reads keep it there, nothing drawn for it (review O-6, browsers F1)', async () => {
    const A = await open('l3');
    const go = A.hold(opWrite, { before: true });
    A.run(`copyINV('n1')`);
    const ids = () => A.entries().map(x => x.id);
    const id = ids()[ids().length - 1];
    ok('the copy at the end of the list at once', ids().length === 3 && ids()[0] === 'n1' && ids()[1] === 'n2' && id !== 'n1' && id !== 'n2', ids());
    await came(go, '(its add sent, held before the server)');
    let d0 = A.calls.invDrawn;
    await A.poll();
    ok('a read while its add is out: still last, the tab not drawn again', ids().indexOf(id) === 2 && A.calls.invDrawn === d0, [ids(), A.calls.invDrawn - d0]);
    await A.type(id, 'bags_produced', '6'); A.leave();
    go(); await A.settle();
    const ps = A.ops();
    ok('  one add, then one set of its bags', ps.length === 2 && ps[0].body.op === 'add' && fieldsOf(ps[1]) === '{"bags_produced":"6","total_poundage":"12000"}',
      ps.map(s => [s.body.op, s.body.fields]));
    const stored = ((await getKey(INV_KEY)) || []).map(e => e.id);
    const c = await invStored(id);
    ok('  stored last, as INV-0009 with its bags', stored.join(' ') === ['n1', 'n2', id].join(' ') && c.inv_number === 'INV-0009' && c.bags_produced === '6', [stored, c]);
    d0 = A.calls.invDrawn;
    const order = ids().join(' ');
    await A.poll(); await A.settle();
    ok('the next read: the same order, nothing drawn', ids().join(' ') === order && A.calls.invDrawn === d0, [order, ids(), A.calls.invDrawn - d0]);
    // The fallback (an older server: the add answered 405): today's whole save,
    // the copy after its source, where today's code puts it.
    await seed();
    const F = await open('l3');
    F.stand((url, method) => (method === 'POST' && url === `/api/data/${INV_KEY}` ? { statusCode: 405, body: { error: 'Method not allowed' } } : null));
    F.run(`copyINV('n1')`);
    await F.settle(); await wait(100); await F.settle();
    const fids = F.entries().map(x => x.id);
    const fstored = ((await getKey(INV_KEY)) || []).map(e => e.id);
    ok('the fallback: the copy after its source, here and in the whole save stored (as today\'s code)', fids.length === 3 && fids[0] === 'n1' && fids[2] === 'n2'
      && F.listPuts().length >= 1 && fstored.join(' ') === fids.join(' '), [fids, fstored, shapes(F.writes())]);
  });

  await section('[27] the page left with an add out and a field typed behind it: the entry goes whole too, in an add of its own; the field kept in the orders they can land in (review O-7)', async () => {
    const ORDERS = [['set', 'second', 'first'], ['second', 'set', 'first'], ['first', 'set', 'second']];
    for (const order of ORDERS) {
      await seed();
      const A = await open('l3');
      let firstRid = null;
      const isAdd = (u, m, b) => opWrite(u, m) && Boolean(b) && b.op === 'add';
      const gates = {
        first: A.hold((u, m, b) => { if (!isAdd(u, m, b)) return false; if (firstRid === null) firstRid = b.rid; return b.rid === firstRid; }, { before: true }),
        second: A.hold((u, m, b) => isAdd(u, m, b) && firstRid !== null && b.rid !== firstRid, { before: true }),
        set: A.hold((u, m, b) => opWrite(u, m) && Boolean(b) && b.op === 'set', { before: true }),
      };
      A.run('addINV()');
      const id = A.run('inventoryEntries[inventoryEntries.length - 1].id');
      await came(gates.first, `(${order.join(', ')}: the add out, held before the server)`);
      await A.type(id, 'hours', '6');
      A.fireWin('pagehide');
      await came(gates.set, '  (the hours went as keepalive, held)');
      await came(gates.second, '  (the entry whole went as keepalive, in an add of its own, held)');
      // The page gone: nothing more is sent.
      A.run('_invOpOff = true');
      for (const g of order) { gates[g](); await wait(150); }
      await wait(300);
      const e = await invStored(id);
      ok(`  landing ${order.join(', ')}: stored once, with hours 6`, Boolean(e) && e.hours === '6'
        && ((await getKey(INV_KEY)) || []).filter(x => x.id === id).length === 1, e);
    }
  });

  await section('[28] a field changed again while it waits behind an op out: the next set in the order the fields were last changed; the cost row ends with the last change (review money F1)', async () => {
    let A = await open('l3');
    const material = (u, m, b) => opWrite(u, m) && Boolean(b) && Boolean(b.fields) && 'material' in b.fields;
    const go = A.hold(material);
    await A.type('n1', 'material', 'Held'); A.leave();
    await came(go, '(a set of the material made, its answer held)');
    await A.type('n1', 'bags_produced', '6'); A.leave();
    await A.type('n1', 'units_purchased', '5'); A.leave();
    await A.type('n1', 'bags_produced', '7'); A.leave();
    go(); await A.settle();
    const last = A.ops().pop();
    ok('one set after it, in the order last changed: units purchased, then bags (with the poundage)', Boolean(last)
      && Object.keys(last.body.fields).join(' ') === 'units_purchased bags_produced total_poundage', last && last.body.fields);
    const r = await invRow('ik1');
    ok('  the cost row as today\'s writes leave it (bags, the last change of its units): units 7, quantity 7, material cost 70', r.units === 7 && r.quantity === 7 && r.mc === 70, r);
    // The fallback (a server without the ops): today's row writes in the same order.
    await seed();
    A = await open('l3');
    const go2 = A.hold(material);
    A.stand((url, method) => (method === 'POST' && url === `/api/data/${INV_KEY}` ? { statusCode: 405, body: { error: 'Method not allowed' } } : null));
    await A.type('n1', 'material', 'Held'); A.leave();
    await came(go2, '(a set of the material answered 405, the answer held)');
    await A.type('n1', 'bags_produced', '6'); A.leave();
    await A.type('n1', 'units_purchased', '5'); A.leave();
    await A.type('n1', 'bags_produced', '7'); A.leave();
    go2(); await A.settle(); await wait(200); await A.settle();
    const r2 = await invRow('ik1');
    ok('the fallback: today\'s row writes in the order changed; the row ends units 7, quantity 7, material cost 70', r2.units === 7 && r2.quantity === 7 && r2.mc === 70,
      [r2, A.rowWrites().map(s => JSON.stringify({ u: s.body.row.units_purchased, q: s.body.row.quantity, m: s.body.row.material_cost }))]);
  });

  await section('[29] the page left with units typed behind a bags op the server made: the keepalive set in the order changed; the row ends with the units (review money F2)', async () => {
    const A = await open('l3');
    const go = A.hold((u, m, b) => opWrite(u, m) && Boolean(b) && Boolean(b.fields) && 'bags_produced' in b.fields && !('units_purchased' in b.fields));
    const go2 = A.hold((u, m, b) => opWrite(u, m) && Boolean(b) && Boolean(b.fields) && 'units_purchased' in b.fields);
    await A.type('n1', 'bags_produced', '6'); A.leave();
    await came(go, '(the bags made on the server, the answer held)');
    await A.type('n1', 'units_purchased', '5');
    A.fireWin('pagehide');
    await came(go2, '(the keepalive set made on the server, its answer held)');
    const ka = A.ops().filter(s => s.keepalive && s.body.fields && 'units_purchased' in s.body.fields);
    ok('the keepalive set: the op out\'s bags first, then the units typed after them', ka.length === 1
      && Object.keys(ka[0].body.fields).join(' ') === 'bags_produced total_poundage units_purchased', ka.map(s => s.body.fields));
    const r = await invRow('ik1');
    ok('  the cost row as today\'s writes leave it: units 5, material cost 50 (bags 6 its quantity)', r.units === 5 && r.mc === 50 && r.quantity === 6, r);
    A.run('_invOpOff = true');
    go(); go2(); await wait(200);
  });

  await section('[30] the fallback with a job change out and bags typed after it: today\'s job change, then the bags written to the new row as today\'s code writes them (review money F4)', async () => {
    const A = await open('l3');
    const go = A.hold(opWrite);
    A.stand((url, method) => (method === 'POST' && url === `/api/data/${INV_KEY}` ? { statusCode: 405, body: { error: 'Method not allowed' } } : null));
    A.pick('n1', 'project_id', 'job-b');
    await came(go, '(the job change answered 405, the answer held)');
    await A.type('n1', 'bags_produced', '6'); A.leave();
    go(); await A.settle(); await wait(300); await A.settle();
    const e = await invStored('n1');
    const rows = await rowsOfJob('job-b');
    const r = rows.length === 1 ? await invRow(rows[0]) : null;
    ok('today\'s job change: ik1 deleted, one row on Job B, the entry linked to it', !(await invRow('ik1')) && rows.length === 1 && e.project_id === 'job-b'
      && String(e.inv_row_id) === String(rows[0]), [e, rows]);
    ok('  the bags typed after it on that row as today\'s code writes them: units 6, quantity 6, material cost 60', Boolean(r) && r.units === 6 && r.quantity === 6 && r.mc === 60, r);
  });

  await section('[31] a change refused while the cursor is still in its box: the box shows what was saved at once; leaving it sends nothing again (review browsers F2)', async () => {
    const A = await open('l3');
    await setLevel('l3', 'level2');
    try {
      await A.type('n1', 'hours', '13');
      await wait(1000); await A.settle(); await wait(100);
      ok('(refused: 403; stored 8)', A.answers.some(x => x.method === 'POST' && x.status === 403) && (await invStored('n1')).hours === '8');
      const x = A.box('n1', 'hours');
      ok('the box, the cursor still in it, shows 8 again; the entry 8', Boolean(x) && A.document.activeElement === x && x.value === '8' && (A.entry('n1') || {}).hours === '8',
        [x && x.value, A.entry('n1') && A.entry('n1').hours]);
      A.blur('n1', 'hours');
      await A.settle(); await wait(100);
      ok('  the box left: nothing sent again (one set, one refusal, one line)', A.ops().length === 1 && A.answers.filter(y => y.method === 'POST' && y.status === 403).length === 1
        && A.notices.filter(n => /was not saved/.test(n.text)).length === 1, [shapes(A.writes()), A.noticeText()]);
    } finally { await setLevel('l3', 'level3'); }
  });

  await section('[32] a job pick, + New Entry, the copy and the ✕ draw the tab keeping its sideways scroll (review browsers F3)', async () => {
    const A = await open('l3');
    const steps = [
      ['a job pick', () => A.pick('n2', 'project_id', 'job-b')],
      ['+ New Entry', () => A.run('addINV()')],
      ['the copy', () => A.run(`copyINV('n1')`)],
      ['the ✕', () => A.run(`deleteINV('n1')`)],
    ];
    for (const [what, step] of steps) {
      A.invScroller.scrollLeft = 300;
      const d0 = A.calls.invDrawn;
      step();
      ok(`${what}: drawn, the table still scrolled sideways (300)`, A.calls.invDrawn > d0 && A.invScroller.scrollLeft === 300,
        { drawn: A.calls.invDrawn - d0, scrollLeft: A.invScroller.scrollLeft });
      await A.settle();
    }
  });

  // ── The G5b reviews' findings, as the inventory ops had them too (R: failing on cadb9ab0's page, passing after) ──
  const invRead = (u, m) => m === 'GET' && u.startsWith(`/api/data/${INV_KEY}`);
  const isOp = op => (u, m, b) => opWrite(u, m) && Boolean(b) && b.op === op;
  const rowWrite409 = P => P.answers.filter(x => /daily-rows/.test(x.url) && x.status === 409);

  await section('[33] an entry put back by a whole save (its set answered 404) while that save waits for its read: the minute\'s read goes on, taking other people\'s changes; the entry and its change kept (review F1; G5c O3)', async () => {
    await other.set('n2', { material: 'Stamp all' });
    const A = await open('l3');
    // An answer taken here since the last read: the whole save reads the list first.
    await A.type('n2', 'hours', '5'); A.leave(); await A.settle();
    // An older tab's whole save left n1 out, with no tombstone: its set answers 404.
    await putKey(INV_KEY, ((await getKey(INV_KEY)) || []).filter(e => e && e.id !== 'n1'));
    let armed = true, n = 0;
    const go = A.hold((u, m) => armed && invRead(u, m) && n++ === 0, { before: true });
    await A.type('n1', 'hours', '9'); A.leave();
    const held = await Promise.race([go.came.then(() => true), wait(2500).then(() => false)]);
    armed = false;
    ok('(the whole save held for its own read of the list)', held);
    await other.set('n2', { material: 'Other person' });
    const reads = A.invReads().length;
    await A.poll();
    ok('the minute\'s read goes on while that save waits: sent, n2 shows another person\'s change, n1 still on the page with 9', A.invReads().length === reads + 1
      && (A.entry('n2') || {}).material === 'Other person' && (A.entry('n1') || {}).hours === '9',
      [A.invReads().length - reads, A.entries().map(e => e.id + ':' + e.material + ':' + e.hours)]);
    if (held) go();
    await A.settle(); await wait(300); await A.settle();
    const n1 = await invStored('n1');
    ok('  n1 put back on the server with the hours typed (9)', Boolean(n1) && n1.hours === '9', n1);
    await A.poll(); await A.settle();
    ok('  the page shows n1 with 9 after the next read', Boolean(A.entry('n1')) && A.entry('n1').hours === '9', A.entry('n1'));
  });

  await section('[34] the whole save\'s read of the list refused (signed out, or the access taken away): the save goes and says so, not waited on for good (review F2)', async () => {
    for (const how of ['401', '403']) {
      if (how !== '401') await seed();
      await other.set('n2', { material: 'Stamp all' });
      const A = await open('l3');
      await A.type('n2', 'hours', '5'); A.leave(); await A.settle();
      A.stand((u, m) => (u.startsWith(`/api/data/${INV_KEY}`) && (m === 'GET' || m === 'PUT')) ? { statusCode: Number(how), body: { error: how === '401' ? 'Unauthorized' : 'Forbidden' } } : null);
      try {
        const r0 = A.sent.length;
        A.run('saveInventoryEntries()');
        await wait(3000);
        ok(`${how}: the list read once, then the save sent (not read again and again)`, A.invReads(r0).length === 1 && A.listPuts(r0).length === 1, shapes(A.sent.slice(r0)));
        // (The page's own read signs a 401 out first: apiGetChecked; this harness's reads do not.)
        ok(`  ${how}: the save error shown` + (how === '401' ? ' (sign in again)' : ''),
          how === '401' ? A.calls.errors.some(e => e[0] === true) : A.calls.errors.length > 0, A.calls.errors);
        ok(`  ${how}: nothing held any more`, !A.run('_invOpAfter.length') && !A.run('_invOpReading'), A.run('_invOpAfter.length'));
      } finally {
        // A page still waiting (a build that asks again for good) waits no more: it is closed.
        A.run('_invOpAfter.splice(0); _invOpOff = true');
        A.stand(null);
      }
    }
  });

  await section('[35] a Daily Tracking edit of an entry\'s row typed while its ✕ or job change is out (or with its pause running), the op refused: the edit is saved (review F3)', async () => {
    const check = async (A, what) => {
      const r = await invRow('ik1');
      ok(`${what}: the edit is stored`, r && r.employee === 'Test Driver Typed', r);
      ok(`  ${what}: the page shows what is stored; the row not marked deleted; nothing owed`, (A.row('ik1') || {}).employee === 'Test Driver Typed'
        && !A.run(`_deletedRowIds.has('ik1')`) && !Object.keys(A.run('_drSavePending || {}')).length && !Object.keys(A.run('_walRead()')).length,
        [A.row('ik1'), A.run(`_deletedRowIds.has('ik1')`)]);
      ok(`  ${what}: no 409 on the row`, !rowWrite409(A).length);
    };
    {
      const A = await open('l3');
      const go = A.hold(isOp('remove'), { before: true });
      A.run(`deleteINV('n1')`);
      await came(go, '(the ✕ out, held before the server)');
      A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      await wait(1200);
      await setLevel('l3', 'level2');
      try { go(); await A.settle(); await wait(300); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      ok('(the ✕ refused: n1 kept)', Boolean(await invStored('n1')) && Boolean(A.entry('n1')), A.noticeText());
      await check(A, 'the ✕ out');
    }
    {
      await seed();
      const A = await open('l3');
      A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      await setLevel('l3', 'level2');
      try { A.run(`deleteINV('n1')`); await A.settle(); await wait(1200); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      await check(A, 'the edit\'s pause running');
    }
    {
      await seed();
      const A = await open('l3');
      const go = A.hold(isOp('set'), { before: true });
      A.pick('n1', 'project_id', 'job-b');
      await came(go, '(the job change out, held before the server)');
      A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      await wait(1200);
      await setLevel('l3', 'level2');
      try { go(); await A.settle(); await wait(300); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      ok('(the job change refused: n1 still on Job A)', (await invStored('n1')).project_id === 'job-a' && A.entry('n1').project_id === 'job-a');
      await check(A, 'a job change out');
    }
    {
      await seed();
      const A = await open('l3');
      const r0 = A.sent.length;
      await setLevel('l3', 'level2');
      try { A.run(`deleteINV('n1')`); await A.settle(); await wait(300); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      ok('nothing typed: the refused ✕ writes nothing to the row', !A.rowWrites(r0).length && Boolean(A.row('ik1')), shapes(A.rowWrites(r0)));
    }
  });

  await section('[36] an op answered after a read of the rows took another person\'s newer change of its cost row: that change stays, on the page and on the server (review F4)', async () => {
    const A = await open('l3');
    const go = A.hold(opWrite);
    await A.type('n1', 'hours', '9'); A.leave();
    await came(go, '(the set made on the server, its answer held)');
    const g = await call('GET', `/api/daily-rows?division=${D}&projectId=job-a`, null, 'l3b');
    const row = ((g.body && g.body.rows) || []).find(r => String(r.id) === 'ik1');
    const put = await call('PUT', `/api/daily-rows?division=${D}&id=ik1`, { row: Object.assign({}, row, { supplier: 'Test Supply Co' }), projectId: 'job-a' }, 'l3b');
    ok('(another person set ik1\'s supplier)', put.statusCode === 200, [put.statusCode, put.body]);
    await A.feed(); await A.settle(3000);
    ok('(the read took it)', (A.row('ik1') || {}).supplier === 'Test Supply Co', A.row('ik1'));
    go(); await A.settle(); await wait(200); await A.settle();
    ok('ik1 still shows the supplier after the late answer, with the hours (9)', (A.row('ik1') || {}).supplier === 'Test Supply Co' && Number((A.row('ik1') || {}).labor_hours) === 9, A.row('ik1'));
    const f0 = A.sent.length;
    A.dtEdit('ik1', 'employee', 'Test Driver Typed');
    await wait(1100); await A.settle();
    const r = await invRow('ik1');
    ok('  an edit of the row then keeps the supplier on the server', r.supplier === 'Test Supply Co' && r.employee === 'Test Driver Typed', [r, shapes(A.rowWrites(f0))]);
  });

  await section('[37] the ✕, or a job change, while the write-ahead log\'s replay of the row\'s save is out: it waits; no 409, no "deleted by someone else" line (review F5)', async () => {
    for (const what of ['the ✕', 'a job change']) {
      if (what !== 'the ✕') await seed();
      const A = await open('l3');
      A.run(`_walAdd('put_ik1', { method: 'PUT', rowId: 'ik1', projectId: 'job-a',
        row: Object.assign({}, getProj('job-a').dailyRows.find(r => String(r.id) === 'ik1'), { employee: 'Test Driver Offline' }) })`);
      const go = A.hold(rowPut('ik1'), { before: true });
      const rp = A.run('_walReplay()');
      await came(go, '(the replay\'s save out, held before the server)');
      if (what === 'the ✕') A.run(`deleteINV('n1')`); else A.pick('n1', 'project_id', 'job-b');
      await wait(300);
      const early = A.ops().length;
      go(); await rp; await A.settle(); await wait(200); await A.settle();
      ok(`${what}: sent once the replay landed, not before`, early === 0 && A.ops().length === 1, [early, A.ops().map(s => s.body)]);
      ok(`  ${what}: no 409 on the replayed save; no line that someone else deleted it`, !rowWrite409(A).length && !/deleted by someone else/.test(A.noticeText()),
        [rowWrite409(A).map(x => x.body), A.noticeText()]);
      if (what === 'the ✕') ok('  the entry and its row gone', !(await invStored('n1')) && !(await invRow('ik1')));
      else ok('  n1 on Job B, ik1 gone', (await invStored('n1')).project_id === 'job-b' && !(await invRow('ik1')));
    }
  });

  await section('[38] hours out, a job change picked behind them, the page left and shown again: the old row leaves Daily Tracking with the answers, before any read (review F6)', async () => {
    for (const order of ['job first', 'set first']) {
      if (order !== 'job first') await seed();
      const A = await open('l3');
      const go = A.hold(isOp('set'), { before: true });
      await A.type('n1', 'hours', '9'); A.leave();
      await came(go, '(the hours out, held before the server)');
      A.pick('n1', 'project_id', 'job-b');
      await wait(200);
      const g2 = order === 'set first' ? A.hold((u, m, b) => isOp('set')(u, m, b) && b.fields && ('project_id' in b.fields), { before: true }) : null;
      A.fireWin('pagehide');
      await wait(100);
      if (order === 'set first') { go(); await wait(400); g2(); } else { await wait(400); go(); }
      await A.settle(); await wait(300); await A.settle();
      const e = await invStored('n1');
      ok(`${order}: stored: n1 on Job B with hours 9; ik1 gone`, e && e.project_id === 'job-b' && e.hours === '9' && !(await invRow('ik1')), e);
      ok(`  ${order}: the page, before any read of the rows: ik1 off Job A, the new row on Job B; nothing owed; no line`, !A.row('ik1')
        && Boolean(A.row(e.inv_row_id, 'job-b')) && !A.owed() && !A.notices.length && !rowWrite409(A).length,
        [A.rows(), A.rows('job-b'), A.noticeText()]);
    }
  });

  await section('[39] a pick refused (the rubber type, the job) while the cursor is still in the tab: the picker shows what was saved at once, as the line says (review browsers F1)', async () => {
    for (const [field, from, to, opts] of [['rubber_type', 'SBR', 'EPDM', ['SBR', 'EPDM']], ['project_id', 'job-a', 'job-b', ['', 'job-a', 'job-b']]]) {
      const A = await open('l3');
      await setLevel('l3', 'level2');
      try {
        const go = A.hold(isOp('set'), { before: true });
        A.pick('n1', field, to);
        const x = A.box('n1', field);
        x.options = opts.map(v => ({ value: v }));
        A.document.activeElement = x;
        await came(go, `(the ${field} pick out, held before the server)`);
        go(); await A.settle(); await wait(100);
        ok(`${field}: (refused: 403; stored ${from})`, A.answers.some(y => y.method === 'POST' && y.status === 403) && (await invStored('n1'))[field] === from);
        ok(`  ${field}: the picker, the cursor still on it, shows ${from} again; the entry ${from}`, A.document.activeElement === x && x.value === from && (A.entry('n1') || {})[field] === from,
          [x.value, (A.entry('n1') || {})[field]]);
        ok(`  ${field}: the line says it is back to what was last saved`, /was not saved: .* It is back to what was last saved\./.test(A.noticeText()), A.noticeText());
        A.leave();
        await A.settle(); await wait(100);
        ok(`  ${field}: the tab drawn once the cursor left; nothing sent again`, A.ops().length === 1, shapes(A.writes()));
      } finally { await setLevel('l3', 'level3'); }
      await seed();
    }
  });

  // ── The G5c reviews' findings, on this tab (each failing on 7502216b's page, or on the wrong fix fix-before-after names) ──
  const seqOf = (P, from = 0) => P.sent.slice(from).map(s => s.method + ' ' + s.url.replace(/\?.*$/, '') + (s.body && s.body.op ? ':' + s.body.op + (s.body.fields ? JSON.stringify(Object.keys(s.body.fields)) : '') : ''));
  const listPutDone = P => P.answers.some(x => x.method === 'PUT' && x.url.startsWith(`/api/data/${INV_KEY}`));
  const until = async (f, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await wait(25); } return false; };
  const putsOf = (P, rid, from = 0) => P.rowWrites(from).filter(s => s.method === 'PUT' && s.url.includes('id=' + rid));
  const dropN1 = async () => putKey(INV_KEY, ((await getKey(INV_KEY)) || []).filter(e => e && e.id !== 'n1'));
  // The inventory ops refused (as below level 3), the reads and the rows' writes let through.
  const refuseOps = (P, pred = () => true) => P.stand((u, m, b) => (opWrite(u, m) && pred(b)) ? { statusCode: 403, body: { error: 'Inventory is level 3 and admin only, so this was not saved.' } } : null);

  await section('[40] a job change out (refused), a Daily Tracking edit of the old row typed meanwhile, the entry\'s ✕ pressed behind it: the ✕ made; no PUT of the row after it, no 409 (G5c O2)', async () => {
    for (const order of ['as it comes', 'the row\'s PUT reaching the server after the remove']) {
      if (order !== 'as it comes') await seed();
      const A = await open('l3');
      const go = A.hold(isOp('set'), { before: true });
      A.pick('n1', 'project_id', 'job-b');
      await came(go, `${order}: (the job change out, held before the server)`);
      A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      await wait(1000);
      const r0 = A.sent.length;
      A.run(`deleteINV('n1')`);
      let gr = null, gp = null;
      if (order !== 'as it comes') { gr = A.hold(isOp('remove')); gp = A.hold(rowPut('ik1'), { before: true }); }
      refuseOps(A, b => b && b.op === 'set');
      try {
        go();
        await wait(600);
        if (gr) { gr(); await wait(200); gp(); }
        await A.settle(); await wait(300); await A.settle();
      } finally { A.stand(null); }
      ok(`${order}: stored: n1 and ik1 gone (the ✕ made, as asked)`, !(await invStored('n1')) && !(await invRow('ik1')), [await invStored('n1'), await invRow('ik1')]);
      ok(`  ${order}: no PUT of ik1 after the job change was refused; no 409 on a daily-row write`, !putsOf(A, 'ik1', r0).length && !rowWrite409(A).length,
        [seqOf(A, r0), rowWrite409(A).map(x => x.body), A.noticeText()]);
      ok(`  ${order}: the page: n1 and ik1 gone; nothing owed`, !A.entry('n1') && !A.row('ik1') && !A.run('_invOpsOwed()'), [A.entries().map(e => e.id), A.rows()]);
    }
  });

  await section('[41] a job change refused with another job change picked behind it: the Daily Tracking edit of the old row its mark dropped is stored (G5c O1)', async () => {
    for (const how of ['owed as the job change went', 'typed while it was out', 'both refused']) {
      if (how !== 'owed as the job change went') await seed();
      const A = await open('l3');
      if (how !== 'typed while it was out') A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      const go = A.hold(isOp('set'), { before: true });
      A.pick('n1', 'project_id', 'job-b');
      await came(go, `${how}: (the job change out, held)`);
      if (how === 'typed while it was out') { A.dtEdit('ik1', 'employee', 'Test Driver Typed'); await wait(1000); }
      const r0 = A.sent.length;
      A.pick('n1', 'project_id', 'job-a');   // Job A picked back behind it
      refuseOps(A, b => b && b.op === 'set' && (how === 'both refused' || (b.fields && b.fields.project_id === 'job-b')));
      try { go(); await A.settle(); await wait(400); await A.settle(); } finally { A.stand(null); }
      const r = await invRow('ik1');
      ok(`${how}: (n1 on Job A, ik1 kept)`, (await invStored('n1')).project_id === 'job-a' && Boolean(r), [await invStored('n1'), r]);
      ok(`  ${how}: the edit is stored (Test Driver Typed), sent once`, r && r.employee === 'Test Driver Typed' && putsOf(A, 'ik1', r0).length === 1, [r, seqOf(A, r0)]);
      ok(`  ${how}: the page shows what is stored; the row not marked deleted; nothing owed`, (A.row('ik1') || {}).employee === 'Test Driver Typed'
        && !A.run(`_deletedRowIds.has('ik1')`) && !A.run('_invOpsOwed()') && !Object.keys(A.run('_walRead()')).length, [A.row('ik1'), A.run(`_deletedRowIds.has('ik1')`)]);
    }
    // No second job change, hours typed on the entry while the job change was out: the row's PUT carries them.
    {
      await seed();
      const A = await open('l3');
      const go = A.hold(isOp('set'), { before: true });
      A.pick('n1', 'project_id', 'job-b');
      await came(go, 'hours typed: (the job change out, held)');
      A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      await wait(1000);
      await A.type('n1', 'hours', '9');   // its pause running, the cursor still in the box
      const r0 = A.sent.length;
      const gh = A.hold((u, m, b) => isOp('set')(u, m, b) && b.fields && ('hours' in b.fields), { before: true });
      refuseOps(A, b => b && b.op === 'set' && b.fields && 'project_id' in b.fields);
      try {
        go();
        await wait(300);
        const puts = putsOf(A, 'ik1', r0);
        ok('hours typed: the row\'s PUT (the edit the mark dropped) carries the hours typed on the entry (9), as the page shows the row',
          puts.length === 1 && puts[0].body.row.employee === 'Test Driver Typed' && Number(puts[0].body.row.labor_hours) === 9 && Number((A.row('ik1') || {}).labor_hours) === 9,
          [puts.map(s => s.body.row), A.row('ik1')]);
        A.leave();
        await wait(200); gh();
        await A.settle(); await wait(300); await A.settle();
      } finally { A.stand(null); }
      const n1 = await invStored('n1'), r = await invRow('ik1');
      ok('  hours typed: stored: n1 on Job A with 9; ik1 with the edit and 9', n1.project_id === 'job-a' && n1.hours === '9' && r && r.employee === 'Test Driver Typed' && r.hours === 9, [n1, r]);
    }
  });

  await section('[42] the whole save that puts an entry back sent, the minute\'s read sent after it and answered before it lands: the entry and its change stay on the page (G5c O4)', async () => {
    await other.set('n2', { material: 'Stamp all' });
    const A = await open('l3');
    await A.type('n2', 'hours', '5'); A.leave(); await A.settle();
    await dropN1();
    const gp = A.hold((u, m) => m === 'PUT' && u.startsWith(`/api/data/${INV_KEY}`), { before: true });
    await A.type('n1', 'hours', '9'); A.leave();
    await came(gp, '(the whole save\'s PUT sent, held before the server)');
    const reads = A.invReads().length;
    await A.poll();
    ok('the minute\'s read is sent and taken; n1 still on the page with 9 (the save not answered yet)', A.invReads().length === reads + 1 && (A.entry('n1') || {}).hours === '9',
      [A.invReads().length - reads, A.entries().map(e => e.id + ':' + e.hours)]);
    gp(); await A.settle(); await wait(300); await A.settle();
    ok('  n1 put back on the server with 9', ((await invStored('n1')) || {}).hours === '9', await invStored('n1'));
    await A.poll(); await A.settle();
    ok('  the next read: n1 with 9', (A.entry('n1') || {}).hours === '9', A.entry('n1'));
  });

  await section('[43] a whole save held while an entry\'s op keeps failing (503): the minute\'s read goes on, another login\'s change reaches this page (G5c O3)', async () => {
    const A = await open('l3');
    A.stand((u, m, b) => (opWrite(u, m) && b && b.id === 'n1') ? { statusCode: 503, body: { error: 'Busy' } } : null);
    try {
      await A.type('n1', 'hours', '9'); A.leave();
      await wait(300);
      A.run('saveInventoryEntries()');
      ok('(the whole save held behind the failing op)', A.run('_invOpAfter.length') === 1, A.run('_invOpAfter.length'));
      await other.set('n2', { material: 'From another screen' });
      const reads = A.invReads().length;
      await A.poll();
      ok('the minute\'s read is sent', A.invReads().length === reads + 1, A.invReads().length - reads);
      ok('  n2 shows the other change; n1 keeps the 9 still owed', (A.entry('n2') || {}).material === 'From another screen' && (A.entry('n1') || {}).hours === '9',
        [A.entry('n2'), A.entry('n1')]);
    } finally { A.stand(null); A.run('_invOpAfter.splice(0); _invOpOff = true'); }
  });

  await section('[44] the reads of the list around a whole save that puts an entry back: kept while the save waits or is out, other people\'s changes taken once it is answered (G5c O5; review gaps IG1, IG2, IG5)', async () => {
    {
      const A = await open('l3');
      await dropN1();
      let n = 0;
      const gr = A.hold((u, m) => invRead(u, m) && n++ === 0);
      const polled = A.poll();
      await came(gr, 'sent before: (the minute\'s read made on the server, its answer held)');
      const gp = A.hold((u, m) => m === 'PUT' && u.startsWith(`/api/data/${INV_KEY}`), { before: true });
      await A.type('n1', 'hours', '9'); A.leave();
      await came(gp, 'sent before: (the whole save\'s PUT sent, held before the server)');
      gr(); await polled;
      const kept = (A.entry('n1') || {}).hours === '9';
      gp(); await A.settle(); await wait(300); await A.settle();
      ok('sent before the save went, answered before it landed: not taken; n1 kept with 9, and stored with 9', kept && ((await invStored('n1')) || {}).hours === '9', [kept, await invStored('n1')]);
    }
    {
      await seed();
      await other.set('n2', { material: 'Stamp all' });
      const A = await open('l3');
      await A.type('n2', 'hours', '5'); A.leave(); await A.settle();
      await dropN1();
      let n = 0;
      const gr = A.hold((u, m) => invRead(u, m) && n++ === 0);
      const polled = A.poll();
      await came(gr, 'held: (the minute\'s read made on the server, without n1; its answer held)');
      let k = 0;
      const saveRead = A.hold((u, m) => invRead(u, m) && k++ === 0, { before: true });
      await A.type('n1', 'hours', '9'); A.leave();
      await came(saveRead, 'held: (n1\'s set answered 404; the whole save held for its own read)');
      gr(); await polled; await wait(100);
      ok('held: the read answered while the save is held keeps n1 on the page with 9', (A.entry('n1') || {}).hours === '9', A.entries().map(e => e.id));
      saveRead(); await A.settle(); await wait(300); await A.settle();
      ok('  held: n1 put back on the server with 9', ((await invStored('n1')) || {}).hours === '9', await invStored('n1'));
    }
    {
      await seed();
      await other.set('n2', { material: 'Stamp all' });
      const A = await open('l3');
      await A.type('n2', 'hours', '5'); A.leave(); await A.settle();
      await dropN1();
      let n = 0;
      const gr = A.hold((u, m) => invRead(u, m) && n++ === 0);
      const polled = A.poll();
      await came(gr, 'answered after: (the minute\'s read made on the server, without n1; its answer held)');
      await A.type('n1', 'hours', '9'); A.leave();
      ok('answered after: (the whole save went and was answered)', await until(() => listPutDone(A)), seqOf(A));
      await wait(300);
      gr(); await polled; await wait(100);
      ok('answered after: the read sent before the save, answered after it, not taken: n1 still on the page with 9', (A.entry('n1') || {}).hours === '9', A.entries().map(e => e.id + ':' + e.hours));
    }
    {
      await seed();
      const A = await open('l3');
      await dropN1();
      await A.type('n1', 'hours', '9'); A.leave();
      await A.settle(); await wait(300); await A.settle();
      ok('after: (n1 put back by the whole save, with 9)', ((await invStored('n1')) || {}).hours === '9' && listPutDone(A), await invStored('n1'));
      await other.set('n1', { material: 'Other person' });
      await other.set('n2', { material: 'Other person' });
      await A.poll(); await A.settle();
      ok('after: the next read takes another person\'s changes, of n1 (put back) and n2', (A.entry('n1') || {}).material === 'Other person' && (A.entry('n2') || {}).material === 'Other person'
        && (A.entry('n1') || {}).hours === '9', [A.entry('n1'), A.entry('n2')]);
    }
  });

  await section('[45] the whole save\'s read of the list refused once: a later whole save over a copy dated before an answer still reads the list first (review gap IG3)', async () => {
    for (const how of ['the read and the save refused', 'the read refused, the save made']) {
      if (how !== 'the read and the save refused') await seed();
      await other.set('n2', { material: 'Stamp all' });
      const A = await open('l3');
      await A.type('n1', 'hours', '9'); A.leave(); await A.settle();
      let n = 0;
      A.stand((u, m) => (u.startsWith(`/api/data/${INV_KEY}`) && (m === 'GET' ? n++ === 0 : (m === 'PUT' && how === 'the read and the save refused')))
        ? { statusCode: 403, body: { error: 'Forbidden' } } : null);
      try { A.run('saveInventoryEntries()'); await wait(2500); await A.settle(3000); } finally { A.stand(null); }
      ok(`${how}: (that read refused: the save sent as it is, not held)`, A.listPuts().length === 1 && !A.run('_invOpAfter.length'), [A.listPuts().length, A.calls.errors]);
      ok(`  ${how}: the refusal not left standing`, !A.run('_invOpReadRefused'), A.run('_invOpReadRefused'));
      await A.type('n1', 'hours', '10'); A.leave(); await A.settle();
      await other.set('n1', { hours: '12' });
      const r0 = A.sent.length;
      A.run('saveInventoryEntries()');
      await A.settle(); await wait(200); await A.settle();
      const n1 = await invStored('n1');
      ok(`  ${how}: the later whole save reads the list first; the other person's hours (12) kept`, n1 && n1.hours === '12' && A.invReads(r0).length === 1 && A.listPuts(r0).length === 1,
        [n1 && n1.hours, seqOf(A, r0)]);
    }
  });

  await section('[46] the whole save\'s read of the list answered 503, 408 or 429 once: asked for again, the save built on that read (review gap IG4)', async () => {
    for (const code of [503, 408, 429]) {
      if (code !== 503) await seed();
      await other.set('n2', { material: 'Stamp all' });
      const A = await open('l3');
      await A.type('n1', 'hours', '9'); A.leave(); await A.settle();
      await other.set('n1', { hours: '12' });
      let n = 0;
      A.stand((u, m) => (invRead(u, m) && n++ === 0) ? { statusCode: code, body: { error: 'Busy' } } : null);
      try {
        const r0 = A.sent.length;
        A.run('saveInventoryEntries()');
        await wait(2500); await A.settle(); await wait(200); await A.settle();
        const n1 = await invStored('n1');
        ok(`${code}: asked for again (two reads), the save sent once, on the read: the other person's hours (12) kept`,
          n1 && n1.hours === '12' && A.invReads(r0).length === 2 && A.listPuts(r0).length === 1, [n1 && n1.hours, seqOf(A, r0)]);
      } finally { A.stand(null); }
    }
  });

  await section('[47] the edit a refused ✕ kept is saved, once: typed while it was out, or kept only in the write-ahead log (review gaps: G5, G8 on this tab)', async () => {
    {
      const A = await open('l3');
      const go = A.hold(isOp('remove'), { before: true });
      A.run(`deleteINV('n1')`);
      await came(go, 'typed: (the ✕ out, held before the server)');
      const r0 = A.sent.length;
      A.dtEdit('ik1', 'employee', 'Test Driver Typed');
      await wait(1200);
      refuseOps(A);
      try { go(); await A.settle(); await wait(300); await A.settle(); } finally { A.stand(null); }
      const puts = putsOf(A, 'ik1', r0);
      ok('typed: (the ✕ refused: n1 kept)', Boolean(await invStored('n1')) && Boolean(A.entry('n1')), A.noticeText());
      ok('  typed: one PUT of ik1, with the typed edit; stored', puts.length === 1 && puts[0].body.row.employee === 'Test Driver Typed' && ((await invRow('ik1')) || {}).employee === 'Test Driver Typed',
        puts.map(s => s.body && s.body.row && s.body.row.employee));
    }
    {
      await seed();
      const A = await open('l3');
      A.run(`(() => { const r = getProj('job-a').dailyRows.find(r => String(r.id) === 'ik1'); r.employee = 'Test Driver Kept';
        _walAdd('put_ik1', { method: 'PUT', rowId: 'ik1', projectId: 'job-a', row: Object.assign({}, r) }); })()`);
      const r0 = A.sent.length;
      refuseOps(A);
      try { A.run(`deleteINV('n1')`); await A.settle(); await wait(300); await A.settle(); } finally { A.stand(null); }
      ok('in the log: (the ✕ refused: n1 kept)', Boolean(await invStored('n1')) && Boolean(A.entry('n1')), A.noticeText());
      const r = await invRow('ik1');
      ok('  in the log: the change kept there is stored, sent once; the log empty', r && r.employee === 'Test Driver Kept' && putsOf(A, 'ik1', r0).length === 1 && !Object.keys(A.run('_walRead()')).length,
        [r, A.rowWrites(r0).map(s => s.method + ' ' + s.url)]);
    }
  });

  await section('[48] a set answered after a read took another person\'s newer change of its row, the rows\' read again held: the row keeps that change, on the page and on the server (review gap G10 on this tab)', async () => {
    const A = await open('l3');
    const go = A.hold(isOp('set'));
    await A.type('n1', 'hours', '9'); A.leave();
    await came(go, '(the set made on the server, its answer held)');
    const g = await call('GET', `/api/daily-rows?division=${D}&projectId=job-a`, null, 'l3b');
    const row = ((g.body && g.body.rows) || []).find(r => String(r.id) === 'ik1');
    await call('PUT', `/api/daily-rows?division=${D}&id=ik1`, { row: Object.assign({}, row, { material: 'Other Infill' }), projectId: 'job-a' }, 'l3b');
    await A.feed(); await A.settle(3000);
    ok('(the read took Other Infill)', (A.row('ik1') || {}).material === 'Other Infill', A.row('ik1'));
    const reread = A.hold((u, m) => m === 'GET' && /^\/api\/daily-rows/.test(u), { before: true });
    go(); await wait(300);
    ok('right after the late answer (the rows\' read again not answered yet): ik1 shows Other Infill', (A.row('ik1') || {}).material === 'Other Infill', A.row('ik1'));
    A.dtEdit('ik1', 'quantity', '4');
    await wait(1200);
    reread(); await A.settle(); await wait(200); await A.settle();
    const r = await invRow('ik1');
    ok('  the edit sent meanwhile keeps Other Infill on the server', r && r.material === 'Other Infill' && r.quantity === 4, r);
  });

  await section('[49] the ✕, or a job change, while the write-ahead log\'s replay of a POST of the row is out: it waits; no 409, no "deleted" line (review gap: F5 for a POST, on this tab)', async () => {
    const rowPost = (url, method) => method === 'POST' && /^\/api\/daily-rows/.test(url);
    for (const what of ['the ✕', 'a job change']) {
      if (what !== 'the ✕') await seed();
      const A = await open('l3');
      A.run(`_walAdd('post_ik1', { method: 'POST', rowId: 'ik1', projectId: 'job-a',
        row: Object.assign({}, getProj('job-a').dailyRows.find(r => String(r.id) === 'ik1'), { employee: 'Test Driver Offline' }) })`);
      const go = A.hold(rowPost, { before: true });
      const rp = A.run('_walReplay()');
      await came(go, `${what}: (the replay's POST out, held before the server)`);
      if (what === 'the ✕') A.run(`deleteINV('n1')`); else A.pick('n1', 'project_id', 'job-b');
      await wait(300);
      const early = A.ops().length;
      go(); await rp; await A.settle(); await wait(200); await A.settle();
      ok(`${what}: sent once the replay landed, not before`, early === 0 && A.ops().length === 1, [early, A.ops().map(s => s.body)]);
      ok(`  ${what}: no 409; no line that someone else deleted it`, !rowWrite409(A).length && !/deleted by someone else/.test(A.noticeText()), [rowWrite409(A).map(x => x.body), A.noticeText()]);
      if (what === 'the ✕') ok('  the entry and its row gone', !(await invStored('n1')) && !(await invRow('ik1')), [await invStored('n1'), await invRow('ik1')]);
      else ok('  n1 on Job B, ik1 gone', (await invStored('n1')).project_id === 'job-b' && !(await invRow('ik1')), [await invStored('n1'), await invRow('ik1')]);
    }
  });

  await section('[50] a refused rubber type pick, the cursor in the tab: the tab (its running summary) drawn once the cursor leaves, its box drawn or not (review gap IG6)', async () => {
    for (const drawn of ['its picker drawn', 'its picker not drawn (the entry filtered out)']) {
      if (drawn !== 'its picker drawn') await seed();
      const A = await open('l3');
      refuseOps(A);
      try {
        const go = A.hold(isOp('set'), { before: true });
        let x = null;
        if (drawn === 'its picker drawn') {
          A.pick('n1', 'rubber_type', 'EPDM');
          x = A.box('n1', 'rubber_type');
          x.options = ['SBR', 'EPDM'].map(v => ({ value: v }));
          A.document.activeElement = x;
        } else {
          // n1 filtered out of view (its boxes not drawn), the cursor in another entry's box (nothing typed in it).
          const hide = () => ['rubber_type', 'hours'].forEach(f => { const y = A.box('n1', f); if (y) y.removed = true; });
          hide();
          A.document.activeElement = A.box('n2', 'hours');
          A.run(`(() => { const en = inventoryEntries.find(e => e.id === 'n1'); en.rubber_type = 'EPDM'; _invOpSet(en, ['rubber_type'], { now: true, sync: ['rubber_type'] }); })()`);
        }
        await came(go, `${drawn}: (the pick out, held before the server)`);
        // Only the refusal's own draw counts (the pick's own draw held back as the cursor was in the tab).
        A.run('_invOpUndrawn = false');
        if (!x) ok(`${drawn}: (n1's rubber type box not drawn; the cursor in n2's hours box)`, !A.box('n1', 'rubber_type') && Boolean(A.document.activeElement), A.box('n1', 'rubber_type'));
        const d0 = A.calls.invDrawn;
        go(); await A.settle(); await wait(100);
        ok(`${drawn}: (refused; the entry SBR again${x ? ', its picker too' : ''})`, (A.entry('n1') || {}).rubber_type === 'SBR' && (!x || x.value === 'SBR'), [x && x.value, A.entry('n1')]);
        A.leave();
        await A.settle(); await wait(700);
        ok(`  ${drawn}: the tab drawn again once the cursor left (the summary worked out from SBR)`, A.calls.invDrawn > d0, [d0, A.calls.invDrawn]);
      } finally { A.stand(null); }
    }
  });

  await section('[51] the cards and the Totals follow in place (SFX-10): the tab\'s listeners, an answer\'s or a refusal\'s money cells (_invOpCells) and a draw held for the cursor (_invOpDraw) call _invSummaryRefresh; none draws the tab', async () => {
    const A = await open('l3');
    // A counted stand-in for the page's _invSummaryRefresh (the browser suite, test-inventory-cards-browser.js, runs the real one).
    A.run('var __sums = 0; function _invSummaryRefresh() { __sums++; }');
    const sums = () => A.run('__sums');
    const d0 = A.calls.invDrawn;
    await A.type('n1', 'hours', '10', { each: 30 });
    ok('typed "10" in an entry\'s hours: refreshed at each keystroke (the input listener), no draw', sums() === 2 && A.calls.invDrawn === d0, [sums(), A.calls.invDrawn, d0]);
    A.leave(); await A.settle(); await wait(100);
    let s0 = sums();
    A.pick('n2', 'rubber_type', 'EPDM');
    ok('a rubber type pick: refreshed once at once (the change listener), no draw', sums() === s0 + 1 && A.calls.invDrawn === d0, [sums() - s0, A.calls.invDrawn]);
    await A.settle(); await wait(100);
    s0 = sums();
    A.pick('n2', 'project_id', 'job-b');
    ok('a job pick: drawn (keeping its sideways scroll) instead, not refreshed', sums() === s0 && A.calls.invDrawn === d0 + 1, [sums() - s0, A.calls.invDrawn - d0]);
    await A.settle(); await wait(100);
    await setLevel('l3', 'level2');
    try {
      s0 = sums();
      const d1 = A.calls.invDrawn;
      await A.type('n1', 'rate', '50');
      await wait(1000); await A.settle(); await wait(100);
      const x = A.box('n1', 'rate');
      ok('(a rate change refused with the cursor still in its box: the box back at 20)', Boolean(x) && A.document.activeElement === x && x.value === '20'
        && A.answers.some(y => y.method === 'POST' && y.status === 403), x && x.value);
      ok('  refreshed after the put back (_invOpPutBack → _invOpCells), so the Totals go back with the box; no draw',
        sums() >= s0 + 2 && A.calls.invDrawn === d1, [sums() - s0, A.calls.invDrawn - d1]);
      A.leave(); await A.settle(); await wait(100);
    } finally { await setLevel('l3', 'level3'); }
    // A refused rubber type pick, the cursor in the tab: _invOpDraw held back for the cursor refreshes instead.
    refuseOps(A);
    try {
      const go = A.hold(isOp('set'), { before: true });
      A.pick('n1', 'rubber_type', 'EPDM');
      const y = A.box('n1', 'rubber_type');
      y.options = ['SBR', 'EPDM'].map(v => ({ value: v }));
      A.document.activeElement = y;
      await came(go, '(the pick out, held before the server)');
      A.run('_invOpUndrawn = false');
      s0 = sums();
      const d2 = A.calls.invDrawn;
      go(); await A.settle(); await wait(100);
      ok('a refused rubber type pick, the cursor in the tab: refreshed at once (_invOpDraw held back), not drawn', sums() > s0 && A.calls.invDrawn === d2
        && A.run('_invOpUndrawn') === true && (A.entry('n1') || {}).rubber_type === 'SBR', [sums() - s0, A.calls.invDrawn - d2, A.entry('n1')]);
      A.leave(); await A.settle(); await wait(700);
      ok('  drawn once the cursor leaves, as before', A.calls.invDrawn > d2, A.calls.invDrawn - d2);
    } finally { A.stand(null); }
    // Nothing of it sends anything: the refresh is the page's own.
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  finished = true;
  await wipe();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error(e); try { await wipe(); await pool.end(); } catch { /* */ } process.exit(1); });
