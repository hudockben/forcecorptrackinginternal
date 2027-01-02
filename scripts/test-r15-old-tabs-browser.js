#!/usr/bin/env node
'use strict';
/**
 * Tabs left open on an older build of a job page, against the server as it
 * is now: the page each build served, in a real browser, over the real
 * handlers and a real Postgres, signed in with real tokens.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-r15-old-tabs-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * Many users keep a job page open for days. Whatever the server stops sending
 * them or starts keeping, a tab of an older build must keep working, or fail
 * safe: no entry lost, no stored money replaced by a blank or 0. The builds:
 *
 *   build 2  bbf3c6c's pages: every level is drawn the Trucking tab's Rate
 *   build 3  the pages that first said build 3: sales sees no rate
 *   build 4  this checkout's pages (from build 4 on): below level 3 the
 *            server takes job saves from build 4 on
 *
 * Checked (trucking rates kept on the server, api/trucking.js):
 *   - build 3, sales: a new entry, a truck type and a job picked, the hours
 *     typed: not added (SFX-6: sales may not add a ticket, and its whole
 *     list's save adds none), each save logged 'not-added', the other
 *     entries as they were. Known limit: the cost row build 3 posts
 *     itself when a job is picked stays, a plain Daily Tracking row that
 *     no stored ticket links;
 *   - build 3, sales, the equipment list re-priced since the tab loaded: a
 *     truck type picked stores the list's rate now, not the tab's old copy;
 *   - build 2, sales, 999 typed into a Rate: the stored rate stays, the
 *     hours typed afterwards are saved, and the page shows no error;
 *   - build 3, level 2, a Rate emptied: the stored rate stays.
 *
 * Checked (daily-row money kept on the server below level 3, api/daily-rows.js):
 *   - build 3, level 2, Daily Tracking opened from the job card, the lists
 *     re-priced since the tab loaded: a row added, an employee, hours and a
 *     machine picked: the row stores the lists' prices now, not the tab's
 *     old copy;
 *   - build 3, level 1, Daily Entry, the lists re-priced since the tab
 *     loaded: the row stores the list's rate and machine price now; a travel
 *     row stores the travel rate (the form sends the employee's);
 *   - build 2, level 2, 999 typed into a row's Rate and Equip Unit Cost: the
 *     stored prices stay, the hours typed afterwards are saved;
 *   - build 2, level 2, a job picked on a new trucking entry before its truck
 *     type: the entry's Daily Tracking row carries the entry's rate (as before).
 *
 * Checked (the sales level is sent no trucking or daily-row money):
 *   - build 3, sales: the tab holds no rate (nor its copy in the browser's
 *     storage, nor its payroll hauls' prices); an hours edit on an entry
 *     linked to a job: the entry keeps its stored rate, its Daily Tracking
 *     row its price, both take the hours; nothing drawn reads "undefined" or
 *     "NaN";
 *   - build 2, sales: the Rate box is drawn empty; an hours edit keeps the
 *     stored rate and the row's price the same way.
 *   - builds 3 and 2, sales: an hours edit whose row write the server does
 *     not take (503) is held in the browser's write-ahead log, its price
 *     sent as 0; a level 3 who signs in next on that browser sends it: the
 *     row takes the hours and keeps its entry's price.
 *
 * Checked (daily-row money not sent below level 3, api/daily-rows.js):
 *   - builds 3 and 2, level 2: the tab holds Daily Tracking's rows without a
 *     rate, machine price or cost; nothing drawn reads "undefined" or "NaN";
 *     an hours edit keeps the stored prices; a row copied (neither build
 *     names its source) is stored with its source's prices, not $0;
 *   - build 3, level 2, an hours edit, an employee picked (the tab's list has
 *     no rates, so it blanks the rate) and a copy whose writes the server
 *     does not take (503), held in the browser; a level 3 who signs in next
 *     on that browser sends them: the stored prices kept, the employee at the
 *     list's rate, the copy at its source's, none at $0.
 *
 * Checked (cost rows, inventory, scale entries and fin settings not sent
 * below level 3, api/data/[key].js; inventory let go of a deleted row on the
 * server, api/daily-rows.js):
 *   - build 4, level 2: the tab holds the cost rows as id, codes and status;
 *     a job set Complete on its card completes the job's rows (one with no
 *     id among them), their bid figures as stored, another job's row as it
 *     was;
 *   - build 3, level 2: the job's save is refused ("Reload": the server
 *     takes job saves from build 5 on), and so is its cost rows' save, which
 *     the server holds to the build too: the job and every row as stored
 *     (none Complete while the job is not), the refusal shown, each sent
 *     once;
 *   - build 3, level 3: the same, for a tab that draws the money: both
 *     saves refused, the job and the rows as stored;
 *   - build 2, level 2: the same Complete is refused with the job's save
 *     (the page is out of date): the rows as stored, the refusal shown, sent
 *     once;
 *   - builds 4 and 3, level 3, a row added on Cost Tracking (the rows saved
 *     alone): build 4's is stored; build 3's is refused, the rows as stored,
 *     and the page shows the line a refused job save shows (out of date:
 *     reload, then make the change again);
 *   - builds 4 and 3, level 3, a unit set on the Scale of Economy (it saves
 *     the units, then each job whose bid lines carry those codes): build 4
 *     saves both; build 3's units' save is refused as its job's save is, the
 *     units and the bid line's unit as stored, the refusal shown;
 *   - build 3, level 3, a Procore estimate imported on the bid: the job's
 *     record is the one thing it saves, refused, the bid as stored, the
 *     refusal shown;
 *   - builds 3 and 4, level 3, an estimate that only re-quantifies the bid's
 *     own lines, then the Send to Procurement it offers, accepted and every
 *     line added (over the real Procurement handler): build 3's job save and
 *     its send are both refused (409 Reload), no Procurement row, the
 *     checklist says reload; build 4 saves the job and the rows at the
 *     estimate's quantities;
 *   - build 3, level 3, a bid line's quantity typed (refused), then Add to
 *     Procurement: the send is refused too, no row at the typed quantity;
 *   - build 3, level 3, a row sent before, the line's quantity typed
 *     (refused), then "Use bid qty" on the row the sheet flags: refused (409
 *     stale_bid), the row as stored, the sheet puts its Quantity back and
 *     says reload;
 *   - build 3, level 2: the tab was sent no inventory; a Daily Tracking row
 *     an Inventory entry drew, deleted: the entry lets go of it, the rest of
 *     it and the other entry as stored;
 *   - build 2, Paving level 2 (whose Home still lists Items Needing
 *     Attention; build 3's Home below level 3 does not): the list drawn from
 *     the rows' codes and status, no bid figure held.
 *
 * Checked (a job saved below level 3 has its split by year's bid budget
 * worked out on the server, api/lib/job-money-keep.js keepYears):
 *   - build 4, level 2, a bid line re-priced by a level 3 since the tab
 *     loaded: a year's part of the contract keyed on the job card is saved,
 *     its bid budget worked out from the stored prices, not the tab's; the
 *     price as the level 3 set it;
 *   - build 4, level 2, the same re-pricing, then a bid line's quantity
 *     changed (its own save, /api/bid-items): saved, the price as the level
 *     3 set it, and the answer hands the tab no price (it was sent none),
 *     only each line's weight, which it takes;
 *   - build 3, level 2, both: refused ("Reload"), the job as stored, the
 *     refusal shown, each save sent once.
 *
 * Checked (a job's bid prices not sent below level 3, api/lib/money-redact.js):
 *   - builds 3 and 2, level 2: the tab holds no bid price and no year's bid
 *     budget, nor its copy in the browser; its Bid Items drawn, nothing
 *     reading "undefined" or "NaN"; a quantity changed there is refused
 *     ("Reload"), sent once, the job as stored, the refusal shown.
 *
 * Checked (a division's lists saved whole from a page before build 8 are
 * refused with the reload line, at every level, G5, api/data/[key].js; they
 * were kept by level before, api/lib/lists-keep.js):
 *   - build 3, sales, a man and a machine re-priced by a level 3 since the
 *     tab loaded: a CRM value added is refused, nothing stored, the rates as
 *     the level 3 set them, the reload line shown, not "kept";
 *   - build 2, level 2, Manage Lists opened from Daily Tracking: a man added
 *     with his rates, a machine re-priced and a field type added: each save
 *     refused, the lists as stored, the reload line shown;
 *   - build 3, level 2, Procurement adding a supplier (it reads the lists
 *     first and sends the stamp it read): not added, it says so with the
 *     reload line, the lists as stored.
 *
 * Checked (pay rates, machine rates and supplier details not sent below
 * level 3, api/data/[key].js; the cases above read the lists so too):
 *   - build 3, level 1, a truck type picked on an entry linked to a job, then
 *     its hours typed: the tab holds no machine rate and fills none; the
 *     entry and its Daily Tracking row take the list's rate, and keep it
 *     when the hours edit sends the tab's old rate again;
 *   - build 3, level 2, Daily Tracking, and level 1, Daily Entry: the tab
 *     works out no price of its own (the form's machines carry none); the
 *     rows store the lists' prices;
 *   - build 3, sales, the CRM: the tab holds no rate; build 3, level 2,
 *     Procurement: the tab holds each supplier by its name alone; build 2,
 *     level 2, Manage Lists: every rate box drawn empty.
 *
 * Checked (build 8 as it was before the sales level stopped being sent a
 * construction schedule's PM, its bid lines' change orders and the job's
 * pin, and level 1 and 2 the CRM's pick lists):
 *   - sales: the schedule it holds and draws names no PM, and its save keeps
 *     the stored one; the job it holds carries one net change order a line
 *     (its Schedule tab shows "CO +200") and no pin, and its save keeps
 *     every change order and the pin as stored;
 *   - level 1: the tab holds none of the CRM's pick list values, and writes
 *     nothing to the lists.
 *
 * The pages are read from git: a shallow clone missing either commit prints
 * SKIP and exits non-zero (a skip is not a pass; `git fetch --deepen=300`).
 * Only this test's company (R15OLDTAB) is written, and it is taken off.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'r15-old-tabs-secret';
process.env.DATABASE_URL = URL_;
const CO = 'R15OLDTAB';

// ── The builds ───────────────────────────────────────────────────────────
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
function commitOf(ref) { try { return git('rev-parse', '--verify', '--quiet', ref + '^{commit}').trim(); } catch { return ''; } }
function firstWith(text) {
  try { return git('log', '--format=%H', '-S' + text, '--', 'tracker.html').trim().split('\n').filter(Boolean).pop() || ''; }
  catch { return ''; }
}
// Build 8 as it was before the sales level stopped being sent a schedule's
// PM, its bid lines' change orders and the job's pin (owner's call of
// 2026-12-22): the parent of the commit that brought the page's "Not shown
// at your level" in, or this checkout's own commit where that is not
// committed yet (the pages before it).
const BEFORE_SALES_FIELDS = (() => { const c = firstWith('_CS_PM_HIDDEN_TEXT'); return c ? commitOf(c + '^') : commitOf('HEAD'); })();
const BUILDS = { 2: commitOf('bbf3c6c'), 3: firstWith("const FCT_PAGE_REV = '3';"), 8: BEFORE_SALES_FIELDS };
for (const [n, sha] of Object.entries(BUILDS)) {
  if (!sha) {
    console.log(`SKIP: the build ${n} pages are not in this clone's history (git fetch --deepen=300, then run again)`);
    process.exit(1);
  }
}
const fileCache = new Map();
function fileAt(sha, rel) {
  const k = sha + ':' + rel;
  if (!fileCache.has(k)) {
    let body = null;
    try { body = execFileSync('git', ['show', k], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { body = null; }
    fileCache.set(k, body);
  }
  return fileCache.get(k);
}

// ── The server: the real handlers on Postgres ────────────────────────────
const pool = new Pool({ connectionString: URL_, max: 6 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  proc:     require(path.join(ROOT, 'api/procurement.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const PEOPLE = { sales: { turf: 'sales' }, l2: { turf: 'level2' }, l1: { turf: 'level1' }, l3: { turf: 'level3' }, pl2: { paving: 'level2' } };
const U = {};
async function teardown() {
  for (const t of ['record_tombstone_rejects', 'record_tombstones', 'trucking_entries_cleared']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Old Tabs Test', $2)`, [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'r15old_' + name;
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      // What sign-in hands the page (login.js), for its own idea of the level.
      user: { id: row.id, username, name: username, companyCode: CO, role: roles.turf || 'level1', divisionRoles: roles,
              allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const entry = async id => ((await getKey('fct_trucking:turf')) || []).find(e => e && e.id === id) || {};
const rowOf = async id => (await q(`SELECT equip_unit_cost::float8 AS rate, equip_hours::float8 AS hours, equipment FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0];
const dailyRow = async id => (await q(`SELECT employee, rate::float8 AS rate, labor_hours::float8 AS labor_hours, equipment,
    equip_unit_cost::float8 AS equip, equip_hours::float8 AS equip_hours, sub_code
  FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0];
const dailyIds = async () => new Set((await q('SELECT row_id FROM daily_tracking WHERE company_code = $1', [CO])).map(r => r.row_id));

const JOB = 'r15oldjob';
// The lists carry the mark the pages leave once they have filled the CRM's
// pick lists (_crm_lists_seeded), as a company's stored lists do. G5 added
// it: without it, a tab of build 2 or 3 saves the whole lists as it loads,
// to fill them, and from G5 that save is refused with the reload line (the
// lists' cases below), which the trucking and Daily Tracking cases do not
// weigh.
const LISTS = (triAxle = 95, ann = 31, excavator = 85) => ({
  equipment: [{ name: 'Tri-Axle 12', unit_cost: triAxle }, { name: 'Dump Truck 7', unit_cost: 88 }, { name: 'Excavator 320', unit_cost: excavator }],
  employees: [{ name: 'Dale', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' },
              { name: 'Ann', non_prevailing_rate: ann, prevailing_rate: 52.5, job_class: 'Laborer' }], suppliers: [], _crm_lists_seeded: true });
const TR = (id, extra) => Object.assign({ id, tr_number: 'TR-' + id, driver: 'Dale', truck_type: 'Dump Truck 7', project_id: '',
  date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '100', hours: '8', status: 'pending', notes: '', cost_code: '', sub_code: '' }, extra || {});
async function seed(lists = LISTS()) {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await putKey('fct_project_' + JOB, { id: JOB, 'project-name': 'Hauling Job', status: 'In Progress', 'contract-amount': '50000',
    bidItems: [{ id: 'b1', cost_code: 'Haul', sub_code: 'Stone', unit: 'TN', quantity: '100', unit_cost: '5', change_orders: [] },
               { id: 'b2', cost_code: 'General', sub_code: 'Travel', unit: 'HR', quantity: '10', unit_cost: '45', change_orders: [] }] });
  await putKey('fct_projects_index', { ids: [JOB], _ts: 1000 });
  await putKey('fct_lists', lists);
  await putKey('fct_trucking:turf', [TR('t1'), TR('t2', { rate: '88' })]);
}

// t1 drives a truck to the job, linked to its Daily Tracking row lk1; a
// payroll haul on the same job.
async function seedLinked() {
  await seed();
  await putKey('fct_trucking:turf', [TR('t1', { project_id: JOB, tr_row_id: 'lk1', cost_code: 'Haul', sub_code: 'Stone' }), TR('t2', { rate: '88' })]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, job_class, cost_code, sub_code,
             rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, quantity)
           VALUES ('lk1', $1, $2, 'turf', '2026-12-10', 'Trucking', 'Dale', 'Trucking', 'Haul', 'Stone', 0, 0, 'Dump Truck 7', 100, 8, 'Stone', 3)`, [JOB, CO]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, job_class, cost_code, sub_code,
             rate, labor_hours, equipment, equip_unit_cost, equip_hours, equip_total_override)
           VALUES ('ts7001-1-0-1', $1, $2, 'turf', '2026-12-11', 'Trucking', 'Dale', 'Trucking', 'Haul', 'Stone', 30, 8, 'Tri-Axle 12', 95, 8, 760)`, [JOB, CO]);
}

// Cost Tracking's rows: two on the job's bid codes (one with no id), one on
// codes the job does not bid; an Inventory entry that drew a Daily Tracking
// row of the job (iv1), and one that drew none.
const COST = () => [
  { id: 301, cost_code: 'Haul', sub_code: 'Stone', quantity: '100', bid_item_cost: '5', status: 'Active' },
  { cost_code: 'General', sub_code: 'Travel', quantity: '10', bid_item_cost: '45', status: 'Active' },
  { id: 303, cost_code: 'Other', sub_code: 'X', quantity: '7', bid_item_cost: '9', status: 'At Risk' },
];
const INVENTORY = () => [
  { id: 'n1', inv_number: 'INV-0001', project_id: JOB, inv_row_id: 'iv1', date: '2026-12-10', rubber_type: 'SBR', bags_produced: '20', unit_cost: '12.5' },
  { id: 'n2', inv_number: 'INV-0002', project_id: '', inv_row_id: null, date: '2026-12-11', rubber_type: 'EPDM', bags_produced: '4', unit_cost: '30' },
];
async function seedLevel3Only() {
  await seed();
  await putKey('fct_cost_rows', COST());
  await putKey('fct_inventory', INVENTORY());
  await putKey('fct_scale_manual', [{ id: 's1', job: 'Old Field', total_cost: '45000' }]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code,
             material, units_purchased, unit_cost, material_cost)
           VALUES ('iv1', $1, $2, 'turf', '2026-12-10', 'Material', '', 'Haul', 'Stone', 'SBR', 20, 12.5, 250)`, [JOB, CO]);
}
// The job card's Project Status, picked as a person does.
const setStatus = (page, status) => page.evaluate(({ job, status }) => {
  const sel = [...document.querySelectorAll('select')].find(s => (s.getAttribute('onchange') || '') === `updateProjectField('${job}','status',this.value)`);
  if (!sel) throw new Error('no status box on the job card');
  sel.value = status;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
}, { job: JOB, status });

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b(\d)\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = m && BUILDS[m[1]] ? fileAt(BUILDS[m[1]], m[2]) : null;
  if (m && m[1] === '4') {
    const f = path.join(ROOT, m[2]);
    if (f.startsWith(ROOT + path.sep) && fs.existsSync(f) && !fs.statSync(f).isDirectory()) body = fs.readFileSync(f);
  }
  if (!body) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(m[2]) ? 'text/javascript' : /\.css$/.test(m[2]) ? 'text/css' : 'text/html' });
  res.end(body);
});

// Each write is handed to its handler in the order the page sent it, one at
// a time: what reaches the server first is answered first.
let chain = Promise.resolve();
// `entry`, given: the request's line in the tab's log, which takes the
// answer's error name (a job save's Conflict from a Refused).
function viaHandler(handler, route, query, entry) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  const run = () => new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers: rq.headers(), body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
  const p = rq.method() === 'GET' ? run() : (chain = chain.then(run, run));
  return p.then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    if (entry && out && out.error) entry.error = out.error;
    return status;
  });
}

let browser = null;
// `where`: the tab the test starts on (its button clicked, as a person does).
const READY = {
  trucking:    () => document.querySelectorAll('#trucking-root input[data-tr-field="hours"]').length > 0,
  info:        job => !!document.getElementById('pcard-' + job),
  'mob-entry': () => !!document.getElementById('mob-project') && !!document.querySelector('.mob-hrs-inp[data-block="0"]'),
  home:        () => !!document.querySelector('#home-content .home-section-title'),
};
// Set: each Daily Tracking write is answered 503 (the server out of reach),
// so the page keeps it in its write-ahead log.
let failRowWrites = false;
// Set: Procurement's requests go to its real handler (otherwise answered {}),
// and the page's dialogs (an import's "Send the bid lines to Procurement
// now?") are accepted rather than dismissed.
let realProcurement = false;
let acceptDialogs = false;
// `page`: another division's page (file, division, the job it waits for).
// `reuse`: a browser (context) already open, whose storage the page finds.
async function openTab(build, who, where = 'trucking', page0 = { file: 'tracker.html', division: 'turf', job: JOB }, reuse = null) {
  const ctx = reuse || await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => (acceptDialogs ? d.accept() : d.dismiss()).catch(() => {}));
  await page.addInitScript(({ t, user, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: U[who].token, user: U[who].user, division: page0.division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = key => { const e = { m, key }; log.push(e); return e; };
    if (p.startsWith('/api/data/')) { const key = decodeURIComponent(p.slice('/api/data/'.length)); const e = note(key); e.status = await viaHandler(H.data, route, { ...qy, key }, e); return; }
    if (p === '/api/bid-items') { const e = note('bid-items'); e.status = await viaHandler(H.bid, route, qy, e); return; }
    if (p === '/api/daily-rows') {
      const e = note('daily-rows');
      if (failRowWrites && m !== 'GET') { e.status = 503; return json({ error: 'Unavailable', detail: 'Try again in a moment.' }, 503); }
      e.status = await viaHandler(H.rows, route, qy); return;
    }
    if (p === '/api/trucking') { const e = note('trucking'); e.status = await viaHandler(H.trucking, route, qy); return; }
    if (p === '/api/procurement' && realProcurement) {
      const e = note('procurement' + (qy.action ? ':' + qy.action : ''));
      e.status = await viaHandler(H.proc, route, qy, e); return;
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(`${BASE}/b${build}/${page0.file}`);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
  await quiet(log);
  // Daily Entry's button is shown by the phone stylesheet only: clicked from script.
  await page.evaluate(w => document.querySelector(`.tab-btn[data-tab="${w}"]`).click(), where);
  await page.waitForFunction(READY[where], page0.job, { timeout: 15000 });
  return { ctx, page, errors, log };
}
// No request for 1.5 s, and none still being answered.
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
const saveError = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
// A combobox pick, as the page commits it: the value, then a change.
const pick = (page, id, field, value, cbValue) => page.evaluate(({ id, field, value, cbValue }) => {
  const el = document.querySelector(`#trucking-root input[data-tr-id="${id}"][data-tr-field="${field}"]`);
  if (!el) throw new Error('no ' + field + ' box for ' + id);
  el.value = value;
  if (cbValue !== undefined) el.dataset.cbValue = cbValue;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, { id, field, value, cbValue });
// A Daily Tracking cell edited as the page takes it: a picker commits its
// value (input, then change); a typed box sends input, then change on blur.
const dailySet = (page, job, i, f, value) => page.evaluate(({ job, i, f, value }) => {
  const el = document.querySelector(`#daily-tbody-${job} [data-f="${f}"][data-i="${i}"]`);
  if (!el) throw new Error('no ' + f + ' cell on row ' + i);
  el.value = value;
  if (el.classList.contains('cb-input')) return cbCommitInput(el);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, { job, i, f, value });
async function openDaily(tab) {
  await tab.page.click(`#pcard-${JOB} button:has-text("Daily Tracking")`);
  await tab.page.waitForFunction(job => !!document.getElementById('daily-tbody-' + job), JOB, { timeout: 15000 });
  await quiet(tab.log);
}
const type = async (page, id, field, value) => {
  const sel = `#trucking-root input[data-tr-id="${id}"][data-tr-field="${field}"]`;
  await page.fill(sel, '');
  await page.type(sel, value);
};

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();

    console.log(`\n[build 3 (${BUILDS[3].slice(0, 7)}), sales: a new entry, a truck type and a job picked, the hours typed]`);
    await seed();
    let tab = await openTab(3, 'sales');
    assert('(control) the tab draws no Rate for sales', await tab.page.evaluate(() => !document.querySelector('#trucking-root input[data-tr-field="rate"]')));
    const rowIds = async () => (await q('SELECT row_id FROM daily_tracking WHERE company_code = $1', [CO])).map(r => r.row_id);
    const rows0 = await rowIds();
    const newId = await tab.page.evaluate(() => { addTR(); return truckingEntries[truckingEntries.length - 1].id; });
    await quiet(tab.log);
    await pick(tab.page, newId, 'truck_type', 'Tri-Axle 12');
    await quiet(tab.log);
    await pick(tab.page, newId, 'project_id', 'Hauling Job', JOB);
    await quiet(tab.log);
    await type(tab.page, newId, 'hours', '6');
    await quiet(tab.log);
    let e = await entry(newId);
    assert('the new entry is not stored: sales may not add a ticket, and its whole list\'s save adds none (SFX-6)', !e.id, JSON.stringify(e));
    const notAdded = await q(`SELECT answer FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = $2`, [CO, newId]);
    assert('  its saves logged as not added', notAdded.length > 0 && notAdded.every(r => r.answer === 'not-added'), JSON.stringify(notAdded));
    // Build 3 posts the ticket's cost row itself (drPost) when a job is picked; the server takes it as a plain row
    // (daily rows are not SFX-6's: a known limit). No stored ticket links it.
    const rowsNew = (await rowIds()).filter(id => !rows0.includes(id));
    const linked = ((await getKey('fct_trucking:turf')) || []).filter(t => t && rowsNew.includes(String(t.tr_row_id)));
    assert('  the cost row build 3 posted itself stays a plain Daily Tracking row, linked by no stored ticket (known limit)',
      rowsNew.length === 1 && linked.length === 0, JSON.stringify({ rowsNew, linked: linked.map(t => t.id) }));
    let row;
    assert('the entries it did not touch keep their rates', (await entry('t1')).rate === '100' && (await entry('t2')).rate === '88');
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 3, sales: the equipment list re-priced since the tab loaded]');
    await seed();
    tab = await openTab(3, 'sales');
    await putKey('fct_lists', LISTS(99));                                   // an office edit, after the tab read the lists
    await pick(tab.page, 't1', 'truck_type', 'Tri-Axle 12');
    await quiet(tab.log);
    e = await entry('t1');
    assert('Tri-Axle 12 picked on t1: the list\'s rate now, 99 (not the tab\'s old 95, nor t1\'s 100)', e.truck_type === 'Tri-Axle 12' && e.rate === '99', JSON.stringify(e));
    // Below level 3 the lists come without machine rates: the tab fills none
    // (and sales is sent no trucking rate either).
    assert('(control) the tab, sent no machine rate, filled none: it holds no rate for t1',
      await tab.page.evaluate(() => truckingEntries.find(t => t.id === 't1').rate === undefined));
    await type(tab.page, 't1', 'hours', '7');
    await quiet(tab.log);
    e = await entry('t1');
    assert('the hours typed next (the tab sending no rate): 7 hours, the rate 99', e.hours === '7' && e.rate === '99', JSON.stringify(e));
    await tab.ctx.close();

    console.log(`\n[build 2 (${BUILDS[2].slice(0, 7)}), sales: 999 typed into a Rate]`);
    await seed();
    tab = await openTab(2, 'sales');
    assert('(control) the build 2 tab draws a Rate box for sales', await tab.page.evaluate(() => !!document.querySelector('#trucking-root input[data-tr-id="t1"][data-tr-field="rate"]')));
    await type(tab.page, 't1', 'rate', '999');
    await quiet(tab.log);
    assert('the stored rate stays 100', (await entry('t1')).rate === '100', JSON.stringify(await entry('t1')));
    await type(tab.page, 't1', 'hours', '9');
    await quiet(tab.log);
    e = await entry('t1');
    assert('the hours typed after it are saved (9), the rate still 100', e.hours === '9' && e.rate === '100', JSON.stringify(e));
    assert('nothing holding a rate stored blank or 0', ((await getKey('fct_trucking:turf')) || []).every(x => parseFloat(x.rate) > 0), JSON.stringify(await getKey('fct_trucking:turf')));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 3, level 2: a Rate emptied]');
    await seed();
    tab = await openTab(3, 'l2');
    await type(tab.page, 't2', 'rate', '');
    await quiet(tab.log);
    assert('(control) the tab sent it blank', await tab.page.evaluate(() => truckingEntries.find(t => t.id === 't2').rate === ''));
    assert('the stored rate stays 88', (await entry('t2')).rate === '88', JSON.stringify(await entry('t2')));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 3, level 1: a truck type picked on an entry linked to a job, then its hours typed]');
    await seedLinked();
    tab = await openTab(3, 'l1');
    assert('the tab holds no machine rate (it was sent none)', await tab.page.evaluate(() => lists.equipment.length === 3 && lists.equipment.every(x => !('unit_cost' in x))),
      await tab.page.evaluate(() => JSON.stringify(lists.equipment)));
    await pick(tab.page, 't1', 'truck_type', 'Tri-Axle 12');
    await quiet(tab.log);
    assert('(control) the tab filled no rate: it still holds and shows t1\'s 100', await tab.page.evaluate(() =>
      truckingEntries.find(t => t.id === 't1').rate === '100' && document.querySelector('#trucking-root input[data-tr-id="t1"][data-tr-field="rate"]').value === '100'));
    e = await entry('t1');
    row = await rowOf('lk1');
    assert('the entry: Tri-Axle 12 at the list\'s 95', e.truck_type === 'Tri-Axle 12' && e.rate === '95', JSON.stringify(e));
    assert('its Daily Tracking row: Tri-Axle 12 at 95', row && row.equipment === 'Tri-Axle 12' && row.rate === 95, JSON.stringify(row));
    await type(tab.page, 't1', 'hours', '9');
    await quiet(tab.log);
    e = await entry('t1');
    row = await rowOf('lk1');
    assert('(control) the hours edit sent the tab\'s old 100 again', tab.log.some(x => x.key === 'trucking' && x.m === 'PUT')
      && await tab.page.evaluate(() => truckingEntries.find(t => t.id === 't1').rate === '100'));
    assert('the entry after the hours edit: 9 hours, still 95 (the old rate sent again is not taken)', e.hours === '9' && e.rate === '95', JSON.stringify(e));
    assert('its row: 9 hours, still 95', row && row.hours === 9 && row.rate === 95, JSON.stringify(row));
    assert('the entry it did not touch keeps 88', (await entry('t2')).rate === '88');
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    // ── Daily-row money ────────────────────────────────────────────────────
    console.log('\n[build 3, level 2: Daily Tracking from the job card, the lists re-priced since the tab loaded]');
    await seed();
    tab = await openTab(3, 'l2', 'info');
    await openDaily(tab);
    await putKey('fct_lists', LISTS(95, 34, 90));                           // an office edit: Ann 31 → 34, Excavator 320 85 → 90
    await tab.page.click('#daily-fs-add');
    await quiet(tab.log);
    let di = await tab.page.evaluate(job => getProj(job).dailyRows.length - 1, JOB);
    const dId = await tab.page.evaluate(({ job, i }) => String(getProj(job).dailyRows[i].id), { job: JOB, i: di });
    assert('(control) the added row is stored', !!(await dailyRow(dId)));
    await dailySet(tab.page, JOB, di, 'employee', 'Ann');
    await quiet(tab.log);
    await dailySet(tab.page, JOB, di, 'labor_hours', '8');
    await quiet(tab.log);
    await dailySet(tab.page, JOB, di, 'equipment', 'Excavator 320');
    await quiet(tab.log);
    await dailySet(tab.page, JOB, di, 'equip_hours', '4');
    await quiet(tab.log);
    let mine = await tab.page.evaluate(({ job, i }) => { const r = getProj(job).dailyRows[i]; return { rate: r.rate, equip: r.equip_unit_cost }; }, { job: JOB, i: di });
    // Below level 3 the lists come without rates: the tab works out no price.
    assert('(control) the tab, sent no rates, worked out no price of its own (not 31 and 85)',
      !(parseFloat(mine.rate) > 0) && !(parseFloat(mine.equip) > 0), JSON.stringify(mine));
    assert('…it holds no man\'s or machine\'s rate', await tab.page.evaluate(() => lists.employees.every(e => !('non_prevailing_rate' in e) && !('prevailing_rate' in e))
      && lists.equipment.every(e => !('unit_cost' in e))), await tab.page.evaluate(() => JSON.stringify([lists.employees, lists.equipment])));
    let dr = await dailyRow(dId);
    assert('stored: Ann at the list\'s 34 now, 8 hours; Excavator 320 at 90, 4 hours',
      dr && dr.employee === 'Ann' && dr.rate === 34 && dr.labor_hours === 8 && dr.equipment === 'Excavator 320' && dr.equip === 90 && dr.equip_hours === 4, JSON.stringify(dr));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 3, level 1: Daily Entry, the lists re-priced since the tab loaded]');
    await seed();
    tab = await openTab(3, 'l1', 'mob-entry');
    await putKey('fct_lists', LISTS(95, 34, 90));
    const ucs = await tab.page.evaluate(() => [...document.querySelectorAll('#mob-entry-root option[data-uc]')].map(o => o.dataset.uc));
    assert('the form\'s machines carry no rate (each 0): the tab was sent none', ucs.length >= 3 && ucs.every(u => u === '0'), JSON.stringify(ucs));
    let had = await dailyIds();
    await tab.page.evaluate(job => {
      document.getElementById('mob-project').value = job;
      document.getElementById('mob-emp-Ann').checked = true;
      document.querySelector('.mob-hrs-inp[data-block="0"]').value = '8';
      const eq = document.querySelector('#mob-equip-blocks .mob-eq-sel');
      eq.value = 'Excavator 320';
      eq.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#mob-equip-blocks .mob-eq-hrs').value = '3';
      document.querySelector('#mob-equip-blocks .mob-eq-op').value = 'Ann';
      return submitMobileEntry();
    }, JOB);
    await quiet(tab.log);
    let added = [...(await dailyIds())].filter(id => !had.has(id));
    mine = await tab.page.evaluate(job => { const r = getProj(job).dailyRows.slice(-1)[0] || {}; return { rate: r.rate, equip: r.equip_unit_cost }; }, JOB);
    assert('(control) one row sent, with no price of the form\'s own (not 31 and 85)', added.length === 1 && !(parseFloat(mine.rate) > 0) && !(parseFloat(mine.equip) > 0),
      JSON.stringify({ added, mine }));
    dr = added.length === 1 ? await dailyRow(added[0]) : null;
    assert('stored: Ann at the list\'s 34 now, 8 hours; Excavator 320 at 90, 3 hours',
      dr && dr.employee === 'Ann' && dr.rate === 34 && dr.labor_hours === 8 && dr.equipment === 'Excavator 320' && dr.equip === 90 && dr.equip_hours === 3, JSON.stringify(dr));
    had = await dailyIds();
    await tab.page.evaluate(job => {
      document.getElementById('mob-project').value = job;
      document.getElementById('mob-emp-Ann').checked = true;
      const cc = document.querySelector('.mob-cc-sel[data-block="0"]');
      cc.value = 'General';
      mobUpdateSubCodesFor(cc);
      document.querySelector('.mob-sc-sel[data-block="0"]').value = 'Travel';
      document.querySelector('.mob-hrs-inp[data-block="0"]').value = '2';
      return submitMobileEntry();
    }, JOB);
    await quiet(tab.log);
    added = [...(await dailyIds())].filter(id => !had.has(id));
    dr = added.length === 1 ? await dailyRow(added[0]) : null;
    assert('a travel row: the travel rate 45 (the form sent Ann\'s rate)', dr && dr.sub_code === 'Travel' && dr.rate === 45 && dr.labor_hours === 2, JSON.stringify({ added, dr }));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 2, level 2: 999 typed into a Daily Tracking row\'s Rate and Equip Unit Cost]');
    await seed();
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours)
             VALUES ('d1', $1, $2, 'turf', '2026-12-10', 'Ann', 'Laborer', 31, 8, 'Excavator 320', 85, 4)`, [JOB, CO]);
    tab = await openTab(2, 'l2', 'info');
    await openDaily(tab);
    di = await tab.page.evaluate(job => (getProj(job).dailyRows || []).findIndex(r => String(r.id) === 'd1'), JOB);
    assert('(control) the build 2 tab draws the row with a Rate and an Equip Unit Cost box', di >= 0 && await tab.page.evaluate(({ job, i }) =>
      !!document.querySelector(`#daily-tbody-${job} input[data-f="rate"][data-i="${i}"]`) && !!document.querySelector(`#daily-tbody-${job} input[data-f="equip_unit_cost"][data-i="${i}"]`), { job: JOB, i: di }));
    await dailySet(tab.page, JOB, di, 'rate', '999');
    await quiet(tab.log);
    await dailySet(tab.page, JOB, di, 'equip_unit_cost', '999');
    await quiet(tab.log);
    dr = await dailyRow('d1');
    assert('the stored prices stay: 31 and 85', dr && dr.rate === 31 && dr.equip === 85, JSON.stringify(dr));
    await dailySet(tab.page, JOB, di, 'labor_hours', '9');
    await quiet(tab.log);
    dr = await dailyRow('d1');
    assert('the hours typed after them are saved (9), the prices still 31 and 85', dr && dr.labor_hours === 9 && dr.rate === 31 && dr.equip === 85, JSON.stringify(dr));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 2, level 2: a job picked on a new trucking entry before its truck type]');
    await seed();
    tab = await openTab(2, 'l2');
    const nId = await tab.page.evaluate(() => { addTR(); return truckingEntries[truckingEntries.length - 1].id; });
    await quiet(tab.log);
    await pick(tab.page, nId, 'project_id', 'Hauling Job', JOB);
    await quiet(tab.log);
    await pick(tab.page, nId, 'truck_type', 'Tri-Axle 12');
    await quiet(tab.log);
    await type(tab.page, nId, 'hours', '5');
    await quiet(tab.log);
    e = await entry(nId);
    row = e.tr_row_id ? await rowOf(e.tr_row_id) : null;
    assert('the entry: Tri-Axle 12 at 95, the job', e.truck_type === 'Tri-Axle 12' && e.rate === '95' && e.project_id === JOB, JSON.stringify(e));
    assert('its Daily Tracking row: Tri-Axle 12 at the entry\'s 95, 5 hours', row && row.equipment === 'Tri-Axle 12' && row.rate === 95 && row.hours === 5, JSON.stringify(row));
    const lr = e.tr_row_id ? await dailyRow(e.tr_row_id) : null;
    assert('…and no labour rate on it (the driver\'s hours are the truck\'s)', lr && lr.rate === 0, JSON.stringify(lr));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    // ── Sales: no trucking or daily-row money sent ─────────────────────────
    for (const build of [3, 2]) {
      console.log(`\n[build ${build}, sales, sent no rates: an hours edit on an entry linked to a job]`);
      await seedLinked();
      tab = await openTab(build, 'sales');
      const held = await tab.page.evaluate(() => {
        let copy = [];
        try { copy = JSON.parse(localStorage.getItem('fct_trucking') || '[]'); } catch { copy = null; }
        const payroll = typeof _trPayrollRows !== 'undefined' ? _trPayrollRows : null;
        return { mem: truckingEntries.map(t => Object.keys(t)), copy: Array.isArray(copy) ? copy.map(t => Object.keys(t)) : copy,
          payroll: payroll && payroll.map(r => Object.keys(r)), n: truckingEntries.length };
      });
      const money = /^(rate|rate_was|equip_unit_cost|unit_cost|material_cost|equip_total_override|total_cost)$/;
      assert('the tab holds its 2 entries, none with a rate', held.n === 2 && held.mem.every(ks => !ks.includes('rate') && !ks.includes('rate_was')), JSON.stringify(held.mem));
      assert('…nor does its copy in the browser\'s storage', Array.isArray(held.copy) && held.copy.length === 2 && held.copy.every(ks => !ks.includes('rate')), JSON.stringify(held.copy));
      if (held.payroll) {
        assert('…its payroll haul came without its price or total', held.payroll.length === 1 && held.payroll.every(ks => !ks.some(k => money.test(k))), JSON.stringify(held.payroll));
      }
      if (build === 2) {
        const box = await tab.page.evaluate(() => { const el = document.querySelector('#trucking-root input[data-tr-id="t1"][data-tr-field="rate"]'); return el ? el.value : null; });
        assert('(build 2) the Rate box is drawn empty', box === '', JSON.stringify(box));
      }
      await type(tab.page, 't1', 'hours', '9');
      await quiet(tab.log);
      e = await entry('t1');
      row = await rowOf('lk1');
      assert('the entry: 9 hours, its stored rate 100 kept', e.hours === '9' && e.rate === '100', JSON.stringify(e));
      assert('its Daily Tracking row: 9 hours, its price 100 kept', row && row.hours === 9 && row.rate === 100, JSON.stringify(row));
      assert('the entry it did not touch keeps 88', (await entry('t2')).rate === '88');
      const drawn = await tab.page.evaluate(() => {
        const root = document.getElementById('trucking-root');
        return root.innerText + ' ' + [...root.querySelectorAll('input')].map(i => i.value).join(' ');
      });
      assert('nothing on the Trucking tab reads "undefined" or "NaN"', !/undefined|NaN/.test(drawn), (drawn.match(/.{0,40}(undefined|NaN).{0,40}/) || [''])[0]);
      assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── Sales: the row's write held in the browser, sent under a level 3 ──
    const WAL_KEY = 'fct_dr_wal_turf@' + CO;
    for (const build of [3, 2]) {
      console.log(`\n[build ${build}, sales: an hours edit whose row write fails, then a level 3 signs in on the same browser]`);
      await seedLinked();
      tab = await openTab(build, 'sales');
      failRowWrites = true;
      const before = tab.log.length;
      await type(tab.page, 't1', 'hours', '9');
      // The write, and the page's three tries again (1 s, 2 s, 4 s apart).
      await until(() => tab.log.slice(before).filter(x => x.key === 'daily-rows' && x.m === 'PUT').length >= 4, 30000);
      await quiet(tab.log);
      const wal = await tab.page.evaluate(k => { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch { return null; } }, WAL_KEY);
      const held = wal && Object.values(wal).find(x => x && String(x.rowId) === 'lk1');
      assert('(control) the row\'s write is held in the browser: 9 hours, its price sent as "0"',
        held && held.method === 'PUT' && held.row && held.row.equip_hours === '9' && String(held.row.equip_unit_cost) === '0', JSON.stringify(wal));
      assert('(control) the entry took the hours, the row not yet', (await entry('t1')).hours === '9' && (await rowOf('lk1')).hours === 8, JSON.stringify(await rowOf('lk1')));
      failRowWrites = false;
      await tab.page.close();
      const l3 = await openTab(build, 'l3', 'trucking', undefined, tab.ctx);
      const sent = await until(() => l3.page.evaluate(k => { try { return Object.keys(JSON.parse(localStorage.getItem(k) || '{}')).length === 0; } catch { return false; } }, WAL_KEY), 30000);
      await quiet(l3.log);
      assert('(control) the level 3 page sent it (its log emptied, a row write answered 200)',
        sent && l3.log.some(x => x.key === 'daily-rows' && x.m === 'PUT' && x.status === 200), JSON.stringify(l3.log.filter(x => x.key === 'daily-rows')));
      row = await rowOf('lk1');
      assert('the row: 9 hours, its entry\'s price 100 kept (not $0)', row && row.hours === 9 && row.rate === 100, JSON.stringify(row));
      assert('the entry keeps its rate 100', (await entry('t1')).rate === '100', JSON.stringify(await entry('t1')));
      assert('no page error', l3.errors.length === 0, l3.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── Daily-row money not sent below level 3 (S11) ───────────────────────
    const ROW_MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];
    const seedDaily = async () => {
      await seed();
      await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, rate, labor_hours, equipment, equip_unit_cost, equip_hours)
               VALUES ('d1', $1, $2, 'turf', '2026-12-10', 'Ann', 'Laborer', 31, 8, 'Excavator 320', 85, 4),
                      ('d2', $1, $2, 'turf', '2026-12-09', 'Ann', 'Laborer', 31, 6, NULL, 0, 0)`, [JOB, CO]);
    };
    const heldMoney = page => page.evaluate(({ job, keys }) => (getProj(job).dailyRows || [])
      .map(r => ({ id: String(r.id), money: keys.filter(k => Object.prototype.hasOwnProperty.call(r, k) && r[k] !== undefined) })), { job: JOB, keys: ROW_MONEY });
    const copyOf = async (page, id) => {
      const before = await dailyIds();
      await page.evaluate(({ job, id }) => copyDailyRow(job, getProj(job).dailyRows.findIndex(r => String(r.id) === id)), { job: JOB, id });
      return before;
    };
    for (const build of [3, 2]) {
      console.log(`\n[build ${build}, level 2, sent no daily-row money: Daily Tracking, an hours edit and a copy]`);
      await seedDaily();
      tab = await openTab(build, 'l2', 'info');
      await openDaily(tab);
      const held = await heldMoney(tab.page);
      assert('the tab holds its two rows, none with a rate, machine price or cost', held.length === 2 && held.every(r => r.money.length === 0), JSON.stringify(held));
      const drawn = await tab.page.evaluate(job => {
        const tb = document.getElementById('daily-tbody-' + job);
        return tb.innerText + ' ' + [...tb.querySelectorAll('input, select')].map(i => i.value).join(' ');
      }, JOB);
      assert('nothing in Daily Tracking reads "undefined" or "NaN"', !/undefined|NaN/.test(drawn), (drawn.match(/.{0,40}(undefined|NaN).{0,40}/) || [''])[0]);
      di = await tab.page.evaluate(job => getProj(job).dailyRows.findIndex(r => String(r.id) === 'd1'), JOB);
      await dailySet(tab.page, JOB, di, 'labor_hours', '9');
      await quiet(tab.log);
      dr = await dailyRow('d1');
      assert('an hours edit: 9 hours, the rate 31 and the machine\'s 85 kept (not $0)', dr && dr.labor_hours === 9 && dr.rate === 31 && dr.equip === 85, JSON.stringify(dr));
      const before = await copyOf(tab.page, 'd1');
      await quiet(tab.log);
      const made = [...(await dailyIds())].filter(id => !before.has(id));
      dr = made.length === 1 ? await dailyRow(made[0]) : null;
      assert('the row copied (no source named): stored with its source\'s 31 and 85, not $0', dr && dr.employee === 'Ann' && dr.rate === 31 && dr.equip === 85 && dr.equip_hours === 4,
        JSON.stringify({ made, dr }));
      assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    console.log('\n[build 3, level 2: an hours edit, an employee picked and a copy whose writes fail, then a level 3 signs in on the same browser]');
    await seedDaily();
    tab = await openTab(3, 'l2', 'info');
    await openDaily(tab);
    failRowWrites = true;
    let n0 = tab.log.length;
    di = await tab.page.evaluate(job => getProj(job).dailyRows.findIndex(r => String(r.id) === 'd1'), JOB);
    await dailySet(tab.page, JOB, di, 'labor_hours', '9');
    const d2i = await tab.page.evaluate(job => getProj(job).dailyRows.findIndex(r => String(r.id) === 'd2'), JOB);
    await dailySet(tab.page, JOB, d2i, 'employee', 'Dale');
    const idsBefore = await copyOf(tab.page, 'd1');
    // Each write, and the page's three tries again (1 s, 2 s, 4 s apart).
    await until(() => tab.log.slice(n0).filter(x => x.key === 'daily-rows' && x.m !== 'GET').length >= 12, 40000);
    await quiet(tab.log);
    const wal = await tab.page.evaluate(k => { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch { return null; } }, WAL_KEY);
    const walRows = wal ? Object.values(wal) : [];
    const walPut = id => walRows.find(x => x && x.method === 'PUT' && String(x.rowId) === id);
    const walPost = walRows.find(x => x && x.method === 'POST');
    assert('(control) the three writes are held in the browser, as read (no rate or machine price on the hours edit or the copy; the employee\'s rate blanked)',
      walPut('d1') && walPut('d1').row.labor_hours === '9' && !('rate' in walPut('d1').row) && !('equip_unit_cost' in walPut('d1').row)
      && walPut('d2') && walPut('d2').row.employee === 'Dale' && String(walPut('d2').row.rate) === '' && !('equip_unit_cost' in walPut('d2').row)
      && walPost && !('rate' in walPost.row), JSON.stringify(wal));
    assert('(control) none stored yet', (await dailyRow('d1')).labor_hours === 8 && (await dailyRow('d2')).employee === 'Ann'
      && [...(await dailyIds())].every(id => idsBefore.has(id)));
    failRowWrites = false;
    await tab.page.close();
    {
      const l3 = await openTab(3, 'l3', 'info', undefined, tab.ctx);
      const sent = await until(() => l3.page.evaluate(k => { try { return Object.keys(JSON.parse(localStorage.getItem(k) || '{}')).length === 0; } catch { return false; } }, WAL_KEY), 30000);
      await quiet(l3.log);
      assert('(control) the level 3 page sent them (its log emptied)', sent && l3.log.some(x => x.key === 'daily-rows' && x.m === 'PUT' && x.status === 200),
        JSON.stringify(l3.log.filter(x => x.key === 'daily-rows')));
      dr = await dailyRow('d1');
      assert('the hours edit: 9 hours, its 31 and 85 kept (not $0)', dr && dr.labor_hours === 9 && dr.rate === 31 && dr.equip === 85, JSON.stringify(dr));
      dr = await dailyRow('d2');
      assert('the employee picked: Dale at the list\'s 30 (not $0)', dr && dr.employee === 'Dale' && dr.rate === 30, JSON.stringify(dr));
      const made = [...(await dailyIds())].filter(id => !idsBefore.has(id));
      dr = made.length === 1 ? await dailyRow(made[0]) : null;
      assert('the copy: its source\'s 31 and 85 (not $0)', dr && dr.rate === 31 && dr.equip === 85, JSON.stringify({ made, dr }));
      assert('no page error', l3.errors.length === 0, l3.errors.join(' | '));
    }
    await tab.ctx.close();

    // ── Cost rows, inventory, scale entries, fin settings ──────────────────
    for (const [build, who] of [[4, 'l2'], [3, 'l2'], [3, 'l3']]) {
      console.log(`\n[build ${build}, level ${who.slice(1)}: a job set Complete on its card]`);
      await seedLevel3Only();
      tab = await openTab(build, who, 'info');
      const costHeld = await tab.page.evaluate(() => ({ n: costRows.length, keys: [...new Set(costRows.flatMap(r => Object.keys(r)))].sort() }));
      if (who === 'l2') {
        assert('the tab holds the three cost rows as id, codes and status only',
          costHeld.n === 3 && costHeld.keys.every(k => ['id', 'cost_code', 'sub_code', 'status'].includes(k)), JSON.stringify(costHeld));
      } else {
        assert('(control) the tab holds the three cost rows with their bid figures', costHeld.n === 3 && costHeld.keys.includes('bid_item_cost'), JSON.stringify(costHeld));
      }
      await setStatus(tab.page, 'Complete');
      await quiet(tab.log);
      const cr = (await getKey('fct_cost_rows')) || [];
      const jobPuts = tab.log.filter(x => x.m === 'PUT' && x.key === 'fct_project_' + JOB);
      const crPuts = tab.log.filter(x => x.m === 'PUT' && x.key === 'fct_cost_rows');
      if (build === 4) {
        assert('the job is saved Complete', ((await getKey('fct_project_' + JOB)) || {}).status === 'Complete');
        assert('its cost rows\' save is taken (200), sent once', crPuts.length === 1 && crPuts[0].status === 200, JSON.stringify(crPuts));
        assert('its two rows Complete (the one with no id among them), the other job\'s row as it was',
          cr.length === 3 && cr[0].status === 'Complete' && cr[1].status === 'Complete' && cr[2].status === 'At Risk', JSON.stringify(cr));
        assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      } else {
        assert('the job\'s save is refused (409): the job as stored', jobPuts.length === 1 && jobPuts[0].status === 409
          && ((await getKey('fct_project_' + JOB)) || {}).status === 'In Progress', JSON.stringify(jobPuts));
        assert('its cost rows\' save is refused too (409 Reload), sent once', crPuts.length === 1 && crPuts[0].status === 409 && crPuts[0].error === 'Reload',
          JSON.stringify(crPuts));
        assert('every row\'s status as stored: none Complete while the job is not', cr.map(r => r.status).join(',') === COST().map(r => r.status).join(','),
          JSON.stringify(cr));
        assert('the refusal is shown ("Reload"), no page error', /out of date/.test(await saveError(tab.page)) && tab.errors.length === 0,
          (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      }
      assert('every row\'s codes and bid figures as stored', cr.map(r => [r.id, r.cost_code, r.sub_code, r.quantity, r.bid_item_cost].join('|')).join(',')
        === COST().map(r => [r.id, r.cost_code, r.sub_code, r.quantity, r.bid_item_cost].join('|')).join(','), JSON.stringify(cr));
      await tab.ctx.close();
    }

    console.log('\n[build 2, level 2: a job set Complete on its card]');
    {
      await seedLevel3Only();
      tab = await openTab(2, 'l2', 'info');
      await setStatus(tab.page, 'Complete');
      await quiet(tab.log);
      const cr = (await getKey('fct_cost_rows')) || [];
      assert('the job\'s save is refused (an out-of-date page): the job as stored', ((await getKey('fct_project_' + JOB)) || {}).status === 'In Progress');
      assert('…and its cost rows\' with it: every row as stored', cr.map(r => [r.id, r.status, r.quantity, r.bid_item_cost].join('|')).join(',')
        === COST().map(r => [r.id, r.status, r.quantity, r.bid_item_cost].join('|')).join(','), JSON.stringify(cr));
      const crPuts = tab.log.filter(e => e.m === 'PUT' && e.key === 'fct_cost_rows');
      assert('the cost rows\' save sent once, refused (409 Reload)', crPuts.length === 1 && crPuts[0].status === 409 && crPuts[0].error === 'Reload', JSON.stringify(crPuts));
      assert('the refusal is shown, no page error', (await saveError(tab.page)) !== '' && tab.errors.length === 0, tab.errors.join(' | '));
      await tab.ctx.close();
    }

    for (const build of [4, 3]) {
      console.log(`\n[build ${build}, level 3: a row added on Cost Tracking (a save of the rows alone)]`);
      await seedLevel3Only();
      tab = await openTab(build, 'l3', 'info');
      await tab.page.evaluate(() => document.querySelector('.tab-btn[data-tab="cost"]').click());
      await quiet(tab.log);
      const n0 = tab.log.length;
      await tab.page.evaluate(() => addCostRow());
      await quiet(tab.log);
      const crPuts = tab.log.slice(n0).filter(x => x.m === 'PUT' && x.key === 'fct_cost_rows');
      const cr = (await getKey('fct_cost_rows')) || [];
      if (build === 4) {
        assert('the rows\' save is taken (200): the three rows and the new one', crPuts.length === 1 && crPuts[0].status === 200 && cr.length === 4, JSON.stringify(crPuts) + ' ' + cr.length);
        assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      } else {
        assert('the rows\' save is refused (409 Reload), sent once: the three rows as stored', crPuts.length === 1 && crPuts[0].status === 409 && crPuts[0].error === 'Reload'
          && JSON.stringify(cr.map(r => r.id)) === JSON.stringify(COST().map(r => r.id)), JSON.stringify(crPuts) + ' ' + JSON.stringify(cr));
        assert('the page says it is out of date, as for a job\'s save ("Reload the page, then make the change again"), no page error',
          /out of date/.test(await saveError(tab.page)) && /Reload the page, then make the change again/.test(await saveError(tab.page)) && tab.errors.length === 0,
          (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      }
      await tab.ctx.close();
    }

    // Keys in order, as Postgres does not keep them.
    const sorted = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
    for (const build of [4, 3]) {
      console.log(`\n[build ${build}, level 3: a unit set on the Scale of Economy]`);
      await seedLevel3Only();
      await putKey('fct_soe_units', { 'General||Travel': 'HR' });
      tab = await openTab(build, 'l3', 'info');
      await tab.page.evaluate(() => analyticsSwitchTab('scale'));
      await quiet(tab.log);
      // The unit box's commit (_soeEditUnit): Haul / Stone in CY.
      const n0 = tab.log.length;
      await tab.page.evaluate(() => _soeSetUnit('Haul', 'Stone', 'CY'));
      await quiet(tab.log);
      const units = await getKey('fct_soe_units');
      const line = (((await getKey('fct_project_' + JOB)) || {}).bidItems || []).find(b => b.id === 'b1') || {};
      const writes = tab.log.slice(n0).filter(x => x.m !== 'GET');
      const unitPuts = writes.filter(x => x.key === 'fct_soe_units');
      const jobPuts = writes.filter(x => x.key === 'fct_project_' + JOB);
      if (build === 4) {
        assert('the units\' save is taken (200), sent once', unitPuts.length === 1 && unitPuts[0].status === 200, JSON.stringify(writes));
        assert('the units stored: Haul / Stone in CY beside the rest', sorted(units) === sorted({ 'General||Travel': 'HR', 'Haul||Stone': 'CY' }), JSON.stringify(units));
        assert('the job\'s save is taken: its Haul / Stone line in CY', jobPuts.length >= 1 && jobPuts.every(x => x.status === 200) && line.unit === 'CY',
          JSON.stringify(jobPuts) + ' ' + JSON.stringify(line));
        assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      } else {
        assert('the units\' save is refused (409 Reload), sent once', unitPuts.length === 1 && unitPuts[0].status === 409 && unitPuts[0].error === 'Reload',
          JSON.stringify(writes));
        assert('the units as stored', sorted(units) === sorted({ 'General||Travel': 'HR' }), JSON.stringify(units));
        assert('the job\'s save is refused (409): its Haul / Stone line in TN, as stored', jobPuts.length === 1 && jobPuts[0].status === 409 && line.unit === 'TN',
          JSON.stringify(jobPuts) + ' ' + JSON.stringify(line));
        assert('the refusal is shown ("Reload"), no page error', /out of date/.test(await saveError(tab.page)) && tab.errors.length === 0,
          (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      }
      await tab.ctx.close();
    }

    console.log('\n[build 3, level 3: a Procore estimate imported on the bid]');
    {
      await seed();
      tab = await openTab(3, 'l3', 'info');
      const before = await getKey('fct_project_' + JOB);
      const n0 = tab.log.length;
      await tab.page.evaluate(job => showProcoreImport(job), JOB);
      await tab.page.setInputFiles('#pc-file', { name: 'estimate.csv', mimeType: 'text/csv',
        buffer: Buffer.from('Estimate,Name,Quantity,U/M,Unit Cost\nHaul,,,,\n,Stone,120,TN,6\n,Gravel,50,TN,7\n') });
      await tab.page.waitForFunction(() => { const b = document.getElementById('pc-commit'); return !!b && !b.disabled; }, null, { timeout: 15000 });
      await tab.page.click('#pc-commit');
      await quiet(tab.log);
      const held = await tab.page.evaluate(job => getProj(job).bidItems.map(b => [b.cost_code, b.sub_code, b.quantity, b.unit_cost].join('|')), JOB);
      assert('(control) the tab took the estimate: Haul / Stone at 120 × 6, Haul / Gravel added',
        held.includes('Haul|Stone|120|6') && held.includes('Haul|Gravel|50|7'), JSON.stringify(held));
      const writes = tab.log.slice(n0).filter(x => x.m !== 'GET');
      const jobPuts = writes.filter(x => x.key === 'fct_project_' + JOB);
      assert('its one save is the job\'s record, refused (409 Reload)', jobPuts.length === 1 && jobPuts[0].status === 409 && jobPuts[0].error === 'Reload',
        JSON.stringify(writes));
      assert('nothing else written (the job index\'s stamp at most)', writes.every(x => x.key === 'fct_project_' + JOB || x.key === 'fct_projects_index'),
        JSON.stringify(writes));
      const after = await getKey('fct_project_' + JOB);
      assert('the bid as stored', sorted(after) === sorted(before), JSON.stringify(after && after.bidItems));
      assert('the refusal is shown ("Reload"), no page error', /out of date/.test(await saveError(tab.page)) && tab.errors.length === 0,
        (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // What a tab sends to Procurement from its copy of the bid, over the real
    // handler (api/procurement.js): the send it offers after an estimate
    // that only re-quantifies the bid's own lines (the ids and codes as
    // stored, so the checklist finds the bid it holds agrees with the
    // server's), a send after a bid line's own edit, and "Use bid qty" on a
    // row sent before. Build 4 is this checkout's page: its import is saved,
    // its send taken.
    realProcurement = true;
    const procRows = () => q(`SELECT id, bid_item_id, quantity::float8 AS qty, unit, bid_qty_at_send::float8 AS at_send
      FROM procurement_items WHERE company_code = $1 AND deleted_at IS NULL ORDER BY bid_item_id`, [CO]);
    // The checklist's lines, every one ticked, then Add.
    const sendAll = async page => {
      const listed = await page.waitForFunction(() => document.querySelectorAll('[data-si]').length > 0, null, { timeout: 20000 }).then(() => true, () => false);
      const lines = await page.evaluate(() => [...document.querySelectorAll('[data-si]')].map(b => b.closest('label').textContent.replace(/\s+/g, ' ').trim()));
      if (listed) {
        await page.evaluate(() => document.querySelectorAll('[data-si]').forEach(b => { if (!b.disabled) { b.checked = true; b.dispatchEvent(new Event('change', { bubbles: true })); } }));
        await page.click('[data-send="go"]');
      }
      return lines;
    };
    const sendErr = page => page.evaluate(() => { const e = document.getElementById('fctproc-send-err'); return e ? e.textContent : ''; });
    const procWrites = (tab, n0) => tab.log.slice(n0).filter(x => x.m !== 'GET' && /^procurement/.test(x.key));
    for (const build of [3, 4]) {
      console.log(`\n[build ${build}, level 3: a Procore estimate that only re-quantifies the bid's lines, then the Send to Procurement it offers, accepted]`);
      await seed();
      acceptDialogs = true;
      tab = await openTab(build, 'l3', 'info');
      const before = await getKey('fct_project_' + JOB);
      const n0 = tab.log.length;
      await tab.page.evaluate(job => showProcoreImport(job), JOB);
      await tab.page.setInputFiles('#pc-file', { name: 'estimate.csv', mimeType: 'text/csv',
        buffer: Buffer.from('Estimate,Name,Quantity,U/M,Unit Cost\nHaul,,,,\n,Stone,250,TN,6\nGeneral,,,,\n,Travel,12,HR,45\n') });
      await tab.page.waitForFunction(() => { const b = document.getElementById('pc-commit'); return !!b && !b.disabled; }, null, { timeout: 15000 });
      await tab.page.click('#pc-commit');
      const lines = await sendAll(tab.page);
      assert('(control) the checklist it offers lists both lines at the estimate\'s quantities',
        lines.length === 2 && lines.some(l => /Stone/.test(l) && /250/.test(l)) && lines.some(l => /Travel/.test(l) && /12/.test(l)), JSON.stringify(lines));
      await sleep(500);
      await quiet(tab.log);
      const writes = tab.log.slice(n0).filter(x => x.m !== 'GET');
      const jobPuts = writes.filter(x => x.key === 'fct_project_' + JOB);
      const sends = procWrites(tab, n0);
      const rows = await procRows();
      const after = await getKey('fct_project_' + JOB);
      if (build === 3) {
        assert('the job\'s save is refused (409 Reload), the bid as stored', jobPuts.length === 1 && jobPuts[0].status === 409 && sorted(after) === sorted(before),
          JSON.stringify(jobPuts) + ' ' + JSON.stringify(after && after.bidItems));
        assert('the send is refused too (409 Reload), sent once: no Procurement row', sends.length === 1 && sends[0].key === 'procurement:send'
          && sends[0].status === 409 && sends[0].error === 'Reload' && rows.length === 0, JSON.stringify(sends) + ' ' + JSON.stringify(rows));
        assert('the checklist says the page is out of date (reload, then make the change again), no page error',
          /out of date/.test(await sendErr(tab.page)) && /Reload the page, then make the change again/.test(await sendErr(tab.page)) && tab.errors.length === 0,
          (await sendErr(tab.page)) + ' ' + tab.errors.join(' | '));
      } else {
        const q2 = id => ((after.bidItems || []).find(b => b.id === id) || {}).quantity;
        assert('the job is saved at the estimate\'s quantities (250 and 12)', jobPuts.length >= 1 && jobPuts.every(x => x.status === 200) && q2('b1') === '250' && q2('b2') === '12',
          JSON.stringify(jobPuts) + ' ' + JSON.stringify(after && after.bidItems));
        assert('the send is taken: a row for each line at the bid\'s quantity, as its bid at send',
          sends.length === 1 && sends[0].status === 200 && rows.length === 2 && rows[0].bid_item_id === 'b1' && rows[0].qty === 250 && rows[0].at_send === 250
            && rows[1].bid_item_id === 'b2' && rows[1].qty === 12 && rows[1].at_send === 12, JSON.stringify(sends) + ' ' + JSON.stringify(rows));
        assert('no error shown, no page error', (await sendErr(tab.page)) === '' && (await saveError(tab.page)) === '' && tab.errors.length === 0,
          (await sendErr(tab.page)) + ' ' + (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      }
      acceptDialogs = false;
      await tab.ctx.close();
    }

    console.log('\n[build 3, level 3: a bid line\'s quantity typed (refused), then Add to Procurement]');
    {
      await seed();
      tab = await openTab(3, 'l3', 'info');
      const before = await getKey('fct_project_' + JOB);
      const n0 = tab.log.length;
      await tab.page.evaluate(job => updateBidItem(job, 'b1', 'quantity', '300'), JOB);
      await sleep(1500);
      await quiet(tab.log);
      await tab.page.evaluate(job => { _procEnsureConfigured(); FCTProcurement.openSendModal(job); }, JOB);
      const lines = await sendAll(tab.page);
      assert('(control) the checklist lists the line at the quantity the tab holds (300)', lines.some(l => /Stone/.test(l) && /300/.test(l)), JSON.stringify(lines));
      await sleep(500);
      await quiet(tab.log);
      const bidPuts = tab.log.slice(n0).filter(x => x.m === 'PUT' && x.key === 'bid-items');
      const sends = procWrites(tab, n0);
      const rows = await procRows();
      assert('the bid line\'s save is refused (409 Reload), the bid as stored', bidPuts.length >= 1 && bidPuts.every(x => x.status === 409)
        && sorted(await getKey('fct_project_' + JOB)) === sorted(before), JSON.stringify(bidPuts));
      assert('the send is refused too (409 Reload), sent once: no Procurement row at 300', sends.length === 1 && sends[0].status === 409 && sends[0].error === 'Reload'
        && rows.length === 0, JSON.stringify(sends) + ' ' + JSON.stringify(rows));
      assert('the checklist says the page is out of date, no page error', /out of date/.test(await sendErr(tab.page)) && tab.errors.length === 0,
        (await sendErr(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    console.log('\n[build 3, level 3: a row sent before at 100 TN; the bid line\'s quantity typed (refused); "Use bid qty" on the row]');
    {
      await seed();
      await q(`INSERT INTO companies (code, name) VALUES ($1, 'Old Tabs Test') ON CONFLICT (code) DO NOTHING`, [CO]);
      await q(`INSERT INTO procurement_items (id, company_code, division, project_id, source, bid_item_id, cost_code, sub_code, quantity, unit, bid_qty_at_send, bid_unit_at_send)
               VALUES ('r15pr1', $1, 'turf', $2, 'bid', 'b1', 'Haul', 'Stone', 100, 'TN', 100, 'TN')`, [CO, JOB]);
      tab = await openTab(3, 'l3', 'info');
      await tab.page.evaluate(job => updateBidItem(job, 'b1', 'quantity', '300'), JOB);
      await sleep(1500);
      await quiet(tab.log);
      // The sheet opened on the job, as one the person left it on.
      await tab.page.evaluate(job => _fctScopedStorage(localStorage).setItem('fct_proc_project_turf', job), JOB);
      await tab.page.evaluate(() => document.querySelector('.tab-btn[data-tab="procurement"]').click());
      const USE = '[data-act="use-bid"][data-row="r15pr1"]', QTY = '[data-pr="r15pr1"][data-pf="quantity"]';
      const flagged = await tab.page.waitForFunction(sel => !!document.querySelector(sel), USE, { timeout: 20000 }).then(() => true, () => false);
      const flag = await tab.page.evaluate(() => { const e = document.querySelector('.fctproc-bidchg'); return e ? e.textContent : ''; });
      assert('(control) the sheet flags the row: the bid line changed since it was sent, as the tab holds it (100 → 300)', flagged && /100/.test(flag) && /300/.test(flag), flag);
      await quiet(tab.log);
      const n0 = tab.log.length;
      if (flagged) await tab.page.click(USE);
      await sleep(800);
      await quiet(tab.log);
      const patches = procWrites(tab, n0);
      const row = (await procRows())[0] || {};
      assert('"Use bid qty" is refused (409 stale_bid), sent once: the row at 100 TN, its bid at send 100', patches.length === 1 && patches[0].m === 'PATCH'
        && patches[0].status === 409 && patches[0].error === 'stale_bid' && row.qty === 100 && row.at_send === 100 && row.unit === 'TN',
        JSON.stringify(patches) + ' ' + JSON.stringify(row));
      const shown = await tab.page.evaluate(sel => { const e = document.querySelector(sel); return e ? e.value : null; }, QTY);
      assert('the sheet puts the row\'s Quantity back as saved (100) and says the page is out of date, no page error',
        shown === '100' && /out of date/.test(await saveError(tab.page)) && /Reload the page, then make the change again/.test(await saveError(tab.page)) && tab.errors.length === 0,
        shown + ' ' + (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }
    realProcurement = false;

    console.log('\n[build 3, level 2: a Daily Tracking row an Inventory entry drew, deleted]');
    await seedLevel3Only();
    tab = await openTab(3, 'l2', 'info');
    const invHeld = await tab.page.evaluate(() => ({ loaded: _inventoryLoaded, n: inventoryEntries.length, scale: scaleManualEntries.length }));
    assert('the tab was sent no inventory and no scale entries', invHeld.loaded === false && invHeld.n === 0 && invHeld.scale === 0, JSON.stringify(invHeld));
    await openDaily(tab);
    const ivAt = await tab.page.evaluate(job => getProj(job).dailyRows.findIndex(r => String(r.id) === 'iv1'), JOB);
    assert('(control) the row is on the job', ivAt >= 0);
    await tab.page.click(`#daily-tbody-${JOB} button.del-btn[data-i="${ivAt}"]`);
    await tab.page.click('.dc-yes');
    await quiet(tab.log);
    assert('the row is deleted', !(await dailyIds()).has('iv1'));
    const inv = (await getKey('fct_inventory')) || [];
    const n1 = inv.find(x => x.id === 'n1') || {}, n2 = inv.find(x => x.id === 'n2') || {};
    assert('the entry that drew it lets go of it, the rest of it as stored', inv.length === 2 && n1.inv_row_id === null
      && n1.bags_produced === '20' && n1.unit_cost === '12.5' && n1.project_id === JOB && n1.inv_number === 'INV-0001', JSON.stringify(inv));
    assert('the other entry as stored', n2.inv_row_id === null && n2.bags_produced === '4' && n2.unit_cost === '30', JSON.stringify(n2));
    assert('no inventory save sent by the tab', !tab.log.some(e => e.m === 'PUT' && e.key === 'fct_inventory'), JSON.stringify(tab.log.filter(e => e.m !== 'GET')));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    // ── The split by year ─────────────────────────────────────────────────
    for (const build of [4, 3]) {
      console.log(`\n[build ${build}, level 2: a year's part of the contract keyed, a bid line re-priced since the tab loaded]`);
      await seed();
      // $50,000, its bid 100 × 5 + 10 × 45 = $950; 2026 given $20,000, the rest in 2027.
      await putKey('fct_project_' + JOB, Object.assign(await getKey('fct_project_' + JOB),
        { 'contract-years': { rest: '2027', years: [{ year: '2026', amount: '20000', bid: '380' }] } }));
      tab = await openTab(build, 'l2', 'info');
      assert('(control) the card draws a box for 2026\'s part', await tab.page.evaluate(() => !!document.querySelector('input[aria-label="Contract for 2026"]')));
      // A level 3 prices the first line at 7 (the bid now 700 + 450 = $1,150).
      const reprice = await getKey('fct_project_' + JOB);
      reprice.bidItems[0].unit_cost = '7';
      await putKey('fct_project_' + JOB, reprice);
      await tab.page.evaluate(() => {
        const el = document.querySelector('input[aria-label="Contract for 2026"]');
        el.value = '25000';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await quiet(tab.log);
      const held = await tab.page.evaluate(job => getProj(job)['contract-years'].years[0].bid, JOB);
      const job = (await getKey('fct_project_' + JOB)) || {};
      const jobPuts = tab.log.filter(x => x.m === 'PUT' && x.key === 'fct_project_' + JOB);
      // Below level 3 the tab is sent no price (api/lib/money-redact.js): the
      // bid it works out of its own copy is $0, which the server does not take.
      assert('(control) the tab, sent no price, worked 2026\'s bid out as $0', held === '0', held);
      if (build === 4) {
        // Sent on the version the tab read (build 5): the level 3's price
        // since then meets it with one Conflict; the tab reads the job, puts
        // its change on it, and the save lands.
        assert('the job\'s save is taken (200)', jobPuts.length === 2 && jobPuts[0].status === 409 && jobPuts[0].error === 'Conflict' && jobPuts[1].status === 200,
          JSON.stringify(jobPuts));
        assert('2026 stored with its $25,000 and the bid worked out from the stored prices ($1,150 × 0.5 = $575)',
          job['contract-years'] && job['contract-years'].rest === '2027' && job['contract-years'].years.length === 1
          && job['contract-years'].years[0].year === '2026' && job['contract-years'].years[0].amount === '25000' && job['contract-years'].years[0].bid === '575',
          JSON.stringify(job['contract-years']));
        assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      } else {
        assert('the job\'s save is refused (409), sent once', jobPuts.length === 1 && jobPuts[0].status === 409, JSON.stringify(jobPuts));
        assert('2026 as stored: $20,000, its bid $380', job['contract-years'] && job['contract-years'].years.length === 1
          && job['contract-years'].years[0].amount === '20000' && job['contract-years'].years[0].bid === '380', JSON.stringify(job['contract-years']));
        assert('the refusal is shown ("Reload"), no page error', /out of date/.test(await saveError(tab.page)) && tab.errors.length === 0,
          (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      }
      assert('the line\'s price as the level 3 set it (7), the other\'s as stored', job.bidItems && job.bidItems[0].unit_cost === '7' && job.bidItems[1].unit_cost === '45',
        JSON.stringify(job.bidItems));
      await tab.ctx.close();
    }

    for (const build of [4, 3]) {
      console.log(`\n[build ${build}, level 2: a bid line's quantity changed, the line re-priced by a level 3 since the tab loaded]`);
      await seed();
      tab = await openTab(build, 'l2', 'info');
      const reprice2 = await getKey('fct_project_' + JOB);
      reprice2.bidItems[0].unit_cost = '6';
      await putKey('fct_project_' + JOB, reprice2);
      await tab.page.evaluate(job => updateBidItem(job, 'b1', 'quantity', '120'), JOB);
      await quiet(tab.log);
      const linePuts = tab.log.filter(x => x.m === 'PUT' && x.key === 'bid-items');
      const b1 = (((await getKey('fct_project_' + JOB)) || {}).bidItems || [])[0] || {};
      if (build === 4) {
        // On the version the tab read (build 5): one Conflict (the level 3's
        // price since), then the line, put on the job as read, lands.
        assert('the line\'s save is taken (200)', linePuts.length === 2 && linePuts[0].status === 409 && linePuts[0].error === 'Conflict' && linePuts[1].status === 200,
          JSON.stringify(linePuts));
        assert('the line stored with its 120 and the level 3\'s price (6)', b1.quantity === 120 && b1.unit_cost === '6', JSON.stringify(b1));
        const tabLines = await tab.page.evaluate(job => getProj(job).bidItems.map(b => ({ id: b.id, unit_cost: b.unit_cost, priced: b.priced, w: b.pctWeight })), JOB);
        assert('the tab was sent no price, and the answer hands it none', tabLines.every(b => b.unit_cost === undefined), JSON.stringify(tabLines));
        // b1 weighed at the 100 TN it had before this save (api/lib/money-redact.js pctBasis), at the new price:
        // 600 and 450 of 1,050, each line its own cost code (571 and 428 whole tenths, the one left to General).
        assert('  it takes the answer\'s weights: 600 and 450 of 1,050 (57.1, 42.9), both lines priced',
          JSON.stringify(tabLines.map(b => [b.id, b.priced, b.w])) === JSON.stringify([['b1', true, 57.1], ['b2', true, 42.9]]), JSON.stringify(tabLines));
        assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      } else {
        assert('the line\'s save is refused (409), sent once, and no whole-job save in its place', linePuts.length === 1 && linePuts[0].status === 409
          && !tab.log.some(x => x.m === 'PUT' && x.key === 'fct_project_' + JOB), JSON.stringify(tab.log.filter(x => x.m !== 'GET')));
        assert('the line as stored: 100, the level 3\'s price (6)', String(b1.quantity) === '100' && b1.unit_cost === '6', JSON.stringify(b1));
        assert('the refusal is shown ("Reload"), no page error', /out of date/.test(await saveError(tab.page)) && tab.errors.length === 0,
          (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      }
      await tab.ctx.close();
    }

    // ── Bid prices not sent below level 3 (api/lib/money-redact.js) ─────────
    for (const build of [3, 2]) {
      console.log(`\n[build ${build}, level 2: the job read without its bid prices, its Bid Items opened, a quantity changed]`);
      await seed();
      await putKey('fct_project_' + JOB, Object.assign(await getKey('fct_project_' + JOB),
        { 'contract-years': { rest: '2027', years: [{ year: '2026', amount: '20000', bid: '380' }] } }));
      const before = await getKey('fct_project_' + JOB);
      tab = await openTab(build, 'l2', 'info');
      const heldJob = await tab.page.evaluate(job => JSON.stringify(getProj(job)), JOB);
      const copy = await tab.page.evaluate(() => localStorage.getItem(PROJECTS_KEY) || '');
      assert('the tab holds no bid price and no year\'s bid budget, nor its copy in the browser',
        !/"unit_cost"|"bid":/.test(heldJob) && !/"unit_cost"|"bid":/.test(copy), heldJob.slice(0, 300));
      await tab.page.evaluate(job => openBidView(job), JOB);
      await tab.page.waitForSelector('#bid-fullscreen', { state: 'visible', timeout: 10000 });
      await sleep(400);
      const bv = await tab.page.evaluate(() => {
        const el = document.getElementById('bid-fullscreen');
        return { text: el.innerText + ' ' + [...el.querySelectorAll('input')].map(i => i.value).join(' '), html: el.innerHTML };
      });
      assert('its Bid Items drawn, nothing reading "undefined" or "NaN"', /Haul/.test(bv.html) && /Travel/.test(bv.html) && !/undefined|NaN/.test(bv.text),
        (bv.text.match(/.{0,40}(undefined|NaN).{0,40}/) || [bv.text.slice(0, 300)])[0]);
      const n = tab.log.length;
      await tab.page.evaluate(job => updateBidItem(job, 'b1', 'quantity', '120'), JOB);
      await quiet(tab.log);
      await sleep(2500); await quiet(tab.log);
      const saves = tab.log.slice(n).filter(x => x.m !== 'GET');
      assert('its save is refused (409), sent once, no other save in its place', saves.length === 1 && saves[0].status === 409, JSON.stringify(saves));
      assert('the job as stored: every price, the quantity, the year\'s bid', JSON.stringify(await getKey('fct_project_' + JOB)) === JSON.stringify(before),
        JSON.stringify((await getKey('fct_project_' + JOB) || {}).bidItems));
      assert('the refusal is shown ("Reload"), no page error', /out of date/.test(await saveError(tab.page)) && tab.errors.length === 0,
        (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    console.log('\n[build 2, Paving level 2: Home\'s Items Needing Attention]');
    await seed();
    const PJOB = 'r15oldpave';
    await putKey('fct_paving_project_' + PJOB, { id: PJOB, 'project-name': 'Paving Lot', status: 'In Progress', 'contract-amount': '80000',
      bidItems: [{ id: 'pb1', cost_code: 'Asphalt', sub_code: 'Base', unit: 'TN', quantity: '100', unit_cost: '61', change_orders: [] }] });
    await putKey('fct_paving_projects_index', { ids: [PJOB], _ts: 1000 });
    await putKey('fct_paving_cost_rows', [
      { id: 401, cost_code: 'Asphalt', sub_code: 'Base', quantity: '100', bid_item_cost: '61.37', status: 'At Risk' },
      { cost_code: 'Asphalt', sub_code: 'Top', quantity: '40', bid_item_cost: '72.19', status: 'On Hold' },
      { id: 403, cost_code: 'Stone', sub_code: 'Sub', quantity: '9', bid_item_cost: '18.53', status: 'Active' }]);
    tab = await openTab(2, 'pl2', 'home', { file: 'paving.html', division: 'paving', job: PJOB });
    await tab.page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="home"]'); if (b) b.click(); if (typeof renderHomeTab === 'function') renderHomeTab(); });
    await quiet(tab.log);
    const home = await tab.page.evaluate(() => {
      const h = [...document.querySelectorAll('#home-content .home-section-title')].find(x => /Items Needing Attention/.test(x.textContent));
      const t = h && h.nextElementSibling;
      return { alerts: t ? [...t.querySelectorAll('tbody tr')].map(tr => [...tr.cells].map(c => c.textContent.trim())) : null,
        keys: [...new Set(costRows.flatMap(r => Object.keys(r)))].sort(), text: document.getElementById('home-content').innerText };
    });
    assert('the tab holds the cost rows as id, codes and status only', home.keys.every(k => ['id', 'cost_code', 'sub_code', 'status'].includes(k)), JSON.stringify(home.keys));
    assert('Items Needing Attention lists the row At Risk and the row On Hold', JSON.stringify(home.alerts) === JSON.stringify([['Asphalt', 'Base', 'At Risk'], ['Asphalt', 'Top', 'On Hold']]), JSON.stringify(home.alerts));
    assert('no row\'s bid cost on Home, nothing reads "undefined" or "NaN"', !/61\.37|72\.19|18\.53|undefined|NaN/.test(home.text), (home.text.match(/.{0,40}(61\.37|72\.19|18\.53|undefined|NaN).{0,40}/) || [''])[0]);
    assert('no page error', tab.errors.length === 0, tab.errors.join(' | '));
    await tab.ctx.close();

    // ── The lists ─────────────────────────────────────────────────────────
    // JSON with each object's keys in order (Postgres keeps a stored record's
    // keys in its own order).
    const C = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
    const CRM_LISTS = (lists, sources) => Object.assign(lists, { crm_sources: sources || ['Referral', 'Website'], _crm_lists_seeded: true });
    // G5 changed these three: below level 3 such a save was taken, the
    // rates and stored suppliers kept (lists-keep.js); from G5 a page before
    // build 8 saves no list whole, at any level (owner, 2026-12-19).
    const RELOAD_LINE = /This page is out of date, so the change was not saved\. Reload the page, then make the change again\./;
    console.log('\n[build 3, sales: a CRM value added, a man and a machine re-priced by a level 3 since the tab loaded]');
    await seed(CRM_LISTS(LISTS()));
    tab = await openTab(3, 'sales');
    await putKey('fct_lists', CRM_LISTS(LISTS(95, 40, 90)));              // Ann 31 → 40, Excavator 320 85 → 90, after the tab read them
    await tab.page.evaluate(() => openCrmLists('crm_sources'));
    await tab.page.fill('#crm-list-new', 'Walk-in');
    await tab.page.evaluate(() => crmListAddItem());
    await quiet(tab.log);
    let lists = (await getKey('fct_lists')) || {};
    let listPuts = tab.log.filter(x => x.m === 'PUT' && x.key === 'fct_lists');
    assert('(control) the tab holds no rate (it was sent none): Ann and Excavator 320 by name alone',
      await tab.page.evaluate(() => lists.employees.find(e => e.name === 'Ann').non_prevailing_rate === undefined && lists.equipment.find(e => e.name === 'Excavator 320').unit_cost === undefined));
    assert('the lists\' save is refused (409)', listPuts.length === 1 && listPuts[0].status === 409, JSON.stringify(listPuts));
    assert('the CRM value is not stored', JSON.stringify(lists.crm_sources) === JSON.stringify(['Referral', 'Website']), JSON.stringify(lists.crm_sources));
    assert('Ann\'s rate as the level 3 set it (40), not the tab\'s 31; Dale\'s as stored',
      (lists.employees || []).find(e => e.name === 'Ann').non_prevailing_rate === 40 && (lists.employees || []).find(e => e.name === 'Dale').non_prevailing_rate === 30, JSON.stringify(lists.employees));
    assert('Excavator 320 as the level 3 set it (90), not the tab\'s 85', C(lists.equipment) === C(LISTS(95, 40, 90).equipment), JSON.stringify(lists.equipment));
    assert('the reload line shown, not "kept"; no page error', RELOAD_LINE.test(await saveError(tab.page)) && !/kept/i.test(await saveError(tab.page)) && tab.errors.length === 0,
      (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 2, level 2: Manage Lists opened from Daily Tracking: a man added, a machine re-priced, a field type added]');
    await seed();
    tab = await openTab(2, 'l2', 'info');
    await openDaily(tab);
    await tab.page.click('#daily-fullscreen button:has-text("Manage Lists")');
    await tab.page.click('#modal-tabs .modal-tab-btn[data-list="employees"]');
    const boxes = await tab.page.evaluate(() => [...document.querySelectorAll('#items-employees input[data-field$="prevailing_rate"], #items-equipment input[data-field="unit_cost"]')].map(i => i.value));
    assert('every rate box drawn empty (the tab was sent no rate)', boxes.length === 7 && boxes.every(v => v === ''), JSON.stringify(boxes));
    await tab.page.fill('#new-employees', 'Zed');
    await tab.page.fill('#new-emp-np-rate', '99');
    await tab.page.fill('#new-emp-pw-rate', '120');
    // Each save refused shows the save banner over the top of the page: put
    // away (its Dismiss) before the next click, as a person would.
    const dismiss = () => tab.page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
    await tab.page.click('#panel-employees .add-item-row button:has-text("Add")');
    await quiet(tab.log); await dismiss();
    await tab.page.click('#modal-tabs .modal-tab-btn[data-list="equipment"]');
    await tab.page.fill('#items-equipment input[data-field="unit_cost"][data-idx="2"]', '999');
    await tab.page.click('#modal-tabs .modal-tab-btn[data-list="field_types"]');
    await quiet(tab.log); await dismiss();
    await tab.page.fill('#new-field_types', 'Sod');
    await tab.page.click('#panel-field_types .add-item-row button:has-text("Add")');
    await quiet(tab.log);
    lists = (await getKey('fct_lists')) || {};
    listPuts = tab.log.filter(x => x.m === 'PUT' && x.key === 'fct_lists');
    assert('(control) the tab holds Zed and Excavator 320 at 999', await tab.page.evaluate(() => lists.employees.some(e => e.name === 'Zed')
      && lists.equipment.find(e => e.name === 'Excavator 320').unit_cost === 999));
    assert('each of its lists\' saves is refused (409)', listPuts.length >= 3 && listPuts.every(x => x.status === 409), JSON.stringify(listPuts));
    assert('the employees as stored: no Zed, every rate as it was', C(lists.employees) === C(LISTS().employees), JSON.stringify(lists.employees));
    assert('the equipment as stored: Excavator 320 at 85', C(lists.equipment) === C(LISTS().equipment), JSON.stringify(lists.equipment));
    assert('the field type is not stored: the lists as they were', !(lists.field_types || []).length && C(lists) === C(LISTS()), JSON.stringify(lists));
    assert('the reload line shown, not "kept"; no page error', RELOAD_LINE.test(await saveError(tab.page)) && !/kept/i.test(await saveError(tab.page)) && tab.errors.length === 0,
      (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 3, level 2: Procurement adds a supplier (it reads the lists first and sends the stamp it read)]');
    await seed(Object.assign(LISTS(), { suppliers: [{ name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' }] }));
    tab = await openTab(3, 'l2', 'info');
    await putKey('fct_lists', Object.assign(LISTS(95, 40), { suppliers: [{ name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' }] }));
    const sups = await tab.page.evaluate(() => JSON.stringify(lists.suppliers));
    assert('the tab holds Acme Supply by its name alone (no state, address, phone or website)', /Acme Supply/.test(sups) && !/PA|1 Mill Rd|555-0100|acme\.test/.test(sups), sups);
    const addedAs = await tab.page.evaluate(() => fctAddSupplier('mulch  mart').then(n => n, e => 'threw: ' + e.message));
    await quiet(tab.log);
    lists = (await getKey('fct_lists')) || {};
    assert('the supplier is not added: the add says so with the reload line', /^threw: The supplier was not added: /.test(addedAs) && RELOAD_LINE.test(addedAs), addedAs);
    assert('…Acme Supply whole, alone, as stored', C(lists.suppliers) === C([{ name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' }]),
      JSON.stringify(lists.suppliers));
    assert('Ann\'s rate as stored (40)', (lists.employees || []).find(e => e.name === 'Ann').non_prevailing_rate === 40, JSON.stringify(lists.employees));
    assert('no "kept" shown, no page error', !/kept/i.test(await saveError(tab.page)) && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    // A tab of build 8 left open since before the sales level stopped being
    // sent a construction schedule's PM, each bid line's change orders and
    // the job's pin, and level 1 and 2 the CRM's pick lists (owner's call of
    // 2026-12-22): the server is all that hides them from it, and keeps them
    // when it saves.
    console.log(`\n[build 8 before the change (${BUILDS[8].slice(0, 7)}), sales: a job's construction schedule and its change orders]`);
    await seed();
    const COS8 = [{ id: 'co1', date: '2026-10-01', qty_delta: '300', note: 'Extra field' }, { id: 'co2', date: '2026-10-15', qty_delta: '-100', note: 'Less stone' }];
    await putKey('fct_project_' + JOB, { id: JOB, 'project-name': 'Hauling Job', status: 'In Progress', 'contract-amount': '50000', pm: 'Pat Example', pinned: true,
      bidItems: [{ id: 'b1', cost_code: 'Haul', sub_code: 'Stone', unit: 'TN', quantity: '100', unit_cost: '5', change_orders: COS8 },
                 { id: 'b2', cost_code: 'General', sub_code: 'Travel', unit: 'HR', quantity: '10', unit_cost: '45', change_orders: [] }] });
    const CS8 = 'fct_conschedule_' + JOB;
    await putKey(CS8, { header: { heading: 'Hauling Client', projectTitle: 'Hauling Job', pm: 'Pat Example', company: CO, date: '12/1/26', notes: 'Gate on Elm' },
      rows: [{ id: 'r1', kind: 'task', code: 'MB', description: 'Mobilize', start: '2027-03-01', end: '2027-03-03' },
             { id: 'r2', kind: 'task', code: 'GR', description: 'Grade', start: '2027-03-04', end: '2027-03-09' }], projectId: JOB });
    tab = await openTab(8, 'sales');
    await tab.page.evaluate(() => { const el = document.getElementById('schedules-item-construction') || document.querySelector('.tab-btn[data-tab="construction"]'); if (el) el.click(); });
    await tab.page.evaluate(job => _csLoadJob(job), JOB);
    await until(() => tab.page.evaluate(() => typeof _csData !== 'undefined' && !!_csData && Array.isArray(_csData.rows)));
    await quiet(tab.log);
    const held8 = await tab.page.evaluate(job => {
      const panel = document.getElementById('tab-construction');
      const p = projectsList.find(x => x.id === job);
      return { cs: JSON.stringify(_csData), text: panel ? panel.innerText : '', cos: p && p.bidItems[0].change_orders, pinned: p ? ('pinned' in p) : null,
        detail: p ? renderScheduleProjectDetail(p).replace(/<[^>]+>/g, ' ') : '' };
    }, JOB);
    assert('* build 8, sales: the schedule it holds and draws names no PM', !held8.cs.includes('Pat Example') && !held8.text.includes('Pat Example'),
      (held8.cs.match(/"header":\{[^}]*\}/) || [''])[0]);
    assert('* build 8, sales: the job it holds carries one net change order for the line (+200), no date or note of one, and no pin',
      C(held8.cos) === C([{ id: 'net', qty_delta: 200, net: true }]) && held8.pinned === false, JSON.stringify(held8.cos));
    assert('build 8, sales: its Schedule tab shows the line\'s change orders as their net (CO +200)', /CO \+200/.test(held8.detail),
      (held8.detail.match(/.{0,60}CO .{0,40}/) || [''])[0]);
    let before8 = tab.log.length;
    await tab.page.evaluate(() => { _csHeaderEdit('notes', 'Gate on Oak'); _csSaveNow(); });
    await sleep(400);
    await quiet(tab.log);
    const cs8Saves = tab.log.slice(before8).filter(e => e.m === 'PUT' && e.key === CS8);
    const cs8 = await getKey(CS8);
    assert('build 8, sales: its schedule save taken (200), the PM as stored, its change taken, no mark stored', cs8Saves.length >= 1
      && cs8Saves.every(e => e.status === 200) && cs8.header.pm === 'Pat Example' && cs8.header.notes === 'Gate on Oak' && !('pmHidden' in cs8),
      JSON.stringify({ cs8Saves, header: cs8 && cs8.header }));
    before8 = tab.log.length;
    await tab.page.evaluate(job => updateProjectField(job, 'end-date', '2027-07-01'), JOB);
    await sleep(900);
    await quiet(tab.log);
    const job8Saves = tab.log.slice(before8).filter(e => e.m === 'PUT' && e.key === 'fct_project_' + JOB);
    const job8 = await getKey('fct_project_' + JOB);
    assert('build 8, sales: its job save taken (200), every change order and the pin as stored, its date taken', job8Saves.length === 1 && job8Saves[0].status === 200
      && C(job8.bidItems[0].change_orders) === C(COS8) && job8.pinned === true && job8['end-date'] === '2027-07-01', JSON.stringify({ job8Saves, bid: job8 && job8.bidItems[0], pinned: job8 && job8.pinned }));
    assert('build 8, sales: no page error', tab.errors.length === 0, tab.errors.join(' | '));
    await tab.ctx.close();

    console.log(`\n[build 8 before the change, level 1: the lists, the CRM's pick lists stored and filled]`);
    await seed(CRM_LISTS(LISTS(), ['Referral', 'Website']));
    tab = await openTab(8, 'l1', 'info');
    const lists8 = await tab.page.evaluate(() => JSON.stringify(lists));
    assert('* build 8, level 1: the tab holds none of the CRM\'s pick list values', !/Referral|Website/.test(lists8), lists8.slice(0, 400));
    const listWrites = tab.log.filter(e => e.m !== 'GET' && e.key === 'fct_lists');
    assert('build 8, level 1: it writes nothing to the lists (they are marked filled), no page error', listWrites.length === 0 && tab.errors.length === 0,
      JSON.stringify(listWrites) + ' ' + tab.errors.join(' | '));
    assert('build 8, level 1: the CRM\'s pick lists as stored', C((await getKey('fct_lists')).crm_sources) === C(['Referral', 'Website']));
    await tab.ctx.close();
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
