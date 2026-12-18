#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a purchase order that books ONE job under several
 * sub codes (PR 652: Three Rivers' one invoice charged to a job's Flatwork,
 * Curb and Walls under one PO number), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-split-codes-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven as test-mathis-actions-sql.js drives the cards: actions.propose with
 * the user's typed words, then the real confirm endpoint
 * (api/ai/mathis-actions.js), which runs api/purchase-orders.js in-process —
 * the neon driver swapped for this pool. No model is called.
 *
 * Mathis does what the PO page does for such an order:
 *  - a new order can book its job under two sub codes; the same job and codes
 *    twice is refused, and a second row on the order's own job needs the
 *    order's own code first;
 *  - a delivery for a job the order books under several codes asks which
 *    code, its choices naming job and code — a code in an attachment never
 *    picks one — and a typed code (or the choice sent back) does;
 *  - a delivery moved to another of the job's codes keeps its cost row, which
 *    is re-coded, and Undo codes it back;
 *  - codes another row has are refused for a row's re-code and for the
 *    order's own codes, and a split is not pointed at a job already on it;
 *  - a delivery deleted from the second row takes that code's cost row with
 *    it (tombstoned per delivery), and a restore brings it back on that row —
 *    or, once that row is off the order, is refused rather than falling onto
 *    the order's own code;
 *  - a card from Daily Tracking rows lists each row's codes, and the rows go
 *    under the order's row for their codes once it has one;
 *  - a division move names the sub codes it drops;
 *  - a stale page's save of a delivery deleted from the second row brings
 *    back neither the delivery nor its row.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-split-codes-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
delete process.env.ANTHROPIC_API_KEY;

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

const jwt        = require('jsonwebtoken');
const poSync     = require(path.join(ROOT, 'api/lib/po-sync.js'));
const auth       = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx       = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions    = require(path.join(ROOT, 'api/lib/mathis-actions'));
const poHandler  = require(path.join(ROOT, 'api/purchase-orders.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const clone = o => JSON.parse(JSON.stringify(o));
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);

const CO = 'MATHSPLC';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

const PEOPLE = {
  'alex.r': { roles: { turf: 'admin', paving: 'admin' } },
  'sam.t':  { roles: { turf: 'level3', paving: 'level3' } },
};

// Invented jobs and codes. Three Creeks Plaza carries three of its bid items
// on one order: Flatwork 03-300/10, Curb 03-300/20, Walls 03-400.
const TC = 'tc';
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Split Codes Co', '{turf,paving}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
                         VALUES ($1, $2, 'x', 'level1', $3) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1',
      divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', [TC, 'gl']);
  await blob(`fct_project_${TC}`, { id: TC, 'project-name': 'Three Creeks Plaza', 'job-number': '26-310',
    bidItems: [{ cost_code: '03-300', sub_code: '10', description: 'Flatwork' }, { cost_code: '03-300', sub_code: '20', description: 'Curb' },
      { cost_code: '03-400', sub_code: '', description: 'Walls' }] });
  await blob('fct_project_gl', { id: 'gl', 'project-name': 'Glen Lot', 'job-number': '26-322',
    bidItems: [{ cost_code: '03-300', sub_code: '10', description: 'Flatwork' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Keystone Concrete' }], employees: [] });
  await blob('fct_paving_projects_index', ['hl']);
  await blob('fct_paving_project_hl', { id: 'hl', 'project-name': 'Hilltop Lot', 'job-number': '26-401',
    bidItems: [{ cost_code: '04-100', sub_code: '', description: 'Asphalt' }] });
  await blob('fct_paving_lists', { suppliers: [{ name: 'Keystone Concrete' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99', 'user-agent': 'split-codes-test' } };
  await h(req, res);
  return res;
}
const page = (method, url, body, as) => call(poHandler, method, url, body, as);
const act = (body, as) => call(actHandler, 'POST', '/api/ai/mathis-actions', body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `turn-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(tool, input, o = {}) {
  const user = o.as || 'alex.r';
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: turnId(),
    message: o.message, today: TODAY, attachments: o.attachments || [], openNeeds,
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (card, extra, as) => act(Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), as);
const change = (input, message, o) => propose('propose_purchase_order_change', Object.assign({ division: 'turf' }, input), Object.assign({ message }, o || {}));

async function list(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
const byNumber = async (num, division = 'turf') => (await list(division)).find(o => o && o.po_number === num) || null;
const rowsOf = num => q(`SELECT row_id, project_id, po_num, units_purchased, cost_code, sub_code FROM daily_tracking
                         WHERE company_code = $1 AND po_num = $2 ORDER BY date, row_id`, [CO, num]);
const rowById = async id => (await q('SELECT row_id, project_id, cost_code, sub_code, units_purchased FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;
const tombOf = async (kind, id) => (await q('SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND record_id = $3', [CO, kind, String(id)]))[0] || null;
const itemsOf = c => (c && c.sections || []).map(x => x.items.join('\n')).join('\n');
const splitOn = (o, sub) => (o && o.splits || []).find(s => s.project_id === TC && s.sub_code === sub && (sub !== '' || s.cost_code === '03-400')) || null;
const lineOn = (o, date) => (o && o.lines || []).find(l => l && l.date === date) || null;

const FLAT = '03-300 / 10 Flatwork', CURB = '03-300 / 20 Curb', WALLS = '03-400 Walls';
const TCL = 'Three Creeks Plaza (26-310)';

// Each section saves its own order through the PO page (as #652's page saves
// one), so a section stands on its own and is not skipped when another fails.
const CURB_ROW  = id => ({ id, project_id: TC, cost_code: '03-300', sub_code: '20' });
const WALLS_ROW = id => ({ id, project_id: TC, cost_code: '03-400', sub_code: '' });
async function seed(id, num, splits, lines) {
  const order = { id, po_number: num, title: 'Ready mix', supplier: 'Keystone Concrete', status: 'pending', date_created: '2026-12-01',
    project_id: TC, cost_code: '03-300', sub_code: '10', notes: '', splits,
    lines: (lines || []).map(l => Object.assign({ invoice_num: '', tax_pct: '', tax: '', employee: '', po_row_id: null }, l)) };
  const r = await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: order });
  if (r.statusCode !== 200) throw new Error(`seeding ${num}: ${r.statusCode} ${JSON.stringify(r.body)}`);
  return r.body.purchaseOrder;
}

// ── 1. A new order under two of one job's sub codes ─────────────────────────
async function createTwoCodes() {
  section('A new order books one job under two of its sub codes');
  const message = 'make a PO to Keystone Concrete for ready mix on Three Creeks Plaza under Flatwork, and Three Creeks Plaza under Curb too';
  const p = await propose('propose_purchase_order', { division: 'turf', job: 'Three Creeks Plaza', cost_code: 'Flatwork',
    supplier: 'Keystone Concrete', title: 'ready mix', splits: [{ job: 'Three Creeks Plaza', cost_code: 'Curb' }] }, { message });
  ok('a card is made (the same job under another code is a row of its own)', p.card && p.card.status === 'proposed', p.error || p.card);
  if (p.card) {
    ok('  it shows the order\'s own code and the second row under Curb',
      /03-300 \/ 10 Flatwork/.test(flat(p.card)) && p.card.blocks[0].rows.some(r => r.key === 'split' && r.after === `${TCL} under ${CURB}`),
      p.card.blocks[0].rows);
    const r = await confirm(p.card);
    const o = await byNumber(p.card.record);
    ok('confirmed: stored with its own row Flatwork and a split row Curb, on the same job',
      r.statusCode === 200 && r.body.card.status === 'done' && o && o.project_id === TC && o.cost_code === '03-300' && o.sub_code === '10'
        && (o.splits || []).length === 1 && o.splits[0].project_id === TC && o.splits[0].cost_code === '03-300' && o.splits[0].sub_code === '20',
      [r.statusCode, r.body, o]);
  }

  const twice = await propose('propose_purchase_order', { division: 'turf', job: 'Three Creeks Plaza', cost_code: 'Flatwork',
    splits: [{ job: 'Three Creeks Plaza', cost_code: 'Flatwork' }] },
  { message: 'make a turf PO on Three Creeks Plaza under Flatwork, split to Three Creeks Plaza under Flatwork' });
  ok('the same job under the same codes twice is refused', !twice.card && /already on this order/.test(twice.error || ''), twice.error || twice.card);
  const noOwn = await propose('propose_purchase_order', { division: 'turf', job: 'Three Creeks Plaza',
    splits: [{ job: 'Three Creeks Plaza', cost_code: 'Curb' }] },
  { message: 'make a turf PO on Three Creeks Plaza, with Three Creeks Plaza under Curb as well' });
  ok('a second row on the order\'s own job asks for the order\'s own code first (the page\'s "+ Sub code" rule)',
    noOwn.card && noOwn.card.status === 'needs' && noOwn.card.needs.field === 'codes' && /order's own/.test(noOwn.card.needs.question)
      && !noOwn.card.needs.choices.some(c => /Curb/.test(c.label)),
    noOwn.error || noOwn.card);
}

// ── 2. Adding a delivery: which code ────────────────────────────────────────
async function addDelivery() {
  section('A delivery for a job the order books under two codes');
  const num = 'PO-0121';
  await seed('seed121', num, [CURB_ROW('sp121c')], []);
  const plain = await change({ po: num, deliveries: { add: [{ date: '12/3', qty: 40, unit_cost: 125 }] } },
    `add a delivery to ${num}: 40 yards at $125 on 12/3`);
  const n = plain.card && plain.card.needs;
  ok('no code named: a question, not a card', plain.card && plain.card.status === 'needs', plain.error || plain.card);
  ok('  its choices name the job and each code, and read apart',
    n && n.choices.length === 2 && n.choices.some(c => c.label === `${TCL} \u00b7 ${FLAT}`) && n.choices.some(c => c.label === `${TCL} \u00b7 ${CURB}`)
      && new Set(n.choices.map(c => c.label)).size === 2, n);

  const doc = await change({ po: num, deliveries: { add: [{ date: '12/3', qty: 40, unit_cost: 125, sub_code: 'Curb' }] },
    sources: { 'deliveries.add.0.qty': 'doc-881' } },
  `add the delivery on the attached ticket to ${num}`,
  { attachments: [{ id: 'doc-881', title: 'Ticket 881', text: 'Keystone Concrete ticket 881 - Curb - 40 yd at $125.00 - 12/3' }] });
  ok('a code read from an attachment does not pick the row: still a question', doc.card && doc.card.status === 'needs'
    && /sub codes/.test(doc.card.needs.question || ''), doc.error || doc.card);

  const typed = await change({ po: num, deliveries: { add: [{ date: '12/3', qty: 40, unit_cost: 125, sub_code: 'Curb' }] } },
    `add a delivery for the Curb to ${num}: 40 yards at $125 on 12/3`);
  ok('the typed code picks the row: a card', typed.card && typed.card.status === 'proposed', typed.error || typed.card);
  ok('  the delivery reads with its job and code', typed.card && typed.card.blocks[0].rows.some(r => r.key === 'delivery'
    && r.after.endsWith(`for ${TCL} \u00b7 ${CURB}`)), typed.card && typed.card.blocks[0].rows);
  ok('  and its cost row goes under Curb', /Adds 1 Material cost row under 03-300 \/ 20 Curb to Daily Tracking on Three Creeks Plaza/.test(itemsOf(typed.card)),
    itemsOf(typed.card));
  const tr = typed.card ? await confirm(typed.card) : null;
  const after = await byNumber(num);
  const curb = splitOn(after, '20');
  const d3 = lineOn(after, '2026-12-03');
  ok('confirmed: the delivery is on the Curb row', tr && tr.statusCode === 200 && curb && d3 && d3.split === curb.id, [tr && tr.body, after]);
  const row3 = d3 && await rowById(d3.po_row_id);
  ok('  with one cost row on the job under 03-300 / 20', row3 && row3.project_id === TC && row3.cost_code === '03-300' && row3.sub_code === '20'
    && Number(row3.units_purchased) === 40, row3);

  // The question answered with one of its choices, on the next turn.
  const t = await newThread('alex.r');
  const ask = await change({ po: num, deliveries: { add: [{ date: '12/4', qty: 30, unit_cost: 125 }] } },
    `add a delivery to ${num}: 30 yards at $125 on 12/4`, { thread: t });
  const pick = ask.card && ask.card.needs && ask.card.needs.choices.find(c => /Flatwork/.test(c.label));
  ok('(a question for the 12/4 delivery)', Boolean(pick), ask.error || ask.card);
  const answered = pick ? await change({ po: num, deliveries: { add: [{ date: '12/4', qty: 30, unit_cost: 125, job: pick.value }] } },
    pick.value, { thread: t }) : {};
  ok('its choice sent back picks that row', answered.card && answered.card.status === 'proposed'
    && answered.card.blocks[0].rows.some(r => r.key === 'delivery' && r.after.endsWith(`for ${TCL} \u00b7 ${FLAT}`)), answered.error || answered.card);
  const ar = answered.card ? await confirm(answered.card) : null;
  const d4 = lineOn(await byNumber(num), '2026-12-04');
  ok('  confirmed: on the order\'s own row, its cost row under 03-300 / 10', ar && ar.statusCode === 200 && d4 && !d4.split
    && (await rowById(d4.po_row_id) || {}).sub_code === '10', [ar && ar.body, d4]);

  const off = await change({ po: num, deliveries: { add: [{ date: '12/5', qty: 5, unit_cost: 125, sub_code: 'Walls' }] } },
    `add a delivery to ${num} under Walls: 5 yards at $125 on 12/5`);
  ok('a code the order does not book the job under is a question, not the first row', off.card && off.card.status === 'needs', off.error || off.card);

  const add = await change({ po: num, splits: { add: [{ job: 'Three Creeks Plaza', cost_code: 'Walls' }] } },
    `add Three Creeks Plaza under Walls to ${num}`);
  ok('another of the job\'s codes can be added to the order', add.card && add.card.status === 'proposed', add.error || add.card);
  const addR = add.card ? await confirm(add.card) : null;
  const walls = splitOn(await byNumber(num), '');
  ok('  confirmed: a Walls row on the same job', addR && addR.statusCode === 200 && walls && walls.cost_code === '03-400', addR && addR.body);
  const again = await change({ po: num, splits: { add: [{ job: 'Three Creeks Plaza', cost_code: 'Curb' }] } },
    `add Three Creeks Plaza under Curb to ${num}`);
  ok('  the same code again is refused', !again.card && /already on this order/.test(again.error || ''), again.error || again.card);
}

// ── 3. Another row, and moving a delivery to it; Undo ───────────────────────
async function moveBetweenCodes() {
  section('A delivery moved to another of the job\'s codes, and Undo');
  const num = 'PO-0122';
  await seed('seed122', num, [CURB_ROW('sp122c'), WALLS_ROW('sp122w')],
    [{ id: 'l122a', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp122c' }]);
  const o = await byNumber(num);
  const walls = splitOn(o, '');
  const before = lineOn(o, '2026-12-03');
  const rowBefore = before && before.po_row_id;
  const mv = await change({ po: num, deliveries: { edit: [{ delivery: '12/3', cost_code: 'Walls' }] } },
    `move the 12/3 delivery on ${num} to Walls`);
  ok('a delivery moved to another of the job\'s codes: a card', mv.card && mv.card.status === 'proposed', mv.error || mv.card);
  const drow = mv.card && mv.card.blocks[0].rows.find(r => r.key === 'delivery');
  ok('  before and after name the codes', drow && drow.before.endsWith(`${TCL} \u00b7 ${CURB}`) && drow.after.endsWith(`${TCL} \u00b7 ${WALLS}`), drow);
  ok('  its cost row is re-coded, not moved', /Re-codes the 12\/3 delivery's Material cost row on Three Creeks Plaza \(26-310\) to 03-400 Walls/.test(itemsOf(mv.card)),
    itemsOf(mv.card));
  const mr = mv.card ? await confirm(mv.card) : null;
  const moved = await byNumber(num);
  const line = lineOn(moved, '2026-12-03');
  const row = line && await rowById(line.po_row_id);
  ok('confirmed: the delivery is on the Walls row', mr && mr.statusCode === 200 && line && line.split === (walls || {}).id, [mr && mr.body, line]);
  ok('  the same cost row, now under 03-400', line && line.po_row_id === rowBefore && row && row.cost_code === '03-400' && (row.sub_code || '') === '', [rowBefore, row]);

  const u = mr ? await act({ op: 'undo', id: mr.body.card.id, thread: mr.body.card.thread, today: TODAY }) : null;
  ok('Undo makes a card', u && u.statusCode === 200 && u.body.card && u.body.card.status === 'proposed', u && u.body);
  const urow = u && u.body.card && u.body.card.blocks[0].rows.find(r => r.key === 'delivery');
  ok('  that names where the delivery goes back to', urow && urow.before.endsWith(`${TCL} \u00b7 ${WALLS}`) && urow.after.endsWith(`${TCL} \u00b7 ${CURB}`), urow);
  const ur = u && u.body.card ? await confirm(u.body.card) : null;
  const back = lineOn(await byNumber(num), '2026-12-03');
  const brow = back && await rowById(back.po_row_id);
  ok('  confirmed: back on the Curb row, the same cost row under 03-300 / 20', ur && ur.statusCode === 200 && back
    && back.split === (splitOn(await byNumber(num), '20') || {}).id && back.po_row_id === rowBefore && brow && brow.sub_code === '20', [ur && ur.body, back, brow]);
}

// ── 4. Refusals the page makes ──────────────────────────────────────────────
async function refusals() {
  section('What the page refuses, Mathis refuses');
  const num = 'PO-0123';
  await seed('seed123', num, [CURB_ROW('sp123c'), WALLS_ROW('sp123w'), { id: 'sp123g', project_id: 'gl', cost_code: '03-300', sub_code: '10' }], []);
  const recode = await change({ po: num, splits: { change: [{ job: 'Three Creeks Plaza', current_cost_code: 'Walls', cost_code: 'Curb' }] } },
    `change the Walls row of Three Creeks Plaza on ${num} to Curb`);
  ok('a row re-coded onto codes another row has is refused', !recode.card && /already on this order/.test(recode.error || ''), recode.error || recode.card);
  const own = await change({ po: num, set: { cost_code: 'Walls' } }, `set ${num}'s own code to Walls`);
  ok('the order\'s own code set to another row\'s is refused', !own.card && /already on this order/.test(own.error || ''), own.error || own.card);
  const which = await change({ po: num, splits: { remove: [{ job: 'Three Creeks Plaza' }] } }, `take Three Creeks Plaza off ${num}`);
  ok('a row named by its job alone, where the job has several, asks which — by code',
    which.card && which.card.status === 'needs' && which.card.needs.choices.length === 2
      && which.card.needs.choices.every(c => c.label.startsWith(`${TCL} \u00b7 `)), which.error || which.card);
  const repoint = await change({ po: num, splits: { change: [{ job: 'Glen Lot', to_job: 'Three Creeks Plaza', cost_code: 'Curb' }] } },
    `move the Glen Lot row on ${num} to Three Creeks Plaza under Curb`);
  ok('a row pointed at a job already on the order is refused, as the page refuses it', !repoint.card && /already on this order/.test(repoint.error || ''),
    repoint.error || repoint.card);
  const toGl = await change({ po: num, set: { job: 'Glen Lot', cost_code: 'Flatwork' } }, `set ${num}'s job to Glen Lot under Flatwork`);
  ok('the order\'s own job moved onto a job already on a row is refused', !toGl.card && /already on this order/.test(toGl.error || ''), toGl.error || toGl.card);

  // The order's own job named again, with another of its codes: no change of
  // job, though the order's Curb row is a split on that same job.
  const own2 = 'PO-0126';
  await seed('seed126', own2, [CURB_ROW('sp126c')], []);
  const recodeOwn = await change({ po: own2, set: { job: 'Three Creeks Plaza', cost_code: 'Walls' } }, `put ${own2} on Three Creeks Plaza under Walls`);
  ok('the order\'s own row re-coded with its job named: a card, not "already on this order"', recodeOwn.card && recodeOwn.card.status === 'proposed'
    && recodeOwn.card.blocks[0].rows.some(r => r.key === 'codes' && r.after === WALLS) && !recodeOwn.card.blocks[0].rows.some(r => r.key === 'job'),
  recodeOwn.error || recodeOwn.card);
  const ro = recodeOwn.card ? await confirm(recodeOwn.card) : null;
  const o126 = await byNumber(own2);
  ok('  confirmed: its own row under Walls, its Curb row kept', ro && ro.statusCode === 200 && o126.project_id === TC && o126.cost_code === '03-400'
    && (o126.sub_code || '') === '' && (splitOn(o126, '20') || {}).id === 'sp126c', [ro && ro.body, o126]);
}

// ── 4b. Undo after the page changed the order's rows ───────────────────────
async function undoAfterPage() {
  section('Undo, after the page changed the order\'s rows since');
  // Undo is offered only while the order's own job and codes and its rows are
  // as the card left them (after_print covers them), so neither undo below
  // can book a code twice or drop a delivery onto the order's own code.
  // The Curb row re-coded to Walls by a card; then the page puts the order's
  // own row under Curb (no row had it). Undo would book Curb twice.
  const num = 'PO-0127';
  await seed('seed127', num, [CURB_ROW('sp127c')], []);
  const rc = await change({ po: num, splits: { change: [{ job: 'Three Creeks Plaza', cost_code: 'Walls' }] } },
    `change the Three Creeks Plaza row on ${num} to Walls`);
  const rcr = rc.card ? await confirm(rc.card) : null;
  ok('(a card re-codes the Curb row to Walls)', rcr && rcr.statusCode === 200 && (splitOn(await byNumber(num), '') || {}).id === 'sp127c', rc.error || (rcr && rcr.body));
  const cur = clone(await byNumber(num));
  cur.cost_code = '03-300'; cur.sub_code = '20';
  const pg = await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: cur, editedFields: ['cost_code', 'sub_code'] });
  ok('(the page then puts the order\'s own row under Curb)', pg.statusCode === 200 && (await byNumber(num)).sub_code === '20', pg.body);
  const u = rcr ? await act({ op: 'undo', id: rcr.body.card.id, thread: rcr.body.card.thread, today: TODAY }) : null;
  ok('Undo of the re-code is not offered: it would book the job under Curb twice', u && u.statusCode === 409 && /changed since/.test(u.body.error || '')
    && (splitOn(await byNumber(num), '') || {}).id === 'sp127c' && (await byNumber(num)).sub_code === '20', u && [u.statusCode, u.body]);

  // A delivery moved off the Curb row by a card; then the page takes the Curb
  // row off (nothing on it). Undo would drop it onto the order's own code.
  const num2 = 'PO-0128';
  await seed('seed128', num2, [CURB_ROW('sp128c'), { id: 'sp128g', project_id: 'gl', cost_code: '03-300', sub_code: '10' }],
    [{ id: 'l128', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp128c' }]);
  const mv = await change({ po: num2, deliveries: { edit: [{ delivery: '12/3', job: 'Glen Lot' }] } }, `move the 12/3 delivery on ${num2} to Glen Lot`);
  const mvr = mv.card ? await confirm(mv.card) : null;
  ok('(a card moves the Curb delivery to Glen Lot)', mvr && mvr.statusCode === 200 && (lineOn(await byNumber(num2), '2026-12-03') || {}).split === 'sp128g',
    mv.error || (mvr && mvr.body));
  const cur2 = clone(await byNumber(num2));
  cur2.splits = cur2.splits.filter(x => x.id !== 'sp128c');
  const pg2 = await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: cur2, editedFields: ['split:sp128c:remove'] });
  ok('(the page then takes the Curb row off)', pg2.statusCode === 200 && !splitOn(await byNumber(num2), '20'), pg2.body);
  const u2 = mvr ? await act({ op: 'undo', id: mvr.body.card.id, thread: mvr.body.card.thread, today: TODAY }) : null;
  ok('Undo of the move is not offered, rather than putting it on the order\'s own Flatwork', u2 && u2.statusCode === 409 && /changed since/.test(u2.body.error || '')
    && (lineOn(await byNumber(num2), '2026-12-03') || {}).split === 'sp128g', u2 && [u2.statusCode, u2.body]);
}

// ── 5. Delete and restore a delivery on the second row ──────────────────────
async function deleteRestore() {
  section('A delivery on the second row: delete, restore, and a row taken off in between');
  const num = 'PO-0124';
  await seed('seed124', num, [CURB_ROW('sp124c')], [{ id: 'l124c', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp124c' },
    { id: 'l124f', date: '2026-12-04', qty: '30', unit_cost: '125' }]);
  const o = await byNumber(num);
  const curbLine = lineOn(o, '2026-12-03');
  const flatLine = lineOn(o, '2026-12-04');
  const curbRow = curbLine.po_row_id, flatRow = flatLine.po_row_id;
  const d = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/3' }, { message: `delete the 12/3 delivery on ${num}` });
  ok('the delete card names the delivery\'s job and code', d.card && /for Three Creeks Plaza \(26-310\) · 03-300 \/ 20 Curb/.test(itemsOf(d.card)), d.error || itemsOf(d.card));
  ok('  and the code its cost row goes from', /1 Material cost row under 03-300 \/ 20 Curb on Three Creeks Plaza \(26-310\) comes off/.test(itemsOf(d.card)), itemsOf(d.card));
  const dr = d.card ? await confirm(d.card, { confirmText: num }) : null;
  const after = await byNumber(num);
  ok('confirmed: the Curb delivery is gone, the Flatwork one stays', dr && dr.statusCode === 200 && !lineOn(after, '2026-12-03') && lineOn(after, '2026-12-04'),
    dr && dr.body);
  ok('  its cost row is gone; the Flatwork row stays as it was', !(await rowById(curbRow)) && (await rowById(flatRow) || {}).sub_code === '10');
  const lt = await tombOf('po_line', `${o.id}:${curbLine.id}`);
  const rt = await tombOf('daily_row', curbRow);
  ok('  tombstoned per delivery: its own id, not the other row\'s', lt && lt.parent_id === o.id && !(await tombOf('po_line', `${o.id}:${flatLine.id}`)), lt);
  ok('  and its row\'s tombstone keeps the code it was under', rt && rt.snapshot && rt.snapshot.sub_code === '20' && rt.snapshot.project_id === TC, rt && rt.snapshot);

  const r = await propose('propose_delivery_restore', { division: 'turf', po: num, delivery: '12/3' }, { message: `restore the 12/3 delivery on ${num}` });
  ok('the restore card names the row it comes back on', r.card && r.card.blocks[0].rows.some(x => x.key === 'delivery' && x.after.endsWith(`${TCL} \u00b7 ${CURB}`)),
    r.error || (r.card && r.card.blocks));
  const rr = r.card ? await confirm(r.card) : null;
  const back = lineOn(await byNumber(num), '2026-12-03');
  const newRow = back && await rowById(back.po_row_id);
  ok('confirmed: back on the Curb row, with a new cost row under 03-300 / 20', rr && rr.statusCode === 200 && back
    && back.split === (splitOn(await byNumber(num), '20') || {}).id && newRow && newRow.row_id !== curbRow && newRow.sub_code === '20', [rr && rr.body, back, newRow]);

  // Deleted again, then its row taken off the order: a restore now would put
  // it on the order's own code.
  const d2 = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/3' }, { message: `delete the 12/3 delivery on ${num}` });
  if (d2.card) await confirm(d2.card, { confirmText: num });
  const rm = await change({ po: num, splits: { remove: [{ job: 'Three Creeks Plaza', sub_code: 'Curb' }] } }, `take the Curb of Three Creeks Plaza off ${num}`);
  ok('a row named by its job and code comes off', rm.card && rm.card.status === 'proposed'
    && rm.card.blocks[0].rows.some(x => x.key === 'split' && x.before === `${TCL} \u00b7 ${CURB}`), rm.error || rm.card);
  const rmr = rm.card ? await confirm(rm.card) : null;
  ok('  confirmed', rmr && rmr.statusCode === 200 && !splitOn(await byNumber(num), '20'), rmr && rmr.body);
  if (splitOn(await byNumber(num), '20')) {
    // Only when the card above failed: take the row off as the page does, so
    // the restore below is still checked on its own.
    const cur = clone(await byNumber(num));
    cur.splits = cur.splits.filter(x => x.sub_code !== '20');
    await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: cur, editedFields: ['splits'] });
  }
  const r2 = await propose('propose_delivery_restore', { division: 'turf', po: num, delivery: '12/3' }, { message: `restore the 12/3 delivery on ${num}` });
  ok('with its row off the order, the delivery is not restored onto the order\'s own code',
    !r2.card && /is no longer on/.test(r2.error || '') && /Curb/.test(r2.error || ''), r2.error || r2.card);
  const add = await change({ po: num, splits: { add: [{ job: 'Three Creeks Plaza', cost_code: 'Curb' }] } }, `add Three Creeks Plaza under Curb to ${num}`);
  if (add.card) await confirm(add.card);
  const r3 = await propose('propose_delivery_restore', { division: 'turf', po: num, delivery: '12/3' }, { message: `restore the 12/3 delivery on ${num}` });
  const r3r = r3.card ? await confirm(r3.card) : null;
  const o3 = await byNumber(num);
  const l3 = lineOn(o3, '2026-12-03');
  ok('the Curb row added again: the restore puts the delivery on it, its row under 03-300 / 20', r3r && r3r.statusCode === 200 && l3
    && l3.split === (splitOn(o3, '20') || {}).id && (await rowById(l3.po_row_id) || {}).sub_code === '20', [r3.error, r3r && r3r.body, l3]);
}

// ── 6. From Daily Tracking rows under two codes ─────────────────────────────
async function fromDaily() {
  section('A card from Daily Tracking rows under two of the job\'s codes');
  await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, po_num, units_purchased, unit_cost, material_cost, material, supplier, cost_code, sub_code)
           VALUES ('dt-140a', $1, 'turf', $2, '2026-12-08', 'Material', 'PO-0140', 10, 100, 1000, 'Ready mix', 'Keystone Concrete', '03-300', '10'),
                  ('dt-140b', $1, 'turf', $2, '2026-12-09', 'Material', 'PO-0140', 5, 100, 500, 'Ready mix', 'Keystone Concrete', '03-300', '20')`, [CO, TC]);
  const f = await propose('propose_purchase_order_from_daily', { division: 'turf', job: 'Three Creeks Plaza', po_number: 'PO-0140' },
    { message: 'create PO-0140 from the rows on Three Creeks Plaza in turf' });
  ok('the card lists each row under its own codes', f.card && /12\/8: 10 × \$100\.00 under 03-300 \/ 10 Flatwork/.test(itemsOf(f.card))
    && /12\/9: 5 × \$100\.00 under 03-300 \/ 20 Curb/.test(itemsOf(f.card)), f.error || itemsOf(f.card));
  const fr = f.card ? await confirm(f.card) : null;
  const o = await byNumber('PO-0140');
  const daily = o ? o.lines.filter(l => l.source === 'daily') : [];
  ok('confirmed: the order takes the first row\'s code and both rows as its deliveries, each with its own codes',
    fr && fr.statusCode === 200 && o && o.cost_code === '03-300' && o.sub_code === '10' && daily.length === 2
      && daily.some(l => l.sub_code === '10') && daily.some(l => l.sub_code === '20'), [fr && fr.body, o]);
  const add = await change({ po: 'PO-0140', splits: { add: [{ job: 'Three Creeks Plaza', cost_code: 'Curb' }] } }, 'add Three Creeks Plaza under Curb to PO-0140');
  const ar = add.card ? await confirm(add.card) : null;
  const o2 = await byNumber('PO-0140');
  const curb = splitOn(o2, '20');
  const lb = o2 && o2.lines.find(l => l.id === 'dr-dt-140b');
  const la = o2 && o2.lines.find(l => l.id === 'dr-dt-140a');
  ok('a Curb row added: the Curb row\'s delivery goes under it, the Flatwork one stays on the order\'s own',
    ar && ar.statusCode === 200 && curb && lb && lb.split === curb.id && la && !la.split, [add.error, ar && ar.body, o2 && o2.lines]);
  ok('  and the field\'s rows are left as they were', (await rowById('dt-140a')).sub_code === '10' && (await rowById('dt-140b')).sub_code === '20');
}

// ── 7. A division move drops the other codes ────────────────────────────────
async function moveDivision() {
  section('A move to another division of an order under several codes');
  const num = 'PO-0125';
  await seed('seed125', num, [CURB_ROW('sp125c'), WALLS_ROW('sp125w')], [{ id: 'l125c', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp125c' },
    { id: 'l125f', date: '2026-12-04', qty: '30', unit_cost: '125' }]);
  const o = await byNumber(num);
  const rowIds = o.lines.map(l => l.po_row_id).filter(Boolean);
  const m = await change({ po: num, move_to_division: 'paving' }, `move ${num} to paving`);
  ok('the card names each row it drops by job and code', m.card && m.card.blocks[0].rows.filter(r => r.key === 'split').length === 2
    && m.card.blocks[0].rows.some(r => r.key === 'split' && r.before === `${TCL} \u00b7 ${WALLS}`)
    && m.card.blocks[0].rows.some(r => r.key === 'split' && r.before === `${TCL} \u00b7 ${CURB}`), m.error || (m.card && m.card.blocks));
  ok('  and says it drops two other sub codes, not two other jobs', /its 2 other sub codes are dropped/.test(itemsOf(m.card)), itemsOf(m.card));
  const mr = m.card ? await confirm(m.card) : null;
  const pv = (await list('paving')).find(x => x.id === o.id);
  ok('confirmed: in Paving with no rows of the old job, no delivery on one', mr && mr.statusCode === 200 && pv && !(pv.splits || []).length
    && pv.lines.every(l => !l.split) && !(await list('turf')).some(x => x.id === o.id), [mr && mr.body, pv]);
  let gone = 0;
  for (const id of rowIds) if (!(await rowById(id))) gone++;
  ok('  every Turf cost row of it is gone, the Curb one with the Flatwork one', rowIds.length === 2 && gone === 2, [rowIds, gone]);
}

// ── 8. A stale page's save of a delivery deleted from the second row ───────
async function stalePage() {
  section('A stale page saves a delivery deleted from the second row');
  const pageOrder = { id: 'stale150', po_number: 'PO-0150', title: 'Rebar', supplier: 'Keystone Concrete', status: 'pending', date_created: '2026-12-01',
    project_id: TC, cost_code: '03-300', sub_code: '10', notes: '',
    splits: [{ id: 'sp150c', project_id: TC, cost_code: '03-300', sub_code: '20' }],
    lines: [{ id: 'l150f', invoice_num: 'R-1', date: '2026-12-10', qty: '4', unit_cost: '50', tax_pct: '', tax: '', employee: '', po_row_id: null },
      { id: 'l150c', invoice_num: 'R-2', date: '2026-12-11', qty: '6', unit_cost: '50', tax_pct: '', tax: '', employee: '', po_row_id: null, split: 'sp150c' }] };
  const made = await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: pageOrder });
  ok('(setup) the page saves an order on Flatwork and Curb, a delivery on each', made.statusCode === 200, made.body);
  const tab = clone(made.body.purchaseOrder);
  const curbRow = tab.lines.find(l => l.id === 'l150c').po_row_id;
  const flatRow = tab.lines.find(l => l.id === 'l150f').po_row_id;
  ok('  each delivery\'s cost row under its own code', (await rowById(curbRow) || {}).sub_code === '20' && (await rowById(flatRow) || {}).sub_code === '10');
  const d = await propose('propose_delivery_delete', { division: 'turf', po: 'PO-0150', delivery: 'R-2' }, { message: 'delete delivery R-2 on PO-0150' });
  const dr = d.card ? await confirm(d.card, { confirmText: 'PO-0150' }) : null;
  ok('Mathis deletes the Curb delivery', dr && dr.statusCode === 200 && !(await rowById(curbRow)), d.error || (dr && dr.body));

  // Purchasing's tab, still holding it, edits its quantity and saves.
  tab.lines.find(l => l.id === 'l150c').qty = '7';
  const s1 = await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: tab, editedFields: [],
    editedLineIds: ['l150c'], editedLineFields: { l150c: ['qty'] }, deletedLineIds: [] }, 'sam.t');
  const st1 = (await list('turf')).find(x => x.id === 'stale150');
  ok('a stale purchasing save: the deleted delivery is dropped, and said', s1.statusCode === 200 && !st1.lines.some(l => l.id === 'l150c')
    && s1.body.dropped && s1.body.dropped.lines.some(l => l.lineId === 'l150c'), s1.body);
  const curbRows = (await rowsOf('PO-0150')).filter(r => r.sub_code === '20');
  ok('  no cost row under the Curb code comes back', curbRows.length === 0, await rowsOf('PO-0150'));
  ok('  the Flatwork delivery and its row stay as they were', st1.lines.some(l => l.id === 'l150f' && l.po_row_id === flatRow)
    && Number((await rowById(flatRow) || {}).units_purchased) === 4);

  // The job page's whole-list save from before the delete.
  const listTab = clone(await list('turf')).map(x => (x.id === 'stale150' ? clone(tab) : x));
  const base = (await q('SELECT updated_at FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:turf`]))[0].updated_at;
  const s2 = await page('PUT', '/api/purchase-orders?division=turf', { purchaseOrders: listTab, baseUpdatedAt: new Date(base).toISOString(),
    editedFields: {}, editedLineFields: { stale150: { l150c: ['qty'] } }, deletedLineIds: {}, deletedOrderIds: [] }, 'sam.t');
  const st2 = (await list('turf')).find(x => x.id === 'stale150');
  ok('a stale job-page list save: not brought back either', s2.statusCode === 200 && !st2.lines.some(l => l.id === 'l150c')
    && (await rowsOf('PO-0150')).filter(r => r.sub_code === '20').length === 0, [s2.statusCode, s2.body, st2.lines]);
  ok('  the order keeps its Curb row (nothing on it now, nothing taken off)', (st2.splits || []).some(s => s.id === 'sp150c' && s.sub_code === '20'), st2.splits);
}

const run = async fn => {
  try { await fn(); } catch (err) { failed++; console.log('  \u2717 threw: ' + (err && err.stack || err)); }
};

(async () => {
  try {
    await setUp();
    for (const fn of [createTwoCodes, addDelivery, moveBetweenCodes, refusals, undoAfterPage, deleteRestore, fromDaily, moveDivision, stalePage]) await run(fn);
  } finally {
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
