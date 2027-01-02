#!/usr/bin/env node
'use strict';
/**
 * The Trucking tab saves one ticket at a time (PR 6 G5, build 10), against a
 * real Postgres: each job page's own code over the real handlers.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-ticket-ops-page.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *      TICKET_OPS_PAGE=<file> runs it on another copy of a page (an older
 *      build, to see which checks it fails).
 *
 * The page's own code is lifted into a sandbox whose fetch calls the real
 * api/trucking.js, api/daily-rows.js and api/data/[key].js, with the neon
 * driver swapped for a pool on this database: its TICKET OPS block, its
 * DAILY ROWS FEED block, the Trucking tab's own input and change listeners
 * (fired as a person's typing and picking fires them), addTR, deleteTR,
 * saveTruckingEntries, the minute's reads of the trucking and inventory
 * lists (_pollTrucking, _pollInventory, with the stamp helpers beside them),
 * saveInventoryEntries and apiPut, and the row writes the old path makes.
 * Every request the page sends is counted at the stub. Other people's writes
 * go straight to the handlers.
 *
 * Spec section 3, G5's T list (R: a regression, failing on the build 9 pages
 * and passing on build 10):
 *   1  R  typing "123" in a ticket's loads: one `set` after the pause, no
 *          daily-row write, no whole list (a PUT of the list and of the row
 *          per keystroke before)
 *   2  R  two tabs change two tickets at once: both stored (the second
 *          whole save dropped the first's change before); the same ticket,
 *          two fields: both kept; the same field: the later save wins
 *   3     a job change: `set` of the job alone; the server's new row id and
 *          empty codes on the ticket; the old row off Job A and the new one
 *          on Job B in Daily Tracking, through the feed block (a feed read
 *          sent before the answer and answered after does not undo it; a
 *          Daily Tracking edit of the row still owed is not written over)
 *   4     levels: level 1's cell edit lands; a status change sends the
 *          status alone and shows the server's who and when; a truck picked
 *          at level 2 sends the type alone and takes the server's price; at
 *          level 3 the type and the list's rate; Turf and Paving sales: a cell
 *          edit lands, no request carries a rate, the page holds none, the
 *          stored rate unchanged
 *   5  R  a poll while an op is out keeps the page's copy; the leave prompt
 *          asks with an op waiting or out, and not once it is answered
 *   6     the fallback: the POST answered 405: the edit saved by the whole
 *          list PUT and the row write; a job change by DELETE and POST
 *   7  R  (P-BR-P-4) the page's own save, then the minute's read: only the
 *          server's stamps differ: taken on, nothing drawn; a real change is
 *          drawn, the table's sideways scroll kept; the inventory read the
 *          same (level 3)
 *   8  R  (P-BR-P-7) a whole save carrying a ticket deleted on another
 *          screen (the PUT's deleted: [ids]), and a change of one (the
 *          endpoint's 409 Gone): the ticket leaves the page with a plain line,
 *          never silently; the inventory's whole save the same (level 3)
 *   9     a lost answer: sent again under the same request id, made once
 *  10  R  add and remove: one op each, the server's number shown, the cost
 *          row on and off Daily Tracking through the feed block, no row
 *          write from the page
 *  11     the ✕ on a Daily Tracking row a ticket links, and the feed's
 *          removal of one deleted on another screen: the page's ticket ends
 *          as the server's (unlinked) without a reload; its next change puts
 *          no row back
 * The Infill Inventory reviews' findings that the Trucking tab shared (G5b,
 * R: failing on dc2b4d39's build 11 pages and passing after):
 *  19  R  (TK-1) the ✕ while a set of the ticket is out, then the page left:
 *          the remove goes as keepalive under the request id it goes with
 *          later; a page shown again sends it under that id, made once
 *  20  R  (TK-2) the page's own whole save after its op and another
 *          person's later change of that field: the list read first, the
 *          other change kept (a list save; the sub code's bulk delete)
 *  21  R  (TK-3) the ✕, or a job change, while a Daily Tracking save of the
 *          ticket's row is out or waiting its pause: no 409; a refused ✕
 *          leaves the row unmarked
 *  22  R  (TK-4) an op answered after a feed read took its row off: the row
 *          stays off Daily Tracking
 *  23  R  (TK-5) a read landing between a job change's write and its
 *          answer: the ticket takes the server's new row; (guard) a change
 *          after another screen deleted the ticket's row lets go of it
 *  24  R  (TK-6) a change refused while the cursor is in its box: the box
 *          back at once; leaving it sends nothing again
 *  25  R  (TK-8) + New Entry and the ✕ (and a job pick) keep the table's
 *          sideways scroll
 *  26  R  (TK-10) the page left with an add out and a field typed behind
 *          it: the ticket whole goes too; the field kept whatever lands first
 * The G5b reviews' findings (R: failing on cadb9ab0's pages, passing after):
 *  27  R  (F1) a ticket put back by a whole save (its set answered 404)
 *          while the save waits for its read: the ticket and its change
 *          kept; the minute's read goes on (G5c O3: it waited, and an op
 *          failing for good kept other people's changes off the page)
 *  28  R  (F2) that read refused (401, 403): the save goes and says so, not
 *          asked for again for good
 *  29  R  (F3) a Daily Tracking edit of the ticket's row typed while its ✕
 *          or job change is out (or its pause running), the op refused: the
 *          edit saved; nothing typed: nothing written
 *  30  R  (F4) an op answered after a read took another person's newer
 *          change of its row: that change kept, on the page and the server
 *  31  R  (F5) the ✕ or a job change while the write-ahead log's replay of
 *          the row's save is out: it waits; no 409, no "deleted" line
 *  32  R  (F6) hours out, a job change behind them, the page left and shown
 *          again: the old row leaves Daily Tracking with the answers
 * The G5c reviews' findings (R: failing on 7502216b's pages, or, for a gap
 * the earlier checks left, on the wrong fix fix-before-after names):
 *  33  R  (O2) a job change refused with the ticket's ✕ behind it and a
 *          Daily Tracking edit of its old row typed meanwhile: the ✕ made,
 *          no PUT of the row after it, no 409 (either order)
 *  34  R  (O1) a job change refused with another job change behind it: the
 *          Daily Tracking edit its mark dropped is stored (owed or typed;
 *          both refused); with no access, sent and refused, not dropped
 *  35  R  (O4) the whole save that puts a ticket back out, a read answered
 *          before it lands: the ticket and its change stay on the page
 *  36  R  (O3) a whole save held behind an op failing for good: the
 *          minute's read goes on (another login's change and delete shown)
 *  37  R  (O5; gaps G1, G2, G7) reads made before a whole save went, or
 *          answered while it is held, not taken; once it is answered, other
 *          people's changes taken, of the ticket it put back too
 *  38  R  (gap G3) after one refused read, a later stale whole save still
 *          reads the list first
 *  39  R  (gap G4) a 503, 408 or 429 on that read is asked for again
 *  40  R  (gap G5) an edit kept only in the write-ahead log, the ✕
 *          refused: stored, once
 *  41  R  (gap G8) the kept edit sent once; one refused set of a job change
 *          and hours: the row's PUT carries the hours put back
 *  42  R  (gaps G6, G10) a set answered after a read of the rows: the
 *          read's change kept, the set's hours shown, on the page's own read
 *  43  R  (gap F5 for a POST) the ✕ or a job change waits for the log's
 *          replay of a POST of the row
 * Item 7 of the T list (Kiewit Mansio built from Kiewit's page, build 10) and
 * the block's identity are scripts/test-ticket-ops-identity.js; item 8 (two
 * real windows) is scripts/test-ticket-ops-browser.js.
 *
 * Run as it is, it runs again on paving.html, kiewit-pinetree.html and
 * kiewit-mansio.html (each page's own code, TICKET_OPS_PAGE), and counts all.
 * Sales is no access outside Turf and Paving: its checks run on those two.
 *
 * Invented, round data only: company TSTOPS, jobs "Test Job A"/"Test Job B",
 * "Test Driver One", trucks "Tri-Axle 12" ($95) and "Tri-Axle 7" ($88),
 * tickets TR-0001 to TR-0003, inventory INV-0007 and INV-0008.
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

process.env.JWT_SECRET = 'ticket-ops-page-secret';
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
const { fnSource, requireFn, sliceSource, missingGlobals } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const wait = ms => new Promise(r => setTimeout(r, ms));

// ── The page ─────────────────────────────────────────────────────────────
const PAGE = process.env.TICKET_OPS_PAGE || path.join(ROOT, 'tracker.html');
const FILE = path.basename(PAGE);
const PAGE_SRC = fs.readFileSync(PAGE, 'utf8');
const PG = ({
  'tracker.html':         { div: 'turf',   pre: 'fct_',        sales: true },
  'paving.html':          { div: 'paving', pre: 'fct_paving_', sales: true },
  'kiewit-pinetree.html': { div: 'kiewit', pre: 'fct_kiewit_', sales: false },
  'kiewit-mansio.html':   { div: 'mansio', pre: 'fct_mansio_', sales: false },
})[FILE];
if (!PG) { console.error(`Not a job page: ${FILE}`); process.exit(1); }
const D = PG.div;
const REV = (PAGE_SRC.match(/const FCT_PAGE_REV = '(\d+)'/) || [])[1] || '0';
const INV_KEY = PG.pre + 'inventory';
const TRUCK_KEY = `fct_trucking:${D}`;

const CO = 'TSTOPS';
const GONE_SET = n => `Ticket ${n} was deleted on another screen, so your change to it was not kept.`;
const GONE_LIST = n => `Ticket ${n} was deleted on another screen, so any change to it here was not kept.`;
const GONE_INV = n => `Inventory entry ${n} was deleted on another screen, so any change to it here was not kept.`;

// ── Who signs in ─────────────────────────────────────────────────────────
const PEOPLE = {
  l1:   ['ops.l1',   'level1', 'level1'],
  l2:   ['ops.l2',   'level2', 'level2'],
  l2b:  ['ops.l2b',  'level2', 'level2'],
  l3:   ['ops.l3',   'level3', 'level3'],
  l3b:  ['ops.l3b',  'level3', 'level3'],
  sales: ['ops.sales', 'level1', 'sales'],
};
const TOKENS = {}, NAMES = {};
const PERM = {
  l1:    { role: 'level1', isSales: false, canEdit: false, canSeeJobCost: false },
  l2:    { role: 'level2', isSales: false, canEdit: true,  canSeeJobCost: false },
  l2b:   { role: 'level2', isSales: false, canEdit: true,  canSeeJobCost: false },
  l3:    { role: 'level3', isSales: false, canEdit: true,  canSeeJobCost: true },
  l3b:   { role: 'level3', isSales: false, canEdit: true,  canSeeJobCost: true },
  sales: { role: 'sales',  isSales: true,  canEdit: false, canSeeJobCost: false },
};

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

const BIDS = [
  { id: 'b1', cost_code: 'Haul', sub_code: 'Stone', description: 'Stone', unit: 'TN', quantity: '100', unit_cost: '5' },
  { id: 'b2', cost_code: 'Haul', sub_code: 'Gravel', description: 'Gravel', unit: 'TN', quantity: '50', unit_cost: '4' },
];
const LISTS = {
  employees: [{ name: 'Test Driver One', job_class: 'Trucking', non_prevailing_rate: 30, prevailing_rate: 45 }],
  equipment: [{ name: 'Tri-Axle 12', unit_cost: 95 }, { name: 'Tri-Axle 7', unit_cost: 88 }],
  suppliers: [],
};
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', $2)`, [CO, `{${D}}`]);
  for (const [key, [username, role, level]] of Object.entries(PEOPLE)) {
    const roles = { [D]: level };
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
                         VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, CO, role, JSON.stringify(roles)]))[0].id;
    NAMES[key] = 'Test ' + key.toUpperCase();
    TOKENS[key] = jwt.sign({ userId: id, username, name: NAMES[key], companyCode: CO, role, divisionRoles: roles }, process.env.JWT_SECRET);
  }
  for (const [id, name, num] of [['job-a', 'Test Job A', '9001'], ['job-b', 'Test Job B', '9002']]) {
    await putKey(PG.pre + 'project_' + id, { id, 'project-name': name, name, 'job-number': num, status: 'In Progress', bidItems: BIDS });
  }
  await putKey(PG.pre + 'projects_index', { ids: ['job-a', 'job-b'], _ts: 1000 });
  await putKey(PG.pre + 'lists', LISTS);
}
const TR = (id, n, extra = {}) => Object.assign({ id, tr_number: 'TR-000' + n, driver: 'Test Driver One', truck_type: 'Tri-Axle 7',
  project_id: '', date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '100', hours: '8', status: 'pending', notes: '',
  cost_code: '', sub_code: '' }, extra);
async function trRow(id, job, over = {}) {
  const o = Object.assign({ cost: 'Haul', sub: 'Stone', rate: 100, hours: 8, qty: 3 }, over);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, job_class, cost_code, sub_code,
             rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, quantity, created_at, updated_at)
           VALUES ($1, $2, $3, $4, '2026-12-10', 'Trucking', 'Test Driver One', 'Trucking', $5, $6, 0, 0, 'Tri-Axle 7', $7, $8, 'Stone', $9,
                   NOW() - interval '1 hour', NOW() - interval '1 hour')`,
    [id, job, CO, D, o.cost, o.sub, o.rate, o.hours, o.qty]);
}
// The tickets, their rows and the inventory as each section starts.
async function seed() {
  for (const t of ['daily_tracking', 'trucking_entries', 'trucking_entries_cleared', 'record_tombstones', 'record_tombstone_rejects', 'mathis_action_receipts', 'inventory_items']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM app_data WHERE key = $1 OR key = $2', [CO + ':' + TRUCK_KEY, CO + ':' + INV_KEY]);
  await putKey(TRUCK_KEY, [
    TR('t1', 1, { project_id: 'job-a', tr_row_id: 'lk1', cost_code: 'Haul', sub_code: 'Stone' }),
    TR('t2', 2, { rate: '88' }),
    TR('t3', 3, { project_id: 'job-a', tr_row_id: 'lk3', cost_code: 'Haul', sub_code: 'Stone' }),
  ]);
  await trRow('lk1', 'job-a');
  await trRow('lk3', 'job-a');
  await trRow('lab1', 'job-a', { cost: 'Labor', sub: 'Install' });
  await putKey(INV_KEY, [
    { id: 'n1', inv_number: 'INV-0007', date: '2026-12-10', type: 'SBR', bags_produced: '4', project_id: '' },
    { id: 'n2', inv_number: 'INV-0008', date: '2026-12-11', type: 'SBR', bags_produced: '5', project_id: '' },
  ]);
}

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
// Another person's writes, straight to the handlers.
const other = {
  set: (id, fields, who = 'l3b') => call('POST', `/api/trucking?division=${D}`, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'set', id, fields }, who),
  remove: (id, who = 'l3b') => call('POST', `/api/trucking?division=${D}`, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'remove', id }, who),
  invRemove: (id, who = 'l3b') => call('POST', `/api/data/${INV_KEY}`, { rid: `other.${Date.now().toString(36)}.${++ridN}`, op: 'remove', id }, who),
  rowRemove: (id, who = 'l3b') => call('POST', `/api/daily-rows?division=${D}&action=remove`, { rid: `other.${Date.now().toString(36)}.${++ridN}`, id }, who),
};
const stored = async id => ((await getKey(TRUCK_KEY)) || []).find(t => t && t.id === id) || null;
const rowById = async id => (await q(`SELECT row_id, project_id, cost_code, sub_code, equipment, equip_unit_cost::float8 AS rate,
  equip_hours::float8 AS hours, quantity::float8 AS quantity, employee FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0] || null;
// A row written again just now (as another person's save of it leaves it), so the next feed read carries it.
const touchRow = id => q('UPDATE daily_tracking SET updated_at = clock_timestamp() WHERE company_code = $1 AND row_id = $2', [CO, String(id)]);
const rowsOfJob = async job =>(await q('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [CO, job])).map(r => r.row_id);

// ── Lifting the page's code ──────────────────────────────────────────────
const blockOf = (src, begin, end) => {
  const a = src.indexOf(begin), b = src.indexOf(end);
  return a >= 0 && b > a ? src.slice(a, src.indexOf('\n', b) + 1) : null;
};
const FEED = blockOf(PAGE_SRC, '/* ══ DAILY ROWS FEED: begin', '/* ══ DAILY ROWS FEED: end');
const OPS = blockOf(PAGE_SRC, '/* ══ TICKET OPS: begin', '/* ══ TICKET OPS: end');
const PAGE_FNS = ['uid', '_drShowSave', '_drSaveStart', '_drSaveOk', '_drSaveFail', '_fetchRetry', '_drSayRefused',
  '_walParse', '_walMerge', '_walRead', '_walWrite', '_walSync', '_walRecheckLeft', '_walAdd', '_walRemove', '_walLocks', '_walHoldTab',
  '_walTheirs', '_walOwedHere', '_walMoneyLeftOut', '_walMaySend', '_walReplay', '_drIsInjectedRow', '_drDropRowLocally', '_drOut',
  'drGetAll', '_drTrackWrite', '_drWaitForWrites', '_drMarkDeleted', '_drForgetRow', '_drPoJobOf', 'drPost', '_drPutNow',
  'drPutDebounced', 'drPutNow', 'drDelete', '_poRowDelete', '_poSplits', '_poSplitById', '_poLineJob',
  '_lineAmt', '_lineTaxPct', '_lineTax', '_lineUnitCostWithTax', '_detachLinkedRows', '_keepaliveTake',
  // The Trucking tab's own.
  'loadTruckingEntries', 'saveTruckingEntries', '_trTakeRates', 'nextTRNumber', '_trKeepCopy', 'addTR', 'deleteTR', '_syncTRRowField',
  '_drawKeepingScroll', '_trDrawKept', '_trIsEditingEntry',
  // The inventory's whole save and its answer.
  'saveInventoryEntries', '_invListAnswer', 'apiPut'];
function lift(n) {
  const body = requireFn(PAGE_SRC, n, FILE);
  const i = PAGE_SRC.indexOf(body);
  return (PAGE_SRC.slice(Math.max(0, i - 6), i) === 'async ' ? 'async ' : '') + body;
}
const DEFAULT_ROW = (() => { try { return sliceSource(PAGE_SRC, 'const defaultDailyRow = () => ({', '\n});', 'defaultDailyRow', ['quantity:']) + '\n});'; } catch { return null; } })();
// The Trucking tab's own listeners, as the page registers them on #trucking-root.
const INPUT_L = sliceSource(PAGE_SRC, "document.getElementById('trucking-root').addEventListener('input', e => {",
  "  _syncTRRowField(tr, field);\n});", 'the Trucking input listener', ['tr[field] = el.value;']) + '  _syncTRRowField(tr, field);\n});';
const CHANGE_L = sliceSource(PAGE_SRC, "document.getElementById('trucking-root').addEventListener('change', e => {",
  "\n  saveTruckingEntries();\n});", 'the Trucking change listener', ['drPost(tr.project_id, row);']) + '\n  saveTruckingEntries();\n});';
// The minute's reads of the trucking and inventory lists, from the page's
// polls (with the stamp helpers before them where the page has them).
const POLLS = (() => {
  const at = ['  const _plainEntry = e => {', '  async function _pollTrucking('].map(m => PAGE_SRC.indexOf(m)).filter(i => i >= 0);
  const inv = fnSource(PAGE_SRC, '_pollInventory');
  if (!at.length || !inv) throw new Error('the polls not found in ' + FILE);
  const end = PAGE_SRC.indexOf(inv) + inv.length;
  return PAGE_SRC.slice(Math.min(...at), end);
})();

// ── A page open as `who` ─────────────────────────────────────────────────
// The fake DOM: the Trucking tab's boxes (redrawn by renderTruckingTab: the
// table box's sideways scroll goes back to 0, as a redraw does), the total,
// status and sub code cells, the save indicator.
function el(tag, props = {}) {
  const e = { tagName: (tag || 'div').toUpperCase(), style: {}, value: '', className: '', textContent: '', dataset: {}, handlers: {},
    kids: [], scrollLeft: 0, removed: false,
    addEventListener(t, f) { (this.handlers[t] = this.handlers[t] || []).push(f); },
    remove() { this.removed = true; }, focus() {}, blur() {}, appendChild(c) { this.kids.push(c); return c; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; } };
  e.classList = { contains: c => e.className.split(/\s+/).includes(c), add() {}, remove() {} };
  return Object.assign(e, props);
}
const BOX_FIELDS = ['material_hauled', 'loads', 'rate', 'hours', 'date', 'notes'];
function page(who) {
  const perm = PERM[who];
  const store = new Map(), inflight = new Set(), sent = [], answers = [], holds = [], losses = [];
  const notices = [], logs = [], calls = { drawn: 0, invDrawn: 0, daily: 0, project: 0, po: 0, errors: [] };
  const docListeners = [], winListeners = [];
  // The tab as drawn.
  const boxes = [];
  const scroller = el('div'), invScroller = el('div');
  const cells = new Map();
  const cell = id => { if (!cells.has(id)) cells.set(id, el('span', { id })); return cells.get(id); };
  const root = el('div', { id: 'trucking-root' });
  root.querySelectorAll = sel => {
    if (/overflow-x:auto/.test(sel)) return [scroller];
    const m = /data-tr-field="([^"]+)"/.exec(sel);
    return m ? boxes.filter(b => b.dataset.trField === m[1] && !b.removed) : [];
  };
  const invRoot = el('div', { id: 'inventory-root' });
  invRoot.querySelectorAll = sel => (/overflow-x:auto/.test(sel) ? [invScroller] : []);
  const rowEl = id => ({ querySelector: s => { const m = /data-tr-field="([^"]+)"/.exec(s); return m ? (boxes.find(b => b.dataset.trId === id && b.dataset.trField === m[1] && !b.removed) || null) : null; } });
  const boxFor = (id, field) => el('input', { dataset: { trId: id, trField: field }, closest: s => (s === 'tr' ? rowEl(id) : s === '#trucking-root' ? root : null) });
  const label = el('span');
  const indicator = el('div');
  indicator.querySelector = () => label;
  const subCells = new Map();
  const document = {
    visibilityState: 'visible', activeElement: null, body: el('body'),
    createElement: t => el(t),
    getElementById(id) {
      if (id === 'trucking-root') return root;
      if (id === 'inventory-root') return invRoot;
      if (id === 'dr-save-indicator') return indicator;
      if (/^tr-subcode-cell-/.test(id)) {
        if (!subCells.has(id)) { const c = el('div'); const inp = el('input', { className: 'cb-input' }); c.querySelector = () => inp; c.input = inp; subCells.set(id, c); }
        return subCells.get(id);
      }
      if (/^(tr-tot-|tr-status-meta-)/.test(id)) return cell(id);
      return null;
    },
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener(t, f, o) { docListeners.push({ t, f, once: Boolean(o && o.once) }); },
    removeEventListener() {},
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
  // `window` is the page's global (window._trReread, window.addEventListener).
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
    // The log as last read or written, this window's lock, what it removed, its name (two windows of a job page).
    var _walSeen = null, _walTabHeld = null, _walGone = new Map(), _WAL_TAB = 'tab-test', _WAL_TAB_BEFORE = null,
      _WAL_THEIRS_MS = 15 * 1000, _walTried = new Map(), _walRefused = new Map(), _walBeforeOpen = false, _walLoadDone = false;
    var _drInflight = 0, _drSaveHideTimer = null;
    var projectsList = [], archivedProjects = [], purchaseOrders = [], truckingEntries = [], inventoryEntries = [];
    var dailyViewProjId = 'job-a', activeTab = 'trucking', _projectsLoaded = true, _AUTO_REPORT = false;
    var _inventoryLoaded = false, _FCT_CACHE_SCOPE = '', _trPage = 0, _trPayrollUndrawn = false;
    var perm = ${JSON.stringify(perm)};
    var lists = ${JSON.stringify(LISTS)};
    var _drHistoryWaiting = new WeakSet();
    var _poLinkChanges = new Map(), _poDeletedLines = {};
    function _walAdoptLegacy() {} function _walAdoptPerUser() {} function _fctSetMakingRoom() { return false; }
    function _showSaveError(...a) { __calls.errors.push(a); } function saveProjectIndex() {} function _drTakeKeptCodes() {} function _drAdoptNoPrice() {}
    function renderDailyTable() { __calls.daily++; } function renderPOTab() {} function renderProjectPOs() {} function renderCostTable() {}
    function renderTruckingTab() { __draw(); } function renderInventoryTab() { __calls.invDrawn++; __invScroller.scrollLeft = 0; }
    function savePurchaseOrders() { __calls.po++; } function saveProject() { __calls.project++; }
    function _unloadedSaveRefused() {} function _bidMatListChanged() {} function _bidTakeMarks() {} function _homePickerFocused() { return false; }
    function _jobNotice(key, text, opts) { __notice(key, text, opts); } function _jobNoticeClear() {}
    function _jobNameOf(id) { return 'Test ' + id; } function logout() {} function esc(s) { return String(s); }
    function fmt(v) { return (Number(v) || 0).toFixed(2); }
    function cbOptionsFor() { return []; } function _restoreSubCodeCell() {}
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
      r.clone().json().then(j => {
        if (!j || !j.po || !Array.isArray(j.po.orders)) return;
        j.po.orders.forEach(o => { const i = purchaseOrders.findIndex(x => x.id === o.id); if (i >= 0) purchaseOrders[i] = o; });
      }).catch(() => {});
    }
  `, Object.assign(ctx, {
    __invScroller: invScroller,
    __draw: () => {
      calls.drawn++;
      boxes.forEach(b => { b.removed = true; });
      boxes.length = 0;
      scroller.scrollLeft = 0;
      (vm.runInContext('truckingEntries', ctx) || []).forEach(t => {
        BOX_FIELDS.forEach(f => {
          if (f === 'rate' && perm.isSales) return;
          const b = boxFor(String(t.id), f);
          b.value = t[f] == null ? '' : String(t[f]);
          boxes.push(b);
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
  if (OPS) vm.runInContext(OPS, ctx, { filename: FILE + ':ticket-ops' });
  vm.runInContext(INPUT_L, ctx, { filename: FILE + ':input' });
  vm.runInContext(CHANGE_L, ctx, { filename: FILE + ':change' });
  vm.runInContext(`var __pollTrucking, __pollInventory;
    (function () {\n${POLLS}\n  __pollTrucking = _pollTrucking; __pollInventory = _pollInventory;\n})();`, ctx, { filename: FILE + ':polls' });
  const run = code => vm.runInContext(code, ctx);
  const fire = (t, target) => (root.handlers[t] || []).forEach(f => f({ type: t, target }));
  const box = (id, field) => boxes.find(b => b.dataset.trId === id && b.dataset.trField === field && !b.removed) || null;
  const api = {
    who, perm, ctx, run, sent, answers, notices, calls, logs, store, document, root, scroller, invScroller, hasOps: Boolean(OPS), box, cell,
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
    // The network down for the requests `f` names (null: back up).
    offline: f => { offline = f; },
    // The page's own window listeners (online, pagehide).
    fireWin: t => winListeners.filter(x => x.t === t).forEach(x => x.f({ type: t, preventDefault() {}, returnValue: undefined })),
    // An edit of a cost row in this page's Daily Tracking (the row's own debounced save).
    dtEdit(rid, k, v) {
      return run(`(() => { const p = projectsList.find(p => (p.dailyRows || []).some(x => String(x.id) === ${JSON.stringify(String(rid))}));
        const r = p.dailyRows.find(x => String(x.id) === ${JSON.stringify(String(rid))}); r[${JSON.stringify(k)}] = ${JSON.stringify(String(v))}; drPutDebounced(r.id, r); })()`);
    },
    tickets: () => run('JSON.parse(JSON.stringify(truckingEntries))'),
    ticket: id => run(`JSON.parse(JSON.stringify(truckingEntries.find(t => t && t.id === ${JSON.stringify(id)}) || null))`),
    rows: (job = 'job-a') => run(`(getProj(${JSON.stringify(job)}) || { dailyRows: [] }).dailyRows.map(r => String(r.id)).sort().join(' ')`),
    row: (rid, job = 'job-a') => run(`JSON.parse(JSON.stringify((getProj(${JSON.stringify(job)}) || { dailyRows: [] }).dailyRows.find(r => String(r.id) === ${JSON.stringify(String(rid))}) || null))`),
    async load({ inventory = false } = {}) {
      // The page's own load of the list.
      await run('loadTruckingEntries()');
      run(`projectsList = ${JSON.stringify(['job-a', 'job-b'].map(id => ({ id, name: 'Test ' + id, bidItems: BIDS, dailyRows: [] })))};`);
      if (FEED) {
        await run(`(async () => { const s = _drNextSeq(); const d = await drGetAll({ since: '2026-01-01', asOf: true });
          if (_drFeedCursor === null && typeof d.asOf === 'string') _drFeedCursor = d.asOf;
          _drApplyFeed(d.rows, [], s, { load: true, now: true, whole: _drJobs().map(p => p.id) }); })()`);
      } else {
        const d = await run(`drGetAll({ since: '2026-01-01' })`);
        run('projectsList').forEach(p => { p.dailyRows = d.rows.filter(r => r._projectId === p.id); });
      }
      if (inventory) {
        const i = await call('GET', `/api/data/${INV_KEY}`, null, who);
        ctx.__inv = (i.body && i.body.value) || [];
        run('inventoryEntries = __inv; _inventoryLoaded = true;');
      }
      sent.length = 0; answers.length = 0;
      run('renderTruckingTab()');
    },
    // A person types in a ticket's box: an input event per keystroke, the cursor staying there.
    async type(id, field, value, { each = 0 } = {}) {
      let b = box(id, field);
      if (!b) { b = boxFor(id, field); boxes.push(b); }
      document.activeElement = b;
      const steps = each ? [...String(value)].map((_, i) => String(value).slice(0, i + 1)) : [String(value)];
      for (const v of steps) {
        b.value = v;
        fire('input', b);
        if (each) await wait(each);
      }
    },
    // The cursor leaves the tab's boxes.
    leave() { document.activeElement = null; fire('focusout', root); },
    // The box left as a browser does: its change event (the value changed since it took the cursor), then focusout.
    blur(id, field) {
      const b = box(id, field);
      if (b) fire('change', b);
      document.activeElement = null; fire('focusout', root);
    },
    // A pick: the job or sub code picker (its value in data-cb-value), the driver, truck or status.
    pick(id, field, value, cbValue) {
      const t = boxFor(id, field);
      t.value = value == null ? '' : String(value);
      if (cbValue !== undefined) t.dataset.cbValue = cbValue;
      fire('change', t);
    },
    poll: () => run('__pollTrucking()'),
    pollInventory: () => run('__pollInventory()'),
    feed: () => run(`typeof _pollDailyRows === 'function' ? _pollDailyRows() : Promise.resolve()`),
    // The page left: true when it asked first.
    leavePrompt() {
      let asked = false;
      const ev = { type: 'beforeunload', preventDefault() { asked = true; }, returnValue: undefined };
      winListeners.filter(x => x.t === 'beforeunload').forEach(x => x.f(ev));
      return asked || (ev.returnValue !== undefined && ev.returnValue !== null);
    },
    posts: (from = 0) => sent.slice(from).filter(s => s.method === 'POST' && /^\/api\/trucking/.test(s.url)),
    listPuts: (from = 0) => sent.slice(from).filter(s => s.method === 'PUT' && /^\/api\/trucking/.test(s.url)),
    listReads: (from = 0) => sent.slice(from).filter(s => s.method === 'GET' && /^\/api\/trucking/.test(s.url)),
    rowWrites: (from = 0) => sent.slice(from).filter(s => s.method !== 'GET' && /^\/api\/daily-rows/.test(s.url)),
    noticeText: () => notices.map(n => n.text).join(' | '),
    missing: () => missingGlobals(logs),
    async settle(ms = 15000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        await wait(10);
        const owed = OPS ? run('_trOpsOwed()') : 0;
        if (!inflight.size && !owed && !Object.keys(run('_drRowWrites')).length && !Object.keys(run('_drSavePending || {}')).length) {
          await wait(30);
          if (!inflight.size && !(OPS ? run('_trOpsOwed()') : 0)) return true;
        }
      }
      return false;
    },
  };
  return api;
}

let section_n = 0;
// TICKET_OPS_ONLY=12,13 runs those sections alone.
const ONLY = process.env.TICKET_OPS_ONLY ? process.env.TICKET_OPS_ONLY.split(',').map(x => x.trim()) : null;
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
// A held request's arrival, as a check: false after 6 s (a page that never sends it).
async function came(go, what) {
  const yes = await Promise.race([go.came.then(() => true), wait(6000).then(() => false)]);
  ok(what, yes);
  return yes;
}
// A login's level on this division changed after its page loaded ('{}': no access).
const setLevel = (who, level) => q('UPDATE users SET division_roles = $2::jsonb WHERE company_code = $1 AND username = $3',
  [CO, JSON.stringify(level ? { [D]: level } : {}), PEOPLE[who][0]]);

(async () => {
  await setUp();
  console.log(`(page: ${FILE}, build ${REV}${OPS ? '' : ' — no TICKET OPS block'}; division ${D})`);

  await section('[1] typing "123" in a ticket\'s loads: one set after the pause, no daily-row write, no whole list', async () => {
    const A = page('l2');
    await A.load();
    await A.type('t1', 'loads', '123', { each: 120 });
    await wait(200);
    ok('nothing is sent while typing (no PUT of the list, no row write, no op)', A.sent.filter(s => s.method !== 'GET').length === 0,
      A.sent.map(s => s.method + ' ' + s.url));
    await wait(900);
    await A.settle();
    const ps = A.posts();
    ok('one op after the pause: a set of {loads: "123"}, with a request id', ps.length === 1 && ps[0].body.op === 'set' && ps[0].body.id === 't1'
      && fieldsOf(ps[0]) === '{"loads":"123"}' && /^tab\./.test(ps[0].body.rid || ''), ps.map(s => s.body));
    ok('  and nothing else: no daily-row write, no whole list (counted at the stub)', A.rowWrites().length === 0 && A.listPuts().length === 0
      && A.sent.filter(s => s.method !== 'GET').length === 1, A.sent.map(s => s.method + ' ' + s.url));
    const t1 = await stored('t1'), r = await rowById('lk1');
    ok('  stored: the ticket\'s loads 123, its cost row\'s quantity 123', t1 && t1.loads === '123' && r && r.quantity === 123, [t1, r]);
    ok('  this page\'s Daily Tracking row shows 123 (the answer\'s row)', Number((A.row('lk1') || {}).quantity) === 123, A.row('lk1'));
    ok('  the ticket\'s box still holds what was typed', A.box('t1', 'loads') && A.box('t1', 'loads').value === '123');
    ok('  no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[2] two tabs change two tickets at once: both stored; one ticket, two fields: both kept; the same field: the later save wins', async () => {
    const A = page('l2'), B = page('l2b');
    await A.load(); await B.load();
    await A.type('t1', 'notes', 'from A');
    await B.type('t2', 'hours', '5');
    A.leave(); B.leave();
    await A.settle(); await B.settle();
    let t1 = await stored('t1'), t2 = await stored('t2');
    ok('tab A\'s change of ticket 1 and tab B\'s of ticket 2 are both stored', t1.notes === 'from A' && t2.hours === '5', [t1, t2]);
    await A.type('t3', 'material_hauled', 'Gravel');
    await B.type('t3', 'hours', '9');
    A.leave(); B.leave();
    await A.settle(); await B.settle();
    const t3 = await stored('t3');
    ok('one ticket, two fields from two tabs: both kept', t3.material_hauled === 'Gravel' && t3.hours === '9', t3);
    ok('  its cost row took the hours', (await rowById('lk3')).hours === 9, await rowById('lk3'));
    await A.type('t2', 'loads', '7'); A.leave(); await A.settle();
    await B.type('t2', 'loads', '8'); B.leave(); await B.settle();
    t2 = await stored('t2');
    ok('the same field from two tabs: the later save wins', t2.loads === '8', t2);
    await A.poll(); await A.settle();
    ok('  and tab A shows it at its next read', (A.ticket('t2') || {}).loads === '8', A.ticket('t2'));
    t1 = await stored('t1');
    ok('  nothing else lost (ticket 1\'s notes, ticket 2\'s hours)', t1.notes === 'from A' && t2.hours === '5', [t1, t2]);
  });

  await section('[3] a job change: the job alone; the new row id and empty codes; the rows move in Daily Tracking through the feed block', async () => {
    const A = page('l3');
    await A.load();
    ok('(the page holds ticket 1\'s row on Job A)', Boolean(A.row('lk1')), A.rows());
    // A feed read sent before the change and answered after it, still holding
    // lk1 on Job A (written since the page's load, so the feed carries it).
    await touchRow('lk1');
    const late = A.hold(url => /changedSince=/.test(url));
    const feeding = A.feed();
    await late.came;
    A.pick('t1', 'project_id', 'Test Job B', 'job-b');
    await A.settle();
    const ps = A.posts();
    ok('one op: a set of the job alone (the codes are the server\'s to clear)', ps.length === 1 && fieldsOf(ps[0]) === '{"project_id":"job-b"}', ps.map(s => s.body));
    ok('  no daily-row write from the page (no DELETE of the old row, no POST of a new one)', A.rowWrites().length === 0,
      A.rowWrites().map(s => s.method + ' ' + s.url));
    const t1 = await stored('t1');
    ok('  stored: a new row id made by the server, the codes cleared; the old row gone', t1 && /^tr-/.test(String(t1.tr_row_id))
      && t1.cost_code === '' && t1.sub_code === '' && !(await rowById('lk1')), [t1, await rowById('lk1')]);
    const nr = t1 && await rowById(t1.tr_row_id);
    ok('  the new row is on Job B with empty codes', nr && nr.project_id === 'job-b' && !nr.cost_code && !nr.sub_code, nr);
    const mine = A.ticket('t1');
    ok('the page\'s ticket: the server\'s row id, empty codes', mine && String(mine.tr_row_id) === String(t1.tr_row_id) && mine.cost_code === '' && mine.sub_code === '', mine);
    ok('  the sub code box emptied', A.document.getElementById('tr-subcode-cell-t1').input.value === '');
    const onB = A.row(t1.tr_row_id, 'job-b');
    ok('  Daily Tracking: the old row off Job A, the new row on Job B with empty codes', !A.row('lk1') && onB && !onB.cost_code && !onB.sub_code,
      [A.rows('job-a'), A.rows('job-b'), onB]);
    late();
    await feeding; await A.settle();
    ok('the feed\'s answer read before the change does not undo it (lk1 not back on Job A, the new row kept on Job B)',
      !A.row('lk1') && Boolean(A.row(t1.tr_row_id, 'job-b')), [A.rows('job-a'), A.rows('job-b')]);
    await A.feed(); await A.settle();
    ok('  nor does the next one', !A.row('lk1') && Boolean(A.row(t1.tr_row_id, 'job-b')), [A.rows('job-a'), A.rows('job-b')]);
    // A Daily Tracking edit of the new row still owed, then a ticket change that rewrites the row.
    A.run(`(() => { const r = getProj('job-b').dailyRows.find(x => String(x.id) === ${JSON.stringify(String(t1.tr_row_id))}); r.employee = 'Test Driver Typed'; drPutDebounced(r.id, r); })()`);
    await A.type('t1', 'loads', '6'); A.leave();
    await wait(300);
    ok('a Daily Tracking edit of the row still owed is not written over by the ticket\'s answer',
      (A.row(t1.tr_row_id, 'job-b') || {}).employee === 'Test Driver Typed', A.row(t1.tr_row_id, 'job-b'));
    await wait(2200); await A.settle();
    const r2 = await rowById(t1.tr_row_id);
    ok('  and lands: the later save wins', r2 && r2.employee === 'Test Driver Typed', r2);
    ok('  the ticket\'s loads stored', (await stored('t1')).loads === '6', await stored('t1'));
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[4] levels: level 1, level 2, level 3' + (PG.sales ? ' and sales' : '') + ': what each sends and is shown', async () => {
    // Level 1: a cell edit lands.
    const L1 = page('l1');
    await L1.load();
    await L1.type('t1', 'hours', '4'); L1.leave(); await L1.settle();
    ok('level 1: an hours edit is one set, and lands (ticket and row)', L1.posts().length === 1 && fieldsOf(L1.posts()[0]) === '{"hours":"4"}'
      && (await stored('t1')).hours === '4' && (await rowById('lk1')).hours === 4, [L1.sent.map(s => s.method + ' ' + s.url), await stored('t1')]);
    ok('  no row write and no whole list', L1.rowWrites().length === 0 && L1.listPuts().length === 0, L1.sent.map(s => s.method + ' ' + s.url));
    // Level 2: the status alone, the server's who and when.
    const L2 = page('l2');
    await L2.load();
    L2.pick('t2', 'status', 'approved');
    await L2.settle();
    let ps = L2.posts();
    ok('level 2: a status change is a set of the status alone', ps.length === 1 && fieldsOf(ps[0]) === '{"status":"approved"}', ps.map(s => s.body));
    const s2 = await stored('t2'), m2 = L2.ticket('t2');
    ok('  the page shows the server\'s who and when', s2.status === 'approved' && s2.status_changed_by && s2.status_changed_at
      && m2.status_changed_by === s2.status_changed_by && m2.status_changed_at === s2.status_changed_at
      && L2.cell('tr-status-meta-t2').textContent.indexOf(s2.status_changed_by) === 0, [s2, m2, L2.cell('tr-status-meta-t2').textContent]);
    // Level 2: a truck picked: the type alone, the server's price taken.
    let from = L2.sent.length;
    L2.pick('t2', 'truck_type', 'Tri-Axle 12');
    await L2.settle();
    ps = L2.posts(from);
    ok('level 2: a truck picked is a set of the type alone', ps.length === 1 && fieldsOf(ps[0]) === '{"truck_type":"Tri-Axle 12"}', ps.map(s => s.body));
    ok('  the server prices it from the list (95), and the page shows that rate', (await stored('t2')).rate === '95'
      && L2.ticket('t2').rate === '95' && L2.box('t2', 'rate') && L2.box('t2', 'rate').value === '95', [await stored('t2'), L2.ticket('t2'), L2.box('t2', 'rate') && L2.box('t2', 'rate').value]);
    ok('  its total shows rate × hours', L2.cell('tr-tot-t2').textContent === fmt2(95 * 8), L2.cell('tr-tot-t2').textContent);
    // Level 3: the type and the list's rate.
    const L3 = page('l3');
    await L3.load();
    L3.pick('t1', 'truck_type', 'Tri-Axle 12');
    await L3.settle();
    ps = L3.posts();
    ok('level 3: a truck picked sends the type and the list\'s rate', ps.length === 1 && fieldsOf(ps[0]) === '{"truck_type":"Tri-Axle 12","rate":"95"}', ps.map(s => s.body));
    ok('  stored, and on its cost row', (await stored('t1')).rate === '95' && (await rowById('lk1')).rate === 95, [await stored('t1'), await rowById('lk1')]);
    if (!PG.sales) { ok('(sales is no access in this division: its checks run on Turf and Paving)', true); return; }
    const S = page('sales');
    await S.load();
    ok('(sales reads the list without rates)', S.tickets().every(t => !('rate' in t) && !('rate_was' in t)), S.tickets());
    const rateBefore = (await stored('t3')).rate;
    await S.type('t3', 'hours', '6'); S.leave(); await S.settle();
    from = S.sent.length;
    S.pick('t3', 'truck_type', 'Tri-Axle 12');
    await S.settle();
    ps = S.posts();
    ok('sales: an hours edit is one set of the hours; a truck picked, one set of the type alone', ps.length === 2 && fieldsOf(ps[0]) === '{"hours":"6"}'
      && fieldsOf(ps[1]) === '{"truck_type":"Tri-Axle 12"}', ps.map(s => s.body));
    ok('  no request carries a rate', S.sent.every(s => !s.body || !JSON.stringify(s.body).match(/"rate(_was)?"\s*:/)), S.sent.map(s => s.body));
    const st = await stored('t3');
    ok('  the hours stored, the rate the server\'s own (the list\'s for the new truck, never one from this page)', st.hours === '6' && st.rate === '95' && rateBefore === '100', [st, rateBefore]);
    ok('  the page holds no rate after the answers (sales never sees one)', S.tickets().every(t => !('rate' in t) && !('rate_was' in t)), S.tickets());
    ok('  no answer it was sent carries a rate', S.answers.every(a => !/"rate(_was)?"\s*:/.test(JSON.stringify(a.body && a.body.ticket || {}))), S.answers.map(a => a.body && a.body.ticket));
  });

  await section('[5] a poll while an op is out keeps the page\'s copy; the leave prompt asks with an op waiting or out', async () => {
    const A = page('l2');
    await A.load();
    // Waiting: typed, the pause not over.
    await A.type('t2', 'notes', 'waiting');
    ok('the leave prompt asks while a change is waiting', A.leavePrompt() === true);
    await A.settle();
    ok('  (it went as the page was left, and was stored)', (await stored('t2')).notes === 'waiting', await stored('t2'));
    // Out: held before the server sees it.
    const go = A.hold((url, method) => method !== 'GET' && /^\/api\/trucking/.test(url), { before: true });
    await A.type('t2', 'hours', '11'); A.leave();
    await go.came;
    await other.set('t2', { material_hauled: 'Sand' });
    await A.poll();
    ok('a read of the list while the change is out keeps the page\'s copy (hours 11)', (A.ticket('t2') || {}).hours === '11', A.ticket('t2'));
    ok('  the leave prompt asks while it is out', A.leavePrompt() === true);
    go();
    await A.settle();
    const t2 = await stored('t2');
    ok('once answered: stored, beside the other person\'s change (both kept)', t2.hours === '11' && t2.material_hauled === 'Sand', t2);
    ok('  and the page does not ask before it is left', A.leavePrompt() === false);
    await A.poll(); await A.settle();
    ok('  the next read shows the other person\'s change too', (A.ticket('t2') || {}).material_hauled === 'Sand' && A.ticket('t2').hours === '11', A.ticket('t2'));
  });

  await section('[6] the fallback: the POST answered 405: today\'s whole list and row writes', async () => {
    const A = page('l2');
    await A.load();
    A.stand((url, method) => (method === 'POST' && /^\/api\/trucking/.test(url) ? { statusCode: 405, body: { error: 'Method not allowed' } } : null));
    await A.type('t1', 'loads', '77'); A.leave();
    await wait(300); await A.settle();
    const posts = A.answers.filter(a => a.method === 'POST' && /^\/api\/trucking/.test(a.url));
    ok('(the op was sent and answered 405)', posts.length === 1 && posts[0].status === 405, A.answers.map(a => [a.method, a.url, a.status]));
    ok('the edit is saved by the whole list PUT and the row\'s PUT', A.listPuts().length >= 1 && A.rowWrites().some(s => s.method === 'PUT' && /id=lk1/.test(s.url)),
      A.sent.map(s => s.method + ' ' + s.url));
    ok('  stored: loads 77, its row\'s quantity 77', (await stored('t1')).loads === '77' && (await rowById('lk1')).quantity === 77, [await stored('t1'), await rowById('lk1')]);
    const from = A.sent.length;
    A.pick('t1', 'project_id', 'Test Job B', 'job-b');
    await wait(300); await A.settle();
    const w = A.sent.slice(from);
    ok('then a job change: no op, today\'s DELETE of the old row, POST of the new and the whole list',
      !A.posts(from).length && w.some(s => s.method === 'DELETE' && /id=lk1/.test(s.url)) && w.some(s => s.method === 'POST' && /^\/api\/daily-rows/.test(s.url))
      && w.some(s => s.method === 'PUT' && /^\/api\/trucking/.test(s.url)), w.map(s => s.method + ' ' + s.url));
    const t1 = await stored('t1');
    ok('  stored: Job B, linked to the row the page posted there', t1.project_id === 'job-b' && t1.tr_row_id && (await rowById(t1.tr_row_id) || {}).project_id === 'job-b' && !(await rowById('lk1')),
      [t1, await rowById(t1.tr_row_id)]);
  });

  await section('[7] P-BR-P-4: the page\'s own save, then the minute\'s read: only stamps differ: taken on, nothing drawn', async () => {
    const A = page('l2');
    await A.load();
    await A.type('t1', 'hours', '6'); A.leave();
    await wait(300); await A.settle();
    await wait(50);
    const drawn = A.calls.drawn;
    A.scroller.scrollLeft = 640;
    await A.poll();
    const st = (await getKey(TRUCK_KEY)).map(t => [t.id, t._l, t._t].join(':')).join(' ');
    const mine = A.tickets().map(t => [t.id, t._l, t._t].join(':')).join(' ');
    ok('the read after its own change draws nothing (no redraw, the table not scrolled back)', A.calls.drawn === drawn && A.scroller.scrollLeft === 640,
      { drawn: A.calls.drawn - drawn, scrollLeft: A.scroller.scrollLeft });
    ok('  the server\'s stamps taken onto its tickets by id (so the next read matches)', st === mine, { stored: st, page: mine });
    const drawn2 = A.calls.drawn;
    await A.poll();
    ok('  the next read draws nothing either', A.calls.drawn === drawn2);
    await other.set('t3', { notes: 'from elsewhere' });
    A.scroller.scrollLeft = 640;
    await A.poll();
    ok('a real change is drawn', A.calls.drawn > drawn2 && (A.ticket('t3') || {}).notes === 'from elsewhere', [A.calls.drawn, A.ticket('t3')]);
    ok('  keeping the table\'s sideways scroll', A.scroller.scrollLeft === 640, A.scroller.scrollLeft);
    // The inventory (level 3): its own whole save, then the read.
    const I = page('l3');
    await I.load({ inventory: true });
    I.run(`activeTab = 'inventory'; inventoryEntries.find(e => e.id === 'n2').bags_produced = '6'; saveInventoryEntries();`);
    await I.settle(); await wait(50);
    const stamped = ((await getKey(INV_KEY)) || []).every(e => e._l);
    I.invScroller.scrollLeft = 320;
    const invDrawn = I.calls.invDrawn;
    await I.pollInventory();
    ok('(the inventory\'s whole save stamped every entry)', stamped, await getKey(INV_KEY));
    ok('the inventory read after its own save draws nothing', I.calls.invDrawn === invDrawn && I.invScroller.scrollLeft === 320, { drawn: I.calls.invDrawn - invDrawn });
    ok('  its stamps taken on', JSON.stringify(I.run('inventoryEntries.map(e => e._l)')) === JSON.stringify(((await getKey(INV_KEY)) || []).map(e => e._l)));
  });

  await section('[8] P-BR-P-7: a ticket deleted on another screen leaves the page with a plain line, never silently', async () => {
    const A = page('l3');
    await A.load({ inventory: true });
    // The whole list's save (the sub code's bulk path; every edit on build 9) carrying an edit of t1, deleted elsewhere.
    await other.remove('t1');
    ok('(ticket 1 deleted on another screen)', !(await stored('t1')));
    A.run(`truckingEntries.find(t => t.id === 't1').notes = 'kept here'; saveTruckingEntries();`);
    await A.settle(); await wait(50);
    const put = A.answers.find(a => a.method === 'PUT' && /^\/api\/trucking/.test(a.url));
    ok('(the whole save answered 200 with deleted: ["t1"])', put && put.status === 200 && JSON.stringify(put.body.deleted) === '["t1"]', put && [put.status, put.body]);
    ok('the page says so: "' + GONE_LIST('TR-0001') + '"', A.notices.some(n => n.text === GONE_LIST('TR-0001')), A.notices);
    ok('  ticket 1 is off the page\'s list, and stays deleted', !A.ticket('t1') && !(await stored('t1')), A.tickets().map(t => t.id));
    // A change of t2, deleted elsewhere since this page read it.
    await other.remove('t2');
    await A.type('t2', 'notes', 'too late'); A.leave();
    await wait(300); await A.settle();
    ok('a change of a ticket deleted on another screen: "' + GONE_SET('TR-0002') + '"', A.notices.some(n => n.text === GONE_SET('TR-0002')), A.notices);
    ok('  ticket 2 is off the page\'s list, and stays deleted', !A.ticket('t2') && !(await stored('t2')), A.tickets().map(t => t.id));
    ok('  the page\'s list and its kept copy agree', JSON.stringify(A.tickets().map(t => t.id)) === JSON.stringify(['t3']), A.tickets().map(t => t.id));
    // The inventory's whole save carrying an edit of n1, deleted elsewhere.
    const rm = await other.invRemove('n1');
    ok('(inventory entry INV-0007 deleted on another screen)', rm.statusCode === 200, [rm.statusCode, rm.body]);
    A.run(`inventoryEntries.find(e => e.id === 'n1').bags_produced = '9'; saveInventoryEntries();`);
    await A.settle(); await wait(50);
    const ip = A.answers.find(a => a.method === 'PUT' && a.url === `/api/data/${INV_KEY}`);
    ok('(the inventory\'s whole save answered 200 with deleted: ["n1"])', ip && ip.status === 200 && JSON.stringify(ip.body.deleted) === '["n1"]', ip && [ip.status, ip.body]);
    ok('the page says so: "' + GONE_INV('INV-0007') + '"', A.notices.some(n => n.text === GONE_INV('INV-0007')), A.notices);
    ok('  INV-0007 is off the page\'s list, INV-0008 kept', A.run(`inventoryEntries.map(e => e.id).join(' ')`) === 'n2', A.run('inventoryEntries.map(e => e.id)'));
  });

  await section('[9] a lost answer: sent again under the same request id, made once', async () => {
    const A = page('l2');
    await A.load();
    A.lose((url, method) => method === 'POST' && /^\/api\/trucking/.test(url), 1);
    await A.type('t2', 'notes', 'again'); A.leave();
    await wait(3000); await A.settle();
    const ps = A.posts();
    ok('sent twice, under one request id', ps.length === 2 && ps[0].body.rid === ps[1].body.rid, ps.map(s => s.body));
    const rep = A.answers.filter(a => a.method === 'POST')[1];
    ok('  the second answered as the change already made', rep && rep.status === 200 && (rep.body.replayed === true || rep.body.ok === true), rep && rep.body);
    ok('  stored once', (await stored('t2')).notes === 'again', await stored('t2'));
    ok('  and the page holds no op owed', A.hasOps && !A.run('_trOpsOwed()') && A.leavePrompt() === false);
  });

  await section('[10] add and remove: one op each; the cost row on and off Daily Tracking through the feed block', async () => {
    const A = page('l2');
    await A.load();
    A.run('addTR()');
    const id = A.run('truckingEntries[truckingEntries.length - 1].id');
    await A.settle();
    let ps = A.posts();
    ok('add: one op (add), no whole list', ps.length === 1 && ps[0].body.op === 'add' && ps[0].body.id === id && A.listPuts().length === 0,
      A.sent.map(s => s.method + ' ' + s.url));
    const sNew = await stored(id);
    ok('  stored, with the server\'s number, which the page shows', sNew && /^TR-\d{4}$/.test(sNew.tr_number) && (A.ticket(id) || {}).tr_number === sNew.tr_number,
      [sNew, A.ticket(id)]);
    A.pick(id, 'project_id', 'Test Job A', 'job-a');
    await A.settle();
    const withRow = await stored(id);
    ok('  given a job: its row made by the server, and on this page\'s Job A', withRow && withRow.tr_row_id && Boolean(await rowById(withRow.tr_row_id))
      && Boolean(A.row(withRow.tr_row_id)), [withRow, A.rows()]);
    const from = A.sent.length;
    A.run(`deleteTR(${JSON.stringify(id)})`);
    await A.settle();
    ps = A.posts(from);
    ok('remove: one op (remove)', ps.length === 1 && ps[0].body.op === 'remove' && ps[0].body.id === id, ps.map(s => s.body));
    ok('  no row write and no whole list from the page', A.rowWrites(from).length === 0 && A.listPuts(from).length === 0, A.sent.slice(from).map(s => s.method + ' ' + s.url));
    ok('  gone on the server with its row', !(await stored(id)) && !(await rowById(withRow.tr_row_id)));
    ok('  off the page\'s list, its row off Daily Tracking, marked deleted there', !A.ticket(id) && !A.row(withRow.tr_row_id)
      && A.run(`_deletedRowIds.has(${JSON.stringify(String(withRow.tr_row_id))})`), A.rows());
    await A.feed(); await A.poll(); await A.settle();
    ok('  and the next reads do not bring either back', !A.ticket(id) && !A.row(withRow.tr_row_id), [A.tickets().map(t => t.id), A.rows()]);
  });

  await section('[11] a row a ticket links, deleted in Daily Tracking (here, or on another screen): the ticket ends as the server\'s, no row put back', async () => {
    const A = page('l3');
    await A.load();
    // The ✕ here on lk1 (ticket 1's row).
    A.run(`(() => { const p = getProj('job-a'); const at = p.dailyRows.findIndex(r => String(r.id) === 'lk1'); const row = p.dailyRows[at];
      p.dailyRows.splice(at, 1); _drRemoveRow(row, 'job-a', at); })()`);
    await A.settle();
    ok('the ✕ here: the row gone, the page\'s ticket unlinked at once, no whole list', !(await rowById('lk1')) && A.ticket('t1').tr_row_id == null
      && A.listPuts().length === 0, [A.ticket('t1'), A.sent.map(s => s.method + ' ' + s.url)]);
    ok('  as the server\'s', (await stored('t1')).tr_row_id == null, await stored('t1'));
    await A.type('t1', 'loads', '9'); A.leave(); await A.settle();
    ok('  its next change stored; no row put back', (await stored('t1')).loads === '9' && !(await rowById('lk1')) && !A.row('lk1'), [await stored('t1'), A.rows()]);
    // lk3 (ticket 3's row) deleted on another screen; this page's feed takes it off.
    await other.rowRemove('lk3');
    await A.feed(); await A.settle();
    ok('another screen deletes ticket 3\'s row: this page\'s feed takes it off Daily Tracking', !A.row('lk3'), A.rows());
    await A.poll(); await A.settle();
    ok('  the next read of the list leaves the page\'s ticket unlinked, as the server\'s', A.ticket('t3').tr_row_id == null && (await stored('t3')).tr_row_id == null,
      [A.ticket('t3'), await stored('t3')]);
    await A.type('t3', 'hours', '7'); A.leave(); await A.settle();
    ok('  its next change stored; no row put back', (await stored('t3')).hours === '7' && !(await rowById('lk3')) && !A.row('lk3'), [await stored('t3'), A.rows()]);
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  // ── Review findings on build 10 (each fails on 9dde8f90's pages) ────────
  const trWrite = (url, method) => method === 'POST' && /^\/api\/trucking/.test(url);
  const trRead = (url, method) => method === 'GET' && /^\/api\/trucking/.test(url);
  const rowPut = rid => (url, method) => method === 'PUT' && /^\/api\/daily-rows/.test(url) && url.includes('id=' + rid);

  await section('[12] R a ticket change while its cost row\'s own Daily Tracking save is owed: the row ends with the ticket\'s values (O-1, F1)', async () => {
    // W1: the op's answer lost after the server made it; the row edited in Daily Tracking before the op is sent again.
    let A = page('l2');
    await A.load();
    A.lose(trWrite, 1);
    await A.type('t1', 'hours', '10'); A.leave();
    await wait(150);
    A.dtEdit('lk1', 'employee', 'Test Driver Typed');
    await wait(4000); await A.settle();
    let t1 = await stored('t1'), r = await rowById('lk1');
    ok('answer lost, the row edited meanwhile: the ticket\'s hours (10) on the ticket and its row, the row\'s edit kept',
      t1.hours === '10' && r && r.hours === 10 && r.employee === 'Test Driver Typed', [t1.hours, r]);
    await A.feed(); await A.settle();
    ok('  this page\'s row after the next feed read: 10, as stored', Number((A.row('lk1') || {}).equip_hours) === 10, A.row('lk1'));
    // W1b: the op's answer slow; the row edited meanwhile.
    await seed();
    A = page('l2');
    await A.load();
    let go = A.hold(trWrite);
    await A.type('t1', 'hours', '10'); A.leave();
    await go.came;
    A.dtEdit('lk1', 'employee', 'Test Driver Typed');
    await wait(1500);
    go(); await A.settle();
    r = await rowById('lk1');
    ok('answer slow, the row edited meanwhile: the row carries the ticket\'s hours (10) and the row\'s edit', r && r.hours === 10 && r.employee === 'Test Driver Typed', r);
    // W2 and W3: offline, the ticket's hours and then the row's edit; back online in either order.
    for (const opFirst of [true, false]) {
      await seed();
      A = page('l2');
      await A.load();
      A.offline(() => true);
      await A.type('t1', 'hours', '10'); A.leave();
      await wait(100);
      A.dtEdit('lk1', 'employee', 'Test Driver Typed');
      await wait(2500);
      A.offline(null);
      if (opFirst) { A.fireWin('online'); await wait(300); await A.run('_walReplay()'); }
      else { await A.run('_walReplay()'); A.fireWin('online'); }
      await wait(500); await A.settle();
      t1 = await stored('t1'); r = await rowById('lk1');
      ok(`offline, then back with ${opFirst ? 'the op first, then the kept row save' : 'the kept row save first, then the op'}: ticket and row at 10 hours, the row's edit kept`,
        t1.hours === '10' && r && r.hours === 10 && r.employee === 'Test Driver Typed', [t1.hours, r]);
    }
    // PEND3 (level 3): the row's save fails and is kept to send again; the ticket's rate changed; the kept save sent again.
    await seed();
    A = page('l3');
    await A.load();
    A.offline(rowPut('lk1'));
    A.dtEdit('lk1', 'quantity', '4');
    await wait(900); await A.settle();
    ok('(the row\'s save failed and is kept to send again)', Boolean(A.run(`_walRead()['put_lk1']`)) && !Object.keys(A.run('_drRowWrites')).length,
      A.run('Object.keys(_walRead())'));
    await A.type('t1', 'rate', '120'); A.leave();
    await wait(300); await A.settle(4000);
    ok('(the ticket\'s rate stored, its row priced)', (await stored('t1')).rate === '120' && (await rowById('lk1')).rate === 120, await rowById('lk1'));
    A.offline(null);
    await A.run('_walReplay()');
    await wait(300); await A.settle();
    t1 = await stored('t1'); r = await rowById('lk1');
    ok('the kept row save sent again: the row keeps the ticket\'s rate (120) and its own quantity (4)', t1.rate === '120' && r.rate === 120 && r.quantity === 4, [t1.rate, r]);
    // PEND (level 3): the row's save reaches the server after the ticket's change (held before the server).
    await seed();
    A = page('l3');
    await A.load();
    go = A.hold(rowPut('lk1'), { before: true });
    A.dtEdit('lk1', 'quantity', '4');
    await go.came;
    await A.type('t1', 'rate', '120'); A.leave();
    await wait(1200);
    go(); await A.settle();
    t1 = await stored('t1'); r = await rowById('lk1');
    ok('the row\'s save lands after the ticket\'s: the row keeps the ticket\'s rate (120) and its own quantity (4)', t1.rate === '120' && r.rate === 120 && r.quantity === 4, [t1.rate, r]);
    // PEND2 (level 2, no money): the row's save slow; the ticket's loads changed; then the row edited again.
    await seed();
    A = page('l2');
    await A.load();
    go = A.hold(rowPut('lk1'));
    A.dtEdit('lk1', 'equip_hours', '6');
    await go.came;
    await A.type('t1', 'loads', '15'); A.leave();
    await wait(1200);
    go(); await A.settle();
    A.dtEdit('lk1', 'equip_hours', '7');
    await wait(1000); await A.settle();
    t1 = await stored('t1'); r = await rowById('lk1');
    ok('level 2: the row edited again after a slow save: it keeps the ticket\'s loads (15)', t1.loads === '15' && r.quantity === 15 && r.hours === 7, [t1.loads, r]);
    ok('  no money key put on this page\'s row below level 3', !('equip_unit_cost' in (A.row('lk1') || {})), A.row('lk1'));
    // A save of the row that never answers: the set waits once, as a DELETE of the row would (2 s here), then goes.
    await seed();
    A = page('l2');
    await A.load();
    go = A.hold(rowPut('lk1'), { before: true });
    A.dtEdit('lk1', 'equip_hours', '6');
    await go.came;
    const from = A.sent.length;
    await A.type('t1', 'loads', '16'); A.leave();
    await wait(1000);
    ok('a save of its row out: the set waits', !A.posts(from).length, A.posts(from).map(s => s.body));
    await wait(1800);
    ok('  a save that does not answer: the set goes after the wait, once', A.posts(from).length === 1 && A.posts(from)[0].body.fields.loads === '16',
      A.posts(from).map(s => s.body));
    go(); await A.settle();
    t1 = await stored('t1'); r = await rowById('lk1');
    ok('  stored: the ticket\'s loads (16) on the ticket', t1.loads === '16', [t1.loads, r]);
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[13] R the page left with a field typed behind an op that is out: it is sent (O-2)', async () => {
    let A = page('l2');
    await A.load();
    let go = A.hold(trWrite, { before: true });
    await A.type('t1', 'loads', '6'); A.leave();
    await go.came;
    await A.type('t1', 'hours', '9');
    ok('the leave prompt asks', A.leavePrompt());
    A.fireWin('pagehide');
    await wait(50);
    const carried = A.sent.filter(s => s.method === 'POST' && s.body && s.body.fields && s.body.fields.hours === '9');
    ok('the hours typed go before the page is gone, as keepalive', carried.length === 1 && carried[0].keepalive, A.posts().map(s => [s.body.fields, s.keepalive]));
    go(); await A.settle();
    let t1 = await stored('t1');
    ok('  stored: loads 6 and hours 9', t1.loads === '6' && t1.hours === '9', t1);
    // An op whose answer was lost (waiting to be sent again), a field typed behind it.
    await seed();
    A = page('l2');
    await A.load();
    A.offline(trWrite);
    await A.type('t1', 'loads', '6'); A.leave();
    await wait(300);
    await A.type('t1', 'hours', '9');
    A.offline(null);
    const from = A.sent.length;
    A.fireWin('pagehide');
    const left = A.sent.slice(from).filter(s => s.method === 'POST' && s.keepalive);
    ok('an op lost and waiting, a field behind it: both go, as keepalive, as the page is left',
      left.some(s => s.body.fields && s.body.fields.hours === '9') && left.some(s => s.body.fields && s.body.fields.loads === '6'), A.posts(from).map(s => [s.body.fields, s.keepalive]));
    await wait(300); await A.settle();
    t1 = await stored('t1');
    ok('  stored: loads 6 and hours 9', t1.loads === '6' && t1.hours === '9', t1);
  });

  await section('[14] R a read sent before an op landed, then a whole save: another person\'s change of that ticket kept (O-3, F2 money)', async () => {
    // R1: the op held before the server; the read held; the op answered; another person changes the same ticket; the read lands.
    let A = page('l3');
    await A.load();
    let goOp = A.hold(trWrite, { before: true });
    await A.type('t2', 'notes', 'mine'); A.leave();
    await goOp.came;
    let goRead = A.hold(trRead, { before: true });
    let polling = A.poll();
    await goRead.came;
    goOp();
    await wait(400);
    ok('(the op answered)', A.ticket('t2').notes === 'mine' && !A.run('_trOpsOwed()'), A.ticket('t2'));
    ok('(another person changes ticket 2\'s material)', (await other.set('t2', { material_hauled: 'Sand' })).statusCode === 200);
    goRead(); await polling; await A.settle();
    A.run('saveTruckingEntries()'); await wait(200); await A.settle();
    let t2 = await stored('t2');
    ok('the whole save after it keeps the other person\'s material (Sand) and this page\'s notes', t2.material_hauled === 'Sand' && t2.notes === 'mine', t2);
    ok('  and this page shows Sand', A.ticket('t2').material_hauled === 'Sand', A.ticket('t2'));
    // X1 (level 2): every ticket stamped; this page's answer held while another login changes the rate and this page reads.
    await seed();
    await other.set('t2', { notes: 'stamped' });
    A = page('l2');
    await A.load();
    const go = A.hold(trWrite);
    await A.type('t1', 'loads', '6'); A.leave();
    await go.came;
    ok('(a level 3 login sets ticket 1\'s rate to 140)', (await other.set('t1', { rate: '140' })).statusCode === 200);
    await A.poll();
    go(); await A.settle();
    A.run('saveTruckingEntries()'); await wait(200); await A.settle();
    const t1 = await stored('t1'), r = await rowById('lk1');
    ok('the whole save after it keeps the other login\'s rate (140) on the ticket and its row, and this page\'s loads (6)',
      t1.rate === '140' && r.rate === 140 && t1.loads === '6', [t1, r]);
    ok('  this page shows rate 140', A.ticket('t1').rate === '140', A.ticket('t1'));
  });

  await section('[15] R level 2: a truck picked, then the old rate typed back: the typed rate is kept (F1 money)', async () => {
    const A = page('l2');
    await A.load();
    A.pick('t1', 'truck_type', 'Tri-Axle 12');
    await A.settle();
    const s1 = await stored('t1');
    ok('the pick: the list\'s rate (95), and no replaced rate kept (the page blanked it)', s1.rate === '95' && s1.rate_was === undefined, s1);
    await A.type('t1', 'rate', '100'); A.leave();
    await A.settle();
    const s2 = await stored('t1'), r = await rowById('lk1');
    ok('the old rate typed back (100): stored on the ticket and its row, and shown', s2.rate === '100' && r.rate === 100 && A.ticket('t1').rate === '100'
      && A.box('t1', 'rate').value === '100', [s2, r, A.ticket('t1').rate]);
  });

  await section('[16] R a job change refused: the code picked for that job is not saved on the old one (F3 money)', async () => {
    await putKey(PG.pre + 'project_job-c', { id: 'job-c', 'project-name': 'Test Job C', name: 'Test Job C', 'job-number': '9003', status: 'In Progress', archived: true,
      bidItems: [{ id: 'b9', cost_code: 'Haul', sub_code: 'Gravel', unit: 'TN', quantity: '10', unit_cost: '5' }] });
    const A = page('l3');
    await A.load();
    const go = A.hold(trWrite, { before: true });
    A.pick('t1', 'project_id', 'Test Job C', 'job-c');
    await go.came;
    A.pick('t1', 'sub_code_sel', 'Haul / Gravel', 'Haul||Gravel');
    go(); await A.settle(); await wait(200); await A.settle();
    const t1 = await stored('t1'), r = await rowById('lk1');
    ok('stored: still on Job A with its own code (Haul / Stone), its row too', t1.project_id === 'job-a' && t1.sub_code === 'Stone' && r && r.sub_code === 'Stone',
      [t1, r, A.posts().map(s => s.body.fields)]);
    const mine = A.ticket('t1');
    ok('  the page shows the same (job, codes, row)', mine.project_id === 'job-a' && mine.cost_code === 'Haul' && mine.sub_code === 'Stone' && mine.tr_row_id === 'lk1', mine);
    ok('  a line in the server\'s words', /was not saved: This job is archived/.test(A.noticeText()), A.notices);
    await q('DELETE FROM app_data WHERE key = $1', [CO + ':' + PG.pre + 'project_job-c']);
  });

  await section('[17] R a change refused and the list not read back: the box no longer shows the refused value (F2 browsers)', async () => {
    const A = page('l2');
    await A.load();
    await q(`UPDATE users SET division_roles = '{}'::jsonb WHERE username = $1`, [PEOPLE.l2[0]]);
    try {
      await A.type('t2', 'hours', '13'); A.leave();
      await A.settle(); await wait(200);
      const said = A.noticeText();
      ok('(refused: 403; stored hours 8)', (await stored('t2')).hours === '8' && A.answers.some(a => a.method === 'POST' && a.status === 403), A.answers.map(a => a.status));
      ok('the page\'s ticket and its box show what was saved (8), not the refused 13', A.ticket('t2').hours === '8' && A.box('t2', 'hours').value === '8',
        [A.ticket('t2').hours, A.box('t2', 'hours') && A.box('t2', 'hours').value]);
      ok('  the line says it was not saved, in the server\'s words', /Your change to ticket TR-0002 was not saved: You do not have access to this division/.test(said), said);
      await A.poll(); await A.settle();
      ok('  and the next minute leaves it at 8', A.ticket('t2').hours === '8', A.ticket('t2'));
    } finally {
      await q(`UPDATE users SET division_roles = $2::jsonb WHERE username = $1`, [PEOPLE.l2[0], JSON.stringify({ [D]: 'level2' })]);
    }
  });

  await section('[18] R level 2: a typed rate the server keeps no replaced rate for: the page drops it too, and the next minute\'s read draws nothing (F3 browsers)', async () => {
    // Ticket 1 as a truck pick left it on an older page: the list's rate (95), the replaced one (100) kept.
    await putKey(TRUCK_KEY, [
      TR('t1', 1, { project_id: 'job-a', tr_row_id: 'lk1', cost_code: 'Haul', sub_code: 'Stone', truck_type: 'Tri-Axle 12', rate: '95', rate_was: '100' }),
      TR('t2', 2, { rate: '88' }),
      TR('t3', 3, { project_id: 'job-a', tr_row_id: 'lk3', cost_code: 'Haul', sub_code: 'Stone' }),
    ]);
    let A = page('l2');
    await A.load();
    ok('(the page holds the replaced rate as read)', A.ticket('t1').rate_was === '100', A.ticket('t1'));
    await A.type('t1', 'rate', '120'); A.leave();
    await A.settle();
    let s = await stored('t1');
    ok('(stored rate 120, no replaced rate kept)', s.rate === '120' && s.rate_was === undefined, s);
    ok('the page holds no replaced rate the server dropped', !('rate_was' in A.ticket('t1')), A.ticket('t1'));
    A.scroller.scrollLeft = 300;
    let d0 = A.calls.drawn;
    await A.poll(); await A.settle();
    ok('  the next minute\'s read draws nothing and the table stays scrolled', A.calls.drawn === d0 && A.scroller.scrollLeft === 300, [A.calls.drawn - d0, A.scroller.scrollLeft]);
    // The pick on this page, then a typed rate (as found).
    await seed();
    A = page('l2');
    await A.load();
    A.pick('t1', 'truck_type', 'Tri-Axle 12');
    await A.settle();
    await A.poll(); await A.settle();
    await A.type('t1', 'rate', '120'); A.leave();
    await A.settle();
    s = await stored('t1');
    ok('a truck pick here, then a typed rate: stored 120, no replaced rate; none on the page', s.rate === '120' && s.rate_was === undefined && !('rate_was' in A.ticket('t1')),
      [s, A.ticket('t1')]);
    A.scroller.scrollLeft = 300;
    d0 = A.calls.drawn;
    await A.poll(); await A.settle();
    ok('  the next minute\'s read draws nothing and the table stays scrolled', A.calls.drawn === d0 && A.scroller.scrollLeft === 300, [A.calls.drawn - d0, A.scroller.scrollLeft]);
  });

  // ── The Infill Inventory reviews' findings, on the Trucking tab (G5b) ────
  // Each fails on dc2b4d39's pages (build 11, G7) and passes after.
  const dr409 = P => P.answers.filter(x => /daily-rows/.test(x.url) && x.status === 409);

  await section('[19] R the ✕ while a set of the ticket is out, then the page left: the remove goes too, as keepalive, under the request id it goes with later (TK-1)', async () => {
    let A = page('l3');
    await A.load();
    const setOut = (u, m, b) => trWrite(u, m) && Boolean(b) && b.op === 'set';
    let go = A.hold(setOut, { before: true });
    await A.type('t1', 'hours', '9'); A.leave();
    await came(go, '(the hours sent as an op, held before the server)');
    A.run(`deleteTR('t1')`);
    const from = A.sent.length;
    A.fireWin('pagehide');
    await wait(50);
    const rm = A.posts(from).filter(s => s.body.op === 'remove');
    ok('the remove goes before the page is gone, as keepalive', rm.length === 1 && rm[0].keepalive && rm[0].body.id === 't1',
      A.posts(from).map(s => [s.body.op, s.keepalive]));
    await wait(300);
    ok('  the ticket and its cost row deleted on the server', !(await stored('t1')) && !(await rowById('lk1')), [await stored('t1'), await rowById('lk1')]);
    // The page gone: its held set lands after, and nothing more is sent.
    A.run('_trOpOff = true');
    A.offline(() => true);
    go(); await wait(300);
    ok('  the set held lands after it: Gone, nothing brought back', !(await stored('t1')) && !(await rowById('lk1'))
      && A.answers.some(x => x.sent && x.sent.op === 'set' && x.status === 409), A.answers.map(x => [x.sent && x.sent.op, x.status]));
    // The page shown again (kept by the browser as it was left): the remove
    // goes again under its request id, made once; no line.
    await seed();
    A = page('l3');
    await A.load();
    go = A.hold(setOut, { before: true });
    await A.type('t1', 'hours', '9'); A.leave();
    await came(go, '(the hours sent as an op, held before the server)');
    A.run(`deleteTR('t1')`);
    const f2 = A.sent.length;
    A.fireWin('pagehide');
    await wait(300);
    go(); await A.settle(); await wait(100);
    const rms = A.posts(f2).filter(s => s.body.op === 'remove');
    ok('the page shown again: the remove sent again under the same request id, its answer the server\'s first (made once)', rms.length === 2
      && rms[0].body.rid === rms[1].body.rid && A.answers.some(x => x.sent && x.sent.op === 'remove' && x.status === 200 && x.body && x.body.replayed),
      A.answers.map(x => [x.sent && x.sent.op, x.status, x.body && x.body.replayed]));
    ok('  no "deleted on another screen" line (the ✕ was this page\'s); the ticket off the list, its row off Daily Tracking; nothing owed',
      !A.notices.length && !A.ticket('t1') && !A.row('lk1') && !A.run('_trOpsOwed()'), [A.noticeText(), A.rows(), A.run('_trOpsOwed()')]);
    ok('  stored: deleted, with its row', !(await stored('t1')) && !(await rowById('lk1')));
  });

  await section('[20] R the page\'s own whole save after its op and another person\'s later change of that field: the other change kept (TK-2)', async () => {
    // Every ticket carries a read marker (_l): an endpoint write before the page loads.
    await other.set('t2', { notes: 'Stamp all' });
    let A = page('l3');
    await A.load();
    ok('(the page holds _l on its tickets)', Boolean((A.ticket('t1') || {})._l), A.ticket('t1'));
    await A.type('t1', 'hours', '9'); A.leave(); await A.settle();
    await other.set('t1', { hours: '12' });
    const r0 = A.sent.length;
    A.run('saveTruckingEntries()');
    await A.settle(); await wait(200); await A.settle();
    ok('a whole save keeps the other person\'s hours (12), on the ticket and its row', (await stored('t1')).hours === '12' && (await rowById('lk1')).hours === 12,
      [await stored('t1'), await rowById('lk1')]);
    const after = A.sent.slice(r0).map(s => s.method + ' ' + s.url.replace(/\?.*$/, ''));
    ok('  the list read again just before it, then saved once', A.listReads(r0).length === 1 && A.listPuts(r0).length === 1
      && after.indexOf('GET /api/trucking') < after.indexOf('PUT /api/trucking'), after);
    // Through the sub code's bulk delete in Cost Tracking (_detachLinkedRows,
    // which saves the list whole): the save's own change taken, the other
    // person's kept.
    await seed();
    await other.set('t2', { notes: 'Stamp all' });
    A = page('l3');
    await A.load();
    await A.type('t1', 'hours', '9'); A.leave(); await A.settle();
    await other.set('t1', { hours: '12' });
    A.run(`_detachLinkedRows(id => id === 'lk3')`);
    await A.settle(); await wait(200); await A.settle();
    const t1 = await stored('t1'), t3 = await stored('t3');
    ok('the bulk delete\'s whole save: TR-0001 keeps the other person\'s hours (12); TR-0003 lets go of its row (the save\'s own change)',
      A.listPuts().length === 1 && t1.hours === '12' && (t3.tr_row_id == null || t3.tr_row_id === ''), [t1.hours, t3.tr_row_id, A.sent.map(s => s.method + ' ' + s.url)]);
    ok('  TR-0003 otherwise as stored', t3.project_id === 'job-a' && t3.hours === '8', t3);
    // No read marker on the page (no endpoint write before it loaded): the
    // server dates the copy by the stored stamps, which hold every value a
    // field has had: nothing read first.
    await seed();
    A = page('l3');
    await A.load();
    await A.type('t1', 'hours', '9'); A.leave(); await A.settle();
    await other.set('t1', { hours: '12' });
    const r1 = A.sent.length;
    A.run('saveTruckingEntries()');
    await A.settle(); await wait(200); await A.settle();
    ok('(guard) no read marker on the page: the other hours kept too, the save sent at once (no read first)', (await stored('t1')).hours === '12'
      && A.listReads(r1).length === 0 && A.listPuts(r1).length === 1, [(await stored('t1')).hours, A.sent.slice(r1).map(s => s.method + ' ' + s.url)]);
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[21] R the ✕ on a ticket, or a job change, while a Daily Tracking save of its cost row is out or waiting: no 409 (TK-3)', async () => {
    let A = page('l3');
    await A.load();
    const go = A.hold(rowPut('lk1'), { before: true });
    A.dtEdit('lk1', 'employee', 'Test Driver Typed');
    await came(go, '(the row\'s save out, held before the server)');
    A.run(`deleteTR('t1')`);
    await wait(300);
    ok('the remove waits for the row\'s save out', A.posts().length === 0, A.sent.map(s => s.method + ' ' + s.url));
    go(); await A.settle(); await wait(200); await A.settle();
    ok('  then goes: no 409 on the page\'s own Daily Tracking save', A.posts().filter(s => s.body.op === 'remove').length === 1 && !dr409(A).length,
      [A.sent.map(s => s.method + ' ' + s.url), dr409(A).map(x => x.body)]);
    ok('  the ticket and its row gone, here and on the server', !(await stored('t1')) && !(await rowById('lk1')) && !A.row('lk1'));
    // An edit of the row still waiting its pause: not sent after the ✕.
    await seed();
    A = page('l3');
    await A.load();
    A.dtEdit('lk1', 'employee', 'Test Driver Typed');
    A.run(`deleteTR('t1')`);
    await wait(1500); await A.settle(); await wait(200);
    ok('an edit of the row waiting its pause: no write of the row after the ✕, no 409', !dr409(A).length && !A.rowWrites().length,
      [A.rowWrites().map(s => s.method + ' ' + s.url), dr409(A).map(x => x.body)]);
    ok('  the ticket and its row gone', !(await stored('t1')) && !(await rowById('lk1')) && !A.row('lk1'));
    // (guard) A refused ✕: the row not left marked deleted; its next edit goes.
    await seed();
    A = page('l3');
    await A.load();
    await setLevel('l3', 'level1');
    try {
      A.run(`deleteTR('t1')`);
      await A.settle(); await wait(100);
    } finally { await setLevel('l3', 'level3'); }
    ok('(guard) a refused ✕: the ticket back; its row not marked deleted here, no delete of it owed', Boolean(A.ticket('t1')) && !A.run(`_deletedRowIds.has('lk1')`)
      && !A.run(`_drDelOut.has('lk1')`) && Boolean(A.row('lk1')), [A.tickets().map(t => t.id), A.run('[..._deletedRowIds]'), A.noticeText()]);
    const f = A.sent.length, a0 = A.answers.length;
    A.dtEdit('lk1', 'employee', 'Test Driver Later');
    await wait(1200); await A.settle();
    ok('  its next Daily Tracking edit goes, answered 200', A.rowWrites(f).length === 1 && A.answers.slice(a0).some(x => /daily-rows/.test(x.url) && x.status === 200),
      [A.rowWrites(f).map(s => s.method + ' ' + s.url), A.answers.slice(a0).map(x => x.status)]);
    // A job change deletes the old row on the server too: an edit of it still
    // waiting its pause is not sent after it.
    await seed();
    A = page('l3');
    await A.load();
    A.dtEdit('lk1', 'employee', 'Test Driver Typed');
    const go3 = A.hold(trWrite);
    A.pick('t1', 'project_id', 'Test Job B', 'job-b');
    await came(go3, '(the job change made, its answer held)');
    await wait(1300);
    go3(); await A.settle(); await wait(200); await A.settle();
    const t = await stored('t1');
    ok('a job change with an edit of the old row waiting its pause: no write of it after, no 409; on Job B with a new row, lk1 gone',
      !dr409(A).length && !A.rowWrites().length && t.project_id === 'job-b' && Boolean(await rowById(t.tr_row_id)) && !(await rowById('lk1')) && !A.row('lk1'),
      [A.rowWrites().map(s => s.method + ' ' + s.url), dr409(A).map(x => x.body), t.project_id]);
    ok('no page code missing from the sandbox', !A.missing().length, A.missing());
  });

  await section('[22] R an op answered late, after the feed took its row off (deleted on another screen meanwhile): the row stays off this page (TK-4)', async () => {
    const A = page('l3');
    await A.load();
    const go = A.hold(trWrite);
    await A.type('t1', 'hours', '9'); A.leave();
    await came(go, '(the set made on the server, its answer held)');
    const rr = await other.rowRemove('lk1');
    ok('(lk1 removed on another screen)', rr.statusCode === 200, [rr.statusCode, rr.body]);
    await A.feed(); await A.settle(3000);
    ok('(the feed took lk1 off this page)', !A.row('lk1'), A.rows());
    go(); await A.settle(); await wait(100);
    ok('lk1 not back in Daily Tracking after the late answer', !A.row('lk1'), A.rows());
    await A.feed(); await A.settle();
    ok('  nor after the next feed read', !A.row('lk1'), A.rows());
    await A.poll(); await A.settle();
    ok('  the ticket let go of it at the next read of the list, its hours (9) kept', !(A.ticket('t1') || {}).tr_row_id && A.ticket('t1').hours === '9', A.ticket('t1'));
    const t = await stored('t1');
    ok('  stored: unlinked, hours 9; no row', t.hours === '9' && !t.tr_row_id && !(await rowById('lk1')), t);
  });

  await section('[23] R a job change made on the server, a read of the list answered before its answer: the ticket takes the server\'s new row (TK-5)', async () => {
    let A = page('l3');
    await A.load();
    const go = A.hold(trWrite);
    A.pick('t1', 'project_id', 'Test Job B', 'job-b');
    await came(go, '(the job change made on the server, its answer held)');
    await A.poll();
    go(); await A.settle();
    const t = await stored('t1');
    ok('the ticket\'s row link is the server\'s new row (not lk1, deleted)', /^tr-/.test(String(t.tr_row_id)) && String((A.ticket('t1') || {}).tr_row_id) === String(t.tr_row_id),
      [A.ticket('t1'), t.tr_row_id]);
    ok('  the new row on Job B in Daily Tracking, lk1 off Job A', Boolean(A.row(t.tr_row_id, 'job-b')) && !A.row('lk1'), [A.rows('job-a'), A.rows('job-b')]);
    const go2 = A.hold(trWrite);
    await A.type('t1', 'hours', '11'); A.leave();
    await came(go2, '(the hours sent, the answer held)');
    ok('  the next change goes on the new row\'s copy here while it is out (11)', Number((A.row(t.tr_row_id, 'job-b') || {}).equip_hours) === 11, A.row(t.tr_row_id, 'job-b'));
    go2(); await A.settle();
    ok('  stored on the ticket and on the new row (11)', (await stored('t1')).hours === '11' && (await rowById(t.tr_row_id)).hours === 11,
      [await stored('t1'), await rowById(t.tr_row_id)]);
    // (guard, G5's open item) Another screen deletes a ticket's row; this
    // page's feed takes it off, and the page keeps the link until its next
    // read of the list. A change made in that window: the server lets go of
    // the link, and the page takes that from the answer; no row comes back.
    await seed();
    A = page('l3');
    await A.load();
    await other.rowRemove('lk3');
    await A.feed(); await A.settle();
    ok('(the row off this page\'s Daily Tracking; the page\'s ticket still links it)', !A.row('lk3') && A.ticket('t3').tr_row_id === 'lk3', [A.rows(), A.ticket('t3')]);
    await A.type('t3', 'hours', '7'); A.leave(); await A.settle();
    const t3 = await stored('t3');
    ok('(guard) a change in that window: stored (7), unlinked on the server and here; no row put back', t3.hours === '7' && t3.tr_row_id == null
      && A.ticket('t3').tr_row_id == null && !(await rowById('lk3')) && !A.row('lk3'), [t3, A.ticket('t3'), A.rows()]);
  });

  await section('[24] R a change refused while the cursor is still in its box: the box shows what was saved at once; leaving it sends nothing again (TK-6)', async () => {
    const A = page('l2');
    await A.load();
    await setLevel('l2', null);
    try {
      await A.type('t2', 'hours', '13');
      await wait(1000); await A.settle(); await wait(100);
      ok('(refused: 403; stored 8)', A.answers.some(x => x.method === 'POST' && x.status === 403) && (await stored('t2')).hours === '8', A.answers.map(x => x.status));
      const x = A.box('t2', 'hours');
      ok('the box, the cursor still in it, shows 8 again; the ticket 8', Boolean(x) && A.document.activeElement === x && x.value === '8' && A.ticket('t2').hours === '8',
        [x && x.value, A.ticket('t2').hours]);
      ok('  the line says so: not saved, back to what was last saved', /Your change to ticket TR-0002 was not saved: .* It is back to what was last saved\./.test(A.noticeText()),
        A.noticeText());
      A.blur('t2', 'hours');
      await A.settle(); await wait(100);
      ok('  the box left: nothing sent again (one set, one refusal, one line)', A.posts().length === 1
        && A.answers.filter(y => y.method === 'POST' && y.status === 403).length === 1
        && A.notices.filter(n => /was not saved/.test(n.text)).length === 1, [A.posts().map(s => s.body), A.noticeText()]);
    } finally { await setLevel('l2', 'level2'); }
  });

  await section('[25] R + New Entry, a job pick and the ✕ keep the table\'s sideways scroll (TK-8)', async () => {
    const A = page('l3');
    await A.load();
    const steps = [
      ['+ New Entry', () => A.run('addTR()'), true],
      ['a job pick', () => A.pick('t2', 'project_id', 'Test Job B', 'job-b'), false],
      ['the ✕', () => A.run(`deleteTR('t1')`), true],
    ];
    for (const [what, step, draws] of steps) {
      A.scroller.scrollLeft = 300;
      const d0 = A.calls.drawn;
      step();
      await A.settle();
      ok(`${what}: ${draws ? 'drawn, ' : ''}the table still scrolled sideways (300)`, (!draws || A.calls.drawn > d0) && A.scroller.scrollLeft === 300,
        { drawn: A.calls.drawn - d0, scrollLeft: A.scroller.scrollLeft });
    }
  });

  await section('[26] R the page left with an add out and a field typed behind it: the ticket goes whole too, in an add of its own; the field kept in the orders they can land in (TK-10)', async () => {
    const ORDERS = [['set', 'second', 'first'], ['second', 'set', 'first'], ['first', 'set', 'second']];
    for (const order of ORDERS) {
      await seed();
      const A = page('l3');
      await A.load();
      let firstRid = null;
      const isAdd = (u, m, b) => trWrite(u, m) && Boolean(b) && b.op === 'add';
      const gates = {
        first: A.hold((u, m, b) => { if (!isAdd(u, m, b)) return false; if (firstRid === null) firstRid = b.rid; return b.rid === firstRid; }, { before: true }),
        second: A.hold((u, m, b) => isAdd(u, m, b) && firstRid !== null && b.rid !== firstRid, { before: true }),
        set: A.hold((u, m, b) => trWrite(u, m) && Boolean(b) && b.op === 'set', { before: true }),
      };
      A.run('addTR()');
      const id = A.run('truckingEntries[truckingEntries.length - 1].id');
      await came(gates.first, `(${order.join(', ')}: the add out, held before the server)`);
      await A.type(id, 'hours', '6');
      A.fireWin('pagehide');
      await came(gates.set, '  (the hours went as keepalive, held)');
      await came(gates.second, '  (the ticket whole went as keepalive, in an add of its own, held)');
      // The page gone: nothing more is sent.
      A.run('_trOpOff = true');
      A.offline(() => true);
      for (const g of order) { gates[g](); await wait(150); }
      await wait(300);
      const t = await stored(id);
      ok(`  landing ${order.join(', ')}: stored once, with hours 6`, Boolean(t) && t.hours === '6'
        && ((await getKey(TRUCK_KEY)) || []).filter(x => x && x.id === id).length === 1, t);
    }
  });

  // ── The G5b reviews' findings (R: failing on cadb9ab0's pages, passing after) ──
  const isOp = op => (u, m, b) => trWrite(u, m) && Boolean(b) && b.op === op;

  await section('[27] R a ticket put back by a whole save (its set answered 404) while that save waits for its read: the minute\'s read goes on, taking other people\'s changes; the ticket and its change kept (review F1; G5c O3)', async () => {
    await other.set('t2', { notes: 'Stamp all' });
    const A = page('l3');
    await A.load();
    // An answer taken here since the last read: the whole save reads the list first.
    await A.type('t3', 'notes', 'mine'); A.leave(); await A.settle();
    // An older tab's whole save left t1 out, with no tombstone: its set answers 404.
    // That save's own sync took t1's mirror row, as a real removal's does (one whose sync never ran leaves a
    // leftover, kept and tombstoned by the next sync: test-trucking-leftovers-sql).
    await putKey(TRUCK_KEY, ((await getKey(TRUCK_KEY)) || []).filter(t => t && t.id !== 't1'));
    await q(`DELETE FROM trucking_entries WHERE company_code = $1 AND id = 't1'`, [CO]);
    let armed = true, n = 0;
    const go = A.hold((u, m) => armed && trRead(u, m) && n++ === 0, { before: true });
    const r0 = A.sent.length;
    await A.type('t1', 'hours', '9'); A.leave();
    const held = await Promise.race([go.came.then(() => true), wait(2500).then(() => false)]);
    armed = false;
    ok('(the whole save held for its own read of the list)', held, A.sent.slice(r0).map(s => s.method + ' ' + s.url));
    await other.set('t2', { notes: 'Other person' });
    const reads = A.listReads().length;
    await A.poll();
    ok('the minute\'s read goes on while that save waits: sent, t2 shows another person\'s change, t1 still on the page with 9', A.listReads().length === reads + 1
      && (A.ticket('t2') || {}).notes === 'Other person' && (A.ticket('t1') || {}).hours === '9',
      [A.listReads().length - reads, A.tickets().map(t => t.id + ':' + t.notes + ':' + t.hours)]);
    if (held) go();
    await A.settle(); await wait(300); await A.settle();
    const t1 = await stored('t1');
    ok('  t1 put back on the server with the hours typed (9)', Boolean(t1) && t1.hours === '9', t1);
    await A.poll(); await A.settle();
    ok('  the page shows t1 with 9 after the next read; no line', Boolean(A.ticket('t1')) && A.ticket('t1').hours === '9' && !A.notices.length,
      [A.ticket('t1'), A.noticeText()]);
  });

  await section('[28] R the whole save\'s read of the list refused (signed out, or the division\'s access taken away): the save goes and says so, not waited on for good (review F2)', async () => {
    for (const how of ['401', '403']) {
      if (how !== '401') await seed();
      await other.set('t2', { notes: 'Stamp all' });
      const A = page('l3');
      await A.load();
      await A.type('t2', 'hours', '9'); A.leave(); await A.settle();
      if (how === '401') A.stand((u, m) => (/^\/api\/trucking/.test(u) && (m === 'GET' || m === 'PUT')) ? { statusCode: 401, body: { error: 'Unauthorized' } } : null);
      else await setLevel('l3', null);
      try {
        const r0 = A.sent.length;
        // A Daily Tracking ✕ of t3's row: the ticket let go of by a whole save.
        A.run(`_detachLinkedRows(id => id === 'lk3')`);
        await wait(3000);
        const reads = A.listReads(r0).length;
        ok(`${how}: the list read once, then the save sent (not read again and again)`, reads === 1 && A.listPuts(r0).length === 1,
          A.sent.slice(r0).map(s => s.method + ' ' + s.url.replace(/\?.*$/, '')));
        ok(`  ${how}: the save error shown` + (how === '401' ? ' (sign in again)' : ''), A.calls.errors.length > 0 && (how !== '401' || A.calls.errors.some(e => e[0] === true)),
          A.calls.errors);
        ok(`  ${how}: nothing held any more`, !A.run('_trOpAfter.length') && !A.run('_trOpReading'), A.run('_trOpAfter.length'));
      } finally {
        // A page still waiting (a build that asks again for good) waits no more: it is closed.
        A.run('_trOpAfter.splice(0); _trOpOff = true');
        A.stand(null); await setLevel('l3', 'level3');
      }
    }
  });

  await section('[29] R a Daily Tracking edit of a ticket\'s row typed while its ✕ or job change is out (or with its pause running), the op refused: the edit is saved (review F3)', async () => {
    const check = async (A, what, r0) => {
      const r = await rowById('lk1');
      ok(`${what}: the edit is stored`, r && r.employee === 'Test Driver Typed', [r, A.sent.slice(r0).map(s => s.method + ' ' + s.url.replace(/\?.*$/, ''))]);
      ok(`  ${what}: the page shows what is stored; the row not marked deleted; nothing owed`, (A.row('lk1') || {}).employee === 'Test Driver Typed'
        && !A.run(`_deletedRowIds.has('lk1')`) && !Object.keys(A.run('_drSavePending || {}')).length && !Object.keys(A.run('_walRead()')).length,
        [A.row('lk1'), A.run(`_deletedRowIds.has('lk1')`)]);
      ok(`  ${what}: no 409 on the row`, !A.answers.some(x => /daily-rows/.test(x.url) && x.status === 409));
    };
    // The ✕ out (held before the server), the edit typed, the ✕ refused (level 1).
    {
      const A = page('l3');
      await A.load();
      const go = A.hold(isOp('remove'), { before: true });
      A.run(`deleteTR('t1')`);
      await came(go, '(the ✕ out, held before the server)');
      const r0 = A.sent.length;
      A.dtEdit('lk1', 'employee', 'Test Driver Typed');
      await wait(1200);
      await setLevel('l3', 'level1');
      try { go(); await A.settle(); await wait(300); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      ok('(the ✕ refused: t1 and lk1 kept)', Boolean(await stored('t1')) && Boolean(A.ticket('t1')), A.noticeText());
      await check(A, 'the ✕ out', r0);
    }
    // The edit typed first, its pause running, then the ✕, refused.
    {
      await seed();
      const A = page('l3');
      await A.load();
      const r0 = A.sent.length;
      A.dtEdit('lk1', 'employee', 'Test Driver Typed');
      await setLevel('l3', 'level1');
      try { A.run(`deleteTR('t1')`); await A.settle(); await wait(1200); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      await check(A, 'the edit\'s pause running', r0);
    }
    // A job change out, to an archived job (refused), the edit typed meanwhile.
    {
      await seed();
      await putKey(PG.pre + 'project_job-c', { id: 'job-c', 'project-name': 'Test Job C', name: 'Test Job C', 'job-number': '9003', status: 'In Progress', archived: true, bidItems: BIDS });
      try {
        const A = page('l3');
        await A.load();
        const go = A.hold(isOp('set'), { before: true });
        A.pick('t1', 'project_id', 'Test Job C', 'job-c');
        await came(go, '(the job change out, held before the server)');
        const r0 = A.sent.length;
        A.dtEdit('lk1', 'employee', 'Test Driver Typed');
        await wait(1200);
        go(); await A.settle(); await wait(300); await A.settle();
        ok('(the job change refused: t1 still on Job A)', (await stored('t1')).project_id === 'job-a' && A.ticket('t1').project_id === 'job-a');
        await check(A, 'a job change out', r0);
      } finally { await q('DELETE FROM app_data WHERE key = $1', [CO + ':' + PG.pre + 'project_job-c']); }
    }
    // Nothing typed in the row: a refused ✕ writes nothing to it.
    {
      await seed();
      const A = page('l3');
      await A.load();
      const r0 = A.sent.length;
      await setLevel('l3', 'level1');
      try { A.run(`deleteTR('t1')`); await A.settle(); await wait(300); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      ok('nothing typed: the refused ✕ writes nothing to the row', !A.rowWrites(r0).length && Boolean(A.row('lk1')), A.rowWrites(r0).map(s => s.method + ' ' + s.url));
    }
  });

  await section('[30] R an op answered after a read of the rows took another person\'s newer change of its cost row: that change stays, on the page and on the server (review F4)', async () => {
    const A = page('l3');
    await A.load();
    const go = A.hold(trWrite);
    await A.type('t1', 'hours', '9'); A.leave();
    await came(go, '(the set made on the server, its answer held)');
    const g = await call('GET', `/api/daily-rows?division=${D}&projectId=job-a`, null, 'l3b');
    const row = ((g.body && g.body.rows) || []).find(r => String(r.id) === 'lk1');
    const put = await call('PUT', `/api/daily-rows?division=${D}&id=lk1`, { row: Object.assign({}, row, { material: 'Sand' }), projectId: 'job-a' }, 'l3b');
    ok('(another person changed lk1\'s material to Sand)', put.statusCode === 200, [put.statusCode, put.body]);
    await A.feed(); await A.settle(3000);
    ok('(the read took Sand)', (A.row('lk1') || {}).material === 'Sand', A.row('lk1'));
    go(); await A.settle(); await wait(200); await A.settle();
    ok('lk1 still shows Sand after the late answer, with the hours (9)', (A.row('lk1') || {}).material === 'Sand' && Number((A.row('lk1') || {}).equip_hours) === 9, A.row('lk1'));
    const f0 = A.sent.length;
    A.dtEdit('lk1', 'quantity', '4');
    await wait(1100); await A.settle();
    const m = (await q('SELECT material, quantity::float8 AS quantity FROM daily_tracking WHERE row_id = $1', ['lk1']))[0];
    ok('  an edit of the row then keeps Sand on the server', m.material === 'Sand' && m.quantity === 4, [m, A.rowWrites(f0).map(s => s.body)]);
  });

  await section('[31] R the ✕, or a job change, while the write-ahead log\'s replay of the row\'s save is out: it waits; no 409, no "deleted by someone else" line (review F5)', async () => {
    for (const what of ['the ✕', 'a job change']) {
      if (what !== 'the ✕') await seed();
      const A = page('l3');
      await A.load();
      A.run(`_walAdd('put_lk1', { method: 'PUT', rowId: 'lk1', projectId: 'job-a',
        row: Object.assign({}, getProj('job-a').dailyRows.find(r => String(r.id) === 'lk1'), { employee: 'Test Driver Offline' }) })`);
      const go = A.hold(rowPut('lk1'), { before: true });
      const rp = A.run('_walReplay()');
      await came(go, '(the replay\'s save out, held before the server)');
      if (what === 'the ✕') A.run(`deleteTR('t1')`); else A.pick('t1', 'project_id', 'Test Job B', 'job-b');
      await wait(300);
      const early = A.posts().length;
      go(); await rp; await A.settle(); await wait(200); await A.settle();
      ok(`${what}: sent once the replay landed, not before`, early === 0 && A.posts().length === 1, [early, A.posts().map(s => s.body)]);
      ok(`  ${what}: no 409 on the replayed save; no line that someone else deleted it`, !dr409(A).length && !/deleted by someone else/.test(A.noticeText()),
        [dr409(A).map(x => x.body), A.noticeText()]);
      if (what === 'the ✕') ok('  the ticket and its row gone', !(await stored('t1')) && !(await rowById('lk1')));
      else ok('  t1 on Job B, lk1 gone', (await stored('t1')).project_id === 'job-b' && !(await rowById('lk1')));
    }
  });

  await section('[32] R hours out, a job change picked behind them, the page left and shown again: the old row leaves Daily Tracking with the answers, before any read (review F6)', async () => {
    for (const order of ['job first', 'set first']) {
      if (order !== 'job first') await seed();
      const A = page('l3');
      await A.load();
      const go = A.hold(isOp('set'), { before: true });
      await A.type('t1', 'hours', '9'); A.leave();
      await came(go, '(the hours out, held before the server)');
      A.pick('t1', 'project_id', 'Test Job B', 'job-b');
      await wait(200);
      const g2 = order === 'set first' ? A.hold((u, m, b) => isOp('set')(u, m, b) && b.fields && ('project_id' in b.fields), { before: true }) : null;
      A.fireWin('pagehide');
      await wait(100);
      if (order === 'set first') { go(); await wait(400); g2(); } else { await wait(400); go(); }
      await A.settle(); await wait(300); await A.settle();
      const t = await stored('t1');
      ok(`${order}: stored: t1 on Job B with hours 9; lk1 gone`, t && t.project_id === 'job-b' && t.hours === '9' && !(await rowById('lk1')), t);
      ok(`  ${order}: the page, before any read of the rows: lk1 off Job A, the new row on Job B; nothing owed; no line`, !A.row('lk1')
        && Boolean(A.row(t.tr_row_id, 'job-b')) && !A.run('_trOpsOwed()') && !A.notices.length && !dr409(A).length,
        [A.rows(), A.rows('job-b'), A.noticeText()]);
    }
  });

  // ── The G5c reviews' findings (each failing on 7502216b's pages, or on the wrong fix it names) ──
  const seqOf = (P, from = 0) => P.sent.slice(from).map(s => s.method + ' ' + s.url.replace(/\?.*$/, '') + (s.body && s.body.op ? ':' + s.body.op + (s.body.fields ? JSON.stringify(Object.keys(s.body.fields)) : '') : ''));
  const jobC = async (archived = true) => putKey(PG.pre + 'project_job-c', { id: 'job-c', 'project-name': 'Test Job C', name: 'Test Job C', 'job-number': '9003', status: 'In Progress', archived, bidItems: BIDS });
  const noJobC = () => q('DELETE FROM app_data WHERE key = $1', [CO + ':' + PG.pre + 'project_job-c']);
  const listPutDone = P => P.answers.some(x => x.method === 'PUT' && /^\/api\/trucking/.test(x.url));
  const until = async (f, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await wait(25); } return false; };
  const putsOf = (P, rid, from = 0) => P.rowWrites(from).filter(s => s.method === 'PUT' && s.url.includes('id=' + rid));
  // A whole save that puts t1 back: an older tab's whole save left t1 out (no tombstone), so its set answers 404.
  // That save's own sync took t1's mirror row, as a real removal's does (one whose sync never ran leaves a
  // leftover, kept and tombstoned by the next sync: test-trucking-leftovers-sql).
  const dropT1 = async () => {
    await putKey(TRUCK_KEY, ((await getKey(TRUCK_KEY)) || []).filter(t => t && t.id !== 't1'));
    await q(`DELETE FROM trucking_entries WHERE company_code = $1 AND id = 't1'`, [CO]);
  };

  await section('[33] R a job change out (refused: the job archived), a Daily Tracking edit of the old row typed meanwhile, the ticket\'s ✕ pressed behind it: the ✕ made; no PUT of the row after it, no 409 (G5c O2)', async () => {
    for (const order of ['as it comes', 'the row\'s PUT reaching the server after the remove']) {
      if (order !== 'as it comes') await seed();
      await jobC();
      try {
        const A = page('l3');
        await A.load();
        const go = A.hold(isOp('set'), { before: true });
        A.pick('t1', 'project_id', 'Test Job C', 'job-c');
        await came(go, `${order}: (the job change out, held before the server)`);
        A.dtEdit('lk1', 'employee', 'Test Driver Typed');
        await wait(1000);
        const r0 = A.sent.length;
        A.run(`deleteTR('t1')`);
        let gr = null, gp = null;
        if (order !== 'as it comes') { gr = A.hold(isOp('remove')); gp = A.hold(rowPut('lk1'), { before: true }); }
        go();
        await wait(600);
        if (gr) { gr(); await wait(200); gp(); }
        await A.settle(); await wait(300); await A.settle();
        ok(`${order}: stored: t1 and lk1 gone (the ✕ made, as asked)`, !(await stored('t1')) && !(await rowById('lk1')), [await stored('t1'), await rowById('lk1')]);
        ok(`  ${order}: no PUT of lk1 after the job change was refused; no 409 on a daily-row write; no line but the refusal`,
          !putsOf(A, 'lk1', r0).length && !dr409(A).length && !/removed|deleted/i.test(A.noticeText()), [seqOf(A, r0), dr409(A).map(x => x.body), A.noticeText()]);
        ok(`  ${order}: the page: t1 and lk1 gone; nothing owed`, !A.ticket('t1') && !A.row('lk1') && !A.run('_trOpsOwed()'), [A.tickets().map(t => t.id), A.rows()]);
      } finally { await noJobC(); }
    }
  });

  await section('[34] R a job change refused with another job change picked behind it: the Daily Tracking edit of the old row its mark dropped is stored (G5c O1)', async () => {
    for (const how of ['owed as the job change went', 'typed while it was out']) {
      if (how !== 'owed as the job change went') await seed();
      await jobC();
      try {
        const A = page('l3');
        await A.load();
        if (how === 'owed as the job change went') A.dtEdit('lk1', 'employee', 'Test Driver Typed');
        const go = A.hold(isOp('set'), { before: true });
        A.pick('t1', 'project_id', 'Test Job C', 'job-c');
        await came(go, `${how}: (the job change to an archived job out, held)`);
        if (how !== 'owed as the job change went') { A.dtEdit('lk1', 'employee', 'Test Driver Typed'); await wait(1000); }
        const r0 = A.sent.length;
        A.pick('t1', 'project_id', 'Test Job A', 'job-a');   // Job A picked back behind it
        go();
        await A.settle(); await wait(400); await A.settle();
        const r = await rowById('lk1');
        ok(`${how}: (t1 on Job A, lk1 kept on the server)`, (await stored('t1')).project_id === 'job-a' && Boolean(r), [await stored('t1'), r]);
        ok(`  ${how}: the edit is stored (Test Driver Typed), sent once`, r && r.employee === 'Test Driver Typed' && putsOf(A, 'lk1', r0).length === 1, [r, seqOf(A, r0)]);
        ok(`  ${how}: the page shows what is stored; the row not marked deleted; nothing owed`, (A.row('lk1') || {}).employee === 'Test Driver Typed'
          && !A.run(`_deletedRowIds.has('lk1')`) && !A.run('_trOpsOwed()') && !Object.keys(A.run('_walRead()')).length, [A.row('lk1'), A.run(`_deletedRowIds.has('lk1')`)]);
      } finally { await noJobC(); }
    }
    // No second job change, hours typed on the ticket while the job change was out: the row's PUT carries them.
    {
      await seed();
      await jobC();
      try {
        const A = page('l3');
        await A.load();
        const go = A.hold(isOp('set'), { before: true });
        A.pick('t1', 'project_id', 'Test Job C', 'job-c');
        await came(go, 'hours typed: (the job change out, held)');
        A.dtEdit('lk1', 'employee', 'Test Driver Typed');
        await wait(1000);
        await A.type('t1', 'hours', '9');   // its pause running, the cursor still in the box
        const r0 = A.sent.length;
        const gh = A.hold((u, m, b) => isOp('set')(u, m, b) && b.fields && ('hours' in b.fields), { before: true });
        go();
        await wait(300);
        const puts = putsOf(A, 'lk1', r0);
        ok('hours typed: the row\'s PUT (the edit the mark dropped) carries the hours typed on the ticket (9), as the page shows the row',
          puts.length === 1 && puts[0].body.row.employee === 'Test Driver Typed' && Number(puts[0].body.row.equip_hours) === 9 && Number((A.row('lk1') || {}).equip_hours) === 9,
          [puts.map(s => s.body.row), A.row('lk1')]);
        A.leave();
        await wait(200); gh();
        await A.settle(); await wait(300); await A.settle();
        const t1 = await stored('t1'), r = await rowById('lk1');
        ok('  hours typed: stored: t1 on Job A with 9; lk1 with the edit and 9', t1.project_id === 'job-a' && t1.hours === '9' && r && r.employee === 'Test Driver Typed' && Number(r.hours) === 9, [t1, r]);
      } finally { await noJobC(); }
    }
    // Both job changes refused (the ticket list's writes refused as they go).
    {
      await seed();
      const A = page('l3');
      await A.load();
      A.dtEdit('lk1', 'employee', 'Test Driver Typed');
      const go = A.hold(isOp('set'), { before: true });
      A.pick('t1', 'project_id', 'Test Job B', 'job-b');
      await came(go, 'both refused: (the job change to Job B out, held)');
      const r0 = A.sent.length;
      A.stand((u, m) => trWrite(u, m) ? { statusCode: 403, body: { error: 'You do not have access to this division' } } : null);
      try {
        A.pick('t1', 'project_id', 'Test Job A', 'job-a');
        go();
        await A.settle(); await wait(400); await A.settle();
      } finally { A.stand(null); }
      const r = await rowById('lk1');
      ok('both refused: t1 still on Job A; the edit stored (Test Driver Typed), sent once', (await stored('t1')).project_id === 'job-a' && r && r.employee === 'Test Driver Typed'
        && putsOf(A, 'lk1', r0).length === 1, [await stored('t1'), r, seqOf(A, r0)]);
      ok('  both refused: the page shows what is stored; nothing owed', (A.row('lk1') || {}).employee === 'Test Driver Typed' && !A.run(`_deletedRowIds.has('lk1')`) && !A.run('_trOpsOwed()'), A.row('lk1'));
    }
    // The login's access taken away as they go: the edit is sent (the server refuses it too, and the page says so), not dropped.
    {
      await seed();
      const A = page('l3');
      await A.load();
      A.dtEdit('lk1', 'employee', 'Test Driver Typed');
      const go = A.hold(isOp('set'), { before: true });
      A.pick('t1', 'project_id', 'Test Job B', 'job-b');
      await came(go, 'no access: (the job change to Job B out, held)');
      const r0 = A.sent.length;
      await setLevel('l3', null);
      try {
        A.pick('t1', 'project_id', 'Test Job A', 'job-a');
        go();
        await A.settle(); await wait(400); await A.settle();
      } finally { await setLevel('l3', 'level3'); }
      const puts = putsOf(A, 'lk1', r0);
      const said = A.answers.filter(x => /daily-rows/.test(x.url) && x.method === 'PUT' && x.status === 403);
      ok('no access: the edit is sent once (not dropped), the server refusing it as it refused the job changes', puts.length === 1 && puts[0].body.row.employee === 'Test Driver Typed' && said.length === 1,
        [seqOf(A, r0), said.map(x => x.status)]);
    }
  });

  await section('[35] R the whole save that puts a ticket back sent, the minute\'s read sent after it and answered before it lands: the ticket and its change stay on the page (G5c O4)', async () => {
    await other.set('t2', { notes: 'Stamp all' });
    const A = page('l3');
    await A.load();
    await A.type('t3', 'notes', 'mine'); A.leave(); await A.settle();
    await dropT1();
    const gp = A.hold((u, m) => m === 'PUT' && /^\/api\/trucking/.test(u), { before: true });
    await A.type('t1', 'hours', '9'); A.leave();
    await came(gp, '(the whole save\'s PUT sent, held before the server)');
    const reads = A.listReads().length;
    await A.poll();
    ok('the minute\'s read is sent and taken; t1 still on the page with 9 (the save not answered yet)', A.listReads().length === reads + 1 && (A.ticket('t1') || {}).hours === '9',
      [A.listReads().length - reads, A.tickets().map(t => t.id + ':' + t.hours)]);
    gp(); await A.settle(); await wait(300); await A.settle();
    const t1 = await stored('t1');
    ok('  t1 put back on the server with 9', Boolean(t1) && t1.hours === '9', t1);
    await A.poll(); await A.settle();
    ok('  the next read: t1 with 9; no line', (A.ticket('t1') || {}).hours === '9' && !A.notices.length, [A.ticket('t1'), A.noticeText()]);
  });

  await section('[36] R a whole save held while a ticket\'s op keeps failing (503): the minute\'s read goes on, another login\'s change and delete reach this page (G5c O3)', async () => {
    const A = page('l3');
    await A.load();
    A.stand((u, m, b) => (trWrite(u, m) && b && b.id === 't1') ? { statusCode: 503, body: { error: 'Busy' } } : null);
    try {
      await A.type('t1', 'hours', '9'); A.leave();
      await wait(300);
      A.run(`_detachLinkedRows(id => id === 'lk3')`);
      ok('(the whole save held behind the failing op)', A.run('_trOpAfter.length') === 1, A.run('_trOpAfter.length'));
      await other.set('t3', { notes: 'From another screen' });
      await other.remove('t2');
      const reads = A.listReads().length;
      await A.poll();
      ok('the minute\'s read is sent', A.listReads().length === reads + 1, A.listReads().length - reads);
      ok('  t2 (deleted on another screen) leaves this page; t3 shows the other change; t1 keeps the 9 still owed',
        !A.ticket('t2') && (A.ticket('t3') || {}).notes === 'From another screen' && (A.ticket('t1') || {}).hours === '9',
        [A.tickets().map(t => t.id + ':' + t.notes + ':' + t.hours), A.noticeText()]);
    } finally { A.stand(null); A.run('_trOpAfter.splice(0); _trOpOff = true'); }
  });

  await section('[37] R the reads of the list around a whole save that puts a ticket back: kept while the save waits or is out, other people\'s changes taken once it is answered (G5c O5; review gaps G1, G2, G7)', async () => {
    // A read made before the save went, answered after it went (before it landed): not taken.
    {
      const A = page('l3');
      await A.load();
      await dropT1();
      let n = 0;
      const gr = A.hold((u, m) => trRead(u, m) && n++ === 0);
      const polled = A.poll();
      await came(gr, 'sent before: (the minute\'s read made on the server, its answer held)');
      const gp = A.hold((u, m) => m === 'PUT' && /^\/api\/trucking/.test(u), { before: true });
      await A.type('t1', 'hours', '9'); A.leave();
      await came(gp, 'sent before: (the whole save\'s PUT sent, held before the server)');
      gr(); await polled;
      const kept = (A.ticket('t1') || {}).hours === '9';
      gp(); await A.settle(); await wait(300); await A.settle();
      ok('sent before the save went, answered before it landed: not taken; t1 kept with 9, and stored with 9', kept && ((await stored('t1')) || {}).hours === '9', [kept, await stored('t1')]);
    }
    // A read in flight as the save is held for its own read, answered while it is still held (G1).
    {
      await seed();
      await other.set('t2', { notes: 'Stamp all' });
      const A = page('l3');
      await A.load();
      await A.type('t3', 'notes', 'mine'); A.leave(); await A.settle();
      await dropT1();
      let n = 0;
      const gr = A.hold((u, m) => trRead(u, m) && n++ === 0);
      const polled = A.poll();
      await came(gr, 'held: (the minute\'s read made on the server, without t1; its answer held)');
      let k = 0;
      const saveRead = A.hold((u, m) => trRead(u, m) && k++ === 0, { before: true });
      await A.type('t1', 'hours', '9'); A.leave();
      await came(saveRead, 'held: (t1\'s set answered 404; the whole save held for its own read)');
      gr(); await polled; await wait(100);
      ok('held: the read answered while the save is held keeps t1 on the page with 9', (A.ticket('t1') || {}).hours === '9', A.tickets().map(t => t.id));
      saveRead(); await A.settle(); await wait(300); await A.settle();
      ok('  held: t1 put back on the server with 9', ((await stored('t1')) || {}).hours === '9', await stored('t1'));
    }
    // A read sent before the save went, answered after the save was answered (G2).
    {
      await seed();
      await other.set('t2', { notes: 'Stamp all' });
      const A = page('l3');
      await A.load();
      await A.type('t3', 'notes', 'mine'); A.leave(); await A.settle();
      await dropT1();
      let n = 0;
      const gr = A.hold((u, m) => trRead(u, m) && n++ === 0);
      const polled = A.poll();
      await came(gr, 'answered after: (the minute\'s read made on the server, without t1; its answer held)');
      await A.type('t1', 'hours', '9'); A.leave();
      ok('answered after: (the whole save went and was answered)', await until(() => listPutDone(A)), seqOf(A));
      await wait(300);
      gr(); await polled; await wait(100);
      ok('answered after: the read sent before the save, answered after it, not taken: t1 still on the page with 9', (A.ticket('t1') || {}).hours === '9', A.tickets().map(t => t.id + ':' + t.hours));
    }
    // Once the save is answered, the reads take other people's changes again: of the ticket it put back too (G7).
    {
      await seed();
      const A = page('l3');
      await A.load();
      await dropT1();
      await A.type('t1', 'hours', '9'); A.leave();
      await A.settle(); await wait(300); await A.settle();
      ok('after: (t1 put back by the whole save, with 9)', ((await stored('t1')) || {}).hours === '9' && listPutDone(A), await stored('t1'));
      await other.set('t1', { notes: 'Other person' });
      await other.set('t2', { notes: 'Other person' });
      await A.poll(); await A.settle();
      ok('after: the next read takes another person\'s changes, of t1 (put back) and t2', (A.ticket('t1') || {}).notes === 'Other person' && (A.ticket('t2') || {}).notes === 'Other person'
        && (A.ticket('t1') || {}).hours === '9', [A.ticket('t1'), A.ticket('t2')]);
    }
  });

  await section('[38] R the whole save\'s read of the list refused once: a later whole save over a copy dated before an answer still reads the list first (review gap G3)', async () => {
    for (const how of ['refused by the server (no access)', 'answered 403, then the save went']) {
      if (how !== 'refused by the server (no access)') await seed();
      await other.set('t2', { notes: 'Stamp all' });
      const A = page('l3');
      await A.load();
      await A.type('t1', 'hours', '9'); A.leave(); await A.settle();
      if (how === 'refused by the server (no access)') {
        await setLevel('l3', null);
        try { A.run(`_detachLinkedRows(id => id === 'lk3')`); await wait(2500); await A.settle(3000); } finally { await setLevel('l3', 'level3'); }
        ok(`${how}: (that read refused: the save sent, refused too, and said so)`, A.calls.errors.length > 0 && !A.run('_trOpAfter.length'), A.calls.errors);
      } else {
        let n = 0;
        A.stand((u, m) => (trRead(u, m) && n++ === 0) ? { statusCode: 403, body: { error: 'You do not have access to this division' } } : null);
        try { A.run(`_detachLinkedRows(id => id === 'lk3')`); await wait(1500); await A.settle(); } finally { A.stand(null); }
        ok(`${how}: (refused read: the save went as it is)`, A.listPuts().length === 1, A.listPuts().length);
      }
      ok(`  ${how}: the refusal not left standing`, !A.run('_trOpReadRefused'), A.run('_trOpReadRefused'));
      await A.type('t1', 'hours', '10'); A.leave(); await A.settle();
      await other.set('t1', { hours: '12' });
      const r0 = A.sent.length;
      A.run('saveTruckingEntries()');
      await A.settle(); await wait(200); await A.settle();
      const t1 = await stored('t1');
      ok(`  ${how}: the later whole save reads the list first; the other person's hours (12) kept`, t1 && t1.hours === '12' && A.listReads(r0).length === 1 && A.listPuts(r0).length === 1,
        [t1 && t1.hours, seqOf(A, r0)]);
    }
  });

  await section('[39] R the whole save\'s read of the list answered 503, 408 or 429 once: asked for again, the save built on that read (review gap G4)', async () => {
    for (const code of [503, 408, 429]) {
      if (code !== 503) await seed();
      await other.set('t2', { notes: 'Stamp all' });
      const A = page('l3');
      await A.load();
      await A.type('t1', 'hours', '9'); A.leave(); await A.settle();
      await other.set('t1', { hours: '12' });
      let n = 0;
      A.stand((u, m) => (trRead(u, m) && n++ === 0) ? { statusCode: code, body: { error: 'Busy' } } : null);
      try {
        const r0 = A.sent.length;
        A.run('saveTruckingEntries()');
        await wait(2500); await A.settle(); await wait(200); await A.settle();
        const t1 = await stored('t1');
        ok(`${code}: asked for again (two reads), the save sent once, on the read: the other person's hours (12) kept`,
          t1 && t1.hours === '12' && A.listReads(r0).length === 2 && A.listPuts(r0).length === 1, [t1 && t1.hours, seqOf(A, r0)]);
      } finally { A.stand(null); }
    }
  });

  await section('[40] R a Daily Tracking change of the ticket\'s row kept only in the write-ahead log (its save failed), the ✕ refused: the change is saved, once (review gap G5)', async () => {
    const A = page('l3');
    await A.load();
    A.run(`(() => { const r = getProj('job-a').dailyRows.find(r => String(r.id) === 'lk1'); r.employee = 'Test Driver Kept';
      _walAdd('put_lk1', { method: 'PUT', rowId: 'lk1', projectId: 'job-a', row: Object.assign({}, r) }); })()`);
    const r0 = A.sent.length;
    await setLevel('l3', 'level1');
    try { A.run(`deleteTR('t1')`); await A.settle(); await wait(300); await A.settle(); } finally { await setLevel('l3', 'level3'); }
    ok('(the ✕ refused: t1 kept)', Boolean(await stored('t1')) && Boolean(A.ticket('t1')), A.noticeText());
    const r = await rowById('lk1');
    ok('the change kept in the log is stored, sent once; the log empty', r && r.employee === 'Test Driver Kept' && putsOf(A, 'lk1', r0).length === 1 && !Object.keys(A.run('_walRead()')).length,
      [r, A.rowWrites(r0).map(s => s.method + ' ' + s.url)]);
  });

  await section('[41] R the edit a refused ✕ or job change kept is sent once, after the refusal is put back (review gap G8)', async () => {
    // The ✕ out, the edit typed, the ✕ refused.
    {
      const A = page('l3');
      await A.load();
      const go = A.hold(isOp('remove'), { before: true });
      A.run(`deleteTR('t1')`);
      await came(go, '(the ✕ out, held before the server)');
      const r0 = A.sent.length;
      A.dtEdit('lk1', 'employee', 'Test Driver Typed');
      await wait(1200);
      await setLevel('l3', 'level1');
      try { go(); await A.settle(); await wait(300); await A.settle(); } finally { await setLevel('l3', 'level3'); }
      const puts = putsOf(A, 'lk1', r0);
      ok('the ✕: one PUT of lk1, with the typed edit', puts.length === 1 && puts[0].body.row.employee === 'Test Driver Typed', puts.map(s => s.body && s.body.row && s.body.row.employee));
    }
    // A job change with hours in the same set, refused; an edit of the row owed as it went: sent with the hours put back (8), not the refused 9.
    {
      await seed();
      await jobC();
      try {
        const A = page('l3');
        await A.load();
        const go = A.hold(isOp('set'), { before: true });
        await A.type('t1', 'notes', 'First'); A.leave();
        await came(go, 'one set: (a notes change out first, held before the server)');
        await A.type('t1', 'hours', '9'); A.leave();
        A.dtEdit('lk1', 'employee', 'Test Driver Typed');
        A.pick('t1', 'project_id', 'Test Job C', 'job-c');
        const r0 = A.sent.length;
        go(); await A.settle(); await wait(300); await A.settle();
        const out = A.sent.slice(r0).filter(s => isOp('set')(s.url, s.method, s.body)).map(s => Object.keys(s.body.fields).sort().join(','));
        const puts = putsOf(A, 'lk1', r0);
        const r = await rowById('lk1');
        ok('one set: (the hours and the job change went in one set, refused: t1 on Job A with 8)', out.join('|') === 'hours,project_id' && (await stored('t1')).hours === '8' && (A.ticket('t1') || {}).hours === '8',
          [out, await stored('t1'), A.ticket('t1')]);
        ok('  one set: one PUT of lk1, with the edit and the hours put back (8)', puts.length === 1 && puts[0].body.row.employee === 'Test Driver Typed' && Number(puts[0].body.row.equip_hours) === 8
          && r && r.employee === 'Test Driver Typed' && Number(r.hours) === 8, [puts.map(s => s.body.row), r]);
      } finally { await noJobC(); }
    }
  });

  await section('[42] R a set answered after a read of the rows: the row keeps the read\'s change and shows the set\'s hours, the rows read again by the page itself (review gaps G6, G10)', async () => {
    // The read sent while the set was on its way (before the server made it).
    {
      const A = page('l3');
      await A.load();
      const go = A.hold(trWrite, { before: true });
      await A.type('t1', 'hours', '9'); A.leave();
      await came(go, 'before: (the set out, held before the server)');
      const g = await call('GET', `/api/daily-rows?division=${D}&projectId=job-a`, null, 'l3b');
      const row = ((g.body && g.body.rows) || []).find(r => String(r.id) === 'lk1');
      await call('PUT', `/api/daily-rows?division=${D}&id=lk1`, { row: Object.assign({}, row, { material: 'Sand' }), projectId: 'job-a' }, 'l3b');
      await A.feed(); await wait(300);
      ok('before: (the read took Sand; hours still 8)', (A.row('lk1') || {}).material === 'Sand' && Number((A.row('lk1') || {}).equip_hours) === 8, A.row('lk1'));
      go(); await A.settle(); await wait(300); await A.settle();
      ok('before: after the set\'s answer, lk1 shows Sand with the hours 9 (no read asked for by the test)', (A.row('lk1') || {}).material === 'Sand' && Number((A.row('lk1') || {}).equip_hours) === 9, A.row('lk1'));
    }
    // The read took a newer change after the server made the set; the page's read of the rows again held.
    {
      await seed();
      const A = page('l3');
      await A.load();
      const go = A.hold(trWrite);
      await A.type('t1', 'hours', '9'); A.leave();
      await came(go, 'after: (the set made on the server, its answer held)');
      const g = await call('GET', `/api/daily-rows?division=${D}&projectId=job-a`, null, 'l3b');
      const row = ((g.body && g.body.rows) || []).find(r => String(r.id) === 'lk1');
      await call('PUT', `/api/daily-rows?division=${D}&id=lk1`, { row: Object.assign({}, row, { material: 'Sand' }), projectId: 'job-a' }, 'l3b');
      await A.feed(); await A.settle(3000);
      ok('after: (the read took Sand)', (A.row('lk1') || {}).material === 'Sand', A.row('lk1'));
      const reread = A.hold((u, m) => m === 'GET' && /^\/api\/daily-rows/.test(u), { before: true });
      go(); await wait(300);
      ok('after: right after the late answer (the rows\' read again not answered yet): lk1 shows Sand', (A.row('lk1') || {}).material === 'Sand', A.row('lk1'));
      A.dtEdit('lk1', 'quantity', '4');
      await wait(1200);
      reread(); await A.settle(); await wait(200); await A.settle();
      const m = (await q('SELECT material, quantity::float8 AS quantity FROM daily_tracking WHERE row_id = $1', ['lk1']))[0];
      ok('  after: the edit sent meanwhile keeps Sand on the server', m.material === 'Sand' && m.quantity === 4, m);
    }
  });

  await section('[43] R the ✕, or a job change, while the write-ahead log\'s replay of a POST of the row is out: it waits; no 409, no "deleted" line (review gap: F5 for a POST)', async () => {
    const rowPost = (url, method) => method === 'POST' && /^\/api\/daily-rows/.test(url);
    for (const what of ['the ✕', 'a job change']) {
      if (what !== 'the ✕') await seed();
      const A = page('l3');
      await A.load();
      A.run(`_walAdd('post_lk1', { method: 'POST', rowId: 'lk1', projectId: 'job-a',
        row: Object.assign({}, getProj('job-a').dailyRows.find(r => String(r.id) === 'lk1'), { employee: 'Test Driver Offline' }) })`);
      const go = A.hold(rowPost, { before: true });
      const rp = A.run('_walReplay()');
      await came(go, `${what}: (the replay's POST out, held before the server)`);
      if (what === 'the ✕') A.run(`deleteTR('t1')`); else A.pick('t1', 'project_id', 'Test Job B', 'job-b');
      await wait(300);
      const early = A.posts().length;
      go(); await rp; await A.settle(); await wait(200); await A.settle();
      ok(`${what}: sent once the replay landed, not before`, early === 0 && A.posts().length === 1, [early, A.posts().map(s => s.body)]);
      ok(`  ${what}: no 409; no line that someone else deleted it`, !dr409(A).length && !/deleted by someone else/.test(A.noticeText()), [dr409(A).map(x => x.body), A.noticeText()]);
      if (what === 'the ✕') ok('  the ticket and its row gone', !(await stored('t1')) && !(await rowById('lk1')), [await stored('t1'), await rowById('lk1')]);
      else ok('  t1 on Job B, lk1 gone', (await stored('t1')).project_id === 'job-b' && !(await rowById('lk1')), [await stored('t1'), await rowById('lk1')]);
    }
  });

  // ── PR 1 review (each failing before the fix) ──
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  await section('[44] R a leftover an older window showed (its cost row on Job A), set aside by another login\'s add, then its job changed there: answered not found, so its row is kept and still saved (PR 1 review F1); a page loaded now shows no leftover (SFX-6)', async () => {
    // A stored [] beside second-copy rows the read shows: the leftovers PR 1 keeps whole and tombstones.
    await putKey(TRUCK_KEY, []);
    for (const [id, n, row] of [['t1', 1, 'lk1'], ['t3', 3, 'lk3']]) {
      await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date, material_hauled,
                 loads, rate, hours, status, cost_code, sub_code, tr_row_id)
               VALUES ($1, $2, $3, $4, 'Test Driver One', 'Tri-Axle 7', 'job-a', '2026-12-10', 'Stone', 3, 100, 8, 'pending', 'Haul', 'Stone', $5)`,
        [id, CO, D, 'TR-000' + n, row]);
    }
    // SFX-6: a page loaded now shows neither (a stored list is the list, even an empty one).
    const F = page('l3');
    await F.load();
    ok('a page loaded beside the stored [] shows neither leftover (SFX-6)', F.tickets().length === 0, F.tickets().map(t => t.id));
    // A window that loaded before leftovers were hidden (an open build-11 tab still holds them), played by its load with
    // no list row stored (the second copy is then the list), the [] stored back after.
    await q('DELETE FROM app_data WHERE key = $1', [CO + ':' + TRUCK_KEY]);
    const A = page('l3');
    await A.load();
    await putKey(TRUCK_KEY, []);
    ok('(the older window shows t1 and t3, their rows on Job A)', same(A.tickets().map(t => t.id).sort(), ['t1', 't3']) && Boolean(A.row('lk1')), A.tickets().map(t => t.id));
    const add = await call('POST', `/api/trucking?division=${D}`, { rid: 'other.k1.f1', op: 'add',
      ticket: { id: 'n9', driver: 'Test Driver One', truck_type: 'Tri-Axle 7', project_id: '' } }, 'l3b');
    const tombs = await q(`SELECT record_id, via FROM record_tombstones WHERE company_code = $1 AND kind = 'trucking_ticket' ORDER BY record_id`, [CO]);
    ok('(another login\'s add: t1 and t3 set aside, tombstoned via leftover-clear)', add.statusCode === 200
      && same(tombs.map(t => [t.record_id, t.via]), [['t1', 'leftover-clear'], ['t3', 'leftover-clear']]), [add.statusCode, tombs]);
    const a0 = A.answers.length;
    A.pick('t1', 'project_id', 'Test Job B', 'job-b');
    await A.settle(); await wait(300); await A.settle();
    const tr = A.answers.slice(a0).filter(a => /^\/api\/trucking/.test(a.url));
    const post = tr.find(a => a.method === 'POST'), put = tr.find(a => a.method === 'PUT');
    ok('the job change answered not found (404, not 409 Gone); the page then saved its whole list, answered deleted t1 and t3',
      post && post.status === 404 && put && put.status === 200 && same(((put.body || {}).deleted || []).slice().sort(), ['t1', 't3']),
      tr.map(a => [a.method, a.status, a.body && (a.body.error || a.body.deleted || a.body.ok)]));
    ok('  a line that TR-0001 was deleted on another screen', /TR-0001[^.]*deleted on another screen/.test(A.noticeText()), A.noticeText());
    ok('  lk1 kept: still on Job A here, not marked deleted; on the server as it was (Job A, quantity 3); the list n9 alone',
      Boolean(A.row('lk1')) && A.run(`_deletedRowIds.has('lk1')`) === false && ((await rowById('lk1')) || {}).project_id === 'job-a'
      && Number(((await rowById('lk1')) || {}).quantity) === 3 && same(((await getKey(TRUCK_KEY)) || []).map(t => t.id), ['n9']),
      [Boolean(A.row('lk1')), A.run(`_deletedRowIds.has('lk1')`), await rowById('lk1')]);
    // A Daily Tracking edit of lk1 typed here afterwards is still sent and stored.
    const r0 = A.rowWrites().length;
    const had = A.run(`(() => { const p = projectsList.find(p => (p.dailyRows || []).some(x => String(x.id) === 'lk1'));
      if (!p) return false; const r = p.dailyRows.find(x => String(x.id) === 'lk1'); r.employee = 'Test Driver Typed'; drPutDebounced(r.id, r); return true; })()`);
    await wait(2500); await A.settle();
    ok('  a Daily Tracking edit of lk1 afterwards: sent (one PUT of lk1) and stored', had && A.rowWrites(r0).filter(s => s.method === 'PUT' && s.url.includes('id=lk1')).length === 1
      && ((await rowById('lk1')) || {}).employee === 'Test Driver Typed', [had, A.rowWrites(r0).map(s => s.method + ' ' + s.url), (await rowById('lk1') || {}).employee]);
  });

  await wipe();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  // The same checks on each other job page's own code, one at a time.
  if (!process.env.TICKET_OPS_PAGE) {
    const { spawnSync } = require('child_process');
    for (const f of ['paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']) {
      console.log(`\n══ ${f} ══`);
      const r = spawnSync(process.execPath, [__filename], { cwd: ROOT, env: Object.assign({}, process.env, { TICKET_OPS_PAGE: path.join(ROOT, f) }), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      process.stdout.write(r.stdout || '');
      if (r.stderr) process.stdout.write(r.stderr);
      const m = /(\d+) passed, (\d+) failed\s*$/.exec(r.stdout || '');
      if (m) { passed += Number(m[1]); failed += Number(m[2]); }
      if (!m || r.status !== 0) { if (!m || !Number(m[2])) failed++; console.log(`  ✗ ${f}: the run did not finish cleanly (exit ${r.status})`); }
    }
    console.log(`\nall pages: ${passed} passed, ${failed} failed`);
  }
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error(e); try { await wipe(); await pool.end(); } catch { /* */ } process.exit(1); });

function fmt2(n) { return '$' + (Number(n) || 0).toFixed(2); }
