#!/usr/bin/env node
'use strict';
/**
 * What the sales level is not sent beyond a job's money (owner's call,
 * 2026-12-22), against a real Postgres: the real api/data/[key].js,
 * api/projects.js and api/bid-items.js, real sign-in tokens, the real
 * requireAuth reading each users row.
 *
 * (a) A construction schedule's project manager (fct_conschedule_<job>,
 *     header.pm)
 *   GET, single and _batch      the sales level in Turf: the header without
 *                               its PM, marked pmHidden; the name nowhere in
 *                               the answer; not kept by the browser. Level
 *                               1, 2, 3, admin and a platform admin: as
 *                               stored, no mark.
 *   PUT                         a sales save keeps the stored PM, whether it
 *                               leaves it out (what it reads), blanks it or
 *                               types one; its other changes land; the mark
 *                               never stored. A copy read by the sales level
 *                               saved by a login moved up since: the PM as
 *                               stored. Level 3's own save changes it
 *                               (control).
 *   PATCH                       the mark, by anyone: 400; the header, by the
 *                               sales level: 403; nothing stored.
 *   PUT from a build-4 tab      a sales tab of build 4 (before MIN_PAGE_REV)
 *                               that read the schedule after the deploy (no
 *                               PM, pmHidden) saves only the one-time cleanup
 *                               of its rows as it opens it: 200, nothing
 *                               written (before: signed out, 401).
 *   _batch of the schedule      not kept by the browser (no-store), for every
 *   alone                       level.
 * (b) A bid line's change orders, and the job's Home pin
 *   GET the record, _batch,     the sales level: each line's change orders
 *   the old single list,        as one net entry (id 'net', the net
 *   /api/projects               quantity, net: true), none where they come
 *                               to nothing (0) where it has change orders,
 *                               none where it has none; no pin. The record
 *                               and the jobs table agree. Level 1 and 2: as
 *                               stored.
 *   PUT                         a sales save of what it read, and one that
 *                               changes the net entry: every line's change
 *                               orders as stored, the pin as stored. A copy
 *                               read by the sales level saved by a login
 *                               moved up to level 2: the change orders as
 *                               stored.
 *   PATCH                       bid lines carrying the net entry, by anyone:
 *                               403, nothing stored. The pin, by the sales
 *                               level: 403.
 *   PUT /api/bid-items          a line carrying the net entry: 403, nothing
 *                               stored; one whose change orders net to 0
 *                               too (before: sent as none, and stored so).
 * (c) The CRM's pick lists in a division's lists (fct_lists, and Paving's)
 *   GET, single and _batch      level 1 and 2: none of the seven; the mark
 *                               that they were filled kept. Sales, level 3,
 *                               admin and a platform admin: as stored. Each
 *                               division by the caller's own level in it.
 *   POST (seed)                 a level 1 tab that reads none of them
 *                               (a page from before 4f2e05f3 seeds as it
 *                               loads): 200 ok, and nothing written: no
 *                               list filled or made, no mark set. A CRM
 *                               login's (sales) then fills them and sets
 *                               the mark, as before.
 * (d) A job's record or schedule that is not a record
 *   PATCH, fields an array      every level: 400, nothing stored (before:
 *                               the record wrapped in an array, every
 *                               refusal passed by, and the sales level and
 *                               level 1 then read it whole).
 *   GET, single and _batch      one stored so (an old merge's): the sales
 *                               level and level 1 read none (null); level 3
 *                               as stored.
 *   PUT of an array, text, a    every level: 400, nothing stored (before:
 *   number or true              stored as sent, the PM, contract, pin and
 *                               change orders gone).
 *   PUT null of a schedule      the sales level, level 1 and 2: 403, nothing
 *                               stored; level 3: deleted.
 *   PUT or PATCH of a schedule  level 1 (no Construction tab, edits nothing):
 *                               403, nothing stored; Kiewit level 2 saves
 *                               (control). Turf level 2, whose page has no
 *                               Construction tab either: see
 *                               test-turf-l2-schedule-sql.js.
 *
 * Every starred check fails on the code before: the sales level read the
 * schedule's PM, every change order and the pin, its saves stored them, and
 * level 1 and 2 read the CRM's pick lists.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-sales-hidden-fields-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sales-hidden-fields-test-secret';

const CO = 'SALESHF';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const neonShim = { neon: () => async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return (await pool.query(text, values)).rows;
} };
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return neonShim;
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '8';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  projects: require(path.join(ROOT, 'api/projects.js')),
  bid: require(path.join(ROOT, 'api/bid-items.js')),
};
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// JSON with each object's keys in order: Postgres keeps a jsonb object's keys
// in its own order.
const J = v => JSON.stringify(v, (k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const NO_STORE = r => /no-store/.test(String(r.headers['cache-control'] || ''));
const clone = v => JSON.parse(JSON.stringify(v));

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
// A save of a versioned key names the version the page read it at, read here
// just before, as a page holds the version of its last read.
async function withBase(handler, method, query, body) {
  if ((method !== 'PUT' && method !== 'PATCH') || !isObj(body) || 'baseVersion' in body) return body;
  const key = handler === H.bid ? (query || {}).projectKey : (query || {}).key;
  if (!key || !JV.isVersionedKey(key)) return body;
  const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? Object.assign({}, body, { baseVersion: r[0].v }) : body;
}
// A change to a list is sent as the current pages send it: build 8.
const ENDPOINT_REV = '8';
async function call(handler, method, query, body, user, rev) {
  body = await withBase(handler, method, query, body);
  const res = fakeRes();
  const build = rev !== undefined ? rev : (method === 'POST' ? ENDPOINT_REV : PAGE_REV);
  const headers = { 'x-fct-page-rev': String(build), authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_SALES: { turf: 'sales' }, P_SALES: { paving: 'sales' },
  T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  P_L1: { paving: 'level1' }, P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' },
  // Sales in Turf, moved up later on (UP below).
  T_UP: { turf: 'sales' },
  // Each division by its own level: level 1 in Turf, sales in Paving.
  TL1_PS: { turf: 'level1', paving: 'sales' },
  K_L1: { kiewit: 'level1' }, K_L2: { kiewit: 'level2' },
  PLAT: null,
};
const U = {};
async function teardown() {
  await q(`DELETE FROM bid_items WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM projects WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Hidden Fields Test', $2)`, [CO, ['turf', 'paving', 'kiewit']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const username = ('saleshf_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, roles ? JSON.stringify(roles) : null]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}
const setRoles = (who, roles) => q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify(roles), U[who].id]);

// ── Stored values ────────────────────────────────────────────────────────
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stored = async key => {
  const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0].value : undefined;
};
const get = (key, who) => call(H.data, 'GET', { key }, undefined, U[who]);
const batch = (keys, who) => call(H.data, 'GET', { key: '_batch', keys: keys.join(',') }, undefined, U[who]);

// ── (a) A construction schedule's PM ─────────────────────────────────────
const JOB_ID = 'hfjob';
const SCHED_KEY = 'fct_conschedule_' + JOB_ID;
const PM_NAME = 'Pat Example';
const SCHED = () => ({
  header: { heading: 'North Field District', projectTitle: 'North Field', pm: PM_NAME, company: CO, date: '12/1/26', notes: 'Gate on Elm' },
  rows: [
    { id: 'r1', kind: 'task', code: 'MB', description: 'Mobilize', start: '2027-03-01', end: '2027-03-03' },
    { id: 'r2', kind: 'task', code: 'GR', description: 'Grade', start: '2027-03-04', end: '2027-03-09' },
  ],
  projectId: JOB_ID,
});
const pmIn = v => JSON.stringify(v === undefined ? null : v).includes(PM_NAME);

async function testScheduleReads() {
  console.log('\n[a construction schedule: read by the sales level without its PM; by everyone else as stored]');
  await put(SCHED_KEY, SCHED());
  for (const who of ['T_SALES', 'T_UP']) {
    const r = await get(SCHED_KEY, who);
    const v = r.body && r.body.value;
    assert(`* ${who}: 200, the header without its PM, marked pmHidden, the name nowhere in the answer`, r.statusCode === 200
      && isObj(v) && isObj(v.header) && !('pm' in v.header) && v.pmHidden === true && !pmIn(r.body), show(r));
    assert(`${who}: the rest as stored (the header's other fields, the rows)`, isObj(v) && isObj(v.header)
      && v.header.projectTitle === 'North Field' && v.header.notes === 'Gate on Elm' && J(v.rows) === J(SCHED().rows), show(r));
    assert(`* ${who}: not kept by the browser (no-store)`, NO_STORE(r), J(r.headers));
    const b = await batch([SCHED_KEY, 'fct_lists'], who);
    const bv = b.body && b.body.values && b.body.values[SCHED_KEY];
    assert(`* ${who} through _batch: the same, no-store`, b.statusCode === 200 && NO_STORE(b) && isObj(bv) && isObj(bv.header)
      && !('pm' in bv.header) && bv.pmHidden === true && !pmIn(b.body), show(b));
    // The schedule alone (the lists' no-store aside): a copy per login.
    const b1 = await batch([SCHED_KEY], who);
    const b1v = b1.body && b1.body.values && b1.body.values[SCHED_KEY];
    assert(`* ${who} through _batch, the schedule alone: no PM, and no-store`, b1.statusCode === 200 && NO_STORE(b1)
      && isObj(b1v) && b1v.pmHidden === true && !pmIn(b1.body), `${show(b1)} cache-control=${b1.headers['cache-control']}`);
  }
  for (const who of ['T_L1', 'T_L2', 'T_L3', 'T_ADMIN', 'PLAT']) {
    const r = await get(SCHED_KEY, who);
    assert(`${who}: as stored, the PM in it, no mark (control)`, r.statusCode === 200 && J(r.body.value) === J(SCHED()), show(r));
    const b = await batch([SCHED_KEY], who);
    assert(`${who} through _batch: as stored`, b.statusCode === 200 && J(b.body.values[SCHED_KEY]) === J(SCHED()), show(b));
    if (who === 'T_L1') {
      assert(`* ${who} through _batch, the schedule alone: no-store`, NO_STORE(b), `cache-control=${b.headers['cache-control']}`);
    }
  }
  const r = await get(SCHED_KEY, 'P_SALES');
  assert('Paving sales (no Turf access): refused, as before (control)', r.statusCode === 403, show(r));
  assert('nothing stored changed by the reads', J(await stored(SCHED_KEY)) === J(SCHED()));
}

async function testScheduleSaves() {
  console.log('\n[a construction schedule saved by the sales level keeps the stored PM]');
  // What it read, a row changed: the PM as stored, the row taken.
  await put(SCHED_KEY, SCHED());
  const read = (await get(SCHED_KEY, 'T_SALES')).body.value;
  const edited = clone(read);
  edited.rows[1].description = 'Fine grade';
  let r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: edited }, U.T_SALES);
  let after = await stored(SCHED_KEY);
  assert('T_SALES saves what it read, a row changed: 200, the PM as stored, the row taken, no mark stored', r.statusCode === 200
    && after.header.pm === PM_NAME && after.rows[1].description === 'Fine grade' && !('pmHidden' in after), `${show(r)} ${J(after)}`);
  // Blanked, and typed.
  for (const [what, pm] of [['blank', ''], ['typed', 'Someone Else']]) {
    await put(SCHED_KEY, SCHED());
    const sent = clone(SCHED());
    sent.header.pm = pm;
    sent.header.notes = 'Gate on Oak';
    r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: sent }, U.T_SALES);
    after = await stored(SCHED_KEY);
    assert(`* T_SALES saves the PM ${what}: 200, the PM as stored, its other change taken`, r.statusCode === 200
      && after.header.pm === PM_NAME && after.header.notes === 'Gate on Oak', `${show(r)} ${J(after)}`);
  }
  // A schedule with no PM stored: none made by a sales save.
  const noPm = SCHED(); delete noPm.header.pm;
  await put(SCHED_KEY, noPm);
  const typed = clone(noPm); typed.header.pm = 'Someone Else';
  r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: typed }, U.T_SALES);
  after = await stored(SCHED_KEY);
  assert('* none stored: a sales save that types one stores none', r.statusCode === 200 && !('pm' in after.header), `${show(r)} ${J(after)}`);

  // A copy read by the sales level, saved by its login moved up to level 3
  // since (a tab open across the change): the PM as stored, no mark. (Turf
  // level 2 changes no schedule: its page has no Construction tab.)
  await put(SCHED_KEY, SCHED());
  const salesCopy = (await get(SCHED_KEY, 'T_UP')).body.value;
  await setRoles('T_UP', { turf: 'level3' });
  const upSent = clone(salesCopy); upSent.header.notes = 'Gate on Pine';
  r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: upSent }, U.T_UP);
  after = await stored(SCHED_KEY);
  assert('a sales copy (pmHidden) saved by its login moved up to level 3: 200, the PM as stored, its change taken, no mark stored',
    r.statusCode === 200 && after.header.pm === PM_NAME && after.header.notes === 'Gate on Pine' && !('pmHidden' in after), `${show(r)} ${J(after)}`);
  await setRoles('T_UP', { turf: 'sales' });

  // Level 3's own save changes it (control), and a mark sent by no page is
  // not stored.
  await put(SCHED_KEY, SCHED());
  const l3 = (await get(SCHED_KEY, 'T_L3')).body.value;
  l3.header.pm = 'New PM';
  r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: l3 }, U.T_L3);
  after = await stored(SCHED_KEY);
  assert('T_L3 changes the PM: 200, taken (control)', r.statusCode === 200 && after.header.pm === 'New PM' && !('pmHidden' in after), `${show(r)} ${J(after)}`);

  console.log('\n[a partial update of a schedule\'s header or its mark]');
  await put(SCHED_KEY, SCHED());
  const before = J(await stored(SCHED_KEY));
  r = await call(H.data, 'PATCH', { key: SCHED_KEY }, { fields: { header: { pm: 'Someone Else', projectTitle: 'North Field' } } }, U.T_SALES);
  assert('* T_SALES merges the header: refused (403), nothing stored', r.statusCode === 403 && J(await stored(SCHED_KEY)) === before, show(r));
  for (const who of ['T_SALES', 'T_L3']) {
    r = await call(H.data, 'PATCH', { key: SCHED_KEY }, { fields: { pmHidden: true } }, U[who]);
    assert(`* ${who} merges the mark: refused (400), nothing stored`, r.statusCode === 400 && J(await stored(SCHED_KEY)) === before, show(r));
  }
  r = await call(H.data, 'PATCH', { key: SCHED_KEY }, { fields: { header: Object.assign(SCHED().header, { pm: 'Lee Example' }) } }, U.T_L3);
  assert('T_L3 merges the header: 200, taken (control)', r.statusCode === 200 && (await stored(SCHED_KEY)).header.pm === 'Lee Example', show(r));

  console.log('\n[a sales tab of build 4 saves only the one-time cleanup of a schedule it read after the deploy]');
  // A tab from before MIN_PAGE_REV saves a schedule it opens once its rows'
  // cleanup has run (the old "Task" code cleared), naming no version. Its
  // copy, read after the deploy, holds no PM and the mark (built by hand
  // here, as such a read gives it: the page fills its header's blanks with
  // '' as it loads). Nothing changed: answered ok and nothing written. Weighed
  // with the PM, it was a change, and the tab was signed out (401).
  const OLD = () => Object.assign(SCHED(), { rows: [Object.assign(SCHED().rows[0], { code: 'Task' }), SCHED().rows[1]] });
  const versionOf = async key => (await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]))[0].v;
  await put(SCHED_KEY, OLD());
  let v0 = await versionOf(SCHED_KEY);
  const postDeploy = clone(OLD());
  postDeploy.header.pm = '';
  postDeploy.pmHidden = true;
  postDeploy.rows[0].code = '';
  postDeploy.projectId = JOB_ID;
  postDeploy.updatedAt = new Date().toISOString();
  r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: postDeploy, baseVersion: undefined }, U.T_SALES, '4');
  assert('* build-4 sales tab, cleanup-only save of a post-deploy read (no PM, pmHidden): 200 {ok:true}, nothing written, no sign-out',
    r.statusCode === 200 && J(r.body) === J({ ok: true }) && (await versionOf(SCHED_KEY)) === v0 && J(await stored(SCHED_KEY)) === J(OLD())
    && !r.headers['set-cookie'], `${show(r)} cookie=${r.headers['set-cookie']}`);
  const preDeploy = clone(OLD());
  preDeploy.rows[0].code = '';
  r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: preDeploy, baseVersion: undefined }, U.T_SALES, '4');
  assert('build-4 sales tab, cleanup-only save of a pre-deploy read (the PM as stored, no mark): 200 {ok:true}, nothing written (control)',
    r.statusCode === 200 && J(r.body) === J({ ok: true }) && (await versionOf(SCHED_KEY)) === v0 && J(await stored(SCHED_KEY)) === J(OLD()), show(r));
  const changed = clone(postDeploy); changed.rows[1].description = 'Fine grade';
  r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: changed, baseVersion: undefined }, U.T_SALES, '4');
  assert('build-4 sales tab, a real change: refused, the reload line (control), nothing written',
    r.statusCode === 401 && (await versionOf(SCHED_KEY)) === v0, show(r));
}

// ── (b) A bid line's change orders, and the job's pin ────────────────────
const COS = () => [
  { id: 'co1', date: '2026-10-01', qty_delta: '300', note: 'Extra field' },
  { id: 'co2', date: '2026-10-15', qty_delta: -100, note: 'Less fence' },
];
const NET = [{ id: 'net', qty_delta: 200, net: true }];
// A line whose change orders net to nothing (b3: +2 and -2).
const NET0 = [{ id: 'net', qty_delta: 0, net: true }];
const JOB = () => ({
  id: JOB_ID, 'project-name': 'North Field', 'job-number': '26-500', status: 'In Progress', client: 'North District',
  pinned: true,
  bidItems: [
    { id: 'b1', cost_code: '01', sub_code: '100', description: 'Sod', quantity: '1000', unit: 'SY', unit_cost: '4', change_orders: COS() },
    { id: 'b2', cost_code: '02', sub_code: '100', description: 'Seed', quantity: '10', unit: 'AC', unit_cost: '' },
    { id: 'b3', cost_code: '03', sub_code: '100', description: 'Fence', quantity: '5', unit: 'LF', unit_cost: '9',
      change_orders: [{ id: 'co3', qty_delta: 2 }, { id: 'co4', qty_delta: -2 }] },
  ],
  dailyRows: [],
});
const DIVS = [
  // l2: level 2 (merges the pin); bidder: the first level that edits the bid.
  { d: 'turf', key: 'fct_project_' + JOB_ID, sales: 'T_SALES', basic: ['T_L1', 'T_L2'], l2: 'T_L2', bidder: 'T_L2' },
  { d: 'paving', key: 'fct_paving_project_' + JOB_ID, sales: 'P_SALES', basic: ['P_L1', 'P_L2'], l2: 'P_L2', bidder: 'P_L3' },
];
const line = (v, id) => ((isObj(v) && Array.isArray(v.bidItems) ? v.bidItems : []).find(b => b && b.id === id)) || {};
function checkSalesBid(label, v) {
  assert(`* ${label}: each line's change orders as one net entry (+200), at 0 where they come to nothing, none where there are none`,
    J(line(v, 'b1').change_orders) === J(NET) && J(line(v, 'b3').change_orders) === J(NET0) && !('change_orders' in line(v, 'b2')), J(v && v.bidItems));
  assert(`* ${label}: no change order's date or note anywhere`, !/Extra field|Less fence|2026-10-15|"co1"|"co2"/.test(JSON.stringify(v)), J(v && v.bidItems));
  assert(`* ${label}: no pin`, isObj(v) && !('pinned' in v), J(v));
  assert(`${label}: its lines' quantities as stored`, line(v, 'b1').quantity === '1000' && line(v, 'b3').quantity === '5', J(v && v.bidItems));
}

async function testBidReads() {
  console.log('\n[a bid line\'s change orders and the pin, read by the sales level]');
  for (const { d, key, sales, basic } of DIVS) {
    await put(key, JOB());
    const list = d === 'turf' ? 'fct_projects' : 'fct_paving_projects';
    await put(list, [JOB()]);
    let r = await get(key, sales);
    assert(`${d}: ${sales} reads the record: 200`, r.statusCode === 200, show(r));
    checkSalesBid(`${d}: ${sales}, the record`, r.body.value);
    const b = await batch([key, list], sales);
    checkSalesBid(`${d}: ${sales} through _batch, the record`, b.body && b.body.values && b.body.values[key]);
    checkSalesBid(`${d}: ${sales} through _batch, the old list's job`, b.body && b.body.values && Array.isArray(b.body.values[list]) ? b.body.values[list][0] : null);
    for (const who of basic) {
      r = await get(key, who);
      const v = r.body && r.body.value;
      assert(`${d}: ${who}: every change order as stored, the pin as stored (control)`, r.statusCode === 200
        && J(line(v, 'b1').change_orders) === J(COS()) && v.pinned === true, show(r));
    }
  }
  // The jobs table agrees with the record.
  await q(`INSERT INTO projects (id, company_code, name, job_number, pinned) VALUES ($1, $2, 'North Field', '26-500', TRUE)`, ['tp_' + JOB_ID, CO]);
  await q(`INSERT INTO bid_items (id, project_id, company_code, cost_code, sub_code, description, quantity, unit, unit_cost, change_orders)
           VALUES ('tb1', $1, $2, '01', '100', 'Sod', 1000, 'SY', 4, $3::jsonb), ('tb2', $1, $2, '02', '100', 'Seed', 10, 'AC', 0, '[]'::jsonb),
                  ('tb3', $1, $2, '03', '100', 'Fence', 5, 'LF', 9, $4::jsonb)`,
  ['tp_' + JOB_ID, CO, JSON.stringify(COS()), JSON.stringify(JOB().bidItems[2].change_orders)]);
  const r = await call(H.projects, 'GET', {}, undefined, U.T_SALES);
  const p = (r.body && r.body.projects || [])[0] || {};
  const tl = id => (p.bidItems || []).find(x => x.id === id) || {};
  assert('* /api/projects, Turf sales: each line\'s change orders as one net entry, none where there are none, no pin', r.statusCode === 200
    && J(tl('tb1').change_orders) === J(NET) && J(tl('tb2').change_orders) === '[]' && J(tl('tb3').change_orders) === J(NET0) && !('pinned' in p)
    && !/Extra field|Less fence/.test(JSON.stringify(r.body)), show(r));
  const l1 = await call(H.projects, 'GET', {}, undefined, U.T_L1);
  const p1 = (l1.body && l1.body.projects || [])[0] || {};
  assert('/api/projects, Turf level 1: as stored, the pin too (control)', l1.statusCode === 200
    && J(((p1.bidItems || []).find(x => x.id === 'tb1') || {}).change_orders) === J(COS()) && p1.pinned === true, show(l1));
  await q(`DELETE FROM projects WHERE company_code = $1`, [CO]);
}

async function testBidSaves() {
  console.log('\n[a sales save keeps each line\'s change orders and the pin as stored]');
  for (const { d, key, sales, l2, bidder } of DIVS) {
    await put(key, JOB());
    const read = (await get(key, sales)).body.value;
    let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { status: 'Complete' }), costFree: true }, U[sales]);
    let after = await stored(key);
    assert(`${d}: ${sales} saves what it read: 200, every line's change orders as stored, the pin as stored, its status taken`,
      r.statusCode === 200 && J(line(after, 'b1').change_orders) === J(COS()) && J(line(after, 'b3').change_orders) === J(JOB().bidItems[2].change_orders)
      && after.pinned === true && after.status === 'Complete', `${show(r)} ${J(after)}`);
    // The net entry changed, the pin taken off.
    await put(key, JOB());
    const sent = clone(read);
    line(sent, 'b1').change_orders = [{ id: 'net', qty_delta: 900, net: true }];
    sent.pinned = false;
    r = await call(H.data, 'PUT', { key }, { value: sent, costFree: true }, U[sales]);
    after = await stored(key);
    assert(`* ${d}: ${sales} changes the net entry and the pin: 200, both as stored`, r.statusCode === 200
      && J(line(after, 'b1').change_orders) === J(COS()) && after.pinned === true, `${show(r)} ${J(after)}`);

    // A copy read by the sales level saved by a login moved up to level 2
    // since: the change orders as stored, not the net entry.
    await put(key, JOB());
    const moved = d === 'turf' ? 'T_UP' : null;
    if (moved) {
      const copy = (await get(key, moved)).body.value;
      await setRoles(moved, { turf: 'level2' });
      r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, copy, { 'end-date': '2027-06-01' }), costFree: true }, U[moved]);
      after = await stored(key);
      assert(`${d}: a sales copy saved by its login moved up to level 2: 200, every change order as stored, its change taken`,
        r.statusCode === 200 && J(line(after, 'b1').change_orders) === J(COS()) && after['end-date'] === '2027-06-01', `${show(r)} ${J(after)}`);
      await setRoles(moved, { turf: 'sales' });
    }

    console.log(`\n[${d}: a partial update or a bid line carrying the net entry]`);
    await put(key, JOB());
    const before = J(await stored(key));
    // The lines as stored but for the net entry (no read marker, which is
    // refused on its own): what a merge from a sales copy would store.
    const netLines = JOB().bidItems.map(b => (b.id === 'b1' ? Object.assign({}, b, { change_orders: NET }) : b));
    // (Turf level 2's merge of these lines was refused before too: a guard
    // there.)
    for (const who of [bidder, 'PLAT']) {
      r = await call(H.data, 'PATCH', { key }, { fields: { bidItems: netLines } }, U[who]);
      const star = who === 'T_L2' ? '' : '* ';
      assert(`${star}${d}: ${who} merges bid lines carrying the net entry: refused (403), nothing stored`, r.statusCode === 403
        && J(await stored(key)) === before, show(r));
    }
    r = await call(H.data, 'PATCH', { key }, { fields: { pinned: false } }, U[sales]);
    assert(`* ${d}: ${sales} merges the pin: refused (403), nothing stored`, r.statusCode === 403 && J(await stored(key)) === before, show(r));
    r = await call(H.data, 'PATCH', { key }, { fields: { pinned: false } }, U[l2]);
    assert(`${d}: ${l2} merges the pin: 200, taken (control)`, r.statusCode === 200 && (await stored(key)).pinned === false, show(r));

    await put(key, JOB());
    const was = J(await stored(key));
    // Below level 3 a line is sent without its price, as the pages send it.
    const netLine = Object.assign(clone(JOB().bidItems[0]), { change_orders: NET });
    if (d === 'turf') delete netLine.unit_cost;
    r = await call(H.bid, 'PUT', { id: 'b1', projectId: JOB_ID, projectKey: key }, { bidItem: netLine, ts: Date.now(), costFree: true }, U[bidder]);
    assert(`* ${d}: /api/bid-items, ${bidder} saves a line carrying the net entry: refused (403), nothing stored`, r.statusCode === 403
      && J(await stored(key)) === was, show(r));
    // A line whose change orders net to nothing, as the sales level read it
    // (b3): known as such a copy too. Sent as none before, its save stored
    // none, and both change orders were gone.
    const salesB3 = line((await get(key, sales)).body.value, 'b3');
    const net0Line = Object.assign(clone(salesB3), { target_date: '2027-05-01' });
    r = await call(H.bid, 'PUT', { id: 'b3', projectId: JOB_ID, projectKey: key }, { bidItem: net0Line, ts: Date.now(), costFree: true }, U[bidder]);
    assert(`* ${d}: /api/bid-items, ${bidder} saves the sales copy of a line whose change orders net to 0: refused (403), its change orders as stored`,
      r.statusCode === 403 && J(await stored(key)) === was && J(line(await stored(key), 'b3').change_orders) === J(JOB().bidItems[2].change_orders), show(r));
    const net0Lines = JOB().bidItems.map(b => (b.id === 'b3' ? Object.assign({}, b, { change_orders: NET0 }) : b));
    r = await call(H.data, 'PATCH', { key }, { fields: { bidItems: net0Lines } }, U.PLAT);
    assert(`* ${d}: PLAT merges bid lines carrying the entry at 0: refused (403), nothing stored`, r.statusCode === 403
      && J(await stored(key)) === was, show(r));
    const realLine = Object.assign(clone(JOB().bidItems[0]), { description: 'Sod, big roll' });
    if (d === 'turf') delete realLine.unit_cost;
    r = await call(H.bid, 'PUT', { id: 'b1', projectId: JOB_ID, projectKey: key }, { bidItem: realLine, ts: Date.now(), costFree: true }, U[bidder]);
    assert(`${d}: /api/bid-items, ${bidder} saves a line with its change orders as stored: 200, taken (control)`,
      r.statusCode === 200 && line(await stored(key), 'b1').description === 'Sod, big roll' && J(line(await stored(key), 'b1').change_orders) === J(COS()), show(r));
  }
}

// ── (c) The CRM's pick lists ─────────────────────────────────────────────
const CRM = { crm_contact_types: ['Athletic Director'], crm_org_types: ['School'], crm_field_types: ['Football'],
  crm_turf_products: ['Blade 50'], crm_sources: ['Referral', 'Website'], crm_loss_reasons: ['Price'], crm_lead_contacts: ['Ann Example'] };
const LISTS = () => Object.assign({ field_types: ['Turf'], job_classes: ['Laborer'], infill_types: ['SBR'] }, clone(CRM), { _crm_lists_seeded: true });
const crmIn = v => Object.keys(CRM).filter(k => isObj(v) && k in v);

async function testCrmReads() {
  console.log('\n[the CRM\'s pick lists: sent to sales, level 3 and admin; not to level 1 or 2]');
  await put('fct_lists', LISTS());
  await put('fct_paving_lists', LISTS());
  for (const [key, notTo, to] of [
    ['fct_lists', ['T_L1', 'T_L2', 'TL1_PS'], ['T_SALES', 'T_L3', 'T_ADMIN', 'PLAT']],
    ['fct_paving_lists', ['P_L1', 'P_L2'], ['P_SALES', 'TL1_PS', 'P_L3', 'PLAT']],
  ]) {
    for (const who of notTo) {
      const r = await get(key, who);
      const v = r.body && r.body.value;
      assert(`* ${key}, ${who}: 200, none of the seven CRM pick lists, the filled mark kept, the rest as stored`, r.statusCode === 200
        && crmIn(v).length === 0 && v._crm_lists_seeded === true && J(v.field_types) === J(['Turf']) && J(v.job_classes) === J(['Laborer']), show(r));
      const b = await batch([key], who);
      const bv = b.body && b.body.values && b.body.values[key];
      assert(`* ${key}, ${who} through _batch: the same`, b.statusCode === 200 && crmIn(bv).length === 0 && bv._crm_lists_seeded === true, show(b));
    }
    for (const who of to) {
      const r = await get(key, who);
      const v = r.body && r.body.value;
      assert(`${key}, ${who}: every CRM pick list as stored (control)`, r.statusCode === 200 && crmIn(v).length === 7
        && Object.keys(CRM).every(k => J(v[k]) === J(CRM[k])), show(r));
    }
  }
  assert('nothing stored changed by the reads', J(await stored('fct_lists')) === J(LISTS()));
}

async function testCrmSeed() {
  console.log('\n[the CRM\'s pick lists filled the first time: by a CRM login, not by a level 1 tab that reads none of them]');
  // A page of level 1 or 2 from before 4f2e05f3 seeds them as it loads where
  // the mark is not set: answered ok (so it shows no "not saved"), and
  // nothing written. Before, it filled them with whatever it sent and set
  // the mark, so the CRM's own first fill never ran.
  const versionOf = async key => { const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].v : null; };
  const valuesNoMark = Object.assign({ field_types: ['Turf'] }, clone(CRM));
  await put('fct_lists', valuesNoMark);
  let v0 = await versionOf('fct_lists');
  let r = await call(H.data, 'POST', { key: 'fct_lists' }, { rid: `hf.l1a.${Date.now()}`, ops: [{ op: 'seed', lists: { crm_sources: ['Web'], crm_org_types: ['Club'] } }] }, U.T_L1);
  let v = await stored('fct_lists');
  assert('* T_L1 seeds where values are stored and no mark: 200 ok, nothing written (every value as it was, no mark)', r.statusCode === 200
    && r.body && r.body.ok === true && J(v) === J(valuesNoMark) && (await versionOf('fct_lists')) === v0, `${show(r)} ${J(v)}`);
  assert('…its answer carries none of the stored values', !/Referral|Athletic Director|Blade 50|Ann Example/.test(JSON.stringify(r.body)), show(r));
  const after = await get('fct_lists', 'T_L1');
  assert('* …and its next read: none of the CRM pick lists', after.statusCode === 200 && crmIn(after.body.value).length === 0, show(after));
  await put('fct_lists', { field_types: ['Turf'] });
  v0 = await versionOf('fct_lists');
  for (const who of ['T_L1', 'T_L2']) {
    r = await call(H.data, 'POST', { key: 'fct_lists' }, { rid: `hf.${who}b.${Date.now()}`, ops: [{ op: 'seed', lists: { crm_sources: ['INJECTED'], crm_loss_reasons: ['x'.repeat(100)] } }] }, U[who]);
    v = await stored('fct_lists');
    assert(`* ${who} seeds where none are stored: 200 ok, nothing filled, no list made, no mark`, r.statusCode === 200 && r.body && r.body.ok === true
      && J(v) === J({ field_types: ['Turf'] }) && (await versionOf('fct_lists')) === v0, `${show(r)} ${J(v)}`);
  }
  // No lists stored at all: none made.
  await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_lists']);
  r = await call(H.data, 'POST', { key: 'fct_lists' }, { rid: `hf.l1c.${Date.now()}`, ops: [{ op: 'seed', lists: { crm_sources: ['INJECTED'] } }] }, U.T_L1);
  assert('* T_L1 seeds where no lists are stored: 200 ok, no record made', r.statusCode === 200 && (await stored('fct_lists')) === undefined, show(r));
  // A CRM login's seed fills them and sets the mark (control).
  await put('fct_lists', { field_types: ['Turf'] });
  r = await call(H.data, 'POST', { key: 'fct_lists' }, { rid: `hf.sa.${Date.now()}`, ops: [{ op: 'seed', lists: { crm_sources: ['Web'] } }] }, U.T_SALES);
  v = await stored('fct_lists');
  assert('T_SALES seeds where none are stored: filled, the mark set (control)', r.statusCode === 200 && J(v.crm_sources) === J(['Web']) && v._crm_lists_seeded === true,
    `${show(r)} ${J(v)}`);
}

// ── (d) A job's record or schedule that is not a record ─────────────────
async function testNotARecord() {
  const key = 'fct_project_' + JOB_ID;
  const PRICED = () => Object.assign(JOB(), { pm: 'Sam Example', 'contract-amount': '100000' });
  const leaks = v => { const t = JSON.stringify(v === undefined ? null : v); return /100000|Extra field|Sam Example|unit_cost|"pinned"/.test(t) || t.includes(PM_NAME); };
  console.log('\n[a partial update whose fields are an array: refused at every level]');
  for (const who of ['T_SALES', 'T_L1', 'T_L3']) {
    await put(key, PRICED());
    await put(SCHED_KEY, SCHED());
    const was = J(await stored(key)), wasS = J(await stored(SCHED_KEY));
    let r = await call(H.data, 'PATCH', { key }, { fields: [] }, U[who]);
    assert(`* ${who} merges fields [] into a job: 400, nothing stored`, r.statusCode === 400 && J(await stored(key)) === was, show(r));
    r = await call(H.data, 'PATCH', { key: SCHED_KEY }, { fields: [{ header: { pm: '' } }] }, U[who]);
    assert(`* ${who} merges fields [{header}] into a schedule: 400, nothing stored`, r.statusCode === 400 && J(await stored(SCHED_KEY)) === wasS, show(r));
  }
  for (const who of ['T_SALES', 'T_L1']) {
    const r = await get(key, who), rs = await get(SCHED_KEY, who);
    // Level 1 is sent the contract, not the prices; the sales level neither.
    const hidden = who === 'T_SALES' ? /100000|unit_cost|Sam Example/ : /unit_cost/;
    assert(`* ${who} reads both after: a record, without what it is not sent${who === 'T_SALES' ? '; the schedule without its PM' : ''}`, r.statusCode === 200
      && isObj(r.body.value) && !hidden.test(JSON.stringify(r.body)) && (who !== 'T_SALES' || !pmIn(rs.body)), `${show(r)} | ${show(rs)}`);
  }

  console.log('\n[a job or schedule stored as an array (an old merge\'s): read as none below level 3]');
  await put(key, [PRICED(), { note: 'merged' }]);
  await put(SCHED_KEY, [SCHED(), { header: { pm: '' } }]);
  for (const who of ['T_SALES', 'T_L1']) {
    const r = await get(key, who);
    assert(`* ${who} reads the job stored as an array: 200, none (null), nothing of it in the answer`, r.statusCode === 200
      && r.body.value === null && !leaks(r.body), show(r));
    const b = await batch([key, SCHED_KEY], who);
    assert(`* ${who} through _batch: the job none${who === 'T_SALES' ? ', the schedule none' : ''}`, b.statusCode === 200
      && b.body.values[key] === null && (who !== 'T_SALES' || b.body.values[SCHED_KEY] === null)
      && !/100000|unit_cost|Extra field/.test(JSON.stringify(b.body.values[key])) && (who !== 'T_SALES' || !pmIn(b.body)), show(b));
  }
  const rs = await get(SCHED_KEY, 'T_SALES');
  assert('* T_SALES reads the schedule stored as an array: 200, none (null), no PM', rs.statusCode === 200 && rs.body.value === null && !pmIn(rs.body), show(rs));
  const l3 = await get(key, 'T_L3');
  assert('T_L3 reads it as stored (control)', l3.statusCode === 200 && Array.isArray(l3.body.value) && l3.body.value.length === 2, show(l3));

  console.log('\n[a whole save of a value that is not a record: refused at every level]');
  for (const who of ['T_SALES', 'T_L3']) {
    for (const value of [['x'], 'x', 5, true]) {
      await put(SCHED_KEY, SCHED());
      const wasS = J(await stored(SCHED_KEY));
      let r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value }, U[who]);
      assert(`* ${who} saves the schedule as ${JSON.stringify(value)}: 400, nothing stored`, r.statusCode === 400 && J(await stored(SCHED_KEY)) === wasS, show(r));
      if (typeof value === 'number' || value === true) continue;
      const unpriced = Object.assign(PRICED(), { bidItems: PRICED().bidItems.map(b => Object.assign({}, b, { unit_cost: '' })) });
      await put(key, unpriced);
      const was = J(await stored(key));
      r = await call(H.data, 'PUT', { key }, { value, costFree: true }, U[who]);
      assert(`* ${who} saves the job (no prices) as ${JSON.stringify(value)}: 400, nothing stored`, r.statusCode === 400 && J(await stored(key)) === was, show(r));
    }
  }

  console.log('\n[who saves or deletes a schedule]');
  for (const who of ['T_SALES', 'T_L1', 'T_L2']) {
    await put(SCHED_KEY, SCHED());
    const wasS = J(await stored(SCHED_KEY));
    const r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: null }, U[who]);
    assert(`* ${who} deletes a schedule: 403, nothing stored`, r.statusCode === 403 && J(await stored(SCHED_KEY)) === wasS, show(r));
  }
  await put(SCHED_KEY, SCHED());
  let r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: null }, U.T_L3);
  assert('T_L3 deletes a schedule: 200, deleted (control)', r.statusCode === 200 && (await stored(SCHED_KEY)) === null, show(r));
  await put(SCHED_KEY, SCHED());
  const wasS = J(await stored(SCHED_KEY));
  const sent = clone(SCHED()); sent.header.pm = 'Changed by level 1';
  r = await call(H.data, 'PUT', { key: SCHED_KEY }, { value: sent }, U.T_L1);
  assert('* T_L1 (no Construction tab) saves a schedule: 403, nothing stored', r.statusCode === 403 && J(await stored(SCHED_KEY)) === wasS, show(r));
  r = await call(H.data, 'PATCH', { key: SCHED_KEY }, { fields: { rows: [] } }, U.T_L1);
  assert('* T_L1 merges into a schedule: 403, nothing stored', r.statusCode === 403 && J(await stored(SCHED_KEY)) === wasS, show(r));
  const KS = 'fct_kiewit_conschedule_' + JOB_ID;
  await put(KS, SCHED());
  const kWas = J(await stored(KS));
  r = await call(H.data, 'PUT', { key: KS }, { value: Object.assign(SCHED(), { rows: [] }) }, U.K_L1);
  assert('* Kiewit level 1 saves a Kiewit schedule: 403, nothing stored', r.statusCode === 403 && J(await stored(KS)) === kWas, show(r));
  const kSent = clone(SCHED()); kSent.rows[1].description = 'Fine grade';
  r = await call(H.data, 'PUT', { key: KS }, { value: kSent }, U.K_L2);
  assert('Kiewit level 2 (its page has the tab) saves it: 200, taken (control)', r.statusCode === 200 && (await stored(KS)).rows[1].description === 'Fine grade', show(r));
}

(async () => {
  try { await setup(); }
  catch (err) { console.error('setup failed:', err.stack || err.message); await pool.end(); process.exit(1); }
  for (const part of [testScheduleReads, testScheduleSaves, testBidReads, testBidSaves, testCrmReads, testCrmSeed, testNotARecord]) {
    try { await part(); }
    catch (err) { failed++; console.error(`  ✗ ${part.name} threw: ${err.stack || err.message}`); }
  }
  try { await teardown(); } catch { /* best effort */ }
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
